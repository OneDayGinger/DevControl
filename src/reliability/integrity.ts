import { execFile } from 'node:child_process';
import { approvedTipRefName, readRef, verifyCandidate } from '../automation/candidates.js';
import type { ProjectConfig } from '../config/schema.js';
import type { DB } from '../storage/database.js';
import type { Store } from '../storage/store.js';

/**
 * Integrity auditor (P5-05). Read-only: never repairs, deletes or moves anything.
 */

export type Finding = { severity: 'PASS' | 'WARN' | 'BLOCK'; code: string; detail: string; subject?: string };

function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout ?? '') }));
  });
} // prettier-ignore

/** `PRAGMA quick_check` (or full integrity_check). */
export function sqliteIntegrity(db: DB, full = false): { ok: boolean; detail: string } {
  try {
    const rows = db.pragma(full ? 'integrity_check' : 'quick_check') as Record<string, string>[];
    const msgs = rows.map((r) => Object.values(r)[0] as string);
    return msgs.length === 1 && msgs[0] === 'ok' ? { ok: true, detail: 'ok' } : { ok: false, detail: msgs.slice(0, 5).join('; ') };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
} // prettier-ignore

export type WorktreeEntry = {
  path: string;
  head?: string;
  branch?: string;
  locked: boolean;
  prunable: boolean;
};

/** `git worktree list --porcelain -z` (stable machine interface). */
export async function listWorktrees(repo: string): Promise<WorktreeEntry[]> {
  const r = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
  if (!r.ok) return [];
  const out: WorktreeEntry[] = [];
  let cur: WorktreeEntry | undefined;
  for (const field of r.stdout.split('\0')) {
    if (field === '') {
      if (cur) out.push(cur);
      cur = undefined;
      continue;
    }
    const [k, ...rest] = field.split(' ');
    const v = rest.join(' ');
    if (k === 'worktree') cur = { path: v, locked: false, prunable: false };
    else if (cur && k === 'HEAD') cur.head = v;
    else if (cur && k === 'branch') cur.branch = v;
    else if (cur && k === 'locked') cur.locked = true;
    else if (cur && k === 'prunable') cur.prunable = true;
  }
  if (cur) out.push(cur);
  return out;
}

/** Candidate refs, approved tip and main for one project. */
export async function auditProject(store: Store, project: ProjectConfig): Promise<Finding[]> {
  const out: Finding[] = [];
  const repo = project.repoPath;
  if (!(await git(repo, ['rev-parse', '--git-dir'])).ok) {
    return [{ severity: 'BLOCK', code: 'REPO_UNAVAILABLE', detail: `${repo} is not a readable git repository`, subject: project.id }];
  }
  const plans = store.automation.listPlans({ projectId: project.id });
  const known = new Set<string>();
  let bad = 0;
  for (const p of plans) {
    for (const c of store.automation.candidates(p.id)) {
      known.add(c.refName);
      const broken = await verifyCandidate(repo, c);
      if (broken) {
        bad++;
        out.push({ severity: 'BLOCK', code: 'CANDIDATE_INTEGRITY', detail: broken, subject: c.refName });
      }
    }
  }
  const refs = await git(repo, ['for-each-ref', '--format=%(refname)', `refs/devcontrol/candidates/`]);
  const orphanRefs = refs.stdout.split(/\r?\n/).filter((r) => r && !known.has(r));
  // Candidate refs of other projects that share this repository are not orphans.
  const otherKnown = new Set(store.automation.listPlans({}).flatMap((p) => store.automation.candidates(p.id).map((c) => c.refName)));
  const orphans = orphanRefs.filter((r) => !otherKnown.has(r));
  if (orphans.length) out.push({ severity: 'WARN', code: 'ORPHAN_CANDIDATE_REF', detail: `${orphans.length} candidate ref(s) without a DB record (e.g. ${orphans[0]}); kept untouched`, subject: project.id });
  if (!bad) out.push({ severity: 'PASS', code: 'CANDIDATES_OK', detail: `${known.size} candidate ref(s) verified (ref → commit → tree, ancestry)`, subject: project.id });

  const tipRef = approvedTipRefName(project.id);
  const tip = await readRef(repo, tipRef);
  const promotions = plans.flatMap((p) => store.automation.promotions(p.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const lastPromoted = promotions.at(-1)?.newApprovedTip;
  if (tip && !lastPromoted) out.push({ severity: 'WARN', code: 'APPROVED_TIP_UNRECORDED', detail: `${tipRef} = ${tip} but no promotion is recorded`, subject: project.id });
  else if (lastPromoted && tip !== lastPromoted) out.push({ severity: 'BLOCK', code: 'APPROVED_TIP_MISMATCH', detail: `${tipRef} is ${tip ?? 'missing'}, last recorded promotion is ${lastPromoted}`, subject: project.id });
  else out.push({ severity: 'PASS', code: 'APPROVED_TIP_OK', detail: tip ? `${tipRef} = ${tip.slice(0, 12)} (matches the last promotion)` : 'no approved tip yet', subject: project.id });
  return out;
} // prettier-ignore
