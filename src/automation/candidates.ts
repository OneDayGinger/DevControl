import { type Failpoints, hit } from '../reliability/failpoints.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectConfig } from '../config/schema.js';
import type { Run } from '../domain/run.js';
import { git, matchesAny } from '../git/git.js';
import type { Store } from '../storage/store.js';
import { SENSITIVE_PATHS } from '../supervisor/evidence-collector.js';
import type { CandidateSnapshot } from './domain.js';

/**
 * Immutable candidate commits that carry one run's result into the next run (DC-P4 §6).
 * Built with a throw-away index (`GIT_INDEX_FILE`) + `write-tree` + `commit-tree`; refs are
 * created/advanced with compare-and-swap `update-ref`. The run worktree's index, the original
 * checkout and every branch (incl. main) are never touched.
 */

const ZERO = '0'.repeat(40);
export const MAX_CANDIDATE_FILE_BYTES = 5 * 1024 * 1024;

export const candidateRefName = (planId: string, runId: string) =>
  `refs/devcontrol/candidates/${planId}/${runId}`;
export const approvedTipRefName = (projectId: string) => `refs/devcontrol/projects/${projectId}/approved-tip`;

export class SnapshotError extends Error {
  constructor(
    readonly reason: 'SNAPSHOT_FAILED' | 'POLICY_VIOLATION' | 'REVIEW_STALE' | 'BASE_DRIFT',
    message: string,
  ) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export async function readRef(repo: string, ref: string): Promise<string | undefined> {
  try {
    const out = (await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).stdout.trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/** Atomic ref update: fails unless the ref currently equals `expected` (undefined = must not exist). */
export async function casRef(
  repo: string,
  ref: string,
  value: string,
  expected: string | undefined,
): Promise<void> {
  try {
    await git(repo, ['update-ref', '-m', 'devcontrol', ref, value, expected ?? ZERO]);
  } catch (err) {
    throw new SnapshotError(
      'SNAPSHOT_FAILED',
      `ref ${ref} changed concurrently or could not be written: ${(err as Error).message}`,
    );
  }
}

export async function isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

/** Policy checks on the recorded changes before anything is committed (spec §6.1.3, §14.5). */
export function candidatePolicyViolations(run: Run, store: Store, project: ProjectConfig): string[] {
  const changes = store.runs.getChanges(run.id);
  if (!changes) return ['no recorded changes for this run'];
  const out: string[] = [];
  const forbidden = [...SENSITIVE_PATHS, ...project.protectedPaths];
  const reservation = store.runs.parallelReservation(run.id);
  if (reservation) {
    if (run.baseCommit !== reservation.baseCommit) out.push('parallel base mismatch');
    for (const file of changes.files) {
      if (!reservation.writes.includes(file.path) || (file.oldPath && !reservation.writes.includes(file.oldPath))) {
        out.push(`outside parallel reservation: ${file.path}`);
      }
    }
  }
  for (const f of changes.files) {
    const parts = f.path.split(/[\\/]/);
    if (f.path.includes('\0') || path.isAbsolute(f.path) || parts.includes('..'))
      out.push(`unsafe path: ${f.path}`);
    else if (parts.includes('.git') || f.path === '.gitmodules')
      out.push(`git metadata/control file: ${f.path}`);
    else if (f.protectedPathViolation || matchesAny(f.path, forbidden))
      out.push(`protected or secret path: ${f.path}`);
    else if (f.binary && f.changeType !== 'DELETED') out.push(`unapproved binary file: ${f.path}`);
    if (f.changeType !== 'DELETED' && run.workspacePath) {
      try {
        const st = fs.lstatSync(path.join(run.workspacePath, f.path));
        if (st.size > MAX_CANDIDATE_FILE_BYTES) out.push(`file too large (${st.size} bytes): ${f.path}`);
      } catch {
        /* missing on disk: caught by the tree-hash check */
      }
    }
  }
  return out;
}

export async function createCandidate(
  store: Store,
  o: { run: Run; planId: string; taskId: string; project: ProjectConfig; parentCandidate?: string; failpoints?: Failpoints },
): Promise<CandidateSnapshot> {
  const existing = store.automation.candidateForRun(o.run.id);
  if (existing) return existing;
  const ws = o.run.workspacePath;
  const changes = store.runs.getChanges(o.run.id);
  if (!ws || !fs.existsSync(ws) || !changes || !o.run.baseCommit) {
    throw new SnapshotError('SNAPSHOT_FAILED', 'run worktree or recorded changes are missing');
  }
  const violations = candidatePolicyViolations(o.run, store, o.project);
  if (violations.length) throw new SnapshotError('POLICY_VIOLATION', violations.join('; '));

  const tmpIndex = path.join(os.tmpdir(), `devcontrol-cand-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    await git(ws, ['read-tree', 'HEAD'], env);
    await git(ws, ['add', '-A', '--', '.'], env); // .gitignore'd files are excluded
    const tree = (await git(ws, ['write-tree'], env)).stdout.trim();
    if (changes.treeHash && tree !== changes.treeHash) {
      throw new SnapshotError('REVIEW_STALE', 'the worktree changed after the run finished; refusing to snapshot it');
    }
    // Symlinks (120000) and submodules (160000) are refused.
    const staged = (await git(ws, ['ls-files', '-s', '-z'], env)).stdout.split('\0').filter(Boolean);
    const changed = new Set(changes.files.map((f) => f.path));
    const odd = staged
      .map((l) => /^(\d+) [0-9a-f]+ \d\t(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => Boolean(m) && changed.has((m as RegExpExecArray)[2] as string))
      .filter((m) => m[1] === '120000' || m[1] === '160000')
      .map((m) => `${m[1] === '120000' ? 'symlink' : 'submodule'}: ${m[2]}`);
    if (odd.length) throw new SnapshotError('POLICY_VIOLATION', odd.join('; '));

    const head = (await git(ws, ['rev-parse', 'HEAD'])).stdout.trim();
    const commit = (
      await git(
        ws,
        ['commit-tree', tree, '-p', head, '-m', `DevControl candidate\n\nplan ${o.planId}\ntask ${o.taskId}\nrun ${o.run.id}\n`],
        {
          GIT_AUTHOR_NAME: 'DevControl',
          GIT_AUTHOR_EMAIL: 'devcontrol@localhost',
          GIT_COMMITTER_NAME: 'DevControl',
          GIT_COMMITTER_EMAIL: 'devcontrol@localhost',
        },
      )
    ).stdout.trim();
    const refName = candidateRefName(o.planId, o.run.id);
    await hit(o.failpoints, 'snapshot.before-ref', { runId: o.run.id });
    try {
      await casRef(o.project.repoPath, refName, commit, undefined); // create-only
    } catch (err) {
      // Crash recovery: a previous attempt may have written the ref but not the DB row.
      // Adopt it only when it is exactly this run's candidate (same tree, parent and run id).
      if (!(await isOwnCandidate(o.project.repoPath, refName, tree, head, o.run.id))) throw err;
    }
    await hit(o.failpoints, 'snapshot.after-ref', { runId: o.run.id, ref: refName });
    const adopted = (await readRef(o.project.repoPath, refName)) as string;
    return store.automation.saveCandidate({
      runId: o.run.id,
      planId: o.planId,
      taskId: o.taskId,
      baseCommit: o.run.baseCommit,
      candidateCommit: adopted,
      treeHash: tree,
      refName,
      parentCandidate: o.parentCandidate,
      files: changes.files.map((f) => ({ path: f.path, changeType: f.changeType })),
    });
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
} // prettier-ignore

/** True when `ref` is the DevControl candidate commit of `runId` with exactly this tree and parent. */
async function isOwnCandidate(repo: string, ref: string, tree: string, parent: string, runId: string): Promise<boolean> {
  const commit = await readRef(repo, ref);
  if (!commit) return false;
  const out = (await git(repo, ['show', '-s', '--format=%T%n%P%n%an%n%B', commit]).catch(() => ({ stdout: '' }))).stdout.split('\n');
  return out[0] === tree && out[1] === parent && out[2] === 'DevControl' && out.slice(3).join('\n').includes(`run ${runId}`);
} // prettier-ignore

/**
 * Verifies a stored candidate (P5-05): ref → commit → tree objects exist and match, and the
 * candidate descends from the run's base commit.
 */
export async function verifyCandidate(repo: string, c: CandidateSnapshot): Promise<string | undefined> {
  const ref = await readRef(repo, c.refName);
  if (ref !== c.candidateCommit)
    return `candidate ref ${c.refName} is ${ref ?? 'missing'}, expected ${c.candidateCommit}`;
  const tree = (
    await git(repo, ['rev-parse', `${c.candidateCommit}^{tree}`]).catch(() => ({ stdout: '' }))
  ).stdout.trim();
  if (tree !== c.treeHash) return `candidate tree is ${tree || 'missing'}, expected ${c.treeHash}`;
  const objects = await git(repo, ['cat-file', '-e', `${c.treeHash}^{tree}`]).then(() => true, () => false);
  if (!objects) return `candidate tree object ${c.treeHash} is missing`;
  if (!(await isAncestor(repo, c.baseCommit, c.candidateCommit))) return `candidate ${c.candidateCommit} does not descend from its base ${c.baseCommit}`;
  return undefined;
} // prettier-ignore
