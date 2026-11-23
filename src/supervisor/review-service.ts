import { type Failpoints, hit } from '../reliability/failpoints.js';
import path from 'node:path';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import { isTerminalRunStatus, type Run } from '../domain/run.js';
import type { Task } from '../domain/task.js';
import { worktreeTreeHash } from '../git/git.js';
import type { ReviewRequest, ReviewStatus } from '../storage/review-repository.js';
import { ACTIVE_REVIEW_STATUSES } from '../storage/review-repository.js';
import type { Store } from '../storage/store.js';
import { ConflictError, InvalidTransitionError, NotFoundError, ValidationError } from '../util/errors.js';
import type { Logger } from '../util/logger.js';
import { BudgetLedger, type Reservation } from './budget-guard.js';
import type { SupervisorConfig } from './config.js';
import { runDeterministicChecks } from './deterministic-checks.js';
import { collectEvidence, type EvidenceSnapshot } from './evidence-collector.js';
import { FAKE_MODEL, FakeSupervisorAdapter } from './fake-adapter.js';
import { engageKillSwitch, readKillSwitch } from './gpt-kill-switch.js';
import { runIndependentVerification } from './independent-verification.js';
import { OpenAISupervisorAdapter } from './openai-adapter.js';
import {
  BlockedError,
  type BlockReason,
  CEILINGS,
  MODE_MODEL,
  POLICY_VERSION,
  PRICE_TABLE_VERSION,
  PRICES,
  reservationUsd,
} from './policy.js';
import { interpretResponse } from './interpret.js';
import { PROMPT_VERSION } from './review-prompts.js';
import { type OutputKind, OUTPUT_SCHEMAS, SCHEMA_VERSION } from './review-schema.js';
import { dispatch, ProviderError, type RawSupervisorResponse } from './supervisor-adapter.js';

export type ReviewServiceDeps = {
  store: Store;
  config: AppConfig;
  supervisor: SupervisorConfig;
  loadProject: (projectId: string) => ProjectConfig;
  logger: Logger;
  /** Tests: fake SDK transport for the real OpenAI adapter. */
  openaiFetch?: typeof fetch;
  /** Request timeout for the OpenAI adapter (tests use a short one). */
  openaiTimeoutMs?: number;
  fake?: FakeSupervisorAdapter;
  now?: () => number;
  /** Phase 5: test-only fault injection. */
  failpoints?: Failpoints;
};

export type SubmitInput = {
  confirmExternalTransfer: boolean;
  manifestHash: string;
  idempotencyKey: string;
  actor: 'dashboard' | 'api' | 'cli';
};

type Plan = { mode: 'fake' | 'operational'; model: string; maxInputTokens: number; maxOutputTokens: number };

const FAILED_LIKE: readonly ReviewStatus[] = ['FAILED', 'CANCELLED', 'BLOCKED'];

/**
 * Runs Supervisor requests (review / ask / propose). Never starts, stops or approves anything;
 * its only outputs are stored advice records. Live calls are made only after every gate passed
 * and BudgetGuard reserved the worst-case cost.
 */
export class ReviewService {
  private readonly controllers = new Map<string, AbortController>();
  private readonly done = new Map<string, Promise<void>>();
  private ledger?: BudgetLedger;
  readonly fake: FakeSupervisorAdapter;
  private readonly finishedListeners = new Set<(requestId: string) => void>();

  /** Phase 4: called when a request reaches a terminal state (incl. BLOCKED/CANCELLED). */
  onRequestFinished(listener: (requestId: string) => void): () => void {
    this.finishedListeners.add(listener);
    return () => this.finishedListeners.delete(listener);
  }

  private notifyFinished(id: string): void {
    for (const l of this.finishedListeners) {
      try {
        l(id);
      } catch (err) {
        this.deps.logger.error('review-finished listener failed', { id, error: String(err) });
      }
    }
  }

  /** True while a request is in flight in this daemon. */
  isInFlight(id: string): boolean {
    return this.controllers.has(id);
  }

  constructor(private readonly deps: ReviewServiceDeps) {
    this.fake = deps.fake ?? new FakeSupervisorAdapter();
  }

  private get store() {
    return this.deps.store;
  }
  private get sup() {
    return this.deps.supervisor;
  }
  private get markerPath() {
    return path.join(this.deps.config.dataDir, 'gpt-ledger.json');
  }

  // ---------------------------------------------------------------------------
  // Policy / status
  // ---------------------------------------------------------------------------

  private plan(): Plan {
    if (this.sup.provider === 'openai') {
      const c = CEILINGS.operational;
      return { mode: 'operational', model: MODE_MODEL.operational, maxInputTokens: c.maxInputTokens, maxOutputTokens: c.maxOutputTokens };
    }
    // Fake mirrors operational sizing so evidence trimming behaves the same offline.
    const c = CEILINGS.operational;
    return { mode: 'fake', model: FAKE_MODEL, maxInputTokens: c.maxInputTokens, maxOutputTokens: c.maxOutputTokens };
  } // prettier-ignore

  /** Gates that need no network and no ledger write. Throws BlockedError. */
  private gate(project: ProjectConfig | undefined, confirm: boolean | undefined): void {
    if (this.sup.disabledByEnv) throw new BlockedError('GPT_DISABLED', 'DEVCONTROL_GPT_DISABLED is true');
    const kill = readKillSwitch(this.deps.config.dataDir);
    if (kill.disabled) throw new BlockedError('GPT_DISABLED', `disabled by ${kill.by ?? 'operator'} at ${kill.at ?? '?'}`);
    if (confirm !== undefined && confirm !== true) {
      throw new BlockedError('EXTERNAL_TRANSFER_DENIED', 'the human did not confirm the transfer manifest');
    }
    if (this.sup.provider === 'fake') return;
    if (this.sup.configErrors.length) throw new BlockedError('MODEL_NOT_ALLOWED', this.sup.configErrors.join('; '));
    if (!this.sup.key.present) throw new BlockedError('KEY_MISSING', 'OPENAI_API_KEY is not configured for the daemon');
    if (project && !project.externalReview.enabled) {
      throw new BlockedError('EXTERNAL_TRANSFER_DENIED', `project ${project.id} has externalReview.enabled=false`);
    }
  } // prettier-ignore

  private openLedger(create: boolean): BudgetLedger | undefined {
    if (this.ledger) return this.ledger;
    const l = BudgetLedger.open(this.sup.ledgerPath, {
      create,
      markerPath: this.markerPath,
      now: this.deps.now,
    });
    if (l) this.ledger = l;
    return l;
  }

  status(scope: { projectId?: string; taskId?: string } = {}) {
    let project: ProjectConfig | undefined;
    if (scope.projectId) {
      try {
        project = this.deps.loadProject(scope.projectId);
      } catch {
        project = undefined;
      }
    }
    const plan = this.plan();
    let blockReason: BlockReason | undefined;
    let blockDetail: string | undefined;
    try {
      this.gate(project, undefined);
    } catch (err) {
      if (err instanceof BlockedError) ({ reason: blockReason, detail: blockDetail } = err);
      else throw err;
    }
    let ledger: {
      state: 'NOT_CREATED' | 'OK' | 'UNAVAILABLE';
      detail?: string;
      meters?: ReturnType<BudgetLedger['meters']>;
    };
    try {
      const l = this.openLedger(false);
      ledger = l
        ? { state: 'OK', meters: l.meters(this.sup.operationalLimits, scope) }
        : { state: 'NOT_CREATED' };
    } catch (err) {
      ledger = { state: 'UNAVAILABLE', detail: (err as Error).message };
      if (this.sup.provider === 'openai' && !blockReason) {
        blockReason = 'LEDGER_UNAVAILABLE';
        blockDetail = ledger.detail;
      }
    }
    const disabled = blockReason === 'GPT_DISABLED';
    const kill = readKillSwitch(this.deps.config.dataDir);
    const opModel = MODE_MODEL.operational;
    return {
      mode: disabled ? 'DISABLED' : this.sup.provider === 'fake' ? 'FAKE' : 'OPERATIONAL-SOL',
      provider: this.sup.provider,
      model: plan.model,
      callable: !blockReason,
      blockReason: blockReason ?? null,
      blockDetail: blockDetail ?? null,
      liveBlockReason: this.sup.provider === 'fake' ? 'FAKE_ONLY' : (blockReason ?? null),
      keyConfigured: this.sup.key.present,
      disabledByEnv: this.sup.disabledByEnv,
      killSwitch: kill,
      configErrors: this.sup.configErrors,
      externalReviewEnabled: project ? project.externalReview.enabled : null,
      operational: {
        model: opModel,
        price: PRICES[opModel],
        maxInputTokens: CEILINGS.operational.maxInputTokens,
        maxOutputTokens: CEILINGS.operational.maxOutputTokens,
        maxReservationUsd: reservationUsd(
          opModel,
          CEILINGS.operational.maxInputTokens,
          CEILINGS.operational.maxOutputTokens,
        ),
        perRequestUsd: CEILINGS.operational.perRequestUsd,
        limits: this.sup.operationalLimits,
      },
      test: { model: MODE_MODEL.test, price: PRICES[MODE_MODEL.test] },
      ledger,
      policyVersion: POLICY_VERSION,
      priceVersion: PRICE_TABLE_VERSION,
    };
  }

  // ---------------------------------------------------------------------------
  // Preview (never calls a model)
  // ---------------------------------------------------------------------------

  private resolveRun(runRef: string): { run: Run; task: Task; project: ProjectConfig } {
    const run = this.store.runs.resolve(runRef);
    const task = this.store.tasks.get(run.projectId, run.taskId);
    if (!task) throw new NotFoundError(`Task ${run.projectId}/${run.taskId} not found`);
    return { run, task, project: this.deps.loadProject(run.projectId) };
  }

  private resolveTask(taskRef: string, projectId?: string, runId?: string) {
    const task = this.store.tasks.resolve(taskRef, projectId);
    let run: Run | undefined;
    if (runId) {
      run = this.store.runs.resolve(runId);
      if (run.projectId !== task.projectId || run.taskId !== task.id) {
        throw new NotFoundError(`Run ${runId} does not belong to task ${task.projectId}/${task.id}`);
      }
    }
    return { task, run, project: this.deps.loadProject(task.projectId) };
  }

  private async snapshot(kind: OutputKind, task: Task, project: ProjectConfig, run?: Run, human?: { question?: string; request?: string }) {
    const plan = this.plan();
    const snap = await collectEvidence(this.store, { kind, task, project, run, human, maxInputTokens: plan.maxInputTokens });
    return { snap, plan };
  } // prettier-ignore

  private previewOf(snap: EvidenceSnapshot, plan: Plan, project: ProjectConfig) {
    let wouldBlock: { reason: BlockReason; detail: string } | null = null;
    try {
      this.gate(project, undefined);
      if (snap.inputTokens > plan.maxInputTokens) throw new BlockedError('INPUT_LIMIT', `${snap.inputTokens} > ${plan.maxInputTokens}`);
    } catch (err) {
      if (err instanceof BlockedError) wouldBlock = { reason: err.reason, detail: err.detail };
      else throw err;
    }
    return {
      manifest: snap.manifest,
      manifestHash: snap.evidenceHash,
      provider: this.sup.provider,
      model: plan.model,
      maxOutputTokens: plan.maxOutputTokens,
      inputTokensUpperBound: snap.inputTokens,
      maxReservationUsd: plan.mode === 'fake' ? 0 : reservationUsd(plan.model, snap.inputTokens, plan.maxOutputTokens),
      wouldBlock,
      quotaNote: plan.mode === 'fake' ? 'fake provider: no external call, no cost' : 'consumes 1 GPT request from every applicable quota',
    };
  } // prettier-ignore

  async previewReview(runRef: string) {
    const { run, task, project } = this.resolveRun(runRef);
    const { snap, plan } = await this.snapshot('REVIEW', task, project, run);
    return this.previewOf(snap, plan, project);
  }

  async previewTask(kind: 'ASK' | 'PROPOSE', taskRef: string, projectId: string | undefined, runId: string | undefined, text: string) {
    const { task, run, project } = this.resolveTask(taskRef, projectId, runId);
    const human = kind === 'ASK' ? { question: text } : { request: text };
    const { snap, plan } = await this.snapshot(kind, task, project, run, human);
    return this.previewOf(snap, plan, project);
  } // prettier-ignore

  // ---------------------------------------------------------------------------
  // Submit
  // ---------------------------------------------------------------------------

  async requestReview(runRef: string, input: SubmitInput) {
    const existing = this.store.reviews.getByIdempotencyKey(input.idempotencyKey);
    if (existing) return { request: existing, created: false };
    const { run, task, project } = this.resolveRun(runRef);
    if (!isTerminalRunStatus(run.status))
      throw new ConflictError(`Run ${run.id} is ${run.status}; review after it ends`);
    return this.submit('REVIEW', { task, project, run }, input);
  }

  async ask(taskRef: string, projectId: string | undefined, runId: string | undefined, question: string, input: SubmitInput) {
    const existing = this.store.reviews.getByIdempotencyKey(input.idempotencyKey);
    if (existing) return { request: existing, created: false };
    if (!question.trim()) throw new ValidationError('Question is empty');
    const ctx = this.resolveTask(taskRef, projectId, runId);
    return this.submit('ASK', { ...ctx, human: { question } }, input);
  } // prettier-ignore

  async propose(taskRef: string, projectId: string | undefined, runId: string | undefined, request: string, input: SubmitInput) {
    const existing = this.store.reviews.getByIdempotencyKey(input.idempotencyKey);
    if (existing) return { request: existing, created: false };
    if (!request.trim()) throw new ValidationError('Request is empty');
    const ctx = this.resolveTask(taskRef, projectId, runId);
    return this.submit('PROPOSE', { ...ctx, human: { request } }, input);
  } // prettier-ignore

  private async submit(
    kind: OutputKind,
    ctx: { task: Task; project: ProjectConfig; run?: Run; human?: { question?: string; request?: string } },
    input: SubmitInput,
  ): Promise<{ request: ReviewRequest; created: boolean }> {
    if (!input.idempotencyKey || input.idempotencyKey.length < 8) throw new ValidationError('idempotencyKey is required');
    const { snap, plan } = await this.snapshot(kind, ctx.task, ctx.project, ctx.run, ctx.human);
    if (input.manifestHash !== snap.evidenceHash) {
      throw new ConflictError('The evidence changed since the preview; review the new manifest and confirm again', {
        reason: 'MANIFEST_CHANGED',
        currentManifestHash: snap.evidenceHash,
      });
    }
    if (kind === 'REVIEW' && ctx.run) {
      const dup = this.store.reviews
        .list({ runId: ctx.run.id, kind: 'REVIEW' })
        .find((r) => !FAILED_LIKE.includes(r.status) && r.snapshotId && this.store.reviews.getSnapshot(r.snapshotId)?.evidenceHash === snap.evidenceHash);
      if (dup) throw new ConflictError(`This run already has a review of the same evidence (${dup.id})`, { reason: 'DUPLICATE_REVIEW', reviewId: dup.id });
    }

    const { request, created } = this.store.reviews.createRequest({
      kind,
      projectId: ctx.task.projectId,
      taskId: ctx.task.id,
      runId: ctx.run?.id,
      idempotencyKey: input.idempotencyKey,
      provider: this.sup.provider,
      mode: plan.mode,
      model: plan.model,
      actor: input.actor,
      humanInput: ctx.human?.question ?? ctx.human?.request,
      promptVersion: PROMPT_VERSION,
      schemaVersion: SCHEMA_VERSION,
      policyVersion: POLICY_VERSION,
    });
    if (!created) return { request, created };
    const stored = this.store.reviews.saveSnapshot({
      kind,
      projectId: ctx.task.projectId,
      taskId: ctx.task.id,
      runId: ctx.run?.id,
      evidenceHash: snap.evidenceHash,
      specHash: snap.specHash,
      worktreeTreeHash: snap.worktreeTreeHash,
      payload: snap.payload,
      manifest: snap.manifest,
      inputTokens: snap.inputTokens,
    });
    if (kind === 'ASK' && ctx.human?.question) {
      this.store.reviews.addMessage({ requestId: request.id, projectId: ctx.task.projectId, taskId: ctx.task.id, runId: ctx.run?.id, role: 'human', content: ctx.human.question });
    }
    let req = this.store.reviews.transition(request.id, 'PREPARING', { snapshotId: stored.id });
    try {
      this.gate(ctx.project, input.confirmExternalTransfer);
    } catch (err) {
      if (!(err instanceof BlockedError)) throw err;
      req = this.store.reviews.transition(request.id, 'BLOCKED', { blockReason: err.reason, blockDetail: err.detail });
      this.notifyFinished(request.id);
      return { request: req, created: true };
    }
    const controller = new AbortController();
    this.controllers.set(request.id, controller);
    const p = this.process(request.id, kind, snap, plan, ctx, controller.signal)
      .catch((err: unknown) => this.deps.logger.error('supervisor request crashed', { id: request.id, error: String(err) }))
      .finally(() => {
        this.controllers.delete(request.id);
        this.done.delete(request.id);
        this.notifyFinished(request.id);
      });
    this.done.set(request.id, p);
    return { request: req, created: true };
  } // prettier-ignore

  private safeTransition(id: string, to: ReviewStatus, patch: Parameters<Store['reviews']['transition']>[2] = {}, ev: Record<string, unknown> = {}) {
    try {
      return this.store.reviews.transition(id, to, patch, ev);
    } catch (err) {
      if (err instanceof InvalidTransitionError) return this.store.reviews.requireRequest(id); // e.g. cancelled meanwhile
      throw err;
    }
  } // prettier-ignore

  private async process(
    id: string,
    kind: OutputKind,
    snap: EvidenceSnapshot,
    plan: Plan,
    ctx: { task: Task; project: ProjectConfig; run?: Run },
    signal: AbortSignal,
  ): Promise<void> {
    let reservation: Reservation | undefined;
    let ledger: BudgetLedger | undefined;
    if (plan.mode === 'operational') {
      try {
        ledger = this.openLedger(true) as BudgetLedger;
        reservation = ledger.reserve(
          {
            mode: 'operational',
            model: plan.model,
            requestKind: kind,
            projectId: ctx.task.projectId,
            taskId: ctx.task.id,
            runId: ctx.run?.id,
            inputTokens: snap.inputTokens,
            maxOutputTokens: plan.maxOutputTokens,
          },
          this.sup.operationalLimits,
        );
      } catch (err) {
        if (!(err instanceof BlockedError)) throw err;
        this.safeTransition(id, 'BLOCKED', { blockReason: err.reason, blockDetail: err.detail });
        return;
      }
    }
    if (signal.aborted) {
      if (reservation && ledger) ledger.release(reservation.id);
      this.safeTransition(id, 'CANCELLED', {}, { before: 'send' });
      return;
    }
    this.safeTransition(id, 'RUNNING', { reservationId: reservation?.id });
    await hit(this.deps.failpoints, 'review.after-reservation', { requestId: id, reservationId: reservation?.id });

    const adapter =
      plan.mode === 'fake'
        ? this.fake
        : new OpenAISupervisorAdapter({
            key: this.sup.key,
            ledger: ledger as BudgetLedger,
            fetch: this.deps.openaiFetch,
            timeoutMs: this.deps.openaiTimeoutMs,
          });
    let raw: RawSupervisorResponse;
    try {
      raw = await dispatch(adapter, {
        kind,
        mode: plan.mode,
        model: plan.model,
        system: snap.request.system,
        user: snap.request.user,
        schemaName: OUTPUT_SCHEMAS[kind].name,
        schema: snap.request.schema,
        maxOutputTokens: plan.maxOutputTokens,
        reservationId: reservation?.id,
        signal,
      });
    } catch (err) {
      const sent = err instanceof ProviderError ? err.sent : (err as { sent?: boolean }).sent ?? plan.mode !== 'fake';
      if (reservation && ledger) {
        // Unknown usage after (possibly) sending: keep the whole reservation. No retry, ever.
        if (sent) ledger.consume(reservation.id, err instanceof ProviderError ? err.providerRequestId : undefined);
        else ledger.release(reservation.id);
      }
      if ((err as Error).name === 'AbortError' || signal.aborted) {
        this.safeTransition(id, 'CANCELLED', {}, { sent });
      } else if (err instanceof BlockedError) {
        this.safeTransition(id, 'FAILED', { errorCode: err.reason, errorMessage: err.detail });
      } else {
        const code = err instanceof ProviderError ? err.code : 'PROVIDER_ERROR';
        this.safeTransition(id, 'FAILED', { errorCode: code, errorMessage: (err as Error).message });
      }
      return;
    }

    let settled: Reservation | undefined;
    if (reservation && ledger) {
      settled = raw.usage
        ? ledger.settle(reservation.id, { ...raw.usage, requestId: raw.providerRequestId })
        : ledger.consume(reservation.id, raw.providerRequestId);
    }
    const interpreted = interpretResponse(kind, raw, snap, plan.model);
    const cur = this.store.reviews.requireRequest(id);
    if (cur.status !== 'RUNNING') return; // cancelled while the response was in flight; result discarded
    this.store.reviews.saveResult({
      requestId: id,
      verdict: interpreted.verdict,
      output: interpreted.output,
      validation: interpreted.validation,
      usage: raw.usage,
      providerRequestId: raw.providerRequestId,
      responseStatus: raw.status,
      reservedUsd: settled?.reservedUsd,
      estimatedUsedUsd: settled?.estimatedUsedUsd,
    });
    if (kind === 'ASK' && interpreted.answerText) {
      this.store.reviews.addMessage({ requestId: id, projectId: ctx.task.projectId, taskId: ctx.task.id, runId: ctx.run?.id, role: 'supervisor', content: interpreted.answerText });
    }
    if (kind === 'PROPOSE' && interpreted.ok) {
      this.store.reviews.addDraft({ requestId: id, projectId: ctx.task.projectId, taskId: ctx.task.id, baseSpecHash: ctx.task.specHash, draft: interpreted.output });
    }
    this.safeTransition(id, 'COMPLETED', {}, { verdict: interpreted.verdict });
    await this.refreshStaleness(id);
  } // prettier-ignore

  // ---------------------------------------------------------------------------
  // Queries, staleness, cancel, disable, recovery
  // ---------------------------------------------------------------------------

  /** COMPLETED -> STALE when the worktree (or, for drafts/questions, the spec) changed since the snapshot. */
  async refreshStaleness(id: string): Promise<ReviewRequest> {
    const req = this.store.reviews.requireRequest(id);
    if (req.status !== 'COMPLETED' || !req.snapshotId) return req;
    const snap = this.store.reviews.getSnapshot(req.snapshotId);
    if (!snap) return req;
    const reasons: string[] = [];
    if (req.runId && snap.worktreeTreeHash) {
      const run = this.store.runs.get(req.runId);
      if (run?.workspacePath) {
        const now = await worktreeTreeHash(run.workspacePath).catch(() => undefined);
        if (now && now !== snap.worktreeTreeHash) reasons.push('worktree changed after the snapshot');
      }
    }
    if (req.kind !== 'REVIEW') {
      const task = this.store.tasks.get(req.projectId, req.taskId);
      const base =
        req.kind === 'PROPOSE'
          ? this.store.reviews.drafts(req.projectId, req.taskId).find((d) => d.requestId === id)?.baseSpecHash
          : req.runId
            ? undefined
            : snap.specHash;
      if (task && base && task.specHash !== base) reasons.push('task spec changed after the snapshot');
    }
    if (!reasons.length) return req;
    return this.safeTransition(id, 'STALE', {}, { reasons: [...new Set(reasons)] });
  }

  async get(id: string) {
    const request = await this.refreshStaleness(id);
    const snapshot = request.snapshotId ? this.store.reviews.getSnapshot(request.snapshotId) : undefined;
    return {
      request,
      result: this.store.reviews.getResult(id) ?? null,
      manifest: snapshot?.manifest ?? null,
      evidenceHash: snapshot?.evidenceHash ?? null,
      events: this.store.reviews.events(id),
    };
  }

  evidence(id: string) {
    const request = this.store.reviews.requireRequest(id);
    const snapshot = request.snapshotId ? this.store.reviews.getSnapshot(request.snapshotId) : undefined;
    if (!snapshot) throw new NotFoundError(`Review ${id} has no evidence snapshot`);
    return {
      requestId: id,
      evidenceHash: snapshot.evidenceHash,
      manifest: snapshot.manifest,
      payload: snapshot.payload,
    };
  }

  async listForRun(runRef: string) {
    const run = this.store.runs.resolve(runRef);
    const list = this.store.reviews.list({ runId: run.id });
    for (const r of list.slice(0, 10)) if (r.status === 'COMPLETED') await this.refreshStaleness(r.id);
    return this.store.reviews.list({ runId: run.id }).map((r) => ({ ...r, result: this.store.reviews.getResult(r.id) ?? null }));
  } // prettier-ignore

  taskThread(taskRef: string, projectId?: string) {
    const task = this.store.tasks.resolve(taskRef, projectId);
    return {
      taskId: task.id,
      projectId: task.projectId,
      specHash: task.specHash,
      messages: this.store.reviews.messages(task.projectId, task.id),
      drafts: this.store.reviews.drafts(task.projectId, task.id).map((d) => ({ ...d, stale: d.baseSpecHash !== task.specHash })),
      requests: this.store.reviews.list({ projectId: task.projectId, taskId: task.id }).filter((r) => r.kind !== 'REVIEW'),
    };
  } // prettier-ignore

  /** Cancels only the Supervisor request; Claude runs are untouched. */
  cancel(id: string): ReviewRequest {
    const req = this.store.reviews.requireRequest(id);
    if (!ACTIVE_REVIEW_STATUSES.includes(req.status)) return req;
    const c = this.controllers.get(id);
    if (c) {
      c.abort();
      if (req.status === 'RUNNING') return this.store.reviews.requireRequest(id); // process() records CANCELLED
    }
    const out = this.safeTransition(id, 'CANCELLED', {}, { by: 'operator' });
    this.notifyFinished(id);
    return out;
  }

  /** Kill switch: blocks every new request immediately and aborts the in-flight ones. */
  disable(by: string, reason?: string) {
    const state = engageKillSwitch(this.deps.config.dataDir, by, reason);
    for (const c of this.controllers.values()) c.abort();
    return { killSwitch: state, aborted: this.controllers.size };
  }

  async waitFor(id: string): Promise<ReviewRequest> {
    await this.done.get(id);
    return this.store.reviews.requireRequest(id);
  }

  /** Daemon start: requests left in flight by a crash fail; stale reservations are kept as spent. */
  recover(): number {
    let n = 0;
    const orphaned: string[] = [];
    for (const r of this.store.reviews.list({ active: true })) {
      if (r.reservationId) orphaned.push(r.reservationId);
      this.safeTransition(r.id, 'FAILED', {
        errorCode: 'INTERRUPTED',
        errorMessage: 'daemon restarted during the request',
      });
      n++;
    }
    try {
      const ledger = this.openLedger(false);
      // The request may have reached the provider: charge it in full now (never re-sent).
      for (const id of orphaned) {
        if (ledger?.consumeOrphaned(id)) {
          this.store.operations.recordIncident({
            kind: 'GPT_RESERVATION_CONSUMED',
            severity: 'INFO',
            subject: id,
            detail: { reason: 'daemon restarted after the reservation; counted as fully used, no retry' },
            dedupeKey: `reservation:${id}`,
          });
        }
      }
      ledger?.recoverStale();
    } catch {
      /* ledger problems surface in status() and block live calls */
    }
    return n;
  }

  /** Deterministic checks (human-triggered). */
  async runChecks(runRef: string, actor: string) {
    const { run, task, project } = this.resolveRun(runRef);
    if (!isTerminalRunStatus(run.status))
      throw new ConflictError(`Run ${run.id} is ${run.status}; verify after it ends`);
    const { results, treeHash } = await runDeterministicChecks(this.store, run, task, project);
    return this.store.reviews.saveChecks(run.id, results, actor, treeHash);
  }

  /**
   * DC-V2-05: opt-in independent verification, pinned to an immutable checkpoint of the run and
   * executed outside the Claude CLI process. Distinct from `runChecks` above (which stays exactly
   * as it was): this never runs automatically and always needs an explicit confirmation.
   */
  async runIndependentVerification(runRef: string, opts: { actor: string; confirmed: boolean }) {
    const { run, task, project } = this.resolveRun(runRef);
    return runIndependentVerification(this.store, {
      run,
      task,
      project,
      actor: opts.actor,
      confirmed: opts.confirmed,
      dataDir: this.deps.config.dataDir,
    });
  }

  /** Previously recorded independent verification reports for a run (newest first). */
  listIndependentVerifications(runRef: string) {
    const { run } = this.resolveRun(runRef);
    return this.store.verifications.listForRun(run.id);
  }

  close(): void {
    for (const c of this.controllers.values()) c.abort();
    this.ledger?.close();
  }
}
