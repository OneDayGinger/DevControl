import type { NewRunEvent } from '../domain/event.js';
import {
  ACTIVE_RUN_STATUSES,
  type FileChange,
  type Run,
  type RunChanges,
  type RunStatus,
  runStateMachine,
  type StopReason,
  TERMINAL_RUN_STATUSES,
} from '../domain/run.js';
import { ConflictError, NotFoundError, ValidationError } from '../util/errors.js';
import { redactString } from '../util/redact.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { immediate, isUniqueViolation, type DB } from './database.js';
import { admitParallel, type ParallelReservation } from '../runner/multiplexing.js';
import type { EventRepository } from './event-repository.js';

type RunRow = {
  id: string;
  project_id: string;
  task_id: string;
  attempt: number;
  task_spec_hash: string;
  task_spec_content: string;
  claude_session_id: string | null;
  status: RunStatus;
  stop_reason: StopReason | null;
  workspace_path: string | null;
  branch_name: string | null;
  base_commit: string | null;
  pid: number | null;
  timeout_seconds: number;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  updated_at: string;
  exit_code: number | null;
  signal: string | null;
  error_code: string | null;
  error_message: string | null;
};

const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

const toRun = (r: RunRow): Run => ({
  id: r.id,
  projectId: r.project_id,
  taskId: r.task_id,
  attempt: r.attempt,
  taskSpecHash: r.task_spec_hash,
  taskSpecContent: r.task_spec_content,
  claudeSessionId: opt(r.claude_session_id),
  status: r.status,
  stopReason: opt(r.stop_reason),
  workspacePath: opt(r.workspace_path),
  branchName: opt(r.branch_name),
  baseCommit: opt(r.base_commit),
  pid: opt(r.pid),
  timeoutSeconds: r.timeout_seconds,
  createdAt: r.created_at,
  startedAt: opt(r.started_at),
  endedAt: opt(r.ended_at),
  updatedAt: r.updated_at,
  exitCode: opt(r.exit_code),
  signal: opt(r.signal),
  errorCode: opt(r.error_code),
  errorMessage: opt(r.error_message),
});

/** Mutable, non-status run fields. */
export type RunPatch = Partial<
  Pick<
    Run,
    | 'claudeSessionId'
    | 'stopReason'
    | 'workspacePath'
    | 'branchName'
    | 'baseCommit'
    | 'pid'
    | 'startedAt'
    | 'endedAt'
    | 'exitCode'
    | 'signal'
    | 'errorCode'
    | 'errorMessage'
  >
>;

const PATCH_COLUMNS: Record<keyof RunPatch, string> = {
  claudeSessionId: 'claude_session_id',
  stopReason: 'stop_reason',
  workspacePath: 'workspace_path',
  branchName: 'branch_name',
  baseCommit: 'base_commit',
  pid: 'pid',
  startedAt: 'started_at',
  endedAt: 'ended_at',
  exitCode: 'exit_code',
  signal: 'signal',
  errorCode: 'error_code',
  errorMessage: 'error_message',
};

export type CreateRunInput = {
  id: string;
  projectId: string;
  taskId: string;
  taskSpecHash: string;
  taskSpecContent: string;
  timeoutSeconds: number;
  parallelReservation?: ParallelReservation;
};

export type RunFilter = {
  projectId?: string;
  taskId?: string;
  /** true = active only, false = finished only, undefined = all */
  active?: boolean;
  limit?: number;
};

export class RunRepository {
  constructor(
    private readonly db: DB,
    private readonly events: EventRepository,
    private readonly clock: Clock = systemClock,
  ) {}

  /**
   * Inserts a CREATED run with atomic admission. Legacy callers remain serial per project.
   * Explicit parallel reservations are persisted before any worker starts.
   */
  create(input: CreateRunInput): Run {
    try {
      return immediate(this.db, () => {
        const active = this.listActive(input.projectId);
        const reservations = this.db.prepare(`SELECT project_id, parallel_reservation FROM runs
          WHERE status IN ('CREATED','STARTING','RUNNING','STOPPING')`).all() as { project_id: string; parallel_reservation: string | null }[];
        if (input.parallelReservation) {
          if (reservations.some(r => r.project_id !== input.projectId || r.parallel_reservation === null)) {
            throw new ConflictError('Parallel mode requires exclusive project ownership of the worker pool');
          }
          if (active.some(r => r.taskId === input.taskId)) throw activeConflict(input.projectId, active[0] as Run);
          admitParallel(input.parallelReservation, reservations.map(r => JSON.parse(r.parallel_reservation as string) as ParallelReservation));
        } else {
          if (active.length > 0) throw activeConflict(input.projectId, active[0] as Run);
          if (reservations.some(r => r.parallel_reservation !== null)) throw new ConflictError('Parallel worker pool is active');
        }
        const { next } = this.db
          .prepare<[string, string], { next: number }>(
            'SELECT COALESCE(MAX(attempt), 0) + 1 AS next FROM runs WHERE project_id = ? AND task_id = ?',
          )
          .get(input.projectId, input.taskId) as { next: number };
        const now = isoNow(this.clock);
        this.db
          .prepare(
            `INSERT INTO runs (id, project_id, task_id, attempt, task_spec_hash, task_spec_content, status,
               timeout_seconds, created_at, updated_at, parallel_reservation)
             VALUES (?, ?, ?, ?, ?, ?, 'CREATED', ?, ?, ?, ?)`,
          )
          .run(
            input.id,
            input.projectId,
            input.taskId,
            next,
            input.taskSpecHash,
            input.taskSpecContent,
            input.timeoutSeconds,
            now,
            now,
            input.parallelReservation ? JSON.stringify(input.parallelReservation) : null,
          );
        this.events.append(input.id, {
          type: 'RUN_CREATED',
          payload: {
            projectId: input.projectId,
            taskId: input.taskId,
            attempt: next,
            taskSpecHash: input.taskSpecHash,
            timeoutSeconds: input.timeoutSeconds,
            ...(input.parallelReservation ? { parallelReservation: input.parallelReservation } : {}),
          },
        });
        return this.require(input.id);
      });
    } catch (err) {
      if (isUniqueViolation(err) && /runs\.project_id, runs\.task_id$/.test((err as Error).message)) {
        const active = this.listActive(input.projectId)[0];
        throw active
          ? activeConflict(input.projectId, active)
          : new ConflictError(String((err as Error).message));
      }
      throw err;
    }
  }

  parallelReservation(runId: string): ParallelReservation | undefined {
    const row = this.db.prepare('SELECT parallel_reservation FROM runs WHERE id = ?').get(runId) as { parallel_reservation: string | null } | undefined;
    return row?.parallel_reservation ? JSON.parse(row.parallel_reservation) as ParallelReservation : undefined;
  }

  get(id: string): Run | undefined {
    const row = this.db.prepare<[string], RunRow>('SELECT * FROM runs WHERE id = ?').get(id);
    return row ? toRun(row) : undefined;
  }

  require(id: string): Run {
    const run = this.get(id);
    if (!run) throw new NotFoundError(`Run not found: ${id}`);
    return run;
  }

  /** Accepts a full id or a unique prefix of at least 4 characters. */
  resolve(ref: string): Run {
    const exact = this.get(ref);
    if (exact) return exact;
    if (ref.length < 4 || !/^[A-Za-z0-9-]+$/.test(ref)) throw new NotFoundError(`Run not found: ${ref}`);
    const rows = this.db
      .prepare<[string], RunRow>("SELECT * FROM runs WHERE id LIKE ? || '%' ORDER BY created_at LIMIT 2")
      .all(ref);
    if (rows.length === 0) throw new NotFoundError(`Run not found: ${ref}`);
    if (rows.length > 1) throw new ValidationError(`Run id prefix ${ref} is ambiguous; use more characters`);
    return toRun(rows[0] as RunRow);
  }

  list(filter: RunFilter = {}): Run[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.taskId) {
      where.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.active !== undefined) {
      const statuses = filter.active ? ACTIVE_RUN_STATUSES : TERMINAL_RUN_STATUSES;
      where.push(`status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    params.push(filter.limit ?? 1000);
    const sql = `SELECT * FROM runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY created_at DESC, rowid DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...params) as RunRow[]).map(toRun);
  }

  listActive(projectId?: string): Run[] {
    return this.list({ projectId, active: true });
  }

  /** Updates non-status fields. */
  update(id: string, patch: RunPatch): Run {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch) as [keyof RunPatch, unknown][]) {
      if (value === undefined) continue;
      sets.push(`${PATCH_COLUMNS[key]} = ?`);
      params.push(key === 'errorMessage' ? redactString(String(value)) : value);
    }
    if (sets.length === 0) return this.require(id);
    sets.push('updated_at = ?');
    params.push(isoNow(this.clock), id);
    const info = this.db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    if (info.changes === 0) throw new NotFoundError(`Run not found: ${id}`);
    return this.require(id);
  }

  /**
   * Validated status change + RUN_STATUS_CHANGED event (+ optional extra events) in one
   * transaction. Throws InvalidTransitionError for illegal moves, including any move out
   * of a terminal state — so a terminal outcome can never be recorded twice.
   */
  transition(id: string, to: RunStatus, patch: RunPatch = {}, extraEvents: NewRunEvent[] = []): Run {
    return immediate(this.db, () => {
      const current = this.require(id);
      runStateMachine.assertTransition(current.status, to);
      this.db
        .prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?')
        .run(to, isoNow(this.clock), id);
      const updated = this.update(id, patch);
      this.events.appendMany(id, [
        { type: 'RUN_STATUS_CHANGED', payload: { from: current.status, to } },
        ...extraEvents,
      ]);
      return updated;
    });
  }

  saveChanges(changes: RunChanges): void {
    this.db
      .prepare(
        `INSERT INTO run_changes (run_id, base_commit, head_commit, tree_hash, files_json, diff, diff_truncated,
           collected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET base_commit = excluded.base_commit, head_commit = excluded.head_commit,
           tree_hash = excluded.tree_hash, files_json = excluded.files_json, diff = excluded.diff,
           diff_truncated = excluded.diff_truncated, collected_at = excluded.collected_at`,
      )
      .run(
        changes.runId,
        changes.baseCommit,
        changes.headCommit ?? null,
        changes.treeHash ?? null,
        JSON.stringify(changes.files),
        redactString(changes.diff),
        changes.diffTruncated ? 1 : 0,
        changes.collectedAt,
      );
  }

  getChanges(runId: string): RunChanges | undefined {
    const row = this.db
      .prepare<
        [string],
        {
          run_id: string;
          base_commit: string;
          head_commit: string | null;
          tree_hash: string | null;
          files_json: string;
          diff: string;
          diff_truncated: number;
          collected_at: string;
        }
      >('SELECT * FROM run_changes WHERE run_id = ?')
      .get(runId);
    if (!row) return undefined;
    return {
      runId: row.run_id,
      baseCommit: row.base_commit,
      headCommit: opt(row.head_commit),
      treeHash: opt(row.tree_hash),
      files: JSON.parse(row.files_json) as FileChange[],
      diff: row.diff,
      diffTruncated: row.diff_truncated === 1,
      collectedAt: row.collected_at,
    };
  }
}

function activeConflict(projectId: string, active: Run): ConflictError {
  return new ConflictError(
    `Project ${projectId} already has an active run ${active.id} (task ${active.taskId}, ${active.status}); ` +
      `wait for it to finish or stop it with \`devcontrol run stop ${active.id}\``,
    { activeRunId: active.id },
  );
}
