import fs from 'node:fs';
import { candidatePolicyViolations } from '../automation/candidates.js';
import type { ProjectConfig } from '../config/schema.js';
import { isTerminalRunStatus, type Run, type RunStatus } from '../domain/run.js';
import { git, statusPorcelain, worktreeTreeHash } from '../git/git.js';
import { resumeRefName } from '../git/checkpoint.js';
import type { Task } from '../domain/task.js';
import { staticChecks } from '../supervisor/deterministic-checks.js';
import type { Store } from '../storage/store.js';

/** Terminal statuses a run may be resumed from (DC-V2-04 §3). Active/unknown/other-terminal runs are refused. */
export const RESUMABLE_RUN_STATUSES: readonly RunStatus[] = ['FAILED', 'TIMED_OUT', 'INTERRUPTED'];

export type ResumePreview = {
  sourceRunId: string;
  projectId: string;
  taskId: string;
  taskSpecHash: string;
  /** The task's current spec hash, if the task still exists. Differs from taskSpecHash on drift. */
  currentTaskSpecHash?: string;
  sourceStatus: RunStatus;
  eligible: boolean;
  blockers: string[];
  baseCommit?: string;
  worktreePath?: string;
  worktreeExists: boolean;
  /** Current HEAD of the worktree (may be ahead of baseCommit if Claude committed during the run). */
  headCommit?: string;
  commitsAheadOfBase: number;
  staged: number;
  unstaged: number;
  untracked: number;
  /** Total files changed vs. baseCommit, from the run's recorded changes (0 = empty run). */
  filesChanged: number;
  /** Secret/protected/symlink/oversize violations that would block checkpoint creation. */
  policyViolations: string[];
  /** Informational: this run's own task scope/protected-path checks (not confirm-blocking by themselves). */
  scopeViolations: string[];
  protectedPathViolations: string[];
  /** The worktree changed since the run recorded its changes; checkpointing would be refused. */
  driftDetected: boolean;
  alreadyResumed?: { newRunId: string };
  plannedRefName: string;
};

/** Side-effect-free report for `devcontrol run resume --dry-run` (DC-V2-04 §2). */
export async function previewResume(store: Store, project: ProjectConfig, run: Run, task?: Task): Promise<ResumePreview> {
  const blockers: string[] = [];
  const alreadyResumed = store.resumes.bySourceRun(run.id);
  if (alreadyResumed) blockers.push(`already resumed as run ${alreadyResumed.newRunId}`);

  if (!RESUMABLE_RUN_STATUSES.includes(run.status)) {
    blockers.push(
      isTerminalRunStatus(run.status)
        ? `run status is ${run.status}; only ${RESUMABLE_RUN_STATUSES.join('/')} runs may be resumed`
        : `run is still active (${run.status}); stop it first`,
    );
  }

  const worktreeExists = Boolean(run.workspacePath && fs.existsSync(run.workspacePath));
  if (!run.workspacePath || !worktreeExists) blockers.push('run worktree is missing on disk');
  if (!run.baseCommit) blockers.push('run has no recorded base commit');

  if (task && task.specHash !== run.taskSpecHash) {
    blockers.push(
      `task spec changed since this run started (run used ${run.taskSpecHash.slice(0, 12)}, task is now ${task.specHash.slice(0, 12)}); re-import and start fresh instead`,
    );
  } else if (!task) {
    blockers.push('task no longer exists');
  }

  const changes = store.runs.getChanges(run.id);
  if (!changes || !changes.treeHash || !changes.headCommit || changes.baseCommit !== run.baseCommit) {
    blockers.push('source run has no complete, consistent final Git snapshot; cannot safely resume');
  }
  const policyViolations = changes ? candidatePolicyViolations(run, store, project) : [];
  if (policyViolations.length) blockers.push(`policy violation: ${policyViolations.join('; ')}`);

  let scopeViolations: string[] = [];
  let protectedPathViolations: string[] = [];
  if (task) {
    const checks = staticChecks(store, run, task);
    const scope = checks.find((c) => c.kind === 'SCOPE_PATHS');
    if (scope?.status === 'FAIL') scopeViolations = scope.detail.replace(/^outside scopePaths: /, '').split(', ');
    const protected_ = checks.find((c) => c.kind === 'PROTECTED_PATHS');
    if (protected_?.status === 'FAIL')
      protectedPathViolations = protected_.detail.replace(/^protected paths modified: /, '').split(', ');
  }

  let headCommit: string | undefined;
  let commitsAheadOfBase = 0;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let driftDetected = false;
  if (worktreeExists && run.workspacePath) {
    try {
      headCommit = (await git(run.workspacePath, ['rev-parse', 'HEAD'])).stdout.trim();
      if (changes?.headCommit && changes.headCommit !== headCommit) {
        driftDetected = true;
        blockers.push('source run HEAD changed since its final snapshot; resume refused');
      }
      if (run.baseCommit) {
        try {
          await git(run.workspacePath, ['merge-base', '--is-ancestor', run.baseCommit, headCommit]);
        } catch {
          blockers.push('source run HEAD is not descended from its recorded base commit');
        }
      }
      if (run.baseCommit && headCommit !== run.baseCommit) {
        commitsAheadOfBase = Number(
          (await git(run.workspacePath, ['rev-list', '--count', `${run.baseCommit}..${headCommit}`])).stdout.trim(),
        );
      }
      for (const entry of await statusPorcelain(run.workspacePath)) {
        if (entry.code === '??') untracked++;
        else {
          if (entry.code[0] !== ' ') staged++;
          if (entry.code[1] !== ' ') unstaged++;
        }
      }
      if (changes?.treeHash) {
        const liveTree = await worktreeTreeHash(run.workspacePath);
        if (liveTree !== changes.treeHash) {
          driftDetected = true;
          blockers.push('worktree changed since the run finished (preview is stale); re-run --dry-run before confirming');
        }
      }
    } catch (err) {
      blockers.push(`could not inspect worktree: ${(err as Error).message}`);
    }
  }

  const filesChanged = changes?.files.length ?? 0;

  return {
    sourceRunId: run.id,
    projectId: run.projectId,
    taskId: run.taskId,
    taskSpecHash: run.taskSpecHash,
    currentTaskSpecHash: task?.specHash,
    sourceStatus: run.status,
    eligible: blockers.length === 0,
    blockers,
    baseCommit: run.baseCommit,
    worktreePath: run.workspacePath,
    worktreeExists,
    headCommit,
    commitsAheadOfBase,
    staged,
    unstaged,
    untracked,
    filesChanged,
    policyViolations,
    scopeViolations,
    protectedPathViolations,
    driftDetected,
    alreadyResumed: alreadyResumed ? { newRunId: alreadyResumed.newRunId } : undefined,
    plannedRefName: resumeRefName(run.id),
  };
}
