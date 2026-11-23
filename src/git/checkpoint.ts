import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { candidatePolicyViolations, casRef, readRef, SnapshotError } from '../automation/candidates.js';
import type { ProjectConfig } from '../config/schema.js';
import type { Run } from '../domain/run.js';
import { git } from './git.js';
import type { Store } from '../storage/store.js';

/**
 * Immutable checkpoint commits for `devcontrol run resume` (DC-V2-04). Same technique as the
 * Phase 4 candidate mechanism (`automation/candidates.ts`): a throw-away index + `write-tree` +
 * `commit-tree`, with the ref created/adopted by compare-and-swap `update-ref`. This never
 * touches the source run's worktree index, HEAD, or any branch (incl. main) — it only reads the
 * worktree and writes new, separately-named git objects/refs. Unlike candidates, a checkpoint
 * has no automation plan to belong to, so it gets its own ref namespace and storage table
 * (`run_resumes`) instead of `candidate_snapshots`.
 */

export const resumeRefName = (runId: string): string => `refs/devcontrol/resume/${runId}`;

export type ResumeCheckpoint = {
  runId: string;
  baseCommit: string;
  checkpointCommit: string;
  treeHash: string;
  refName: string;
  filesChanged: number;
};

/**
 * Snapshots a terminal run's worktree (committed + staged + unstaged + untracked source
 * changes, deletes and renames included) into one immutable commit, without mutating the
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
  const ws = o.run.workspacePath;
  const changes = store.runs.getChanges(o.run.id);
  if (!ws || !fs.existsSync(ws) || !o.run.baseCommit) {
    throw new SnapshotError('SNAPSHOT_FAILED', 'run worktree or its base commit are missing');
  }
  if (!changes) {
    throw new SnapshotError('SNAPSHOT_FAILED', 'no recorded changes for this run (it may still be active)');
  }
  const violations = candidatePolicyViolations(o.run, store, o.project);
  if (violations.length) throw new SnapshotError('POLICY_VIOLATION', violations.join('; '));
  if (!['FAILED', 'TIMED_OUT', 'INTERRUPTED'].includes(o.run.status)) {
    throw new SnapshotError('REVIEW_STALE', 'source run is not in a resumable terminal state');
  }
  if (!changes.treeHash || !changes.headCommit || changes.baseCommit !== o.run.baseCommit) {
    throw new SnapshotError('REVIEW_STALE', 'source run has incomplete or inconsistent recorded Git state');
  }
  const head = (await git(ws, ['rev-parse', 'HEAD'])).stdout.trim();
  if (head !== changes.headCommit) {
    throw new SnapshotError('REVIEW_STALE', 'source run HEAD changed after its final snapshot');
  }
  try {
    await git(ws, ['merge-base', '--is-ancestor', o.run.baseCommit, head]);
  } catch {
    throw new SnapshotError('REVIEW_STALE', 'source run HEAD no longer descends from its recorded base commit');
  }

  const tmpIndex = path.join(os.tmpdir(), `devcontrol-resume-${crypto.randomUUID()}`);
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
    const commit = (
      await git(ws, ['commit-tree', tree, '-p', head, '-m', `DevControl resume checkpoint\n\nrun ${o.run.id}\n`], {
        GIT_AUTHOR_NAME: 'DevControl',
        GIT_AUTHOR_EMAIL: 'devcontrol@localhost',
        GIT_COMMITTER_NAME: 'DevControl',
        GIT_COMMITTER_EMAIL: 'devcontrol@localhost',
      })
    ).stdout.trim();
    const refName = resumeRefName(o.run.id);
    try {
      await casRef(o.project.repoPath, refName, commit, undefined); // create-only
    } catch (err) {
      // Crash recovery: a previous attempt may have written the ref but not the DB row.
      // Adopt it only when it is exactly this run's checkpoint (same tree, parent and run id).
      if (!(await isOwnCheckpoint(o.project.repoPath, refName, tree, head, o.run.id))) throw err;
    }
    const adopted = (await readRef(o.project.repoPath, refName)) as string;
    return { runId: o.run.id, baseCommit: o.run.baseCommit, checkpointCommit: adopted, treeHash: tree, refName, filesChanged: changes.files.length };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
} // prettier-ignore

/** True when `ref` is the DevControl resume checkpoint of `runId` with exactly this tree and parent. */
async function isOwnCheckpoint(repo: string, ref: string, tree: string, parent: string, runId: string): Promise<boolean> {
  const commit = await readRef(repo, ref);
  if (!commit) return false;
  const out = (await git(repo, ['show', '-s', '--format=%T%n%P%n%an%n%B', commit]).catch(() => ({ stdout: '' }))).stdout.split('\n');
  return out[0] === tree && out[1] === parent && out[2] === 'DevControl' && out.slice(3).join('\n').includes(`run ${runId}`);
} // prettier-ignore
