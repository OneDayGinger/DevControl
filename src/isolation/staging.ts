import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { matchesAny } from '../git/git.js';
import { SENSITIVE_PATHS } from '../supervisor/evidence-collector.js';

/**
 * Isolation input/output pipeline (P5-03). The isolated worker never sees the original
 * repository: it gets a plain export of the base commit (no `.git`, no Git common dir, no
 * secret/protected paths, no symlinks/submodules). Afterwards the host imports only changes
 * that pass path/type/size checks into the run worktree. Git refs are only ever changed by
 * the host daemon.
 */

export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;

export type Excluded = { path: string; reason: string };
export type StagingManifest = { files: Record<string, string>; excluded: Excluded[] };
export type ImportResult = {
  imported: { path: string; change: 'ADDED' | 'MODIFIED' | 'DELETED' }[];
  rejected: { path: string; reason: string }[];
};

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, env: { ...process.env, ...env }, windowsHide: true, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]} failed: ${String(stderr).trim() || err.message}`));
      else resolve(String(stdout));
    });
    if (input !== undefined) child.stdin?.end(input);
  });
} // prettier-ignore

const sha256 = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');

/** Why a repo-relative path may never cross the boundary (undefined = allowed). */
export function blockedPathReason(rel: string, protectedPaths: string[]): string | undefined {
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('\\')) return 'UNSAFE_PATH';
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return 'UNSAFE_PATH';
  if (parts.some((p) => p.toLowerCase() === '.git')) return 'GIT_METADATA';
  if (rel.toLowerCase() === '.gitmodules') return 'GIT_METADATA';
  const lower = rel.toLowerCase();
  // Case-folding: Windows/macOS file systems treat `.ENV` and `.env` as the same file.
  if (matchesAny(rel, SENSITIVE_PATHS) || matchesAny(lower, SENSITIVE_PATHS)) return 'SECRET_PATH';
  if (
    matchesAny(rel, protectedPaths) ||
    matchesAny(
      lower,
      protectedPaths.map((p) => p.toLowerCase()),
    )
  )
    return 'PROTECTED_PATH';
  return undefined;
}

/** Exports `commit` of `repoPath` into `dest` (must be empty) without any secret/protected path. */
export async function exportBase(repoPath: string, commit: string, dest: string, protectedPaths: string[]): Promise<StagingManifest> {
  fs.mkdirSync(dest, { recursive: true });
  if (fs.readdirSync(dest).length) throw new Error(`staging directory ${dest} is not empty`);
  const index = path.join(path.dirname(dest), `.staging-index-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  const excluded: Excluded[] = [];
  try {
    await git(repoPath, ['read-tree', commit], env);
    const entries = (await git(repoPath, ['ls-files', '-s', '-z'], env)).split('\0').filter(Boolean);
    const remove: string[] = [];
    for (const e of entries) {
      const tab = e.indexOf('\t');
      const [mode] = e.slice(0, tab).split(' ');
      const p = e.slice(tab + 1);
      const reason = mode === '120000' ? 'SYMLINK' : mode === '160000' ? 'SUBMODULE' : blockedPathReason(p, protectedPaths);
      if (reason) {
        excluded.push({ path: p, reason });
        remove.push(p);
      }
    }
    if (remove.length) await git(repoPath, ['update-index', '--force-remove', '-z', '--stdin'], env, remove.join('\0') + '\0');
    const prefix = dest.replace(/\\/g, '/').replace(/\/?$/, '/');
    await git(repoPath, ['checkout-index', '-a', '-f', `--prefix=${prefix}`], env);
  } finally {
    fs.rmSync(index, { force: true });
    fs.rmSync(`${index}.lock`, { force: true });
  }
  return { files: hashTree(dest).files, excluded };
} // prettier-ignore

/** Hashes every regular file below `root`; links and special files are reported separately. */
export function hashTree(root: string): {
  files: Record<string, string>;
  links: string[];
  special: string[];
} {
  const files: Record<string, string> = {};
  const links: string[] = [];
  const special: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + e.name;
      const abs = path.join(dir, e.name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink())
        links.push(rel); // includes Windows junctions
      else if (st.isDirectory()) walk(abs, `${rel}/`);
      else if (st.isFile())
        files[rel] = st.size > MAX_IMPORT_FILE_BYTES ? `oversize:${st.size}` : sha256(fs.readFileSync(abs));
      else special.push(rel);
    }
  };
  walk(root, '');
  return { files, links, special };
}

/** True when no component of `rel` below `root` is a symlink/junction (writes cannot escape). */
function noLinkOnPath(root: string, rel: string): boolean {
  let cur = root;
  for (const part of rel.split('/').slice(0, -1)) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) return true;
    if (fs.lstatSync(cur).isSymbolicLink()) return false;
  }
  const leaf = path.join(root, ...rel.split('/'));
  return !fs.existsSync(leaf) || !fs.lstatSync(leaf).isSymbolicLink();
}

/**
 * Compares the staging directory with the exported base and copies allowed changes into the
 * run worktree. Anything suspicious is rejected (never imported) and reported.
 */
export function importChanges(staging: string, base: StagingManifest, workspace: string, protectedPaths: string[], maxTotalBytes: number): ImportResult {
  const now = hashTree(staging);
  const imported: ImportResult['imported'] = [];
  const rejected: ImportResult['rejected'] = [];
  for (const l of now.links) rejected.push({ path: l, reason: 'SYMLINK' });
  for (const s of now.special) rejected.push({ path: s, reason: 'SPECIAL_FILE' });
  const changes: { path: string; change: 'ADDED' | 'MODIFIED' | 'DELETED' }[] = [];
  for (const [p, h] of Object.entries(now.files)) {
    if (!(p in base.files)) changes.push({ path: p, change: 'ADDED' });
    else if (base.files[p] !== h) changes.push({ path: p, change: 'MODIFIED' });
  }
  for (const p of Object.keys(base.files)) if (!(p in now.files) && !now.links.includes(p)) changes.push({ path: p, change: 'DELETED' });

  let total = 0;
  const accepted: typeof changes = [];
  for (const c of changes) {
    const reason = blockedPathReason(c.path, protectedPaths);
    if (reason) {
      rejected.push({ path: c.path, reason });
      continue;
    }
    if (c.change !== 'DELETED') {
      const h = now.files[c.path] as string;
      if (h.startsWith('oversize:')) {
        rejected.push({ path: c.path, reason: 'TOO_LARGE' });
        continue;
      }
      total += fs.statSync(path.join(staging, ...c.path.split('/'))).size;
    }
    if (!noLinkOnPath(workspace, c.path)) {
      rejected.push({ path: c.path, reason: 'LINK_IN_TARGET_PATH' });
      continue;
    }
    accepted.push(c);
  }
  if (total > maxTotalBytes) {
    return { imported: [], rejected: [...rejected, ...accepted.map((c) => ({ path: c.path, reason: 'TOTAL_SIZE_LIMIT' }))] };
  }
  for (const c of accepted) {
    const target = path.join(workspace, ...c.path.split('/'));
    if (c.change === 'DELETED') fs.rmSync(target, { force: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(staging, ...c.path.split('/')), target);
    }
    imported.push(c);
  }
  return { imported, rejected };
} // prettier-ignore
