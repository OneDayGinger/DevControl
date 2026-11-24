import crypto from 'node:crypto';
import { createStateMachine } from '../domain/state-machine.js';
import { ConflictError, NotFoundError } from '../util/errors.js';
import { redactString } from '../util/redact.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { immediate, isUniqueViolation, type DB } from './database.js';

/**
 * DC-V2-06: project-scoped GPT chat, persisted independently of the Task ASK/PROPOSE thread
 * (`review_requests` / `supervisor_messages`). Keyed by project only, so it works with zero
 * Tasks and never mixes with a Task's own thread.
 */

export const CHAT_STATUSES = [
  'QUEUED',
  'PREPARING',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'BLOCKED',
] as const;
export type ChatStatus = (typeof CHAT_STATUSES)[number];

export const chatStateMachine = createStateMachine<ChatStatus>('ProjectChat', {
  QUEUED: ['PREPARING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  PREPARING: ['RUNNING', 'BLOCKED', 'FAILED', 'CANCELLED', 'COMPLETED'],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
  BLOCKED: [],
});
export const ACTIVE_CHAT_STATUSES: readonly ChatStatus[] = ['QUEUED', 'PREPARING', 'RUNNING'];

export type ChatRequest = {
  id: string;
  projectId: string;
  idempotencyKey: string;
  intent?: 'CHAT' | 'PLAN';
  manifestHash: string;
  provider: string;
  mode?: string;
  model?: string;
  status: ChatStatus;
  blockReason?: string;
  blockDetail?: string;
  reservationId?: string;
  actor: string;
  humanInput?: string;
  providerRequestId?: string;
  reservedUsd?: number;
  estimatedUsedUsd?: number;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
};

export type ChatMessage = {
  id: number;
  requestId?: string;
  role: 'human' | 'assistant';
  content: string;
  createdAt: string;
};

const n = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

type ReqRow = Record<string, string | number | null>;
const toRequest = (r: ReqRow): ChatRequest => ({
  id: r.id as string,
  projectId: r.project_id as string,
  idempotencyKey: r.idempotency_key as string,
  intent: r.intent as 'CHAT' | 'PLAN',
  manifestHash: r.manifest_hash as string,
  provider: r.provider as string,
  mode: n(r.mode as string | null),
  model: n(r.model as string | null),
  status: r.status as ChatStatus,
  blockReason: n(r.block_reason as string | null),
  blockDetail: n(r.block_detail as string | null),
  reservationId: n(r.reservation_id as string | null),
  actor: r.actor as string,
  humanInput: n(r.human_input as string | null),
  providerRequestId: n(r.provider_request_id as string | null),
  reservedUsd: n(r.reserved_usd as number | null),
  estimatedUsedUsd: n(r.estimated_used_usd as number | null),
  errorCode: n(r.error_code as string | null),
  errorMessage: n(r.error_message as string | null),
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
});

const PATCH_COLUMNS = {
  mode: 'mode',
  model: 'model',
  blockReason: 'block_reason',
  blockDetail: 'block_detail',
  reservationId: 'reservation_id',
  providerRequestId: 'provider_request_id',
  reservedUsd: 'reserved_usd',
  estimatedUsedUsd: 'estimated_used_usd',
  errorCode: 'error_code',
  errorMessage: 'error_message',
} as const;
export type ChatPatch = Partial<Pick<ChatRequest, keyof typeof PATCH_COLUMNS>>;

export class ChatRepository {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  /** Idempotent: the same key always returns the original request (created=false). */
  createRequest(
    r: Omit<ChatRequest, 'id' | 'status' | 'createdAt' | 'updatedAt'>,
  ): { request: ChatRequest; created: boolean } {
    const existing = this.getByIdempotencyKey(r.idempotencyKey);
    if (existing) return { request: this.assertSameIntent(existing, r), created: false };
    const id = crypto.randomUUID();
    const now = isoNow(this.clock);
    try {
      this.db
        .prepare(
          `INSERT INTO project_chat_requests (id, project_id, idempotency_key, manifest_hash, provider, mode, model,
             status, actor, human_input, created_at, updated_at, intent)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          r.projectId,
          r.idempotencyKey,
          r.manifestHash,
          r.provider,
          r.mode ?? null,
          r.model ?? null,
          r.actor,
          r.humanInput ? redactString(r.humanInput) : null,
          now,
          now,
          r.intent ?? 'CHAT',
        );
    } catch (err) {
      if (isUniqueViolation(err)) {
        const raced = this.getByIdempotencyKey(r.idempotencyKey);
        if (raced) return { request: this.assertSameIntent(raced, r), created: false };
      }
      throw err;
    }
    return { request: this.getRequest(id) as ChatRequest, created: true };
  }

  private assertSameIntent(existing: ChatRequest, r: { projectId: string }): ChatRequest {
    if (existing.projectId !== r.projectId) {
      throw new ConflictError('Idempotency key was already used for a different project chat request');
    }
    return existing;
  }

  getByIdempotencyKey(key: string): ChatRequest | undefined {
    const row = this.db.prepare('SELECT * FROM project_chat_requests WHERE idempotency_key = ?').get(key) as
      ReqRow | undefined;
    return row ? toRequest(row) : undefined;
  }

  getRequest(id: string): ChatRequest | undefined {
    const row = this.db.prepare('SELECT * FROM project_chat_requests WHERE id = ?').get(id) as ReqRow | undefined;
    return row ? toRequest(row) : undefined;
  }

  requireRequest(id: string): ChatRequest {
    const r = this.getRequest(id);
    if (!r) throw new NotFoundError(`Project chat request not found: ${id}`);
    return r;
  }

  list(projectId: string, limit = 50): ChatRequest[] {
    return (
      this.db
        .prepare('SELECT * FROM project_chat_requests WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
        .all(projectId, limit) as ReqRow[]
    ).map(toRequest);
  }

  /** Validated status change in one transaction. */
  transition(id: string, to: ChatStatus, patch: ChatPatch = {}): ChatRequest {
    return immediate(this.db, () => {
      const cur = this.requireRequest(id);
      chatStateMachine.assertTransition(cur.status, to);
      this.applyPatch(id, patch, to);
      return this.requireRequest(id);
    });
  }

  private applyPatch(id: string, patch: ChatPatch, status?: ChatStatus): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [k, v] of Object.entries(patch) as [keyof ChatPatch, string | number | undefined][]) {
      if (v === undefined) continue;
      sets.push(`${PATCH_COLUMNS[k]} = ?`);
      params.push(k === 'errorMessage' || k === 'blockDetail' ? redactString(String(v)) : v);
    }
    if (status) {
      sets.push('status = ?');
      params.push(status);
    }
    sets.push('updated_at = ?');
    params.push(isoNow(this.clock), id);
    this.db.prepare(`UPDATE project_chat_requests SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  addMessage(m: { projectId: string; requestId?: string; role: 'human' | 'assistant'; content: string }): ChatMessage {
    const now = isoNow(this.clock);
    const res = this.db
      .prepare(
        `INSERT INTO project_chat_messages (project_id, request_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(m.projectId, m.requestId ?? null, m.role, redactString(m.content), now);
    return {
      id: Number(res.lastInsertRowid),
      requestId: m.requestId,
      role: m.role,
      content: redactString(m.content),
      createdAt: now,
    };
  }

  messages(projectId: string, limit = 200): ChatMessage[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM project_chat_messages WHERE project_id = ? ORDER BY id DESC LIMIT ?',
      )
      .all(projectId, limit) as Record<string, string | number | null>[];
    return rows
      .map((m) => ({
        id: m.id as number,
        requestId: n(m.request_id as string | null),
        role: m.role as 'human' | 'assistant',
        content: m.content as string,
        createdAt: m.created_at as string,
      }))
      .reverse();
  }
}
