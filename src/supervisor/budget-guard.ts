import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { OperationalLimits } from './config.js';
import {
  assertModelForMode,
  BlockedError,
  CEILINGS,
  GLOBAL_LIFETIME_USD,
  POLICY_VERSION,
  PRICE_TABLE_VERSION,
  REQUEST_TIMEOUT_MS,
  reservationUsd,
  type SupervisorMode,
  usageUsd,
} from './policy.js';

/**
 * Durable GPT budget ledger + atomic pre-reservation (DC-P3-SPEC-v3 §2.4–2.5).
 *
 * - Lives outside the repo and outside data/devcontrol.db (per OS user), so resetting a
 *   project database, restarting the daemon or changing the date never resets quotas.
 * - Rows are never deleted; a reservation can leave RESERVED exactly once.
 * - Every limit is checked and the reservation inserted in ONE `BEGIN IMMEDIATE`
 *   transaction, so concurrent callers (even other processes) cannot overshoot.
 * - Missing/corrupt ledger after live use was activated => LEDGER_UNAVAILABLE (fail closed).
 */

export type RequestKind = 'REVIEW' | 'ASK' | 'PROPOSE' | 'LIVE_TEST';
export type ReservationStatus = 'RESERVED' | 'SETTLED' | 'CONSUMED' | 'RELEASED';

export type ReservationRequest = {
  mode: SupervisorMode;
  model: string;
  requestKind: RequestKind;
  projectId?: string;
  taskId?: string;
  runId?: string;
  /** Upper bound of the input tokens of the exact request to be sent. */
  inputTokens: number;
  maxOutputTokens: number;
};

export type Reservation = {
  id: string;
  mode: SupervisorMode;
  model: string;
  requestKind: RequestKind;
  projectId?: string;
  taskId?: string;
  runId?: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  reservedUsd: number;
  estimatedUsedUsd?: number;
  status: ReservationStatus;
  createdAt: string;
  settledAt?: string;
  requestId?: string;
  inputTokens?: number;
  outputTokens?: number;
  policyVersion: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reservations (
  id                 TEXT PRIMARY KEY,
  mode               TEXT NOT NULL CHECK (mode IN ('test','operational')),
  project_id         TEXT,
  task_id            TEXT,
  run_id             TEXT,
  request_kind       TEXT NOT NULL,
  model              TEXT NOT NULL,
  max_input_tokens   INTEGER NOT NULL,
  max_output_tokens  INTEGER NOT NULL,
  reserved_usd       REAL NOT NULL,
  estimated_used_usd REAL,
  status             TEXT NOT NULL CHECK (status IN ('RESERVED','SETTLED','CONSUMED','RELEASED')),
  created_at         TEXT NOT NULL,
  created_ms         INTEGER NOT NULL,
  settled_at         TEXT,
  request_id         TEXT,
  input_tokens       INTEGER,
  output_tokens      INTEGER,
  policy_version     TEXT NOT NULL,
  price_version      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reservations_by_time ON reservations(mode, created_ms);
CREATE TRIGGER IF NOT EXISTS reservations_no_delete BEFORE DELETE ON reservations
  BEGIN SELECT RAISE(ABORT, 'ledger rows are permanent'); END;
CREATE TRIGGER IF NOT EXISTS reservations_settle_once BEFORE UPDATE ON reservations
  WHEN OLD.status <> 'RESERVED' BEGIN SELECT RAISE(ABORT, 'reservation already settled'); END;
`;

/** Amount a row counts against budgets. RELEASED = provably never sent. */
const CHARGE_SQL = `CASE status WHEN 'RELEASED' THEN 0 WHEN 'SETTLED' THEN COALESCE(estimated_used_usd, reserved_usd) ELSE reserved_usd END`;

type Row = {
  id: string;
  mode: SupervisorMode;
  project_id: string | null;
  task_id: string | null;
  run_id: string | null;
  request_kind: RequestKind;
  model: string;
  max_input_tokens: number;
  max_output_tokens: number;
  reserved_usd: number;
  estimated_used_usd: number | null;
  status: ReservationStatus;
  created_at: string;
  settled_at: string | null;
  request_id: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  policy_version: string;
};

const toReservation = (r: Row): Reservation => ({
  id: r.id,
  mode: r.mode,
  model: r.model,
  requestKind: r.request_kind,
  ...(r.project_id ? { projectId: r.project_id } : {}),
  ...(r.task_id ? { taskId: r.task_id } : {}),
  ...(r.run_id ? { runId: r.run_id } : {}),
  maxInputTokens: r.max_input_tokens,
  maxOutputTokens: r.max_output_tokens,
  reservedUsd: r.reserved_usd,
  ...(r.estimated_used_usd !== null ? { estimatedUsedUsd: r.estimated_used_usd } : {}),
  status: r.status,
  createdAt: r.created_at,
  ...(r.settled_at ? { settledAt: r.settled_at } : {}),
  ...(r.request_id ? { requestId: r.request_id } : {}),
  ...(r.input_tokens !== null ? { inputTokens: r.input_tokens } : {}),
  ...(r.output_tokens !== null ? { outputTokens: r.output_tokens } : {}),
  policyVersion: r.policy_version,
});

const DAY = 24 * 3600 * 1000;

export type LedgerOpenOptions = {
  /** Create the ledger if it does not exist yet (only when a live call is being prepared). */
  create: boolean;
  /** Per-home marker recording that live use was activated with this ledger. */
  markerPath: string;
  now?: () => number;
};

export class BudgetLedger {
  private constructor(
    private readonly db: Database.Database,
    readonly ledgerId: string,
    readonly path: string,
    private readonly now: () => number,
    private readonly markerPath?: string,
  ) {}

  /** Monotonic size of the ledger: rows are never deleted and reserved amounts never change. */
  highWater(): HighWater {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(reserved_usd), 0) AS usd FROM reservations')
      .get() as { n: number; usd: number };
    return { rows: r.n, reservedUsd: Math.round(r.usd * 1e6) / 1e6 };
  }

  /** Writes the high-water mark to both anchors (home marker and the file beside the ledger). */
  private updateAnchors(): void {
    const hw = this.highWater();
    try {
      writeAnchor(anchorPathFor(this.path), { ledgerId: this.ledgerId, highWater: hw });
      if (this.markerPath) {
        const m = readMarker(this.markerPath);
        if (m) writeMarker(this.markerPath, { ...m, highWater: hw });
      }
    } catch {
      /* the next open re-checks; never blocks an already-reserved request */
    }
  }

  /** Crash recovery: a request that may have been sent is charged in full (never released). */
  consumeOrphaned(id: string): boolean {
    const r = this.get(id);
    if (!r || r.status !== 'RESERVED') return false;
    this.finish(id, 'CONSUMED', {});
    return true;
  }

  /** Returns undefined when no ledger exists yet and `create` is false. Throws LEDGER_UNAVAILABLE on any doubt. */
  static open(ledgerPath: string, opts: LedgerOpenOptions): BudgetLedger | undefined {
    const now = opts.now ?? Date.now;
    const marker = readMarker(opts.markerPath);
    const exists = fs.existsSync(ledgerPath);
    if (!exists) {
      if (fs.existsSync(anchorPathFor(ledgerPath))) {
        throw new BlockedError(
          'LEDGER_UNAVAILABLE',
          `budget ledger ${ledgerPath} is missing but its anchor exists; refusing to re-initialize`,
        );
      }
      if (marker) {
        throw new BlockedError(
          'LEDGER_UNAVAILABLE',
          `budget ledger ${ledgerPath} is missing although live use was activated (${opts.markerPath}); refusing to re-initialize`,
        );
      }
      if (!opts.create) return undefined;
    }
    let db: Database.Database | undefined;
    try {
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      db = new Database(ledgerPath);
      db.pragma('busy_timeout = 10000');
      db.pragma('journal_mode = WAL');
      if (exists) {
        const check = db.pragma('quick_check', { simple: true });
        if (check !== 'ok') throw new Error(`quick_check: ${String(check)}`);
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('meta','reservations')")
          .all() as { name: string }[];
        if (tables.length !== 2) throw new Error('ledger tables missing');
      } else {
        db.exec(SCHEMA);
      }
      db.exec(SCHEMA); // idempotent: ensures triggers exist
      let id = (
        db.prepare("SELECT value FROM meta WHERE key='ledger_id'").get() as { value: string } | undefined
      )?.value;
      if (!id) {
        if (exists) throw new Error('ledger_id missing');
        id = crypto.randomUUID();
        db.prepare("INSERT INTO meta (key, value) VALUES ('ledger_id', ?), ('created_at', ?)").run(
          id,
          new Date(now()).toISOString(),
        );
      }
      if (marker && marker.ledgerId !== id) {
        throw new Error(`ledger id ${id} does not match marker ${marker.ledgerId}`);
      }
      // Rollback detection (P5-06): the ledger may never be smaller than any recorded high-water mark.
      const ledger = new BudgetLedger(db, id, ledgerPath, now, opts.markerPath);
      const hw = ledger.highWater();
      const anchor = readAnchor(anchorPathFor(ledgerPath));
      if (anchor && anchor.ledgerId !== id)
        throw new Error(`ledger id ${id} does not match its anchor ${anchor.ledgerId}`);
      for (const [name, mark] of [
        ['marker', marker?.highWater],
        ['anchor', anchor?.highWater],
      ] as const) {
        if (mark && (hw.rows < mark.rows || hw.reservedUsd + 1e-9 < mark.reservedUsd)) {
          throw new Error(
            `ledger was rolled back: ${hw.rows} rows / $${hw.reservedUsd} < ${name} high-water ${mark.rows} rows / $${mark.reservedUsd}; refusing to use it`,
          );
        }
      }
      if (!marker)
        writeMarker(opts.markerPath, {
          ledgerId: id,
          ledgerPath,
          createdAt: new Date(now()).toISOString(),
          highWater: hw,
        });
      else if (!marker.highWater || hw.rows > marker.highWater.rows)
        writeMarker(opts.markerPath, { ...marker, highWater: hw });
      if (!anchor || hw.rows > anchor.highWater.rows)
        writeAnchor(anchorPathFor(ledgerPath), { ledgerId: id, highWater: hw });
      return ledger;
    } catch (err) {
      db?.close();
      if (err instanceof BlockedError) throw err;
      throw new BlockedError('LEDGER_UNAVAILABLE', `budget ledger unusable: ${(err as Error).message}`);
    }
  }

  close(): void {
    if (this.db.open) this.db.close();
  }

  private sum(where: string, params: unknown[]): number {
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(${CHARGE_SQL}), 0) AS s FROM reservations WHERE ${where}`)
      .get(...params) as { s: number };
    return row.s;
  }

  private count(where: string, params: unknown[]): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM reservations WHERE status <> 'RELEASED' AND ${where}`)
      .get(...params) as { n: number };
    return row.n;
  }

  /**
   * Checks every limit and inserts a RESERVED row atomically. Throws BlockedError when any
   * limit would be exceeded — in that case nothing is written and no request may be sent.
   */
  reserve(req: ReservationRequest, limits: OperationalLimits): Reservation {
    assertModelForMode(req.mode, req.model);
    const c = CEILINGS[req.mode];
    if (!Number.isFinite(req.inputTokens) || req.inputTokens <= 0 || req.inputTokens > c.maxInputTokens) {
      throw new BlockedError('INPUT_LIMIT', `input ${req.inputTokens} tokens > ${c.maxInputTokens}`);
    }
    if (!Number.isInteger(req.maxOutputTokens) || req.maxOutputTokens <= 0 || req.maxOutputTokens > c.maxOutputTokens) {
      throw new BlockedError('OUTPUT_LIMIT', `max_output_tokens ${req.maxOutputTokens} > ${c.maxOutputTokens}`);
    }
    const reserved = reservationUsd(req.model, req.inputTokens, req.maxOutputTokens);
    if (reserved > c.perRequestUsd) {
      throw new BlockedError('BUDGET_EXHAUSTED', `reservation $${reserved.toFixed(4)} > per-request cap $${c.perRequestUsd}`);
    }

    const tx = this.db.transaction((): Reservation => {
      const now = this.now();
      if (this.count("status = 'RESERVED'", []) >= c.concurrency) {
        throw new BlockedError('QUOTA_EXHAUSTED', 'another GPT request is in flight (concurrency 1)');
      }
      const mode = req.mode;
      if (this.count('mode = ?', [mode]) >= c.lifetimeRequests) {
        throw new BlockedError('QUOTA_EXHAUSTED', `${mode} lifetime requests ${c.lifetimeRequests} used`);
      }
      if (this.sum('mode = ?', [mode]) + reserved > c.lifetimeUsd + 1e-9) {
        throw new BlockedError('BUDGET_EXHAUSTED', `${mode} lifetime budget $${c.lifetimeUsd} would be exceeded`);
      }
      if (this.sum('1 = 1', []) + reserved > GLOBAL_LIFETIME_USD + 1e-9) {
        throw new BlockedError('BUDGET_EXHAUSTED', `global lifetime budget $${GLOBAL_LIFETIME_USD} would be exceeded`);
      }
      if (mode === 'operational') {
        if (this.count('mode = ? AND created_ms > ?', [mode, now - DAY]) >= limits.rolling24hRequests) {
          throw new BlockedError('QUOTA_EXHAUSTED', `24h limit ${limits.rolling24hRequests} requests reached`);
        }
        if (this.count('mode = ? AND created_ms > ?', [mode, now - 30 * DAY]) >= limits.rolling30dRequests) {
          throw new BlockedError('QUOTA_EXHAUSTED', `30-day limit ${limits.rolling30dRequests} requests reached`);
        }
        if (this.sum('mode = ? AND created_ms > ?', [mode, now - 30 * DAY]) + reserved > limits.rolling30dUsd + 1e-9) {
          throw new BlockedError('BUDGET_EXHAUSTED', `30-day budget $${limits.rolling30dUsd} would be exceeded`);
        }
        if (req.projectId && req.taskId) {
          if (this.count('mode = ? AND project_id = ? AND task_id = ?', [mode, req.projectId, req.taskId]) >= (c.perTaskRequests as number)) {
            throw new BlockedError('QUOTA_EXHAUSTED', `task limit ${c.perTaskRequests} GPT requests reached`);
          }
        }
        if (req.projectId && this.sum('mode = ? AND project_id = ?', [mode, req.projectId]) + reserved > (c.perProjectUsd as number) + 1e-9) {
          throw new BlockedError('BUDGET_EXHAUSTED', `project budget $${c.perProjectUsd} would be exceeded`);
        }
        if (req.requestKind === 'REVIEW' && req.runId) {
          if (this.count("mode = ? AND run_id = ? AND request_kind = 'REVIEW'", [mode, req.runId]) >= (c.perRunReviews as number)) {
            throw new BlockedError('QUOTA_EXHAUSTED', `run already has ${c.perRunReviews} GPT review`);
          }
        }
      }
      const id = crypto.randomUUID();
      this.db
        .prepare(
          `INSERT INTO reservations (id, mode, project_id, task_id, run_id, request_kind, model, max_input_tokens,
             max_output_tokens, reserved_usd, status, created_at, created_ms, policy_version, price_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?, ?, ?, ?)`,
        )
        .run(
          id,
          mode,
          req.projectId ?? null,
          req.taskId ?? null,
          req.runId ?? null,
          req.requestKind,
          req.model,
          req.inputTokens,
          req.maxOutputTokens,
          reserved,
          new Date(now).toISOString(),
          now,
          POLICY_VERSION,
          PRICE_TABLE_VERSION,
        );
      return this.get(id) as Reservation;
    });
    const out = tx.immediate();
    this.updateAnchors();
    return out;
  } // prettier-ignore

  get(id: string): Reservation | undefined {
    const row = this.db.prepare('SELECT * FROM reservations WHERE id = ?').get(id) as Row | undefined;
    return row ? toReservation(row) : undefined;
  }

  /** Must be called with an existing RESERVED reservation; used by the adapter to prove authorization. */
  assertReserved(id: string, model: string): Reservation {
    const r = this.get(id);
    if (!r || r.status !== 'RESERVED' || r.model !== model) {
      throw new BlockedError('LEDGER_UNAVAILABLE', `no open reservation ${id} for ${model}`);
    }
    return r;
  }

  /** Successful response with known usage: charge the (conservative) actual cost. */
  settle(id: string, usage: { inputTokens: number; outputTokens: number; requestId?: string }): Reservation {
    const r = this.assertReservedAny(id);
    const used = Math.min(
      r.reservedUsd,
      Math.max(usageUsd(r.model, usage.inputTokens, usage.outputTokens), 0),
    );
    this.finish(id, 'SETTLED', { used, ...usage });
    return this.get(id) as Reservation;
  }

  /** Request may have reached the provider but usage is unknown: keep the full reservation. */
  consume(id: string, requestId?: string): Reservation {
    this.assertReservedAny(id);
    this.finish(id, 'CONSUMED', { used: undefined, requestId });
    return this.get(id) as Reservation;
  }

  /** Provably never sent (failed before any network I/O): free the reservation. */
  release(id: string): Reservation {
    this.assertReservedAny(id);
    this.finish(id, 'RELEASED', { used: 0 });
    return this.get(id) as Reservation;
  }

  private assertReservedAny(id: string): Reservation {
    const r = this.get(id);
    if (!r) throw new BlockedError('LEDGER_UNAVAILABLE', `unknown reservation ${id}`);
    if (r.status !== 'RESERVED')
      throw new BlockedError('LEDGER_UNAVAILABLE', `reservation ${id} already ${r.status}`);
    return r;
  }

  private finish(
    id: string,
    status: ReservationStatus,
    v: { used?: number; inputTokens?: number; outputTokens?: number; requestId?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE reservations SET status = ?, estimated_used_usd = ?, settled_at = ?, request_id = ?,
           input_tokens = ?, output_tokens = ? WHERE id = ? AND status = 'RESERVED'`,
      )
      .run(
        status,
        v.used ?? null,
        new Date(this.now()).toISOString(),
        v.requestId ?? null,
        v.inputTokens ?? null,
        v.outputTokens ?? null,
        id,
      );
  }

  /** Crash recovery: reservations left RESERVED by a dead process are treated as spent. */
  recoverStale(maxAgeMs = REQUEST_TIMEOUT_MS * 2): number {
    const cutoff = this.now() - maxAgeMs;
    const stale = this.db
      .prepare("SELECT id FROM reservations WHERE status = 'RESERVED' AND created_ms < ?")
      .all(cutoff) as { id: string }[];
    for (const s of stale) this.finish(s.id, 'CONSUMED', {});
    return stale.length;
  }

  /** Meter values for the dashboard / CLI. */
  meters(limits: OperationalLimits, scope: { projectId?: string; taskId?: string; runId?: string } = {}) {
    const now = this.now();
    const op = CEILINGS.operational;
    const t = CEILINGS.test;
    const taskCount =
      scope.projectId && scope.taskId
        ? this.count("mode = 'operational' AND project_id = ? AND task_id = ?", [scope.projectId, scope.taskId])
        : null;
    return {
      ledgerId: this.ledgerId,
      test: {
        requests: this.count("mode = 'test'", []),
        requestLimit: t.lifetimeRequests,
        usd: this.sum("mode = 'test'", []),
        usdLimit: t.lifetimeUsd,
      },
      operational: {
        last24h: this.count("mode = 'operational' AND created_ms > ?", [now - DAY]),
        limit24h: limits.rolling24hRequests,
        last30d: this.count("mode = 'operational' AND created_ms > ?", [now - 30 * DAY]),
        limit30d: limits.rolling30dRequests,
        lifetime: this.count("mode = 'operational'", []),
        lifetimeLimit: op.lifetimeRequests,
        usd30d: this.sum("mode = 'operational' AND created_ms > ?", [now - 30 * DAY]),
        usd30dLimit: limits.rolling30dUsd,
        usdLifetime: this.sum("mode = 'operational'", []),
        usdLifetimeLimit: op.lifetimeUsd,
        usdProject: scope.projectId ? this.sum("mode = 'operational' AND project_id = ?", [scope.projectId]) : null,
        usdProjectLimit: op.perProjectUsd as number,
        taskRequests: taskCount,
        taskLimit: op.perTaskRequests as number,
      },
      global: { usd: this.sum('1 = 1', []), usdLimit: GLOBAL_LIFETIME_USD },
      inFlight: this.count("status = 'RESERVED'", []),
    };
  } // prettier-ignore

  list(limit = 100): Reservation[] {
    return (
      this.db.prepare('SELECT * FROM reservations ORDER BY created_ms DESC LIMIT ?').all(limit) as Row[]
    ).map(toReservation);
  }
}

export type LedgerMeters = ReturnType<BudgetLedger['meters']>;

export type HighWater = { rows: number; reservedUsd: number };
type Marker = { ledgerId: string; ledgerPath: string; createdAt: string; highWater?: HighWater };
type Anchor = { ledgerId: string; highWater: HighWater };

/** Second, independent anchor stored beside the ledger file. */
export const anchorPathFor = (ledgerPath: string) => `${ledgerPath}.anchor.json`;

function readAnchor(p: string): Anchor | undefined {
  try {
    const a = JSON.parse(fs.readFileSync(p, 'utf8')) as Anchor;
    return typeof a.ledgerId === 'string' && a.highWater ? a : undefined;
  } catch {
    return undefined;
  }
}

function writeAnchor(p: string, a: Anchor): void {
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(a, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

/**
 * Read-only ledger facts for backups/doctor (never creates, never writes).
 */
export function inspectLedger(ledgerPath: string): { exists: boolean; ledgerId?: string; highWater?: HighWater; anchor?: HighWater; error?: string } {
  if (!fs.existsSync(ledgerPath)) return { exists: false };
  let db: Database.Database | undefined;
  try {
    db = new Database(ledgerPath, { readonly: true, fileMustExist: true });
    const id = (db.prepare("SELECT value FROM meta WHERE key='ledger_id'").get() as { value: string } | undefined)?.value;
    const r = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(reserved_usd), 0) AS usd FROM reservations').get() as { n: number; usd: number };
    return { exists: true, ledgerId: id, highWater: { rows: r.n, reservedUsd: Math.round(r.usd * 1e6) / 1e6 }, anchor: readAnchor(anchorPathFor(ledgerPath))?.highWater };
  } catch (err) {
    return { exists: true, error: (err as Error).message };
  } finally {
    db?.close();
  }
} // prettier-ignore

function readMarker(markerPath: string): Marker | undefined {
  try {
    const m = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Marker;
    return typeof m.ledgerId === 'string' ? m : undefined;
  } catch {
    return undefined;
  }
}

function writeMarker(markerPath: string, m: Marker): void {
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify(m, null, 2), { mode: 0o600 });
}
