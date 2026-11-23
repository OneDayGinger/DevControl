import { ConflictError, NotFoundError } from '../util/errors.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { isUniqueViolation, type DB } from './database.js';

/** Audit link between a resumed run's immutable checkpoint and the new run it started (DC-V2-04). */
export type RunResume = {
  id: number;
  sourceRunId: string;
  newRunId: string;
  checkpointCommit: string;
  checkpointTree: string;
  refName: string;
  filesChanged: number;
  confirmedBy: string;
  createdAt: string;
};

type RunResumeRow = {
  id: number;
  source_run_id: string;
  new_run_id: string;
  checkpoint_commit: string;
  checkpoint_tree: string;
  ref_name: string;
  files_changed: number;
  confirmed_by: string;
  created_at: string;
};

const toRunResume = (r: RunResumeRow): RunResume => ({
  id: r.id,
  sourceRunId: r.source_run_id,
  newRunId: r.new_run_id,
  checkpointCommit: r.checkpoint_commit,
  checkpointTree: r.checkpoint_tree,
  refName: r.ref_name,
  filesChanged: r.files_changed,
  confirmedBy: r.confirmed_by,
  createdAt: r.created_at,
});

export type RecordResumeInput = {
  sourceRunId: string;
  newRunId: string;
  checkpointCommit: string;
  checkpointTree: string;
  refName: string;
  filesChanged: number;
  confirmedBy: string;
};

/**
 * One row per source run: the database-enforced `UNIQUE(source_run_id)` is the idempotency gate
 * that stops two racing or retried resume requests from starting two Claude processes for the
 * same stuck run (DC-V2-04 §5/§7). Callers insert this inside the same transaction that creates
 * the new run row, so both commit or both roll back together.
 */
export class ResumeRepository {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  record(input: RecordResumeInput): RunResume {
    try {
      this.db
        .prepare(
          `INSERT INTO run_resumes (source_run_id, new_run_id, checkpoint_commit, checkpoint_tree, ref_name,
             files_changed, confirmed_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.sourceRunId,
          input.newRunId,
          input.checkpointCommit,
          input.checkpointTree,
          input.refName,
          input.filesChanged,
          input.confirmedBy,
          isoNow(this.clock),
        );
    } catch (err) {
      if (isUniqueViolation(err, 'run_resumes.source_run_id')) {
        const existing = this.bySourceRun(input.sourceRunId);
        throw new ConflictError(
          `Run ${input.sourceRunId} was already resumed as run ${existing?.newRunId ?? '(unknown)'}`,
          { sourceRunId: input.sourceRunId, newRunId: existing?.newRunId },
        );
      }
      throw err;
    }
    const created = this.bySourceRun(input.sourceRunId);
    if (!created) throw new NotFoundError(`Resume record not found for source run ${input.sourceRunId}`);
    return created;
  }

  bySourceRun(sourceRunId: string): RunResume | undefined {
    const row = this.db
      .prepare<[string], RunResumeRow>('SELECT * FROM run_resumes WHERE source_run_id = ?')
      .get(sourceRunId);
    return row ? toRunResume(row) : undefined;
  }

  byNewRun(newRunId: string): RunResume | undefined {
    const row = this.db
      .prepare<[string], RunResumeRow>('SELECT * FROM run_resumes WHERE new_run_id = ?')
      .get(newRunId);
    return row ? toRunResume(row) : undefined;
  }
}
