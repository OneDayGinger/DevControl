import { hashPlan, PLAN_SCHEMA_NAME, plannerPolicyHash, readPlannerContext, validateProjectPlan, validatePlanTree } from './project-planner.js';
import type { ProjectPlan } from '../api/project-plan.js';
import type { Failpoints } from '../reliability/failpoints.js';
import path from 'node:path';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import { ACTIVE_CHAT_STATUSES, type ChatRequest } from '../storage/chat-repository.js';
import type { Store } from '../storage/store.js';
import { ConflictError, InvalidTransitionError, ValidationError } from '../util/errors.js';
import { redactString } from '../util/redact.js';
import type { Logger } from '../util/logger.js';
import { BudgetLedger, type Reservation } from './budget-guard.js';
import type { SupervisorConfig } from './config.js';
import type { EvidenceSnapshot } from './evidence-collector.js';
import { collectProjectChatContext, type ChatSnapshot } from './project-chat-context.js';
import { FAKE_MODEL, FakeSupervisorAdapter } from './fake-adapter.js';
import { readKillSwitch } from './gpt-kill-switch.js';
import { interpretResponse } from './interpret.js';
import { OpenAISupervisorAdapter } from './openai-adapter.js';
import { BlockedError, type BlockReason, CEILINGS, MODE_MODEL, reservationUsd } from './policy.js';
import { OUTPUT_SCHEMAS } from './review-schema.js';
import { dispatch, ProviderError, type RawSupervisorResponse } from './supervisor-adapter.js';

export type ProjectChatDeps = {
  store: Store;
  config: AppConfig;
  supervisor: SupervisorConfig;
  loadProject: (projectId: string) => ProjectConfig;
  logger: Logger;
  openaiFetch?: typeof fetch;
  openaiTimeoutMs?: number;
  /** Reuse the SAME fake adapter instance as ReviewService (consistent test hooks, one `calls` counter). */
  fake?: FakeSupervisorAdapter;
  now?: () => number;
  failpoints?: Failpoints;
};

export type ChatIntent = { intent?: 'CHAT' | 'PLAN'; contextFiles?: string[] };

export type ChatSubmitInput = ChatIntent & {
  confirmExternalTransfer: boolean;
  manifestHash: string;
  idempotencyKey: string;
  actor: 'dashboard' | 'api' | 'cli';
};

type Plan = { mode: 'fake' | 'operational'; model: string; maxInputTokens: number; maxOutputTokens: number };

/**
 * Project-scoped GPT chat (DC-V2-06). Deliberately separate from ReviewService / Task
 * ASK-PROPOSE: it never requires a Task, persists to its own append-only tables, and shares
 * only the read-only Supervisor plumbing (adapters, ledger, kill switch, policy ceilings).
 * Never starts, stops or approves anything; its only output is an advisory stored message.
 */
export class ProjectChatService {
  private readonly done = new Map<string, Promise<void>>();
  private ledger?: BudgetLedger;
  // A rejected credential must not burn more chat reservations in this daemon.
  private authRejected = false;
  readonly fake: FakeSupervisorAdapter;

  constructor(private readonly deps: ProjectChatDeps) {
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

  private plan(): Plan {
    const c = CEILINGS.operational;
    if (this.sup.provider === 'openai') {
      return { mode: 'operational', model: MODE_MODEL.operational, maxInputTokens: c.maxInputTokens, maxOutputTokens: c.maxOutputTokens };
    }
    return { mode: 'fake', model: FAKE_MODEL, maxInputTokens: c.maxInputTokens, maxOutputTokens: c.maxOutputTokens };
  }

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
    if (this.authRejected) throw new BlockedError('AUTH_REJECTED', 'OpenAI returned HTTP 401; verify the key and restart the daemon before sending another project chat request');
    if (project && !project.externalReview.enabled) {
      throw new BlockedError('EXTERNAL_TRANSFER_DENIED', `project ${project.id} has externalReview.enabled=false`);
    }
  }

  private openLedger(create: boolean): BudgetLedger | undefined {
    if (this.ledger) return this.ledger;
    const l = BudgetLedger.open(this.sup.ledgerPath, { create, markerPath: this.markerPath, now: this.deps.now });
    if (l) this.ledger = l;
    return l;
  }

  // ---------------------------------------------------------------------------
  // Preview (never calls a model)
  // ---------------------------------------------------------------------------

  async preview(projectId: string, text: string, options: ChatIntent = {}) {
    const project = this.deps.loadProject(projectId);
    const plan = this.plan();
    const snap = this.snapshot(project, text, plan, options);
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
      ...(snap.payload.planner ? { plannerPayload: snap.request.user } : {}),
      quotaNote:
        plan.mode === 'fake'
          ? 'fake provider: no external call, no cost'
          : 'consumes 1 operational GPT request; rolling, project cost, lifetime and global limits apply (no per-task quota for project chat)',
    };
  }

  // ---------------------------------------------------------------------------
  // Send
  // ---------------------------------------------------------------------------

  async send(projectId: string, text: string, input: ChatSubmitInput): Promise<{ request: ChatRequest; created: boolean }> {
    if (!input.idempotencyKey || input.idempotencyKey.length < 8) throw new ValidationError('idempotencyKey is required');
    if (!text.trim() || text.length > 1000) throw new ValidationError('Message must be 1–1000 characters');
    const original = this.store.chat.getByIdempotencyKey(input.idempotencyKey);
    if (original) {
      this.assertSameChatIntent(original, projectId, text, input);
      return { request: original, created: false };
    }

    const project = this.deps.loadProject(projectId);
    const plan = this.plan();
    const snap = this.snapshot(project, text, plan, input);
    if (input.manifestHash !== snap.evidenceHash) {
      throw new ConflictError('The project context changed since the preview; review the new manifest and confirm again', {
        reason: 'MANIFEST_CHANGED',
        currentManifestHash: snap.evidenceHash,
      });
    }

    const { request, created } = this.store.chat.createRequest({
      projectId,
      intent: input.intent ?? 'CHAT',
      idempotencyKey: input.idempotencyKey,
      manifestHash: snap.evidenceHash,
      provider: this.sup.provider,
      mode: plan.mode,
      model: plan.model,
      actor: input.actor,
      humanInput: text,
    });
    if (!created) {
      this.assertSameChatIntent(request, projectId, text, input);
      return { request, created };
    }
    this.store.chat.addMessage({ projectId, requestId: request.id, role: 'human', content: text });

    let req = this.store.chat.transition(request.id, 'PREPARING');
    try {
      this.gate(project, input.confirmExternalTransfer);
      if (snap.inputTokens > plan.maxInputTokens) {
        throw new BlockedError('INPUT_LIMIT', `${snap.inputTokens} > ${plan.maxInputTokens}`);
      }
    } catch (err) {
      if (!(err instanceof BlockedError)) throw err;
      req = this.store.chat.transition(request.id, 'BLOCKED', { blockReason: err.reason, blockDetail: err.detail });
      return { request: req, created: true };
    }
    const p = this.process(request.id, snap, plan, project).catch((err: unknown) => {
      this.deps.logger.error('project chat request crashed', { id: request.id, error: String(err) });
      // A failed DB/model/ledger operation must never look like a permanently pending answer.
      // Any in-flight reservation stays conservatively charged until ledger recovery.
      try {
        const current = this.store.chat.requireRequest(request.id);
        if (ACTIVE_CHAT_STATUSES.includes(current.status)) {
          this.safeTransition(request.id, 'FAILED', {
            errorCode: 'INTERNAL_ERROR',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        }
      } catch (transitionErr) {
        this.deps.logger.error('project chat failure recording failed', { id: request.id, error: String(transitionErr) });
      }
    });
    this.done.set(
      request.id,
      p.finally(() => this.done.delete(request.id)),
    );
    return { request: req, created: true };
  }

  private assertSameChatIntent(request: ChatRequest, projectId: string, text: string, input: ChatSubmitInput): void {
    if (request.projectId !== projectId || request.humanInput !== redactString(text) || request.intent !== (input.intent ?? 'CHAT') || (input.intent === 'PLAN' && request.manifestHash !== input.manifestHash)) {
      throw new ConflictError('Idempotency key belongs to a different project chat message');
    }
  }

  private snapshot(project: ProjectConfig, text: string, plan: Plan, options: ChatIntent) {
    if (options.intent !== 'PLAN' && options.contextFiles?.length) throw new ValidationError('Source selection requires PLAN intent');
    if ((options.contextFiles?.length ?? 0) > 3) throw new ValidationError('At most 3 source files');
    const snap = collectProjectChatContext(this.store, { project, text, maxInputTokens: plan.maxInputTokens,
      ...(options.intent === 'PLAN' ? { planner: readPlannerContext(project, options.contextFiles ?? []) } : {}) });
    if (snap.payload.planner) {
      // The consent binds the provider/model and output ceiling too, not only the input bytes.
      snap.evidenceHash = hashPlan({ evidence: snap.evidenceHash, provider: this.sup.provider, plan });
      snap.manifest.evidenceHash = snap.evidenceHash;
    }
    return snap;
  }

  private safeTransition(id: string, to: Parameters<Store['chat']['transition']>[1], patch: Parameters<Store['chat']['transition']>[2] = {}) {
    try {
      return this.store.chat.transition(id, to, patch);
    } catch (err) {
      if (err instanceof InvalidTransitionError) return this.store.chat.requireRequest(id);
      throw err;
    }
  }

  private async process(id: string, snap: ChatSnapshot, plan: Plan, project: ProjectConfig): Promise<void> {
    let reservation: Reservation | undefined;
    let ledger: BudgetLedger | undefined;
    if (plan.mode === 'operational') {
      try {
        ledger = this.openLedger(true) as BudgetLedger;
        reservation = ledger.reserve(
          {
            mode: 'operational',
            model: plan.model,
            requestKind: 'ASK',
            projectId: project.id,
            // Project chat is not a Task. Historical rows retain their original scope.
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
    this.safeTransition(id, 'RUNNING', { reservationId: reservation?.id });

    const adapter =
      plan.mode === 'fake'
        ? this.fake
        : new OpenAISupervisorAdapter({ key: this.sup.key, ledger: ledger as BudgetLedger, fetch: this.deps.openaiFetch, timeoutMs: this.deps.openaiTimeoutMs });
    let raw: RawSupervisorResponse;
    try {
      raw = await dispatch(adapter, {
        kind: 'ASK',
        mode: plan.mode,
        model: plan.model,
        system: snap.request.system,
        user: snap.request.user,
        schemaName: snap.payload.planner ? PLAN_SCHEMA_NAME : OUTPUT_SCHEMAS.ASK.name,
        schema: snap.request.schema,
        maxOutputTokens: plan.maxOutputTokens,
        reservationId: reservation?.id,
      });
    } catch (err) {
      if (plan.mode === 'operational' && err instanceof ProviderError && err.httpStatus === 401) this.authRejected = true;
      const sent = err instanceof ProviderError ? err.sent : (err as { sent?: boolean }).sent ?? plan.mode !== 'fake';
      if (reservation && ledger) {
        if (sent) ledger.consume(reservation.id, err instanceof ProviderError ? err.providerRequestId : undefined);
        else ledger.release(reservation.id);
      }
      if (err instanceof BlockedError) {
        this.safeTransition(id, 'FAILED', { errorCode: err.reason, errorMessage: err.detail });
      } else {
        const code = err instanceof ProviderError ? err.code : 'PROVIDER_ERROR';
        this.safeTransition(id, 'FAILED', { errorCode: code, errorMessage: (err as Error).message });
      }
      return;
    }

    let settled: Reservation | undefined;
    if (reservation && ledger) {
      settled = raw.usage ? ledger.settle(reservation.id, { ...raw.usage, requestId: raw.providerRequestId }) : ledger.consume(reservation.id, raw.providerRequestId);
    }
    if (snap.payload.planner) {
      if (this.store.chat.requireRequest(id).status !== 'RUNNING') return;
      try {
        if (raw.status !== 'completed') throw new ValidationError('Incomplete or refused planner response; not retried');
        const ctx = snap.payload.planner;
        const { output, layers } = validateProjectPlan(JSON.parse(raw.outputText ?? ''), project, ctx.inventory);
        if (output.tasks.length) validatePlanTree(project, ctx.baseCommit, output);
        this.store.transaction(() => {
          if (output.tasks.length) {
            const fields = { id, projectId: project.id, baseCommit: ctx.baseCommit, policyHash: ctx.policyHash,
              provider: this.sup.provider, output, layers };
            const record: ProjectPlan = { ...fields, hash: hashPlan(fields), createdAt: new Date(this.deps.now?.() ?? Date.now()).toISOString(), status: 'DRAFT', approvedAt: null, approvedBy: null };
            this.store.projectPlans.create(record);
          }
          this.store.chat.addMessage({ projectId: project.id, requestId: id, role: 'assistant', content: output.summary });
          this.store.chat.transition(id, 'COMPLETED', { providerRequestId: raw.providerRequestId, reservedUsd: settled?.reservedUsd, estimatedUsedUsd: settled?.estimatedUsedUsd });
        });
      } catch (err) {
        this.safeTransition(id, 'FAILED', { errorCode: 'PLAN_OUTPUT_INVALID', errorMessage: err instanceof ValidationError ? err.message : 'Planner result could not be saved or parsed', providerRequestId: raw.providerRequestId, reservedUsd: settled?.reservedUsd, estimatedUsedUsd: settled?.estimatedUsedUsd });
      }
      return;
    }
    const interpreted = interpretResponse(
      'ASK',
      raw,
      snap as unknown as Pick<EvidenceSnapshot, 'payload' | 'refIndex' | 'evidenceIncomplete'>,
      plan.model,
    );
    const cur = this.store.chat.requireRequest(id);
    if (cur.status !== 'RUNNING') return; // cancelled/interrupted meanwhile; never store a stale answer
    if (!interpreted.ok || !interpreted.answerText) {
      this.safeTransition(id, 'FAILED', {
        errorCode: 'MODEL_OUTPUT_INVALID',
        errorMessage: String((interpreted.validation as { failure?: string }).failure ?? 'model output invalid'),
        providerRequestId: raw.providerRequestId,
        reservedUsd: settled?.reservedUsd,
        estimatedUsedUsd: settled?.estimatedUsedUsd,
      });
      return;
    }
    this.store.chat.addMessage({ projectId: project.id, requestId: id, role: 'assistant', content: interpreted.answerText });
    this.safeTransition(id, 'COMPLETED', {
      providerRequestId: raw.providerRequestId,
      reservedUsd: settled?.reservedUsd,
      estimatedUsedUsd: settled?.estimatedUsedUsd,
    });
  } // prettier-ignore

  // ---------------------------------------------------------------------------
  // Queries / recovery
  // ---------------------------------------------------------------------------

  thread(projectId: string, limit = 200) {
    return {
      projectId,
      messages: this.store.chat.messages(projectId, limit),
      requests: this.store.chat.list(projectId, 50),
      plans: this.store.projectPlans.list(projectId),
    };
  }

  approvePlan(projectId: string, id: string, hash: string, confirm: boolean, actor: string) {
    if (!confirm) throw new ValidationError('Explicit plan approval required');
    const project = this.deps.loadProject(projectId);
    const p = this.store.projectPlans.get(projectId, id);
    if (p.hash !== hash) throw new ConflictError('Plan hash changed; review again');
    if (this.store.chat.requireRequest(id).status !== 'COMPLETED') throw new ConflictError('Planning request did not complete');
    if (p.status === 'APPROVED') return p;
    const current = readPlannerContext(project, []);
    if (p.baseCommit !== current.baseCommit || p.policyHash !== plannerPolicyHash(project)) throw new ConflictError('Git base or project policy changed; create a fresh plan');
    validatePlanTree(project, p.baseCommit, p.output);
    return this.store.projectPlans.approve(projectId, id, hash, actor);
  }

  async waitFor(id: string): Promise<ChatRequest> {
    await this.done.get(id);
    return this.store.chat.requireRequest(id);
  }

  /** Daemon start: requests left in flight by a crash fail; stale reservations are kept as spent. */
  recover(): number {
    let n = 0;
    const orphaned: string[] = [];
    for (const r of this.activeAcrossAllProjects()) {
      if (r.reservationId) orphaned.push(r.reservationId);
      this.safeTransition(r.id, 'FAILED', { errorCode: 'INTERRUPTED', errorMessage: 'daemon restarted during the request' });
      n++;
    }
    try {
      const ledger = this.openLedger(false);
      for (const id of orphaned) ledger?.consumeOrphaned(id);
      ledger?.recoverStale();
    } catch {
      /* ledger problems surface via the Supervisor status endpoint and block live calls */
    }
    return n;
  }

  private activeAcrossAllProjects(): ChatRequest[] {
    const rows = this.store.db
      .prepare(`SELECT id FROM project_chat_requests WHERE status IN (${ACTIVE_CHAT_STATUSES.map((s) => `'${s}'`).join(',')})`)
      .all() as { id: string }[];
    return rows.map((r) => this.store.chat.requireRequest(r.id));
  }

  close(): void {
    this.ledger?.close();
  }
}
