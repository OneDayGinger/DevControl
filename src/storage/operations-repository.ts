import crypto from 'node:crypto';
import { type Clock, isoNow, systemClock } from '../util/time.js';
import { type DB, isUniqueViolation } from './database.js';

export type IncidentSeverity = 'INFO' | 'WARN' | 'BLOCK';
export type Incident = {
  id: string;
  kind: string;
  severity: IncidentSeverity;
  subject?: string;
  detail: Record<string, unknown>;
  dedupeKey?: string;
  createdAt: string;
  resolution?: { resolution: string; actor: string; note?: string; createdAt: string };
};

export type BackupStatus = 'CREATING' | 'CREATED' | 'VERIFIED' | 'FAILED';
export type BackupRecord = {
  id: string;
  path: string;
  status: BackupStatus;
  manifest?: unknown;
  manifestSha?: string;
  idempotencyKey?: string;
  actor: string;
  detail?: string;
  createdAt: string;
  updatedAt: string;
};

export type Attestation = {
  runId: string;
  profile: 'HOST_RESTRICTED' | 'ISOLATED';
  adapter: string;
  verified: boolean;
  policy: Record<string, unknown>;
  createdAt: string;
};

export type RunProcess = {
  runId: string;
  pid: number;
  startedAtMs?: number;
  groupId?: string;
  containment: string;
  platform: string;
  createdAt: string;
};

type Row = Record<string, string | number | null>;
const str = (v: string | number | null | undefined) =>
  v === null || v === undefined ? undefined : String(v);

/** Phase 5 operations records: incidents, operator audit, backups, resource samples, attestations. */
export class OperationsRepository {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  // ---- incidents (append-only; a dedupe key makes repeated detection idempotent) ----
  recordIncident(i: { kind: string; severity: IncidentSeverity; subject?: string; detail?: Record<string, unknown>; dedupeKey?: string }): { incident: Incident; created: boolean } {
    if (i.dedupeKey) {
      const prev = this.db.prepare('SELECT * FROM operations_incidents WHERE dedupe_key = ?').get(i.dedupeKey) as Row | undefined;
      if (prev) return { incident: this.toIncident(prev), created: false };
    }
    const id = `inc_${crypto.randomUUID()}`;
    try {
      this.db
        .prepare('INSERT INTO operations_incidents (id, kind, severity, subject, detail_json, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, i.kind, i.severity, i.subject ?? null, JSON.stringify(i.detail ?? {}), i.dedupeKey ?? null, isoNow(this.clock));
    } catch (err) {
      if (i.dedupeKey && isUniqueViolation(err)) return this.recordIncident(i);
      throw err;
    }
    return { incident: this.getIncident(id) as Incident, created: true };
  } // prettier-ignore

  getIncident(id: string): Incident | undefined {
    const r = this.db.prepare('SELECT * FROM operations_incidents WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toIncident(r) : undefined;
  }

  incidents(o: { unresolved?: boolean; limit?: number } = {}): Incident[] {
    const rows = this.db
      .prepare(
        `SELECT i.* FROM operations_incidents i LEFT JOIN operations_incident_resolutions r ON r.incident_id = i.id
         ${o.unresolved ? 'WHERE r.incident_id IS NULL' : ''} ORDER BY i.created_at DESC, i.id LIMIT ?`,
      )
      .all(o.limit ?? 500) as Row[];
    return rows.map((r) => this.toIncident(r));
  }

  resolveIncident(id: string, resolution: 'ACKNOWLEDGED' | 'RESOLVED' | 'ACCEPTED_RISK', actor: string, note?: string): Incident {
    try {
      this.db
        .prepare('INSERT INTO operations_incident_resolutions (incident_id, resolution, actor, note, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, resolution, actor, note ?? null, isoNow(this.clock));
    } catch (err) {
      if (!isUniqueViolation(err)) throw err; // already resolved: idempotent
    }
    return this.getIncident(id) as Incident;
  } // prettier-ignore

  private toIncident(r: Row): Incident {
    const res = this.db.prepare('SELECT * FROM operations_incident_resolutions WHERE incident_id = ?').get(r.id) as Row | undefined;
    return {
      id: String(r.id),
      kind: String(r.kind),
      severity: r.severity as IncidentSeverity,
      ...(r.subject ? { subject: String(r.subject) } : {}),
      detail: JSON.parse(String(r.detail_json)) as Record<string, unknown>,
      ...(r.dedupe_key ? { dedupeKey: String(r.dedupe_key) } : {}),
      createdAt: String(r.created_at),
      ...(res ? { resolution: { resolution: String(res.resolution), actor: String(res.actor), ...(res.note ? { note: String(res.note) } : {}), createdAt: String(res.created_at) } } : {}),
    };
  } // prettier-ignore

  // ---- operator audit ----
  audit(action: string, actor: string, subject?: string, detail: Record<string, unknown> = {}): void {
    this.db
      .prepare(
        'INSERT INTO operations_audit (action, actor, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(action, actor, subject ?? null, JSON.stringify(detail), isoNow(this.clock));
  }

  auditLog(limit = 200): { id: number; action: string; actor: string; subject?: string; detail: unknown; createdAt: string }[] {
    return (this.db.prepare('SELECT * FROM operations_audit ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map((r) => ({
      id: Number(r.id),
      action: String(r.action),
      actor: String(r.actor),
      ...(r.subject ? { subject: String(r.subject) } : {}),
      detail: JSON.parse(String(r.detail_json)) as unknown,
      createdAt: String(r.created_at),
    }));
  } // prettier-ignore

  // ---- backups ----
  createBackupRecord(b: { id: string; path: string; actor: string; idempotencyKey?: string }): BackupRecord {
    const now = isoNow(this.clock);
    this.db
      .prepare('INSERT INTO backup_manifests (id, path, status, idempotency_key, actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(b.id, b.path, 'CREATING', b.idempotencyKey ?? null, b.actor, now, now);
    return this.getBackup(b.id) as BackupRecord;
  } // prettier-ignore

  updateBackup(id: string, status: BackupStatus, fields: { manifest?: unknown; manifestSha?: string; detail?: string } = {}): BackupRecord {
    const cur = this.getBackup(id);
    if (!cur) throw new Error(`backup ${id} not found`);
    this.db
      .prepare('UPDATE backup_manifests SET status = ?, manifest_json = ?, manifest_sha = ?, detail = ?, updated_at = ? WHERE id = ?')
      .run(status, fields.manifest !== undefined ? JSON.stringify(fields.manifest) : cur.manifest !== undefined ? JSON.stringify(cur.manifest) : null, fields.manifestSha ?? cur.manifestSha ?? null, fields.detail ?? cur.detail ?? null, isoNow(this.clock), id);
    return this.getBackup(id) as BackupRecord;
  } // prettier-ignore

  getBackup(id: string): BackupRecord | undefined {
    const r = this.db.prepare('SELECT * FROM backup_manifests WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toBackup(r) : undefined;
  }
  backupByKey(key: string): BackupRecord | undefined {
    const r = this.db.prepare('SELECT * FROM backup_manifests WHERE idempotency_key = ?').get(key) as
      Row | undefined;
    return r ? this.toBackup(r) : undefined;
  }
  backups(limit = 100): BackupRecord[] {
    return (this.db.prepare('SELECT * FROM backup_manifests ORDER BY created_at DESC LIMIT ?').all(limit) as Row[]).map((r) => this.toBackup(r));
  } // prettier-ignore

  private toBackup(r: Row): BackupRecord {
    return {
      id: String(r.id),
      path: String(r.path),
      status: r.status as BackupStatus,
      ...(r.manifest_json ? { manifest: JSON.parse(String(r.manifest_json)) as unknown } : {}),
      ...(r.manifest_sha ? { manifestSha: String(r.manifest_sha) } : {}),
      ...(r.idempotency_key ? { idempotencyKey: String(r.idempotency_key) } : {}),
      actor: String(r.actor),
      ...(r.detail ? { detail: String(r.detail) } : {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // ---- resources / isolation / processes ----
  recordResource(runId: string | undefined, kind: 'PREFLIGHT' | 'SAMPLE' | 'WARNING' | 'LIMIT_EXCEEDED', metrics: Record<string, unknown>): void {
    this.db
      .prepare('INSERT INTO execution_resources (run_id, kind, metrics_json, created_at) VALUES (?, ?, ?, ?)')
      .run(runId ?? null, kind, JSON.stringify(metrics), isoNow(this.clock));
  } // prettier-ignore

  resources(runId: string): { kind: string; metrics: Record<string, unknown>; createdAt: string }[] {
    return (this.db.prepare('SELECT * FROM execution_resources WHERE run_id = ? ORDER BY id').all(runId) as Row[]).map((r) => ({
      kind: String(r.kind),
      metrics: JSON.parse(String(r.metrics_json)) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
  } // prettier-ignore

  attest(a: Omit<Attestation, 'createdAt'>): void {
    this.db
      .prepare('INSERT OR IGNORE INTO isolation_attestations (run_id, profile, adapter, verified, policy_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(a.runId, a.profile, a.adapter, a.verified ? 1 : 0, JSON.stringify(a.policy), isoNow(this.clock));
  } // prettier-ignore

  attestation(runId: string): Attestation | undefined {
    const r = this.db.prepare('SELECT * FROM isolation_attestations WHERE run_id = ?').get(runId) as Row | undefined;
    return r
      ? { runId: String(r.run_id), profile: r.profile as Attestation['profile'], adapter: String(r.adapter), verified: r.verified === 1, policy: JSON.parse(String(r.policy_json)) as Record<string, unknown>, createdAt: String(r.created_at) }
      : undefined;
  } // prettier-ignore

  recordProcess(p: Omit<RunProcess, 'createdAt'>): void {
    this.db
      .prepare('INSERT OR IGNORE INTO run_processes (run_id, pid, started_at_ms, group_id, containment, platform, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(p.runId, p.pid, p.startedAtMs ?? null, p.groupId ?? null, p.containment, p.platform, isoNow(this.clock));
  } // prettier-ignore

  process(runId: string): RunProcess | undefined {
    const r = this.db.prepare('SELECT * FROM run_processes WHERE run_id = ?').get(runId) as Row | undefined;
    if (!r) return undefined;
    return {
      runId: String(r.run_id),
      pid: Number(r.pid),
      ...(r.started_at_ms !== null ? { startedAtMs: Number(r.started_at_ms) } : {}),
      ...(str(r.group_id) ? { groupId: str(r.group_id) } : {}),
      containment: String(r.containment),
      platform: String(r.platform),
      createdAt: String(r.created_at),
    };
  }
}
