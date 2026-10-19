import type { OperatorAction, OperatorActionKind, OperatorActor } from '../domain/operator-action.js';
import { redactValue } from '../util/redact.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import type { DB } from './database.js';

type Row = {
  id: number;
  project_id: string;
  task_id: string;
  run_id: string | null;
  kind: OperatorActionKind;
  actor: OperatorActor;
  payload_json: string;
  created_at: string;
};

const toAction = (r: Row): OperatorAction => ({
  id: r.id,
  projectId: r.project_id,
  taskId: r.task_id,
  ...(r.run_id ? { runId: r.run_id } : {}),
  kind: r.kind,
  actor: r.actor,
  payload: JSON.parse(r.payload_json) as Record<string, unknown>,
  createdAt: r.created_at,
});

export type NewOperatorAction = Omit<OperatorAction, 'id' | 'createdAt'>;

/** Append-only log of human decisions (approve, reopen, notes, criterion marks). */
export class OperatorActionRepository {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  append(action: NewOperatorAction): OperatorAction {
    const createdAt = isoNow(this.clock);
    const info = this.db
      .prepare(
        `INSERT INTO operator_actions (project_id, task_id, run_id, kind, actor, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        action.projectId,
        action.taskId,
        action.runId ?? null,
        action.kind,
        action.actor,
        JSON.stringify(redactValue(action.payload)),
        createdAt,
      );
    return this.get(Number(info.lastInsertRowid)) as OperatorAction;
  }

  get(id: number): OperatorAction | undefined {
    const row = this.db.prepare<[number], Row>('SELECT * FROM operator_actions WHERE id = ?').get(id);
    return row ? toAction(row) : undefined;
  }

  list(projectId: string, taskId: string, opts: { runId?: string; limit?: number } = {}): OperatorAction[] {
    const params: unknown[] = [projectId, taskId];
    let sql = 'SELECT * FROM operator_actions WHERE project_id = ? AND task_id = ?';
    if (opts.runId) {
      sql += ' AND run_id = ?';
      params.push(opts.runId);
    }
    sql += ' ORDER BY id ASC LIMIT ?';
    params.push(opts.limit ?? 1000);
    return (this.db.prepare(sql).all(...params) as Row[]).map(toAction);
  }
}
