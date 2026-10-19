import crypto from 'node:crypto';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import { isActiveRunStatus, type Run } from '../domain/run.js';
import type { Task } from '../domain/task.js';
import { matchesAny, revParse } from '../git/git.js';
import type { ExecutionService, StartRunRequest } from '../services/execution-service.js';
import type { ReviewRequest } from '../storage/review-repository.js';
import { ACTIVE_REVIEW_STATUSES } from '../storage/review-repository.js';
import type { Store } from '../storage/store.js';
import { SENSITIVE_PATHS, stableStringify } from '../supervisor/evidence-collector.js';
import { readKillSwitch } from '../supervisor/gpt-kill-switch.js';
import { CEILINGS } from '../supervisor/policy.js';
import type { ReviewService } from '../supervisor/review-service.js';
import { ConflictError, DevControlError, NotFoundError, ValidationError } from '../util/errors.js';
import type { Logger } from '../util/logger.js';
import { formatZodIssues } from '../util/zod.js';
import {
  approvedTipRefName,
  casRef,
  createCandidate,
  isAncestor,
  readRef,
  SnapshotError,
  verifyCandidate,
} from './candidates.js';
import {
  ACTIVE_PLAN_STATUSES,
  AUTOMATION_MODES,
  type AutomationMode,
  type AutomationPlan,
  type AutomationStep,
  DELEGATION_POLICY_VERSION,
  type DelegationScope,
  DRIVABLE_STATUSES,
  type PlanLimits,
  PlanLimitsSchema,
  type PlanStatus,
  type WaitReason,
} from './domain.js';
import { buildFixInstruction } from './fix-instructions.js';
import type { IsolationStatus } from '../isolation/boundary.js';
import { type Failpoints, hit } from '../reliability/failpoints.js';

export type CoordinatorDeps = {
  store: Store;
  config: AppConfig;
  execution: ExecutionService;
  reviews: ReviewService;
  loadProject: (projectId: string) => ProjectConfig;
  logger: Logger;
  /** Phase 4 feature flag (DEVCONTROL_AUTOMATION=on). Off: plans can be drafted but never activated. */
  enabled: boolean;
  now?: () => number;
  /** Background reconcile interval (ms); 0 disables the timer (tests drive advance() directly). */
  tickMs?: number;
  /** Phase 5: probed execution boundary. DELEGATED needs a verified ISOLATED profile. */
  isolation?: () => IsolationStatus | undefined;
  /** Phase 5: test-only fault injection. */
  failpoints?: Failpoints;
  /** Phase 5: true while a backup holds the maintenance gate (plans wait, nothing changes). */
  maintenance?: () => boolean;
};

export type CommandInput = { confirm?: boolean; idempotencyKey?: string; expectedVersion?: number };

const UNUSABLE_REVIEW = new Set(['BLOCKED', 'FAILED', 'CANCELLED', 'STALE']);

/**
 * Drives approved automation plans: run -> mechanical checks -> candidate snapshot -> review
 * (human-consented, or within a bounded delegation) -> at most one rework -> human approval ->
 * human promotion -> next task. It only ever starts Claude runs and Supervisor reviews through
 * the existing services, so every Phase 0–3 rule (one run per project, budget ledger,
 * manifest checks, kill switch) still applies. Anything uncertain stops in NEEDS_HUMAN/PAUSED.
 */
export class AutomationCoordinator {
  private readonly locks = new Map<string, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private readonly unsubscribe: (() => void)[] = [];
  private closed = false;

  constructor(private readonly deps: CoordinatorDeps) {
    this.unsubscribe.push(
      deps.execution.onRunFinished((runId) => {
        const planId = this.repo.planForRun(runId);
        if (planId) void this.advance(planId);
      }),
      deps.reviews.onRequestFinished((reviewId) => {
        const req = this.store.reviews.getRequest(reviewId);
        if (!req?.runId) return;
        const planId = this.repo.planForRun(req.runId);
        if (planId) void this.advance(planId);
      }),
    );
    const tick = deps.tickMs ?? 1500;
    if (tick > 0) {
      this.timer = setInterval(() => void this.tickAll(), tick);
      this.timer.unref();
    }
  }

  private get store() {
    return this.deps.store;
  }
  private get repo() {
    return this.deps.store.automation;
  }
  private now() {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** DELEGATED automation is only allowed on a verified ISOLATED execution boundary (P5-03). */
  isolationVerified(): boolean {
    const iso = this.deps.isolation?.();
    return Boolean(iso && iso.profile === 'ISOLATED' && iso.available && iso.verified);
  }

  /** Whether this daemon allows plan activation (DEVCONTROL_AUTOMATION=on). */
  get enabled(): boolean {
    return this.deps.enabled;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const u of this.unsubscribe) u();
  }

  /** ExecutionService start guard: no manual runs while a plan owns the project. */
  readonly startGuard = (task: Task, req: StartRunRequest): void => {
    if (req.origin === 'automation') return;
    const plan = this.repo.activePlanFor(task.projectId);
    if (plan) {
      throw new ConflictError(
        `Project ${task.projectId} is driven by automation plan ${plan.id} (${plan.status}); pause/cancel it or use the plan controls`,
        { planId: plan.id },
      );
    }
  };

  // ---------------------------------------------------------------------------
  // Commands (all idempotent by key)
  // ---------------------------------------------------------------------------

  private command<T>(planId: string, name: string, input: CommandInput, fn: () => T): T {
    if (input.idempotencyKey) {
      const prev = this.repo.getCommand(input.idempotencyKey);
      if (prev) {
        if (prev.planId !== planId || prev.command !== name) {
          throw new ConflictError('Idempotency key was already used for a different command');
        }
        return prev.result as T;
      }
    }
    const result = fn();
    if (input.idempotencyKey) this.repo.saveCommand(input.idempotencyKey, planId, name, result);
    return result;
  }

  private requireConfirm(input: CommandInput, what: string) {
    if (input.confirm !== true) throw new ValidationError(`confirm: true is required to ${what}`);
  }

  async createPlan(
    body: { projectId: string; taskIds: string[]; mode?: AutomationMode; limits?: unknown },
    actor: string,
  ): Promise<AutomationPlan> {
    const mode = body.mode ?? 'OFF';
    if (!AUTOMATION_MODES.includes(mode)) throw new ValidationError(`Unknown mode ${mode}`);
    const project = this.deps.loadProject(body.projectId);
    if (!body.taskIds.length || body.taskIds.length > 20) throw new ValidationError('1 to 20 taskIds are required');
    if (new Set(body.taskIds).size !== body.taskIds.length) throw new ValidationError('taskIds contain duplicates');

    const tasks = body.taskIds.map((id) => {
      const t = this.store.tasks.get(project.id, id);
      if (!t) throw new ValidationError(`Task ${project.id}/${id} is not imported`);
      if (['COMPLETED', 'BLOCKED', 'IN_PROGRESS'].includes(t.status)) {
        throw new ValidationError(`Task ${id} is ${t.status} and cannot be part of a new plan`);
      }
      return t;
    });
    const position = new Map(body.taskIds.map((id, i) => [id, i]));
    for (const t of tasks) {
      for (const dep of t.dependencies) {
        const at = position.get(dep);
        if (at !== undefined) {
          if (at >= (position.get(t.id) as number)) {
            throw new ValidationError(`Invalid task order/DAG: ${t.id} depends on ${dep}, which is not earlier in the plan (cycle or wrong order)`);
          }
        } else {
          const d = this.store.tasks.get(project.id, dep);
          if (!d) throw new ValidationError(`Task ${t.id} depends on ${dep}, which is not imported in project ${project.id}`);
          if (d.status !== 'COMPLETED') throw new ValidationError(`Task ${t.id} depends on ${dep} (${d.status}) outside the plan; it must be COMPLETED`);
        }
      }
    }

    const parsed = PlanLimitsSchema.safeParse(body.limits ?? {});
    if (!parsed.success) throw new ValidationError(`Invalid limits:\n${formatZodIssues(parsed.error)}`);
    const n = tasks.length;
    const limits: PlanLimits = {
      maxClaudeRunsPerTask: parsed.data.maxClaudeRunsPerTask,
      maxAutoReviewsPerTask: parsed.data.maxAutoReviewsPerTask,
      maxAutoReviewsPerPlan: Math.min(parsed.data.maxAutoReviewsPerPlan ?? 2 * n, 2 * n, CEILINGS.operational.rolling30dRequests as number),
      maxTotalClaudeRuns: Math.min(parsed.data.maxTotalClaudeRuns ?? 2 * n, 2 * n),
      maxRunSeconds: parsed.data.maxRunSeconds,
      stopOnAnyHighRisk: parsed.data.stopOnAnyHighRisk,
      ...(parsed.data.maxTurns ? { maxTurns: parsed.data.maxTurns } : {}),
    };
    const tip = await readRef(project.repoPath, approvedTipRefName(project.id));
    const initialBaseCommit = tip ?? (await revParse(project.repoPath, project.baseRef ?? 'HEAD').catch(() => ''));
    if (!initialBaseCommit) throw new DevControlError('WORKSPACE_ERROR', `Cannot resolve the base commit of ${project.repoPath}`);
    return this.repo.createPlan({
      projectId: project.id,
      mode,
      initialBaseCommit,
      limits,
      tasks: tasks.map((t) => ({ taskId: t.id, specHash: t.specHash })),
      createdBy: actor,
    });
  } // prettier-ignore

  activate(planId: string, input: CommandInput, actor: string) {
    return this.command(planId, 'activate', input, () => {
      this.requireConfirm(input, 'activate a plan');
      const plan = this.repo.requirePlan(planId);
      if (!this.deps.enabled) {
        throw new ConflictError(
          'Automation is disabled on this daemon (set DEVCONTROL_AUTOMATION=on to allow activation)',
        );
      }
      if (plan.mode === 'OFF')
        throw new ConflictError('Mode OFF plans can be inspected but never run; create a GUIDED plan');
      if (plan.status !== 'DRAFT')
        throw new ConflictError(`Plan is ${plan.status}; only DRAFT plans can be activated`);
      for (const t of plan.tasks) {
        const cur = this.store.tasks.get(plan.projectId, t.taskId);
        if (!cur || cur.specHash !== t.specHash) {
          throw new ConflictError(
            `Task ${t.taskId} spec changed since the plan was created; create a new plan`,
          );
        }
      }
      if (this.store.runs.listActive(plan.projectId).length) {
        throw new ConflictError(`Project ${plan.projectId} has an active run; wait for it to finish`);
      }
      let out: AutomationPlan;
      try {
        out = this.repo.transition(planId, 'READY', {
          actor,
          reason: null,
          detail: null,
          expectedVersion: input.expectedVersion,
        });
      } catch (err) {
        if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
          throw new ConflictError(`Project ${plan.projectId} already has an active automation plan`);
        }
        throw err;
      }
      setImmediate(() => void this.advance(planId));
      return out;
    });
  }

  pause(planId: string, input: CommandInput, actor: string) {
    return this.command(planId, 'pause', input, () => {
      const plan = this.repo.requirePlan(planId);
      if (plan.status === 'PAUSED' || plan.status === 'PAUSING') return plan;
      if (!ACTIVE_PLAN_STATUSES.includes(plan.status)) throw new ConflictError(`Plan is ${plan.status}`);
      const busy = this.inFlight(plan);
      const to: PlanStatus = plan.status === 'NEEDS_HUMAN' || !busy ? 'PAUSED' : 'PAUSING';
      return this.repo.transition(planId, to, { actor, reason: 'USER_PAUSE', detail: busy ? 'pausing at the next safe boundary' : null, expectedVersion: input.expectedVersion });
    });
  } // prettier-ignore

  /** Immediate: stops the plan's Claude run and aborts its GPT request. No model involved. */
  async stopNow(planId: string, input: CommandInput, actor: string) {
    const prev = input.idempotencyKey ? this.repo.getCommand(input.idempotencyKey) : undefined;
    if (prev) return prev.result as AutomationPlan;
    const plan = this.repo.requirePlan(planId);
    if (!ACTIVE_PLAN_STATUSES.includes(plan.status)) throw new ConflictError(`Plan is ${plan.status}`);
    const { run, review } = this.currentWork(plan);
    if (plan.status !== 'PAUSED') this.repo.transition(planId, 'PAUSED', { actor, reason: 'USER_STOP', detail: 'stopped by operator' });
    if (review && ACTIVE_REVIEW_STATUSES.includes(review.status)) this.deps.reviews.cancel(review.id);
    if (run && isActiveRunStatus(run.status)) await this.deps.execution.stopRun(run.id);
    const out = this.repo.requirePlan(planId);
    if (input.idempotencyKey) this.repo.saveCommand(input.idempotencyKey, planId, 'stop-now', out);
    return out;
  } // prettier-ignore

  async cancel(planId: string, input: CommandInput, actor: string) {
    const prev = input.idempotencyKey ? this.repo.getCommand(input.idempotencyKey) : undefined;
    if (prev) return prev.result as AutomationPlan;
    this.requireConfirm(input, 'cancel a plan');
    const plan = this.repo.requirePlan(planId);
    if (plan.status === 'CANCELLED') return plan;
    if (['COMPLETED', 'FAILED'].includes(plan.status)) throw new ConflictError(`Plan is ${plan.status}`);
    if (plan.status !== 'DRAFT') {
      const { run, review } = this.currentWork(plan);
      if (review && ACTIVE_REVIEW_STATUSES.includes(review.status)) this.deps.reviews.cancel(review.id);
      if (run && isActiveRunStatus(run.status)) await this.deps.execution.stopRun(run.id);
    }
    const out = this.repo.transition(planId, 'CANCELLED', { actor, reason: null, detail: 'cancelled by operator' });
    if (plan.delegationId) this.repo.revokeDelegation(plan.delegationId, actor, 'plan cancelled');
    if (input.idempotencyKey) this.repo.saveCommand(input.idempotencyKey, planId, 'cancel', out);
    return out;
  } // prettier-ignore

  resume(planId: string, input: CommandInput, actor: string) {
    return this.command(planId, 'resume', input, () => {
      this.requireConfirm(input, 'resume a plan');
      if (!this.deps.enabled) throw new ConflictError('Automation is disabled on this daemon');
      const plan = this.repo.requirePlan(planId);
      if (plan.status !== 'PAUSED' && plan.status !== 'NEEDS_HUMAN') {
        throw new ConflictError(`Plan is ${plan.status}; only PAUSED or NEEDS_HUMAN plans can be resumed`);
      }
      const { run } = this.currentWork(plan);
      if (run && isActiveRunStatus(run.status)) throw new ConflictError(`Run ${run.id} is still ${run.status}; wait until it stops`);
      const out = this.repo.transition(planId, 'READY', { actor, reason: null, detail: null, expectedVersion: input.expectedVersion });
      setImmediate(() => void this.advance(planId));
      return out;
    });
  } // prettier-ignore

  // ---------------------------------------------------------------------------
  // Promotion (human only; never touches main)
  // ---------------------------------------------------------------------------

  async promote(planId: string, body: CommandInput & { taskId: string; candidateCommit: string }, actor: string) {
    const prev = body.idempotencyKey ? this.repo.getCommand(body.idempotencyKey) : undefined;
    if (prev) return prev.result as AutomationPlan;
    this.requireConfirm(body, 'promote a candidate');
    const plan = this.repo.requirePlan(planId);
    if (plan.status !== 'WAITING_PROMOTION') throw new ConflictError(`Plan is ${plan.status}; nothing is waiting for promotion`);
    const cur = this.currentPlanTask(plan);
    if (!cur || cur.taskId !== body.taskId) throw new ConflictError(`Task ${body.taskId} is not the plan's current task`);
    const task = this.store.tasks.get(plan.projectId, body.taskId);
    if (task?.status !== 'COMPLETED') throw new ConflictError(`Task ${body.taskId} is ${task?.status}; a human must approve it first`);
    const lastOk = this.successfulRuns(plan, body.taskId).at(-1);
    const candidate = lastOk ? this.repo.candidateForRun(lastOk.id) : undefined;
    if (!candidate) throw new ConflictError('No candidate snapshot exists for the approved task');
    if (candidate.candidateCommit !== body.candidateCommit) {
      throw new ConflictError(`Candidate ${body.candidateCommit} is not the approved task's latest candidate (${candidate.candidateCommit})`);
    }
    const project = this.deps.loadProject(plan.projectId);
    const broken = await verifyCandidate(project.repoPath, candidate);
    if (broken) throw new ConflictError(`Candidate integrity check failed: ${broken}`);
    const reviewStep = this.reviewStepFor(plan, candidate.runId);
    if (reviewStep?.reviewId) {
      const r = await this.deps.reviews.refreshStaleness(reviewStep.reviewId);
      if (r.status === 'STALE') throw new ConflictError('The review of this candidate is STALE; it cannot be promoted');
      const snap = r.snapshotId ? this.store.reviews.getSnapshot(r.snapshotId) : undefined;
      if (snap?.worktreeTreeHash && snap.worktreeTreeHash !== candidate.treeHash) {
        throw new ConflictError('Candidate does not match the reviewed snapshot');
      }
    }
    const tipRef = approvedTipRefName(plan.projectId);
    const currentTip = await readRef(project.repoPath, tipRef);
    if (!(await isAncestor(project.repoPath, currentTip ?? plan.initialBaseCommit, candidate.candidateCommit))) {
      throw new ConflictError('BASE_DRIFT: the approved tip moved and is not an ancestor of this candidate', { reason: 'BASE_DRIFT' });
    }
    await hit(this.deps.failpoints, 'promote.before-ref', { planId, taskId: body.taskId });
    try {
      await casRef(project.repoPath, tipRef, candidate.candidateCommit, currentTip);
    } catch (err) {
      // Lost a compare-and-swap race (another promotion or a manual ref change): nothing moved.
      throw new ConflictError(`APPROVED_TIP_CHANGED: ${(err as Error).message}`, { reason: 'APPROVED_TIP_CHANGED' });
    }
    await hit(this.deps.failpoints, 'promote.after-ref', { planId, taskId: body.taskId });
    this.store.transaction(() => {
      this.repo.savePromotion({ planId, projectId: plan.projectId, taskId: body.taskId, candidateCommit: candidate.candidateCommit, previousTip: currentTip, newTip: candidate.candidateCommit, actor });
      this.repo.addStep({ planId, taskId: body.taskId, stepType: 'PROMOTION', sourceCandidate: candidate.candidateCommit, idempotencyKey: `promote:${planId}:${body.taskId}`, detail: { previousTip: currentTip, ref: tipRef, actor } });
    });
    const out = this.repo.transition(planId, 'READY', { actor, reason: null, detail: null });
    if (body.idempotencyKey) this.repo.saveCommand(body.idempotencyKey, planId, 'promote', out);
    setImmediate(() => void this.advance(planId));
    return out;
  } // prettier-ignore

  // ---------------------------------------------------------------------------
  // Delegation v1 (bounded, revocable consent for automatic external review)
  // ---------------------------------------------------------------------------

  private defaultScope(plan: AutomationPlan, body: Partial<DelegationScope> & { expiresInHours?: number }): DelegationScope {
    const allowedPaths = (body.allowedPaths?.length ? body.allowedPaths : ['**']).slice(0, 50);
    return {
      projectId: plan.projectId,
      planId: plan.id,
      taskIds: plan.tasks.map((t) => t.taskId),
      specHashes: Object.fromEntries(plan.tasks.map((t) => [t.taskId, t.specHash])),
      baseRef: plan.initialBaseCommit,
      recipient: 'openai-supervisor',
      allowedPaths,
      allowedExtensions: (body.allowedExtensions ?? []).map((e) => e.toLowerCase().replace(/^\.?/, '.')).slice(0, 50),
      maxInputBytes: Math.min(body.maxInputBytes ?? CEILINGS.operational.maxInputTokens, CEILINGS.operational.maxInputTokens),
      dataKinds: (body.dataKinds?.length ? body.dataKinds : ['spec', 'diff', 'check', 'event', 'note', 'claim']).filter((k) => ['spec', 'diff', 'check', 'event', 'note', 'claim'].includes(k)),
      maxAutoReviewsPerPlan: Math.min(body.maxAutoReviewsPerPlan ?? 2, 2, plan.limits.maxAutoReviewsPerPlan),
      maxAutoReviewsPerTask: Math.min(body.maxAutoReviewsPerTask ?? 2, 2, plan.limits.maxAutoReviewsPerTask),
      maxClaudeRunsPerTask: Math.min(body.maxClaudeRunsPerTask ?? 2, 2, plan.limits.maxClaudeRunsPerTask),
      maxDollarReservation: Math.min(body.maxDollarReservation ?? CEILINGS.operational.perRequestUsd, CEILINGS.operational.perRequestUsd),
    };
  } // prettier-ignore

  delegationPreview(planId: string, body: Partial<DelegationScope> & { expiresInHours?: number }) {
    const plan = this.repo.requirePlan(planId);
    const scope = this.defaultScope(plan, body);
    const hours = Math.min(Math.max(body.expiresInHours ?? 24, 1), 24);
    const status = this.deps.reviews.status({ projectId: plan.projectId });
    const prerequisites = [
      { ok: plan.mode === 'DELEGATED', what: 'plan mode is DELEGATED' },
      { ok: status.provider === 'openai', what: 'DEVCONTROL_SUPERVISOR_PROVIDER=openai' },
      { ok: status.externalReviewEnabled === true, what: `externalReview.enabled: true for ${plan.projectId}` },
      { ok: !status.killSwitch.disabled && !status.disabledByEnv, what: 'GPT kill switch released' },
      { ok: status.keyConfigured, what: 'OpenAI key configured' },
      { ok: this.deps.enabled, what: 'DEVCONTROL_AUTOMATION=on' },
      { ok: this.isolationVerified(), what: 'verified ISOLATED execution profile (DEVCONTROL_ISOLATION=docker + passing self-test); HOST_RESTRICTED is not a sandbox' },
    ];
    const current = this.currentWork(plan);
    return {
      scope,
      policyVersion: DELEGATION_POLICY_VERSION,
      policyHash: hashScope(scope),
      expiresInHours: hours,
      prerequisites,
      ready: prerequisites.every((p) => p.ok),
      confirmationPhrase: `DELEGATE ${plan.id}`,
      risks: [
        'Diffs, spec text, check results, key events and notes of the listed tasks may be sent to OpenAI without asking you each time.',
        'Only files matching the allowed paths/extensions are sent; secret and protected paths are always excluded. Anything outside the scope pauses the plan and asks you.',
        `At most ${scope.maxAutoReviewsPerPlan} automatic reviews for this plan (≤ ${scope.maxAutoReviewsPerTask} per task), each reserved at ≤ $${scope.maxDollarReservation}. All Phase 3 limits still apply.`,
        'You can revoke this consent at any time; the kill switch also blocks it immediately.',
      ],
      currentRunId: current.run?.id ?? null,
      budget: status.ledger,
    };
  } // prettier-ignore

  createDelegation(planId: string, body: Partial<DelegationScope> & CommandInput & { expiresInHours?: number; confirmationPhrase?: string }, actor: string) {
    return this.command(planId, 'delegate', body, () => {
      this.requireConfirm(body, 'delegate review consent');
      const preview = this.delegationPreview(planId, body);
      if (body.confirmationPhrase !== preview.confirmationPhrase) {
        throw new ValidationError(`Type the confirmation phrase exactly: ${preview.confirmationPhrase}`);
      }
      const missing = preview.prerequisites.filter((p) => !p.ok).map((p) => p.what);
      if (missing.length) throw new ConflictError(`Delegation prerequisites not met: ${missing.join('; ')}`);
      const plan = this.repo.requirePlan(planId);
      if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(plan.status)) throw new ConflictError(`Plan is ${plan.status}`);
      return this.repo.createDelegation({
        planId,
        projectId: plan.projectId,
        policyVersion: DELEGATION_POLICY_VERSION,
        policyHash: preview.policyHash,
        scope: preview.scope,
        expiresAt: new Date(this.now() + preview.expiresInHours * 3600_000).toISOString(),
        confirmedBy: actor,
        confirmationText: body.confirmationPhrase as string,
      });
    });
  } // prettier-ignore

  revokeDelegation(planId: string, consentId: string, actor: string) {
    const d = this.repo.getDelegation(consentId);
    if (!d || d.planId !== planId)
      throw new NotFoundError(`Delegation ${consentId} not found for plan ${planId}`);
    return this.repo.revokeDelegation(consentId, actor, 'revoked by operator');
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  private currentPlanTask(plan: AutomationPlan) {
    const promoted = new Set(this.repo.promotions(plan.id).map((p) => p.taskId));
    return plan.tasks.find((t) => !promoted.has(t.taskId));
  }

  private runSteps(plan: AutomationPlan, taskId?: string): AutomationStep[] {
    return this.repo.steps(plan.id, taskId).filter((s) => s.stepType === 'RUN');
  }

  private successfulRuns(plan: AutomationPlan, taskId: string): Run[] {
    return this.runSteps(plan, taskId)
      .map((s) => this.store.runs.get(s.runId as string))
      .filter((r): r is Run => r?.status === 'SUCCEEDED');
  }

  private reviewStepFor(plan: AutomationPlan, runId: string): AutomationStep | undefined {
    return this.repo
      .steps(plan.id)
      .filter((s) => s.stepType === 'REVIEW' && s.detail.runId === runId)
      .at(-1);
  }

  /** The current task's latest run and that run's latest review (if any). */
  currentWork(plan: AutomationPlan): { run?: Run; review?: ReviewRequest } {
    const cur = this.currentPlanTask(plan);
    if (!cur) return {};
    const lastRunStep = this.runSteps(plan, cur.taskId).at(-1);
    const run = lastRunStep?.runId ? this.store.runs.get(lastRunStep.runId) : undefined;
    const reviewStep = run ? this.reviewStepFor(plan, run.id) : undefined;
    const review = reviewStep?.reviewId ? this.store.reviews.getRequest(reviewStep.reviewId) : undefined;
    return { run, review };
  }

  private inFlight(plan: AutomationPlan): boolean {
    const { run, review } = this.currentWork(plan);
    return Boolean(
      (run && isActiveRunStatus(run.status)) || (review && ACTIVE_REVIEW_STATUSES.includes(review.status)),
    );
  }

  /** What the human should do next (UI hint). */
  nextHumanAction(plan: AutomationPlan): string | null {
    const cur = this.currentPlanTask(plan);
    switch (plan.status) {
      case 'DRAFT':
        return plan.mode === 'OFF'
          ? 'OFF plans never run; create a GUIDED plan'
          : 'review the preview and activate';
      case 'WAITING_CONSENT':
        return `review the evidence manifest and request the GPT review of run ${this.currentWork(plan).run?.id ?? '?'}`;
      case 'WAITING_APPROVAL':
        return `approve task ${cur?.taskId} (review page) — approval is not a merge`;
      case 'WAITING_PROMOTION':
        return `promote the approved candidate of ${cur?.taskId} to the internal approved tip`;
      case 'WAITING_BUDGET':
        return 'GPT budget/quota exhausted; wait for the window or finish manually (limits cannot be raised here)';
      case 'NEEDS_HUMAN':
        return `investigate (${plan.waitReason ?? 'unknown'}), then resume or cancel`;
      case 'PAUSED':
        return 'resume or cancel';
      default:
        return null;
    }
  }

  preview(planId: string) {
    const plan = this.repo.requirePlan(planId);
    const project = this.deps.loadProject(plan.projectId);
    const tasks = plan.tasks.map((t) => {
      const cur = this.store.tasks.get(plan.projectId, t.taskId);
      return {
        taskId: t.taskId,
        ordinal: t.ordinal,
        status: cur?.status ?? 'MISSING',
        specUnchanged: cur?.specHash === t.specHash,
        dependencies: cur?.dependencies ?? [],
        effectiveTimeoutSeconds: Math.min(plan.limits.maxRunSeconds, cur?.limits.timeoutSeconds ?? project.defaultTimeoutSeconds ?? this.deps.config.defaultTimeoutSeconds),
        humanGates: [
          plan.mode === 'GUIDED' || !plan.delegationId ? 'manifest consent for each GPT review' : 'bounded delegation (auto review) or manifest consent',
          'task approval',
          'candidate promotion',
        ],
      };
    });
    const sup = this.deps.reviews.status({ projectId: plan.projectId });
    return {
      plan,
      automationEnabled: this.deps.enabled,
      tasks,
      maxGptRequests: plan.mode === 'OFF' ? 0 : plan.limits.maxAutoReviewsPerPlan,
      maxGptReservationUsd: plan.mode === 'OFF' ? 0 : plan.limits.maxAutoReviewsPerPlan * sup.operational.maxReservationUsd,
      maxClaudeRuns: plan.limits.maxTotalClaudeRuns,
      supervisor: { mode: sup.mode, provider: sup.provider, callable: sup.callable, blockReason: sup.blockReason },
      externalCalls: 'none (preview)',
      nextHumanAction: this.nextHumanAction(plan),
    };
  } // prettier-ignore

  detail(planId: string) {
    const plan = this.repo.requirePlan(planId);
    const delegation = plan.delegationId ? this.repo.getDelegation(plan.delegationId) : undefined;
    return {
      plan,
      currentTaskId: this.currentPlanTask(plan)?.taskId ?? null,
      steps: this.repo.steps(planId),
      candidates: this.repo.candidates(planId),
      promotions: this.repo.promotions(planId),
      fixes: this.repo.fixes(planId),
      transitions: this.repo.transitions(planId),
      delegation: delegation ?? null,
      nextHumanAction: this.nextHumanAction(plan),
      counts: {
        claudeRuns: this.runSteps(plan).length,
        reviews: this.repo.steps(planId).filter((s) => s.stepType === 'REVIEW').length,
      },
    };
  }

  candidates(planId: string) {
    const plan = this.repo.requirePlan(planId);
    return this.repo.candidates(planId).map((c) => {
      const run = this.store.runs.get(c.runId);
      const reviewStep = this.reviewStepFor(plan, c.runId);
      const review = reviewStep?.reviewId ? this.store.reviews.getRequest(reviewStep.reviewId) : undefined;
      return {
        ...c,
        runStatus: run?.status,
        attempt: run?.attempt,
        checks: this.store.reviews.latestChecks(c.runId).map((x) => ({ name: x.name, status: x.status })),
        review: review ? { id: review.id, status: review.status, verdict: this.store.reviews.getResult(review.id)?.verdict ?? null } : null,
        promoted: this.repo.promotions(planId).some((p) => p.candidateCommit === c.candidateCommit),
      };
    });
  } // prettier-ignore

  // ---------------------------------------------------------------------------
  // Reconciler
  // ---------------------------------------------------------------------------

  async tickAll(): Promise<void> {
    if (this.closed) return;
    for (const p of this.repo.listPlans()) {
      if (DRIVABLE_STATUSES.includes(p.status)) await this.advance(p.id);
    }
  }

  /** Serialized per plan; safe to call any number of times from anywhere. */
  advance(planId: string): Promise<void> {
    const prev = this.locks.get(planId) ?? Promise.resolve();
    const next = prev
      .then(() => this.advanceInner(planId))
      .catch((err: unknown) => {
        this.deps.logger.error('automation advance failed', { planId, error: String(err) });
        try {
          const p = this.repo.requirePlan(planId);
          if (DRIVABLE_STATUSES.includes(p.status)) {
            this.repo.transition(planId, 'NEEDS_HUMAN', { actor: 'daemon', reason: 'POLICY_VIOLATION', detail: `internal error: ${(err as Error).message}` });
          }
        } catch {
          /* best effort */
        }
      });
    this.locks.set(planId, next);
    void next.finally(() => {
      if (this.locks.get(planId) === next) this.locks.delete(planId);
    });
    return next;
  } // prettier-ignore

  private lastResumeAt(planId: string): string {
    const t = this.repo
      .transitions(planId)
      .filter((x) => x.to === 'READY' && (x.from === 'PAUSED' || x.from === 'NEEDS_HUMAN'))
      .at(-1);
    return t?.createdAt ?? '';
  }

  private async advanceInner(planId: string): Promise<void> {
    if (this.closed || this.deps.maintenance?.()) return;
    const plan = this.repo.requirePlan(planId);
    if (!DRIVABLE_STATUSES.includes(plan.status)) return;
    const pausing = plan.status === 'PAUSING';
    const move = (to: PlanStatus, reason: WaitReason | null, detail: string | null = null) => {
      const target: PlanStatus = pausing && to !== 'NEEDS_HUMAN' && to !== 'CANCELLED' ? 'PAUSED' : to;
      const reasonOut = pausing && target === 'PAUSED' ? 'USER_PAUSE' : reason;
      this.repo.transition(planId, target, { actor: 'daemon', reason: reasonOut, detail });
    };
    const stop = (reason: WaitReason, detail: string) => this.repo.transition(planId, 'NEEDS_HUMAN', { actor: 'daemon', reason, detail });

    // Frozen inputs: spec hashes must still match what the human approved in the plan.
    for (const t of plan.tasks) {
      const cur = this.store.tasks.get(plan.projectId, t.taskId);
      if (!cur) return void stop('SPEC_CHANGED', `task ${t.taskId} disappeared`);
      if (cur.specHash !== t.specHash) return void stop('SPEC_CHANGED', `task ${t.taskId} spec changed after the plan was approved`);
    }

    const cur = this.currentPlanTask(plan);
    if (!cur) return void move('COMPLETED', null);
    const task = this.store.tasks.get(plan.projectId, cur.taskId) as Task;
    const project = this.deps.loadProject(plan.projectId);
    const resumeAt = this.lastResumeAt(planId);
    const runSteps = this.runSteps(plan, cur.taskId);
    const lastRunStep = runSteps.at(-1);
    const lastRun = lastRunStep?.runId ? this.store.runs.get(lastRunStep.runId) : undefined;

    if (lastRun && isActiveRunStatus(lastRun.status)) {
      if (!pausing) move('RUNNING', null);
      return;
    }

    // A human approval outranks everything automatic for this task.
    if (task.status === 'COMPLETED') {
      const ok = this.successfulRuns(plan, cur.taskId).at(-1);
      if (!ok) return void stop('PROMOTION_REQUIRED', `task ${cur.taskId} was approved without a successful plan run`);
      if (!this.repo.candidateForRun(ok.id)) {
        try {
          await createCandidate(this.store, { run: ok, planId, taskId: cur.taskId, project, failpoints: this.deps.failpoints });
        } catch (err) {
          return void stop(err instanceof SnapshotError ? err.reason : 'SNAPSHOT_FAILED', (err as Error).message);
        }
      }
      return void move('WAITING_PROMOTION', 'PROMOTION_REQUIRED', `promote the candidate of ${cur.taskId}`);
    }

    const dismissed = (createdAt: string) => resumeAt !== '' && createdAt < resumeAt;
    const needsNewRun = !lastRun || (lastRun.status !== 'SUCCEEDED' && dismissed(lastRunStep?.createdAt ?? ''));
    if (needsNewRun) {
      if (lastRun && runSteps.length >= plan.limits.maxClaudeRunsPerTask) return void stop('RETRY_LIMIT', `task ${cur.taskId} already used ${runSteps.length} Claude runs`);
      const unmet = this.store.tasks.unmetDependencies(task);
      if (unmet.length) return void stop('DEPENDENCY_BLOCKED', `unmet dependencies: ${unmet.join(', ')}`);
      if (pausing) return void move('PAUSED', 'USER_PAUSE');
      if (plan.mode === 'DELEGATED' && !this.isolationVerified()) {
        return void stop('ISOLATION_UNAVAILABLE', 'DELEGATED plans only run on a verified ISOLATED execution profile; nothing was started (no host fallback). Use a GUIDED plan on this host, or configure and verify isolation.');
      }
      const tip = await readRef(project.repoPath, approvedTipRefName(plan.projectId));
      const promotedTips = this.repo.promotions(planId).map((p) => p.newApprovedTip);
      const base = promotedTips.at(-1) ?? plan.initialBaseCommit;
      if (tip && tip !== base && promotedTips.length) return void stop('BASE_DRIFT', `approved tip ${tip} is not this plan's last promotion ${base}`);
      return void this.startRun(plan, cur.taskId, runSteps.length + 1, base);
    }
    if (lastRun.status !== 'SUCCEEDED') {
      if (lastRun.errorCode === 'PROTECTION_VIOLATION') return void stop('HIGH_RISK', `run ${lastRun.id}: ${lastRun.errorMessage ?? 'protected path/branch changed'}`);
      return void stop('CLAUDE_RUN_FAILED', `run ${lastRun.id} ended ${lastRun.status}${lastRun.errorCode ? ` (${lastRun.errorCode})` : ''}; automatic re-runs are not allowed — resume to try once more within limits, or cancel`);
    }

    // ---- Mechanical checks (real exit codes), then the candidate snapshot ----
    const steps = this.repo.steps(planId, cur.taskId);
    if (!steps.some((s) => s.stepType === 'CHECKS' && s.runId === lastRun.id)) {
      try {
        const checks = await this.deps.reviews.runChecks(lastRun.id, 'api');
        this.repo.addStep({ planId, taskId: cur.taskId, stepType: 'CHECKS', runId: lastRun.id, idempotencyKey: `checks:${lastRun.id}`, detail: { results: checks.map((c) => ({ name: c.name, status: c.status })) } });
      } catch (err) {
        return void stop('POLICY_VIOLATION', `mechanical checks could not run: ${(err as Error).message}`);
      }
    }
    const parentCandidate = lastRunStep?.sourceCandidate;
    let candidate = this.repo.candidateForRun(lastRun.id);
    if (!candidate) {
      try {
        candidate = await createCandidate(this.store, { run: lastRun, planId, taskId: cur.taskId, project, parentCandidate, failpoints: this.deps.failpoints });
        this.repo.addStep({ planId, taskId: cur.taskId, stepType: 'SNAPSHOT', runId: lastRun.id, sourceCandidate: candidate.candidateCommit, idempotencyKey: `snapshot:${lastRun.id}`, detail: { ref: candidate.refName, tree: candidate.treeHash, parent: parentCandidate ?? null } });
      } catch (err) {
        return void stop(err instanceof SnapshotError ? (err.reason === 'POLICY_VIOLATION' ? 'HIGH_RISK' : err.reason) : 'SNAPSHOT_FAILED', (err as Error).message);
      }
    }
    const checks = this.store.reviews.latestChecks(lastRun.id);
    const policyFail = checks.find((c) => c.status === 'FAIL' && ['PROTECTED_PATHS', 'PROTECTED_BRANCHES', 'SCOPE_PATHS'].includes(c.kind));
    if (policyFail) return void stop('HIGH_RISK', `${policyFail.name}: ${policyFail.detail}`);

    // ---- Review of the latest run ----
    const reviewStep = this.reviewStepFor(plan, lastRun.id);
    let review = reviewStep?.reviewId ? this.store.reviews.getRequest(reviewStep.reviewId) : undefined;
    if (review && UNUSABLE_REVIEW.has(review.status) && reviewStep && dismissed(reviewStep.createdAt)) review = undefined;
    if (!review) {
      // GUIDED consent path: adopt a review a human requested through the Phase 3 manifest dialog.
      const owned = new Set(this.repo.steps(planId).filter((s) => s.stepType === 'REVIEW').map((s) => s.reviewId));
      // Prefer a usable request (duplicate clicks leave BLOCKED siblings behind).
      const candidates = this.store.reviews
        .list({ runId: lastRun.id, kind: 'REVIEW' })
        .filter((r) => !owned.has(r.id) && (!resumeAt || r.createdAt >= resumeAt || !UNUSABLE_REVIEW.has(r.status)));
      const human = candidates.find((r) => !UNUSABLE_REVIEW.has(r.status)) ?? candidates[0];
      if (human) {
        this.repo.addStep({ planId, taskId: cur.taskId, stepType: 'REVIEW', reviewId: human.id, idempotencyKey: `review:${human.id}`, detail: { runId: lastRun.id, auto: false, actor: human.actor } });
        review = human;
      } else {
        const reviewsForTask = this.repo.steps(planId, cur.taskId).filter((s) => s.stepType === 'REVIEW').length;
        const reviewsForPlan = this.repo.steps(planId).filter((s) => s.stepType === 'REVIEW').length;
        if (reviewsForTask >= plan.limits.maxAutoReviewsPerTask || reviewsForPlan >= plan.limits.maxAutoReviewsPerPlan) {
          return void stop('RETRY_LIMIT', `review limit reached (${reviewsForTask}/${plan.limits.maxAutoReviewsPerTask} for the task, ${reviewsForPlan}/${plan.limits.maxAutoReviewsPerPlan} for the plan)`);
        }
        if (pausing) return void move('PAUSED', 'USER_PAUSE');
        if (plan.mode === 'DELEGATED' && plan.delegationId) return void (await this.delegatedReview(plan, cur.taskId, lastRun));
        return void move('WAITING_CONSENT', 'CONSENT_REQUIRED', `request the GPT review of run ${lastRun.id} (manifest confirmation)`);
      }
    }
    if (ACTIVE_REVIEW_STATUSES.includes(review.status)) {
      if (!pausing) move('WAITING_REVIEW', 'REVIEW_IN_PROGRESS');
      return;
    }
    review = await this.deps.reviews.refreshStaleness(review.id);
    const kill = readKillSwitch(this.deps.config.dataDir).disabled;
    switch (review.status) {
      case 'BLOCKED': {
        const r = review.blockReason ?? '';
        if (r === 'GPT_DISABLED') return void this.repo.transition(planId, 'PAUSED', { actor: 'daemon', reason: 'GPT_DISABLED', detail: review.blockDetail ?? null });
        if (r === 'BUDGET_EXHAUSTED' || r === 'QUOTA_EXHAUSTED') return void move('WAITING_BUDGET', 'BUDGET_EXHAUSTED', review.blockDetail ?? r);
        if (r === 'EXTERNAL_TRANSFER_DENIED') return void move('WAITING_CONSENT', 'CONSENT_REQUIRED', review.blockDetail ?? r);
        return void stop('REVIEW_FAILED', `review blocked: ${r} ${review.blockDetail ?? ''}`.trim());
      }
      case 'CANCELLED':
        if (kill) return void this.repo.transition(planId, 'PAUSED', { actor: 'daemon', reason: 'GPT_DISABLED', detail: 'GPT disabled; review aborted' });
        return void stop('REVIEW_FAILED', 'review was cancelled');
      case 'FAILED':
        return void stop('REVIEW_FAILED', `review failed: ${review.errorCode ?? ''} ${review.errorMessage ?? ''}`.trim());
      case 'STALE':
        return void stop('REVIEW_STALE', 'the code changed after the review; it cannot be used (no automatic re-review)');
      default:
        break;
    }
    const result = this.store.reviews.getResult(review.id);
    const verdict = result?.verdict;
    if (verdict === 'PASS_RECOMMENDATION') {
      return void move('WAITING_APPROVAL', 'APPROVAL_REQUIRED', 'GPT recommends PASS (advice only); a human must approve the task');
    }
    if (verdict === 'CHANGES_RECOMMENDED') {
      if (runSteps.length >= plan.limits.maxClaudeRunsPerTask) return void stop('RETRY_LIMIT', `task ${cur.taskId} already used ${runSteps.length} Claude runs; no further automatic rework`);
      if (this.runSteps(plan).length >= plan.limits.maxTotalClaudeRuns) return void stop('RUN_LIMIT', `plan run limit ${plan.limits.maxTotalClaudeRuns} reached`);
      const validation = (result?.validation ?? {}) as { invalidRefs?: string[] };
      const fix = buildFixInstruction({
        reviewId: review.id,
        reviewStatus: review.status,
        verdict,
        output: result?.output,
        invalidRefs: validation.invalidRefs ?? [],
        checks,
        stopOnAnyHighRisk: plan.limits.stopOnAnyHighRisk,
      });
      if (!fix.ok) return void stop(fix.reason, fix.detail);
      if (pausing) return void move('PAUSED', 'USER_PAUSE');
      if (plan.mode === 'DELEGATED' && !this.isolationVerified()) {
        return void stop('ISOLATION_UNAVAILABLE', 'rework not started: DELEGATED plans need a verified ISOLATED execution profile');
      }
      return void this.startRun(plan, cur.taskId, runSteps.length + 1, candidate.candidateCommit, {
        candidateCommit: candidate.candidateCommit,
        fixInstruction: fix.content,
        instructionHash: fix.instructionHash,
        reviewId: review.id,
        sourceRunId: lastRun.id,
      });
    }
    if (verdict === 'NEEDS_HUMAN') return void stop('REVIEW_NEEDS_HUMAN', 'GPT asks for human judgement');
    return void stop('REVIEW_INCONCLUSIVE', `review verdict ${verdict ?? 'missing'}; no automatic retry`);
  } // prettier-ignore

  private startRun(
    plan: AutomationPlan,
    taskId: string,
    attempt: number,
    base: string,
    rework?: { candidateCommit: string; fixInstruction: string; instructionHash: string; reviewId: string; sourceRunId: string },
  ): void {
    let run: Run;
    try {
      run = this.deps.execution.startRun({
        task: taskId,
        projectId: plan.projectId,
        origin: 'automation',
        baseCommit: base,
        timeoutSeconds: plan.limits.maxRunSeconds,
        maxTurns: plan.limits.maxTurns,
        rework: rework ? { candidateCommit: rework.candidateCommit, fixInstruction: rework.fixInstruction, instructionHash: rework.instructionHash } : undefined,
      });
    } catch (err) {
      const why = (err as { details?: { reason?: string } }).details?.reason;
      const reason: WaitReason = why === 'RESOURCE_LIMIT' ? 'RESOURCE_LIMIT' : why === 'ISOLATION_UNAVAILABLE' ? 'ISOLATION_UNAVAILABLE' : 'START_REFUSED';
      this.repo.transition(plan.id, 'NEEDS_HUMAN', { actor: 'daemon', reason, detail: (err as Error).message });
      return;
    }
    this.store.transaction(() => {
      this.repo.addStep({ planId: plan.id, taskId, stepType: 'RUN', runId: run.id, sourceCandidate: rework?.candidateCommit, idempotencyKey: `run:${run.id}`, detail: { attempt, base, rework: Boolean(rework) } });
      if (rework) {
        this.repo.saveFix({ planId: plan.id, taskId, sourceRunId: rework.sourceRunId, targetRunId: run.id, reviewId: rework.reviewId, instructionHash: rework.instructionHash, content: rework.fixInstruction, candidateCommit: rework.candidateCommit });
        this.repo.addStep({ planId: plan.id, taskId, stepType: 'FIX', runId: undefined, reviewId: undefined, sourceCandidate: rework.candidateCommit, idempotencyKey: `fix:${run.id}`, detail: { targetRunId: run.id, reviewId: rework.reviewId, instructionHash: rework.instructionHash } });
      }
    });
    this.repo.transition(plan.id, 'RUNNING', { actor: 'daemon', reason: null, detail: `run ${run.id} (attempt ${attempt}${rework ? ', rework' : ''})` });
  } // prettier-ignore

  /** Automatic review within a bounded delegation; anything out of scope goes back to the human. */
  private async delegatedReview(plan: AutomationPlan, taskId: string, run: Run): Promise<void> {
    const toConsent = (detail: string) =>
      this.repo.transition(plan.id, 'WAITING_CONSENT', { actor: 'daemon', reason: 'DELEGATION_OUT_OF_SCOPE', detail });
    if (!this.isolationVerified()) {
      return void this.repo.transition(plan.id, 'NEEDS_HUMAN', { actor: 'daemon', reason: 'ISOLATION_UNAVAILABLE', detail: 'automatic review refused: no verified ISOLATED execution profile' });
    }
    const d = plan.delegationId ? this.repo.getDelegation(plan.delegationId) : undefined;
    if (!d || d.revokedAt) return void toConsent('no active delegation');
    if (Date.parse(d.expiresAt) <= this.now()) {
      this.repo.revokeDelegation(d.consentId, 'daemon', 'expired');
      return void toConsent('delegation expired');
    }
    const s = d.scope;
    const autoForPlan = this.repo.steps(plan.id).filter((x) => x.stepType === 'REVIEW' && x.detail.auto === true).length;
    const autoForTask = this.repo.steps(plan.id, taskId).filter((x) => x.stepType === 'REVIEW' && x.detail.auto === true).length;
    if (s.planId !== plan.id || s.projectId !== plan.projectId || !s.taskIds.includes(taskId)) return void toConsent('task not covered by the delegation');
    if (s.specHashes[taskId] !== this.store.tasks.get(plan.projectId, taskId)?.specHash) return void toConsent('task spec differs from the delegated spec');
    if (autoForPlan >= s.maxAutoReviewsPerPlan || autoForTask >= s.maxAutoReviewsPerTask) return void toConsent('delegated review count exhausted');

    const preview = await this.deps.reviews.previewReview(run.id);
    if (preview.wouldBlock) {
      const r = preview.wouldBlock.reason;
      if (r === 'GPT_DISABLED') return void this.repo.transition(plan.id, 'PAUSED', { actor: 'daemon', reason: 'GPT_DISABLED', detail: preview.wouldBlock.detail });
      if (r === 'BUDGET_EXHAUSTED' || r === 'QUOTA_EXHAUSTED') return void this.repo.transition(plan.id, 'WAITING_BUDGET', { actor: 'daemon', reason: 'BUDGET_EXHAUSTED', detail: preview.wouldBlock.detail });
      return void toConsent(`${r}: ${preview.wouldBlock.detail}`);
    }
    const problems = delegationViolations(s, preview);
    if (problems.length) return void toConsent(problems.join('; '));

    let request: ReviewRequest;
    try {
      const out = await this.deps.reviews.requestReview(run.id, {
        confirmExternalTransfer: true,
        manifestHash: preview.manifestHash,
        idempotencyKey: `auto-review:${plan.id}:${run.id}`,
        actor: 'api',
      });
      request = out.request;
    } catch (err) {
      return void toConsent(`automatic review not sent: ${(err as Error).message}`);
    }
    this.repo.addStep({ planId: plan.id, taskId, stepType: 'REVIEW', reviewId: request.id, idempotencyKey: `review:${request.id}`, detail: { runId: run.id, auto: true, consentId: d.consentId, manifestHash: preview.manifestHash, policyHash: d.policyHash } });
    this.repo.transition(plan.id, 'WAITING_REVIEW', { actor: 'daemon', reason: 'REVIEW_IN_PROGRESS', detail: `automatic review under ${d.consentId}` });
  } // prettier-ignore

  /** Daemon start: never resume automatically. */
  recover(): string[] {
    const paused: string[] = [];
    for (const p of this.repo.listPlans()) {
      if (DRIVABLE_STATUSES.includes(p.status)) {
        this.repo.transition(p.id, 'PAUSED', { actor: 'daemon', reason: 'DAEMON_RESTART', detail: 'the daemon restarted; resume explicitly after checking the state' });
        paused.push(p.id);
      }
    }
    return paused;
  } // prettier-ignore
}

export function hashScope(scope: DelegationScope): string {
  return crypto.createHash('sha256').update(stableStringify(scope)).digest('hex');
}

/** Compares the real manifest of the next request with the delegated scope. */
export function delegationViolations(
  s: DelegationScope,
  preview: { provider: string; manifest: { included: { files: { path: string; diff: string }[]; checks: number; events: number; humanNotes: number; selfReport: boolean }; inputTokens: number }; maxReservationUsd: number },
): string[] {
  const out: string[] = [];
  if (preview.provider !== 'openai') out.push('recipient is not the OpenAI Supervisor');
  if (preview.manifest.inputTokens > s.maxInputBytes) out.push(`input ${preview.manifest.inputTokens} bytes > delegated ${s.maxInputBytes}`);
  if (preview.maxReservationUsd > s.maxDollarReservation) out.push(`reservation $${preview.maxReservationUsd.toFixed(4)} > delegated $${s.maxDollarReservation}`);
  for (const f of preview.manifest.included.files) {
    if (f.diff === 'OMITTED') continue;
    if (matchesAny(f.path, SENSITIVE_PATHS)) out.push(`secret path ${f.path}`);
    else if (!matchesAny(f.path, s.allowedPaths)) out.push(`path outside delegation: ${f.path}`);
    else if (s.allowedExtensions.length && !s.allowedExtensions.some((e) => f.path.toLowerCase().endsWith(e))) out.push(`extension not delegated: ${f.path}`);
  }
  const kinds = new Set(['spec']);
  if (preview.manifest.included.files.some((f) => f.diff !== 'OMITTED')) kinds.add('diff');
  if (preview.manifest.included.checks) kinds.add('check');
  if (preview.manifest.included.events) kinds.add('event');
  if (preview.manifest.included.humanNotes) kinds.add('note');
  if (preview.manifest.included.selfReport) kinds.add('claim');
  for (const k of kinds) if (!s.dataKinds.includes(k)) out.push(`data kind not delegated: ${k}`);
  return out;
} // prettier-ignore
