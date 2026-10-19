import crypto from 'node:crypto';
import { createStateMachine } from '../domain/state-machine.js';
import type { CheckResult } from '../supervisor/deterministic-checks.js';
import { ConflictError, NotFoundError } from '../util/errors.js';
import { redactString, redactValue } from '../util/redact.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { immediate, isUniqueViolation, type DB } from './database.js';

export const REVIEW_STATUSES = [
  'QUEUED',
  'PREPARING',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'STALE',
  'BLOCKED',
] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export type RequestKindDb = 'REVIEW' | 'ASK' | 'PROPOSE';

export const reviewStateMachine = createStateMachine<ReviewStatus>('Review', {
  QUEUED: ['PREPARING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  PREPARING: ['RUNNING', 'BLOCKED', 'FAILED', 'CANCELLED', 'COMPLETED'],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: ['STALE'],
  FAILED: [],
  CANCELLED: [],
  STALE: [],
  BLOCKED: [],
});
export const ACTIVE_REVIEW_STATUSES: readonly ReviewStatus[] = ['QUEUED', 'PREPARING', 'RUNNING'];

export type ReviewRequest = {
  id: string;
  kind: RequestKindDb;
  projectId: string;
  taskId: string;
  runId?: string;
  snapshotId?: string;
  idempotencyKey: string;
  provider: string;
  mode?: string;
  model?: string;
  status: ReviewStatus;
  blockReason?: string;
  blockDetail?: string;
  reservationId?: string;
  actor: string;
  humanInput?: string;
  promptVersion: string;
  schemaVersion: string;
  policyVersion: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
};

export type ReviewSnapshot = {
  id: string;
  kind: RequestKindDb;
  projectId: string;
  taskId: string;
  runId?: string;
  evidenceHash: string;
  specHash: string;
  worktreeTreeHash?: string;
  payload: unknown;
  manifest: unknown;
  inputTokens: number;
  createdAt: string;
};

export type ReviewResult = {
  requestId: string;
  verdict?: string;
  output: unknown;
  validation: unknown;
  usage?: unknown;
  providerRequestId?: string;
  responseStatus?: string;
  reservedUsd?: number;
  estimatedUsedUsd?: number;
  createdAt: string;
};

export type StoredCheck = CheckResult & {
  id: number;
  batchId: string;
  createdAt: string;
  actor: string;
  treeHash?: string;
};

const n = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

type ReqRow = Record<string, string | null>;
const toRequest = (r: ReqRow): ReviewRequest => ({
  id: r.id as string,
  kind: r.kind as RequestKindDb,
  projectId: r.project_id as string,
  taskId: r.task_id as string,
  runId: n(r.run_id),
  snapshotId: n(r.snapshot_id),
  idempotencyKey: r.idempotency_key as string,
  provider: r.provider as string,
  mode: n(r.mode),
  model: n(r.model),
  status: r.status as ReviewStatus,
  blockReason: n(r.block_reason),
  blockDetail: n(r.block_detail),
  reservationId: n(r.reservation_id),
  actor: r.actor as string,
  humanInput: n(r.human_input),
  promptVersion: r.prompt_version as string,
  schemaVersion: r.schema_version as string,
  policyVersion: r.policy_version as string,
  errorCode: n(r.error_code),
  errorMessage: n(r.error_message),
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
});

const PATCH_COLUMNS = {
  snapshotId: 'snapshot_id',
  mode: 'mode',
  model: 'model',
  blockReason: 'block_reason',
  blockDetail: 'block_detail',
  reservationId: 'reservation_id',
  errorCode: 'error_code',
  errorMessage: 'error_message',
} as const;
export type ReviewPatch = Partial<Pick<ReviewRequest, keyof typeof PATCH_COLUMNS>>;

export class ReviewRepository {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  // ---------------------------------------------------------------- checks
  saveChecks(runId: string, results: CheckResult[], actor: string, treeHash?: string): StoredCheck[] {
    const batchId = crypto.randomUUID();
    const now = isoNow(this.clock);
    const insert = this.db.prepare(
      `INSERT INTO check_results (batch_id, run_id, name, kind, status, detail, exit_code, duration_ms, output_tail,
         command_json, tree_hash, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    immediate(this.db, () => {
      for (const r of results) {
        insert.run(
          batchId,
          runId,
          r.name,
          r.kind,
          r.status,
          redactString(r.detail),
          r.exitCode ?? null,
          r.durationMs ?? null,
          r.outputTail ? redactString(r.outputTail) : null,
          r.command ? JSON.stringify(r.command) : null,
          treeHash ?? null,
          actor,
          now,
        );
      }
    });
    return this.latestChecks(runId);
  }

  latestChecks(runId: string): StoredCheck[] {
    const last = this.db
      .prepare('SELECT batch_id FROM check_results WHERE run_id = ? ORDER BY id DESC LIMIT 1')
      .get(runId) as { batch_id: string } | undefined;
    if (!last) return [];
    const rows = this.db
      .prepare('SELECT * FROM check_results WHERE batch_id = ? ORDER BY id')
      .all(last.batch_id) as Record<string, string | number | null>[];
    return rows.map((r) => ({
      id: r.id as number,
      batchId: r.batch_id as string,
      name: r.name as string,
      kind: r.kind as CheckResult['kind'],
      status: r.status as CheckResult['status'],
      detail: r.detail as string,
      ...(r.exit_code !== null ? { exitCode: r.exit_code as number } : {}),
      ...(r.duration_ms !== null ? { durationMs: r.duration_ms as number } : {}),
      ...(r.output_tail !== null ? { outputTail: r.output_tail as string } : {}),
      ...(r.command_json !== null ? { command: JSON.parse(r.command_json as string) as string[] } : {}),
      ...(r.tree_hash !== null ? { treeHash: r.tree_hash as string } : {}),
      actor: r.actor as string,
      createdAt: r.created_at as string,
    }));
  }

  // ---------------------------------------------------------------- snapshots
  saveSnapshot(s: Omit<ReviewSnapshot, 'id' | 'createdAt'>): ReviewSnapshot {
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO review_snapshots (id, kind, project_id, task_id, run_id, evidence_hash, spec_hash,
           worktree_tree_hash, payload_json, manifest_json, input_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        s.kind,
        s.projectId,
        s.taskId,
        s.runId ?? null,
        s.evidenceHash,
        s.specHash,
        s.worktreeTreeHash ?? null,
        JSON.stringify(redactValue(s.payload)),
        JSON.stringify(redactValue(s.manifest)),
        s.inputTokens,
        isoNow(this.clock),
      );
    return this.getSnapshot(id) as ReviewSnapshot;
  }

  getSnapshot(id: string): ReviewSnapshot | undefined {
    const r = this.db.prepare('SELECT * FROM review_snapshots WHERE id = ?').get(id) as
      Record<string, string | number | null> | undefined;
    if (!r) return undefined;
    return {
      id: r.id as string,
      kind: r.kind as RequestKindDb,
      projectId: r.project_id as string,
      taskId: r.task_id as string,
      runId: n(r.run_id as string | null),
      evidenceHash: r.evidence_hash as string,
      specHash: r.spec_hash as string,
      worktreeTreeHash: n(r.worktree_tree_hash as string | null),
      payload: JSON.parse(r.payload_json as string) as unknown,
      manifest: JSON.parse(r.manifest_json as string) as unknown,
      inputTokens: r.input_tokens as number,
      createdAt: r.created_at as string,
    };
  }

  // ---------------------------------------------------------------- requests
  /** Idempotent: the same key always returns the original request (created=false). */
  createRequest(r: Omit<ReviewRequest, 'id' | 'status' | 'createdAt' | 'updatedAt'>): {
    request: ReviewRequest;
    created: boolean;
  } {
    const existing = this.getByIdempotencyKey(r.idempotencyKey);
    if (existing) return { request: this.assertSameIntent(existing, r), created: false };
    const id = crypto.randomUUID();
    const now = isoNow(this.clock);
    try {
      immediate(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO review_requests (id, kind, project_id, task_id, run_id, idempotency_key, provider, mode, model,
               status, actor, human_input, prompt_version, schema_version, policy_version, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            r.kind,
            r.projectId,
            r.taskId,
            r.runId ?? null,
            r.idempotencyKey,
            r.provider,
            r.mode ?? null,
            r.model ?? null,
            r.actor,
            r.humanInput ? redactString(r.humanInput) : null,
            r.promptVersion,
            r.schemaVersion,
            r.policyVersion,
            now,
            now,
          );
        this.appendEvent(id, 'CREATED', { kind: r.kind, provider: r.provider, actor: r.actor });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const raced = this.getByIdempotencyKey(r.idempotencyKey);
        if (raced) return { request: this.assertSameIntent(raced, r), created: false };
      }
      throw err;
    }
    return { request: this.getRequest(id) as ReviewRequest, created: true };
  }

  private assertSameIntent(
    existing: ReviewRequest,
    r: { kind: string; runId?: string; taskId: string },
  ): ReviewRequest {
    if (
      existing.kind !== r.kind ||
      existing.taskId !== r.taskId ||
      (existing.runId ?? null) !== (r.runId ?? null)
    ) {
      throw new ConflictError('Idempotency key was already used for a different request');
    }
    return existing;
  }

  getByIdempotencyKey(key: string): ReviewRequest | undefined {
    const row = this.db.prepare('SELECT * FROM review_requests WHERE idempotency_key = ?').get(key) as
      ReqRow | undefined;
    return row ? toRequest(row) : undefined;
  }

  getRequest(id: string): ReviewRequest | undefined {
    const row = this.db.prepare('SELECT * FROM review_requests WHERE id = ?').get(id) as ReqRow | undefined;
    return row ? toRequest(row) : undefined;
  }

  requireRequest(id: string): ReviewRequest {
    const r = this.getRequest(id);
    if (!r) throw new NotFoundError(`Review not found: ${id}`);
    return r;
  }

  list(filter: { runId?: string; projectId?: string; taskId?: string; kind?: RequestKindDb; active?: boolean }): ReviewRequest[] {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (clause: string, value: unknown) => {
      where.push(clause);
      params.push(value);
    };
    if (filter.runId) add('run_id = ?', filter.runId);
    if (filter.projectId) add('project_id = ?', filter.projectId);
    if (filter.taskId) add('task_id = ?', filter.taskId);
    if (filter.kind) add('kind = ?', filter.kind);
    if (filter.active) where.push(`status IN (${ACTIVE_REVIEW_STATUSES.map((s) => `'${s}'`).join(',')})`);
    const sql = `SELECT * FROM review_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY created_at DESC, rowid DESC LIMIT 200`;
    return (this.db.prepare(sql).all(...params) as ReqRow[]).map(toRequest);
  } // prettier-ignore

  /** Validated status change + event in one transaction. */
  transition(id: string, to: ReviewStatus, patch: ReviewPatch = {}, eventPayload: Record<string, unknown> = {}): ReviewRequest {
    return immediate(this.db, () => {
      const cur = this.requireRequest(id);
      reviewStateMachine.assertTransition(cur.status, to);
      this.applyPatch(id, { ...patch }, to);
      this.appendEvent(id, 'STATUS_CHANGED', { from: cur.status, to, ...eventPayload });
      return this.requireRequest(id);
    });
  } // prettier-ignore

  update(id: string, patch: ReviewPatch): ReviewRequest {
    this.applyPatch(id, patch);
    return this.requireRequest(id);
  }

  private applyPatch(id: string, patch: ReviewPatch, status?: ReviewStatus): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [k, v] of Object.entries(patch) as [keyof ReviewPatch, string | undefined][]) {
      if (v === undefined) continue;
      sets.push(`${PATCH_COLUMNS[k]} = ?`);
      params.push(k === 'errorMessage' || k === 'blockDetail' ? redactString(v) : v);
    }
    if (status) {
      sets.push('status = ?');
      params.push(status);
    }
    sets.push('updated_at = ?');
    params.push(isoNow(this.clock), id);
    this.db.prepare(`UPDATE review_requests SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  appendEvent(requestId: string, type: string, payload: Record<string, unknown>): void {
    this.db
      .prepare('INSERT INTO review_events (request_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(requestId, type, JSON.stringify(redactValue(payload)), isoNow(this.clock));
  }

  events(requestId: string): { type: string; payload: unknown; createdAt: string }[] {
    return (
      this.db.prepare('SELECT * FROM review_events WHERE request_id = ? ORDER BY id').all(requestId) as {
        type: string;
        payload_json: string;
        created_at: string;
      }[]
    ).map((e) => ({ type: e.type, payload: JSON.parse(e.payload_json) as unknown, createdAt: e.created_at }));
  }

  // ---------------------------------------------------------------- results
  saveResult(r: Omit<ReviewResult, 'createdAt'>): void {
    this.db
      .prepare(
        `INSERT INTO review_results (request_id, verdict, output_json, validation_json, usage_json, provider_request_id,
           response_status, reserved_usd, estimated_used_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.requestId,
        r.verdict ?? null,
        JSON.stringify(redactValue(r.output)),
        JSON.stringify(redactValue(r.validation)),
        r.usage === undefined ? null : JSON.stringify(r.usage),
        r.providerRequestId ?? null,
        r.responseStatus ?? null,
        r.reservedUsd ?? null,
        r.estimatedUsedUsd ?? null,
        isoNow(this.clock),
      );
  }

  getResult(requestId: string): ReviewResult | undefined {
    const r = this.db.prepare('SELECT * FROM review_results WHERE request_id = ?').get(requestId) as
      Record<string, string | number | null> | undefined;
    if (!r) return undefined;
    return {
      requestId,
      verdict: n(r.verdict as string | null),
      output: JSON.parse(r.output_json as string) as unknown,
      validation: JSON.parse(r.validation_json as string) as unknown,
      usage: r.usage_json ? (JSON.parse(r.usage_json as string) as unknown) : undefined,
      providerRequestId: n(r.provider_request_id as string | null),
      responseStatus: n(r.response_status as string | null),
      reservedUsd: n(r.reserved_usd as number | null),
      estimatedUsedUsd: n(r.estimated_used_usd as number | null),
      createdAt: r.created_at as string,
    };
  }

  // ---------------------------------------------------------------- messages & drafts
  addMessage(m: { requestId?: string; projectId: string; taskId: string; runId?: string; role: 'human' | 'supervisor'; content: string }): void {
    this.db
      .prepare(
        `INSERT INTO supervisor_messages (request_id, project_id, task_id, run_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(m.requestId ?? null, m.projectId, m.taskId, m.runId ?? null, m.role, redactString(m.content), isoNow(this.clock));
  } // prettier-ignore

  messages(projectId: string, taskId: string) {
    return (
      this.db
        .prepare('SELECT * FROM supervisor_messages WHERE project_id = ? AND task_id = ? ORDER BY id')
        .all(projectId, taskId) as Record<string, string | number | null>[]
    ).map((m) => ({
      id: m.id as number,
      requestId: n(m.request_id as string | null),
      runId: n(m.run_id as string | null),
      role: m.role as 'human' | 'supervisor',
      content: m.content as string,
      createdAt: m.created_at as string,
    }));
  }

  addDraft(d: {
    requestId: string;
    projectId: string;
    taskId: string;
    baseSpecHash: string;
    draft: unknown;
  }): void {
    this.db
      .prepare(
        `INSERT INTO plan_drafts (request_id, project_id, task_id, base_spec_hash, draft_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        d.requestId,
        d.projectId,
        d.taskId,
        d.baseSpecHash,
        JSON.stringify(redactValue(d.draft)),
        isoNow(this.clock),
      );
  }

  drafts(projectId: string, taskId: string) {
    return (
      this.db
        .prepare('SELECT * FROM plan_drafts WHERE project_id = ? AND task_id = ? ORDER BY id')
        .all(projectId, taskId) as Record<string, string | number>[]
    ).map((d) => ({
      id: d.id as number,
      requestId: d.request_id as string,
      baseSpecHash: d.base_spec_hash as string,
      draft: JSON.parse(d.draft_json as string) as unknown,
      createdAt: d.created_at as string,
    }));
  }
}
