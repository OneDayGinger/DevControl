import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config/schema.js';
import { type CriterionVerdict, type OperatorAction, type OperatorActor } from '../domain/operator-action.js';
import type { Run } from '../domain/run.js';
import type { Task } from '../domain/task.js';
import { hashSpec, normalizeSpec } from '../parser/markdown-task.js';
import type { Store } from '../storage/store.js';
import { InvalidTransitionError, NotFoundError, ValidationError } from '../util/errors.js';

export const MAX_NOTE_LENGTH = 4000;

export type TaskRef = { task: string; projectId?: string };
export type TaskDecision = { task: Task; action: OperatorAction };

/**
 * Human decisions on tasks. CLI and daemon (dashboard) both call these functions, so the
 * rules, the transaction and the audit record are identical whichever surface is used.
 *
 * Approval only changes Task status to COMPLETED. It never merges, rebases or otherwise
 * touches git — the run's worktree branch stays as it is.
 */
export class TaskService {
  constructor(private readonly store: Store) {}

  /** AWAITING_REVIEW -> COMPLETED. Any other status (including COMPLETED) is a 409 conflict. */
  approve(ref: TaskRef, actor: OperatorActor): TaskDecision {
    return this.store.transaction(() => {
      const task = this.store.tasks.resolve(ref.task, ref.projectId);
      if (task.status !== 'AWAITING_REVIEW') {
        throw new InvalidTransitionError(
          `Task ${task.id} is ${task.status}; only AWAITING_REVIEW tasks (with a succeeded run) can be approved`,
          { status: task.status },
        );
      }
      const latest = this.latestRun(task);
      const updated = this.store.tasks.setStatus(task.projectId, task.id, 'COMPLETED');
      const action = this.store.actions.append({
        projectId: task.projectId,
        taskId: task.id,
        runId: latest?.id,
        kind: 'APPROVE',
        actor,
        payload: {
          fromStatus: task.status,
          toStatus: 'COMPLETED',
          specHash: task.specHash,
          latestRunStatus: latest?.status,
          gitMerge: false,
        },
      });
      return { task: updated, action };
    });
  }

  /** Back to READY (e.g. review rejected, or a completed task must be redone). */
  reopen(ref: TaskRef, actor: OperatorActor, reason?: string): TaskDecision {
    return this.store.transaction(() => {
      const task = this.store.tasks.resolve(ref.task, ref.projectId);
      if (task.status === 'IN_PROGRESS') {
        throw new InvalidTransitionError(`Task ${task.id} has an active run; stop it before reopening`);
      }
      const updated = this.store.tasks.setStatus(task.projectId, task.id, 'READY');
      const action = this.store.actions.append({
        projectId: task.projectId,
        taskId: task.id,
        kind: 'REOPEN',
        actor,
        payload: { fromStatus: task.status, toStatus: updated.status, ...(reason ? { reason } : {}) },
      });
      return { task: updated, action };
    });
  }

  /** Free-text note. Context only: never executed or forwarded to Claude. */
  addNote(ref: TaskRef & { runId?: string }, actor: OperatorActor, text: string): OperatorAction {
    const body = text.trim();
    if (!body) throw new ValidationError('Note text is empty');
    if (body.length > MAX_NOTE_LENGTH)
      throw new ValidationError(`Note exceeds ${MAX_NOTE_LENGTH} characters`);
    return this.store.transaction(() => {
      const task = this.store.tasks.resolve(ref.task, ref.projectId);
      const runId = ref.runId ? this.requireRunOf(task, ref.runId).id : undefined;
      return this.store.actions.append({
        projectId: task.projectId,
        taskId: task.id,
        runId,
        kind: 'NOTE',
        actor,
        payload: { text: body },
      });
    });
  }

  /** Manual verdict on one acceptance criterion of the task, for a specific run. */
  markCriterion(
    ref: TaskRef & { runId: string },
    actor: OperatorActor,
    index: number,
    verdict: CriterionVerdict,
  ): OperatorAction {
    return this.store.transaction(() => {
      const task = this.store.tasks.resolve(ref.task, ref.projectId);
      const run = this.requireRunOf(task, ref.runId);
      const criterion = task.acceptanceCriteria[index];
      if (!Number.isInteger(index) || criterion === undefined) {
        throw new ValidationError(`Task ${task.id} has no acceptance criterion #${index}`);
      }
      return this.store.actions.append({
        projectId: task.projectId,
        taskId: task.id,
        runId: run.id,
        kind: 'CRITERION_MARK',
        actor,
        payload: { index, criterion, verdict },
      });
    });
  }

  /** Everything a task page needs: spec, drift check against the file on disk, runs, decisions. */
  detail(ref: TaskRef, config: AppConfig) {
    const task = this.store.tasks.resolve(ref.task, ref.projectId);
    const file = path.join(config.home, task.specPath);
    let onDiskHash: string | null;
    try {
      onDiskHash = hashSpec(normalizeSpec(fs.readFileSync(file, 'utf8')));
    } catch {
      onDiskHash = null;
    }
    return {
      task,
      unmetDependencies: this.store.tasks.unmetDependencies(task),
      specFile: {
        path: task.specPath,
        importedHash: task.specHash,
        onDiskHash,
        missing: onDiskHash === null,
        changedSinceImport: onDiskHash !== null && onDiskHash !== task.specHash,
      },
      runs: this.store.runs.list({ projectId: task.projectId, taskId: task.id, limit: 200 }),
      actions: this.store.actions.list(task.projectId, task.id),
    };
  }

  private latestRun(task: Task): Run | undefined {
    return this.store.runs.list({ projectId: task.projectId, taskId: task.id, limit: 1 })[0];
  }

  private requireRunOf(task: Task, runId: string): Run {
    const run = this.store.runs.resolve(runId);
    if (run.projectId !== task.projectId || run.taskId !== task.id) {
      throw new NotFoundError(`Run ${runId} does not belong to task ${task.projectId}/${task.id}`);
    }
    return run;
  }
}
