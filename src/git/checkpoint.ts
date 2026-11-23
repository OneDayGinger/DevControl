import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { candidatePolicyViolations, casRef, readRef, SnapshotError } from '../automation/candidates.js';
import type { ProjectConfig } from '../config/schema.js';
import { isTerminalRunStatus, type Run, type RunChanges } from '../domain/run.js';
import { git } from './git.js';
import type { Store } from '../storage/store.js';

/**
 * Immutable checkpoint commits for `devcontrol run resume` (DC-V2-04) and `devcontrol run verify
 * --independent` (DC-V2-05). Same technique as the Phase 4 candidate mechanism
 * (`automation/candidates.ts`): a throw-away index + `write-tree` + `commit-tree`, with the ref
 * created/adopted by compare-and-swap `update-ref`. This never touches the source run's
 * worktree index, HEAD, or any branch (incl. main) — it only reads the worktree and writes new,
 * separately-named git objects/refs. Unlike candidates, a checkpoint has no automation plan to
 * belong to, so each purpose gets its own ref namespace and storage table (`run_resumes` /
 * `verification_checkpoints`) instead of `candidate_snapshots`.
 */

export const resumeRefName = (runId: string): string => `refs/devcontrol/resume/${runId}`;
export const verifyRefName = (runId: string): string => `refs/devcontrol/verify/${runId}`;

export type ResumeCheckpoint = {
  runId: string;
  baseCommit: string;
  checkpointCommit: string;
  treeHash: string;
  refName: string;
  filesChanged: number;
};

export type VerificationCheckpoint = {
  runId: string;
  checkpointCommit: string;
  treeHash: string;
  refName: string;
  filesChanged: number;
};

/** Shared preconditions: worktree/base commit present, changes recorded, no policy violation, HEAD consistent. */
async function validateSourceRun(store: Store, run: Run, project: ProjectConfig): Promise<{ ws: string; head: string; changes: RunChanges }> {
  const ws = run.workspacePath;
  const changes = store.runs.getChanges(run.id);
  if (!ws || !fs.existsSync(ws) || !run.baseCommit) {
    throw new SnapshotError('SNAPSHOT_FAILED', 'run worktree or its base commit are missing');
  }
  if (!changes) {
    throw new SnapshotError('SNAPSHOT_FAILED', 'no recorded changes for this run (it may still be active)');
  }
  const violations = candidatePolicyViolations(run, store, project);
  if (violations.length) throw new SnapshotError('POLICY_VIOLATION', violations.join('; '));
  if (!changes.treeHash || !changes.headCommit || changes.baseCommit !== run.baseCommit) {
    throw new SnapshotError('REVIEW_STALE', 'source run has incomplete or inconsistent recorded Git state');
  }
  const head = (await git(ws, ['rev-parse', 'HEAD'])).stdout.trim();
  if (head !== changes.headCommit) {
    throw new SnapshotError('REVIEW_STALE', 'source run HEAD changed after its final snapshot');
  }
  try {
    await git(ws, ['merge-base', '--is-ancestor', run.baseCommit, head]);
  } catch {
    throw new SnapshotError('REVIEW_STALE', 'source run HEAD no longer descends from its recorded base commit');
  }
  return { ws, head, changes };
} // prettier-ignore

/**
 * Writes the worktree's exact current content (committed + staged + unstaged + untracked,
 * deletes/renames included) into a tree object via a throw-away index, rejecting a tree/HEAD
 * that drifted from the recorded snapshot and any symlink/submodule entry among the changed
 * files. The worktree's real index and HEAD are never touched.
 */
async function snapshotTree(ws: string, head: string, changes: RunChanges): Promise<string> {
  const tmpIndex = path.join(os.tmpdir(), `devcontrol-checkpoint-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    await git(ws, ['read-tree', 'HEAD'], env);
    await git(ws, ['add', '-A', '--', '.'], env); // .gitignore'd files are excluded
    const tree = (await git(ws, ['write-tree'], env)).stdout.trim();
    if (changes.treeHash && tree !== changes.treeHash) {
      throw new SnapshotError(
        'REVIEW_STALE',
        'the worktree changed since the run finished (preview/capture mismatch); refusing to checkpoint it',
      );
    }
    // Symlinks (120000) and submodules (160000) are refused, same as candidate snapshots.
    const staged = (await git(ws, ['ls-files', '-s', '-z'], env)).stdout.split('\0').filter(Boolean);
    const changed = new Set(changes.files.map((f) => f.path));
    const odd = staged
      .map((l) => /^(\d+) [0-9a-f]+ \d\t(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => Boolean(m) && changed.has((m as RegExpExecArray)[2] as string))
      .filter((m) => m[1] === '120000' || m[1] === '160000')
      .map((m) => `${m[1] === '120000' ? 'symlink' : 'submodule'}: ${m[2]}`);
    if (odd.length) throw new SnapshotError('POLICY_VIOLATION', odd.join('; '));

    // Reject an intervening Git history change even if the file tree still matches.
    if ((await git(ws, ['rev-parse', 'HEAD'])).stdout.trim() !== head) {
      throw new SnapshotError('REVIEW_STALE', 'source run HEAD changed during checkpoint capture');
    }
    return tree;
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
} // prettier-ignore

async function commitCheckpoint(ws: string, tree: string, head: string, label: string, runId: string): Promise<string> {
  return (
    await git(ws, ['commit-tree', tree, '-p', head, '-m', `${label}\n\nrun ${runId}\n`], {
      GIT_AUTHOR_NAME: 'DevControl',
      GIT_AUTHOR_EMAIL: 'devcontrol@localhost',
      GIT_COMMITTER_NAME: 'DevControl',
      GIT_COMMITTER_EMAIL: 'devcontrol@localhost',
    })
  ).stdout.trim();
} // prettier-ignore

/** Create-only `update-ref`, adopting a ref a previous crashed attempt already wrote for this exact commit. */
async function adoptRef(repoPath: string, refName: string, commit: string, tree: string, head: string, runId: string): Promise<string> {
  try {
    await casRef(repoPath, refName, commit, undefined); // create-only
  } catch (err) {
    // Crash recovery: a previous attempt may have written the ref but not the DB row.
    // Adopt it only when it is exactly this run's checkpoint (same tree, parent and run id).
    if (!(await isOwnCheckpoint(repoPath, refName, tree, head, runId))) throw err;
  }
  return (await readRef(repoPath, refName)) as string;
} // prettier-ignore

/**
 * Snapshots a terminal run's worktree into one immutable commit, without mutating the
 * worktree's real index or HEAD. Idempotent: calling it again for the same run returns the
 * same checkpoint (recovers a ref a previous crashed attempt wrote, or simply re-reads the
 * already-recorded one).
 */
export async function createResumeCheckpoint(
  store: Store,
  o: { run: Run; project: ProjectConfig },
): Promise<ResumeCheckpoint> {
  const existing = store.resumes.bySourceRun(o.run.id);
  if (existing) {
    return {
      runId: o.run.id,
      baseCommit: o.run.baseCommit as string,
      checkpointCommit: existing.checkpointCommit,
      treeHash: existing.checkpointTree,
      refName: existing.refName,
      filesChanged: existing.filesChanged,
    };
  }
  if (!['FAILED', 'TIMED_OUT', 'INTERRUPTED'].includes(o.run.status)) {
    throw new SnapshotError('REVIEW_STALE', 'source run is not in a resumable terminal state');
  }
  const { ws, head, changes } = await validateSourceRun(store, o.run, o.project);
  const tree = await snapshotTree(ws, head, changes);
  const commit = await commitCheckpoint(ws, tree, head, 'DevControl resume checkpoint', o.run.id);
  const refName = resumeRefName(o.run.id);
  const adopted = await adoptRef(o.project.repoPath, refName, commit, tree, head, o.run.id);
  return { runId: o.run.id, baseCommit: o.run.baseCommit as string, checkpointCommit: adopted, treeHash: tree, refName, filesChanged: changes.files.length };
} // prettier-ignore

/**
 * DC-V2-05: same immutable-commit technique as `createResumeCheckpoint`, but for independent
 * verification — any terminal run (including SUCCEEDED), not only resumable ones — and recorded
 * in `verification_checkpoints` instead of `run_resumes`. Idempotent per run: a cached checkpoint
 * is reused (and reported) by every later independent verification attempt of the same run, so
 * repeated attempts are provably checking the exact same pinned source.
 */
export async function createVerificationCheckpoint(
  store: Store,
  o: { run: Run; project: ProjectConfig },
): Promise<VerificationCheckpoint> {
  const existing = store.verifications.checkpointBySourceRun(o.run.id);
  if (existing) {
    return {
      runId: o.run.id,
      checkpointCommit: existing.checkpointCommit,
      treeHash: existing.checkpointTree,
      refName: existing.refName,
      filesChanged: existing.filesChanged,
    };
  }
  if (!isTerminalRunStatus(o.run.status)) {
    throw new SnapshotError('REVIEW_STALE', 'source run is not terminal');
  }
  const { ws, head, changes } = await validateSourceRun(store, o.run, o.project);
  const tree = await snapshotTree(ws, head, changes);
  const commit = await commitCheckpoint(ws, tree, head, 'DevControl independent verification checkpoint', o.run.id);
  const refName = verifyRefName(o.run.id);
  const adopted = await adoptRef(o.project.repoPath, refName, commit, tree, head, o.run.id);
  const recorded = store.verifications.recordCheckpoint({
    runId: o.run.id,
    checkpointCommit: adopted,
    checkpointTree: tree,
    refName,
    filesChanged: changes.files.length,
  });
  return { runId: recorded.runId, checkpointCommit: recorded.checkpointCommit, treeHash: recorded.checkpointTree, refName: recorded.refName, filesChanged: recorded.filesChanged };
} // prettier-ignore

/** True when `ref` is the DevControl checkpoint of `runId` with exactly this tree and parent. */
async function isOwnCheckpoint(repo: string, ref: string, tree: string, parent: string, runId: string): Promise<boolean> {
  const commit = await readRef(repo, ref);
  if (!commit) return false;
  const out = (await git(repo, ['show', '-s', '--format=%T%n%P%n%an%n%B', commit]).catch(() => ({ stdout: '' }))).stdout.split('\n');
  return out[0] === tree && out[1] === parent && out[2] === 'DevControl' && out.slice(3).join('\n').includes(`run ${runId}`);
} // prettier-ignore
