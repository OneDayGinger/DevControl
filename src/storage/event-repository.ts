import type { NewRunEvent, RunEvent, RunEventType } from '../domain/event.js';
import { redactValue } from '../util/redact.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { immediate, type DB } from './database.js';

/** Upper bound for one stored payload. Larger payloads are replaced by a truncated preview. */
export const MAX_EVENT_PAYLOAD_BYTES = 256 * 1024;

type EventRow = {
  id: number;
  run_id: string;
  sequence: number;
  timestamp: string;
  type: string;
  payload_json: string;
};

const toEvent = (r: EventRow): RunEvent => ({
  id: r.id,
  runId: r.run_id,
  sequence: r.sequence,
  timestamp: r.timestamp,
  type: r.type as RunEventType,
  payload: JSON.parse(r.payload_json) as unknown,
});

export function serializePayload(payload: unknown): string {
  const json = JSON.stringify(redactValue(payload ?? {})) ?? '{}';
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= MAX_EVENT_PAYLOAD_BYTES) return json;
  return JSON.stringify({
    truncated: true,
    originalBytes: bytes,
    preview: json.slice(0, 16 * 1024),
  });
}

export type RunEventCounts = { byType: Record<string, number>; warningCodes: Record<string, number> };

/**
 * Append-only event log. Sequence numbers are assigned inside an IMMEDIATE
 * transaction so concurrent writers (even in different processes) never collide.
 * Every payload is redacted before it is stored.
 */
export class EventRepository {
  private readonly listeners = new Set<(runId: string) => void>();

  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  /**
   * In-process notification after events are appended through this connection (used to wake
   * SSE streams immediately). Listeners run on a later tick, after the writing transaction ends.
   */
  onAppend(listener: (runId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  append(runId: string, event: NewRunEvent): RunEvent {
    return this.appendMany(runId, [event])[0] as RunEvent;
  }

  appendMany(runId: string, events: NewRunEvent[]): RunEvent[] {
    if (events.length === 0) return [];
    const nextSeq = this.db.prepare<[string], { seq: number }>(
      'SELECT COALESCE(MAX(sequence), 0) + 1 AS seq FROM events WHERE run_id = ?',
    );
    const insert = this.db.prepare(
      'INSERT INTO events (run_id, sequence, timestamp, type, payload_json) VALUES (?, ?, ?, ?, ?)',
    );
    return immediate(this.db, () => {
      let seq = (nextSeq.get(runId) as { seq: number }).seq;
      const out: RunEvent[] = [];
      for (const e of events) {
        const timestamp = e.timestamp ?? isoNow(this.clock);
        const payloadJson = serializePayload(e.payload);
        const info = insert.run(runId, seq, timestamp, e.type, payloadJson);
        out.push({
          id: Number(info.lastInsertRowid),
          runId,
          sequence: seq,
          timestamp,
          type: e.type,
          payload: JSON.parse(payloadJson) as unknown,
        });
        seq++;
      }
      if (this.listeners.size) {
        setImmediate(() => {
          for (const l of this.listeners) l(runId);
        });
      }
      return out;
    });
  }

  list(
    runId: string,
    opts: { afterSequence?: number; limit?: number; types?: RunEventType[] } = {},
  ): RunEvent[] {
    const params: unknown[] = [runId, opts.afterSequence ?? 0];
    let sql = 'SELECT * FROM events WHERE run_id = ? AND sequence > ?';
    if (opts.types?.length) {
      sql += ` AND type IN (${opts.types.map(() => '?').join(',')})`;
      params.push(...opts.types);
    }
    sql += ' ORDER BY sequence ASC LIMIT ?';
    params.push(opts.limit ?? 10_000);
    return (this.db.prepare(sql).all(...params) as EventRow[]).map(toEvent);
  }

  lastSequence(runId: string): number {
    const row = this.db
      .prepare<[string], { seq: number }>(
        'SELECT COALESCE(MAX(sequence), 0) AS seq FROM events WHERE run_id = ?',
      )
      .get(runId);
    return row?.seq ?? 0;
  }

  count(runId: string, type?: RunEventType): number {
    const row = type
      ? this.db
          .prepare<[string, string], { n: number }>(
            'SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND type = ?',
          )
          .get(runId, type)
      : this.db
          .prepare<[string], { n: number }>('SELECT COUNT(*) AS n FROM events WHERE run_id = ?')
          .get(runId);
    return row?.n ?? 0;
  }

  /** Per-run event counts by type, plus SYSTEM_WARNING counts by code. */
  issueCounts(runIds: string[]): Map<string, RunEventCounts> {
    const out = new Map<string, RunEventCounts>();
    if (runIds.length === 0) return out;
    for (const id of runIds) out.set(id, { byType: {}, warningCodes: {} });
    const marks = runIds.map(() => '?').join(',');
    const byType = this.db
      .prepare(
        `SELECT run_id, type, COUNT(*) AS n FROM events WHERE run_id IN (${marks}) GROUP BY run_id, type`,
      )
      .all(...runIds) as { run_id: string; type: string; n: number }[];
    for (const r of byType) (out.get(r.run_id) as RunEventCounts).byType[r.type] = r.n;
    const codes = this.db
      .prepare(
        `SELECT run_id, COALESCE(json_extract(payload_json, '$.code'), 'UNSPECIFIED') AS code, COUNT(*) AS n
         FROM events WHERE type = 'SYSTEM_WARNING' AND run_id IN (${marks}) GROUP BY run_id, code`,
      )
      .all(...runIds) as { run_id: string; code: string; n: number }[];
    for (const r of codes) (out.get(r.run_id) as RunEventCounts).warningCodes[r.code] = r.n;
    return out;
  }

  /** Timestamp of the newest event overall (or for one project's runs). */
  lastEventAt(projectId?: string): string | undefined {
    const row = projectId
      ? (this.db
          .prepare(
            'SELECT MAX(e.timestamp) AS ts FROM events e JOIN runs r ON r.id = e.run_id WHERE r.project_id = ?',
          )
          .get(projectId) as { ts: string | null })
      : (this.db.prepare('SELECT MAX(timestamp) AS ts FROM events').get() as { ts: string | null });
    return row.ts ?? undefined;
  }
}
