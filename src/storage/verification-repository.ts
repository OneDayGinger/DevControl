import { ConflictError, NotFoundError } from '../util/errors.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { immediate, isUniqueViolation, type DB } from './database.js';

/**
 * DC-V2-05: independent verification checkpoints and append-only reports. Separate from
 * `review-repository.ts` (GPT Supervisor) and `resume-repository.ts` (DC-V2-04 resume) — this
 * is DevControl's own deterministic verdict on a terminal run, bound to an immutable snapshot,
 * never influenced by Claude's or GPT's text.
 */

export const INDEPENDENT_VERIFICATION_STATUSES = ['RUNNING', 'PASS', 'FAIL', 'BLOCKED', 'INCONCLUSIVE'] as const;
export type IndependentVerificationStatus = (typeof INDEPENDENT_VERIFICATION_STATUSES)[number];

export type VerificationCheckpointRecord = {
  runId: string;
  checkpointCommit: string;
  checkpointTree: string;
  refName: string;
  filesChanged: number;
  createdAt: string;
};

export type IndependentCheckResult = {
  name: string;
  command: string[];
  status: 'PASS' | 'FAIL' | 'BLOCKED' | 'INCONCLUSIVE';
  detail: string;
  exitCode?: number;
  durationMs?: number;
  outputTail?: string;
};

export type IndependentVerification = {
  id: string;
  runId: string;
  status: IndependentVerificationStatus;
  fingerprint: string;
  checkpointCommit?: string;
  checkpointTree?: string;
  policyVersion: string;
  policyHash?: string;
  commands?: { name: string; run: string[]; timeoutSeconds: number }[];
  checks?: IndependentCheckResult[];
  blockReason?: string;
  blockDetail?: string;
  actor: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  createdAt: string;
  updatedAt: string;
};

type CheckpointRow = {
  run_id: string;
  checkpoint_commit: string;
  checkpoint_tree: string;
  ref_name: string;
  files_changed: number;
  created_at: string;
};

const toCheckpoint = (r: CheckpointRow): VerificationCheckpointRecord => ({
  runId: r.run_id,
  checkpointCommit: r.checkpoint_commit,
  checkpointTree: r.checkpoint_tree,
  refName: r.ref_name,
  filesChanged: r.files_changed,
  createdAt: r.created_at,
});

type VerificationRow = {
  id: string;
  run_id: string;
  status: IndependentVerificationStatus;
  fingerprint: string;
  checkpoint_commit: string | null;
  checkpoint_tree: string | null;
  policy_version: string;
  policy_hash: string | null;
  commands_json: string | null;
  checks_json: string | null;
  block_reason: string | null;
  block_detail: string | null;
  actor: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  created_at: string;
  updated_at: string;
};

const n = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

const toVerification = (r: VerificationRow): IndependentVerification => ({
  id: r.id,
  runId: r.run_id,
  status: r.status,
  fingerprint: r.fingerprint,
  checkpointCommit: n(r.checkpoint_commit),
  checkpointTree: n(r.checkpoint_tree),
  policyVersion: r.policy_version,
  policyHash: n(r.policy_hash),
  commands: r.commands_json ? (JSON.parse(r.commands_json) as IndependentVerification['commands']) : undefined,
  checks: r.checks_json ? (JSON.parse(r.checks_json) as IndependentCheckResult[]) : undefined,
  blockReason: n(r.block_reason),
  blockDetail: n(r.block_detail),
  actor: r.actor,
  startedAt: r.started_at,
  endedAt: n(r.ended_at),
  durationMs: n(r.duration_ms),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export type StartVerificationInput = {
  id: string;
  runId: string;
  fingerprint: string;
  policyVersion: string;
  actor: string;
  projectPlanId?: string;
};

export type FinishVerificationInput = {
  status: Exclude<IndependentVerificationStatus, 'RUNNING'>;
  checkpointCommit?: string;
  checkpointTree?: string;
  policyHash?: string;
  commandsJson?: string;
  checksJson?: string;
  blockReason?: string;
  blockDetail?: string;
  endedAt: string;
  durationMs: number;
};

export class VerificationRepository {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  // ---------------------------------------------------------------- checkpoints
  checkpointBySourceRun(runId: string): VerificationCheckpointRecord | undefined {
    const row = this.db
      .prepare<[string], CheckpointRow>('SELECT * FROM verification_checkpoints WHERE run_id = ?')
      .get(runId);
    return row ? toCheckpoint(row) : undefined;
  }

  /** Idempotent: a racing writer that lost the insert gets back the row that won. */
  recordCheckpoint(input: {
    runId: string;
    checkpointCommit: string;
    checkpointTree: string;
    refName: string;
    filesChanged: number;
  }): VerificationCheckpointRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO verification_checkpoints (run_id, checkpoint_commit, checkpoint_tree, ref_name, files_changed, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(input.runId, input.checkpointCommit, input.checkpointTree, input.refName, input.filesChanged, isoNow(this.clock));
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
    return this.checkpointBySourceRun(input.runId) as VerificationCheckpointRecord;
  } // prettier-ignore

  // ---------------------------------------------------------------- verification attempts
  /** Inserts the RUNNING row. Throws ConflictError if one is already active for this run. */
  start(input: StartVerificationInput): IndependentVerification {
    const now = isoNow(this.clock);
    try {
      immediate(this.db, () => {
        const owner = this.db.prepare("SELECT plan_id FROM project_plan_executions WHERE status='RUNNING'").get() as { plan_id: string } | undefined;
        if (owner && owner.plan_id !== input.projectPlanId) throw new ConflictError('Independent verification slot is reserved by a project plan');
        const other = this.db.prepare("SELECT run_id, id FROM independent_verifications WHERE status = 'RUNNING' AND run_id <> ? LIMIT 1").get(input.runId) as { run_id: string; id: string } | undefined;
        if (other) throw new ConflictError(`Independent verification slot busy (run ${other.run_id}); inspect the active report and explicitly retry later`, { verificationId: other.id });
        this.db
          .prepare(
            `INSERT INTO independent_verifications
               (id, run_id, status, fingerprint, policy_version, actor, started_at, created_at, updated_at)
             VALUES (?, ?, 'RUNNING', ?, ?, ?, ?, ?, ?)`,
          )
          .run(input.id, input.runId, input.fingerprint, input.policyVersion, input.actor, now, now, now);
      });
    } catch (err) {
      if (isUniqueViolation(err, 'independent_verifications.run_id')) {
        const active = this.active(input.runId);
        throw new ConflictError(
          `An independent verification for run ${input.runId} is already in progress${active ? ` (started ${active.startedAt})` : ''}`,
          { reason: 'ALREADY_IN_PROGRESS', verificationId: active?.id },
        );
      }
      throw err;
    }
    return this.require(input.id);
  }

  /** The in-progress attempt for a run, if any (used for single-flight and staleness recovery). */
  active(runId: string): IndependentVerification | undefined {
    const row = this.db
      .prepare<[string], VerificationRow>(`SELECT * FROM independent_verifications WHERE run_id = ? AND status = 'RUNNING'`)
      .get(runId);
    return row ? toVerification(row) : undefined;
  }

  /** Moves a RUNNING row to its terminal state. The only update the schema permits. */
  finish(id: string, patch: FinishVerificationInput): IndependentVerification {
    this.db
      .prepare(
        `UPDATE independent_verifications
           SET status = ?, checkpoint_commit = ?, checkpoint_tree = ?, policy_hash = ?, commands_json = ?,
               checks_json = ?, block_reason = ?, block_detail = ?, ended_at = ?, duration_ms = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.checkpointCommit ?? null,
        patch.checkpointTree ?? null,
        patch.policyHash ?? null,
        patch.commandsJson ?? null,
        patch.checksJson ?? null,
        patch.blockReason ?? null,
        patch.blockDetail ?? null,
        patch.endedAt,
        patch.durationMs,
        isoNow(this.clock),
        id,
      );
    return this.require(id);
  }

  require(id: string): IndependentVerification {
    const row = this.db.prepare<[string], VerificationRow>('SELECT * FROM independent_verifications WHERE id = ?').get(id);
    if (!row) throw new NotFoundError(`Independent verification ${id} not found`);
    return toVerification(row);
  }

  listForRun(runId: string): IndependentVerification[] {
    const rows = this.db
      .prepare<[string], VerificationRow>('SELECT * FROM independent_verifications WHERE run_id = ? ORDER BY created_at DESC')
      .all(runId);
    return rows.map(toVerification);
  }

  latestForRun(runId: string): IndependentVerification | undefined {
    return this.listForRun(runId)[0];
  }
}
