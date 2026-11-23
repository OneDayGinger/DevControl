import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FileChange, FileChangeType } from '../domain/run.js';
import { DevControlError } from '../util/errors.js';

export type GitResult = { stdout: string; stderr: string };

const MAX_BUFFER = 256 * 1024 * 1024;

export function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        shell: false,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          const detail = String(stderr).trim() || err.message;
          reject(
            new DevControlError(
              'GIT_ERROR',
              code === 'ENOENT' ? 'git executable not found on PATH' : `git ${args[0]} failed: ${detail}`,
              { args, cwd },
            ),
          );
        } else resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

export async function isGitRepo(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  try {
    const { stdout } = await git(dir, ['rev-parse', '--is-inside-work-tree']);
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

export async function revParse(repo: string, ref: string): Promise<string> {
  const { stdout } = await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return stdout.trim();
}

export async function currentBranch(repo: string): Promise<string | undefined> {
  try {
    const { stdout } = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    return stdout.trim() || undefined;
  } catch {
    return undefined; // detached HEAD
  }
}

/** `git status --porcelain=v1` entries of a working tree (untracked included). */
export async function statusPorcelain(repo: string): Promise<{ code: string; path: string }[]> {
  const { stdout } = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = stdout.split('\0').filter(Boolean);
  const out: { code: string; path: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    const code = entry.slice(0, 2);
    out.push({ code, path: entry.slice(3) });
    if (code.startsWith('R') || code.startsWith('C')) i++; // skip rename source
  }
  return out;
}

/** Commit SHAs of the given local branches (missing branches are omitted). */
export async function branchHeads(repo: string, branches: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const b of branches) {
    try {
      const sha = await revParse(repo, `refs/heads/${b}`);
      if (sha) out[b] = sha;
    } catch {
      /* branch does not exist */
    }
  }
  return out;
}

export async function addWorktree(
  repo: string,
  worktreePath: string,
  branch: string,
  base: string,
): Promise<void> {
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await git(repo, ['worktree', 'add', '-b', branch, worktreePath, base]);
}

// ---------------------------------------------------------------------------
// Protected path globs
// ---------------------------------------------------------------------------

/** gitignore-flavoured glob: `**` spans directories, `*`/`?` stay within one segment,
 *  patterns without a slash match a file or directory name at any depth. */
export function globToRegExp(pattern: string): RegExp {
  let p = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const anchored = p.startsWith('/') || p.replace(/\/$/, '').includes('/');
  p = p.replace(/^\//, '');
  const dirOnly = p.endsWith('/');
  p = p.replace(/\/$/, '');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c === '*') {
      if (p[i + 1] === '*') {
        i++;
        if (p[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const prefix = anchored ? '^' : '^(?:.*/)?';
  // A matched directory protects everything below it.
  return new RegExp(`${prefix}${re}${dirOnly ? '/.*' : '(?:/.*)?'}$`);
}

export function matchesAny(file: string, patterns: string[]): boolean {
  const normalized = file.replace(/\\/g, '/');
  return patterns.some((p) => globToRegExp(p).test(normalized));
}

// ---------------------------------------------------------------------------
// Suspected diagnostic artifacts (DC-V2-03)
// ---------------------------------------------------------------------------

/**
 * Extensions that are overwhelmingly investigation/build byproducts, never hand-written source.
 * Deliberately narrow: generic binary extensions (.bin, .png, ...) are never included here, so a
 * real asset a task is meant to add is never mistaken for a scratch artifact.
 */
const DIAGNOSTIC_EXTENSIONS = new Set([
  '.class',
  '.jar',
  '.dex',
  '.aar',
  '.apk',
  '.aab',
  '.war',
  '.smali',
  '.heapdump',
  '.hprof',
]);

/** Directory name (an exact path segment, not a substring) that is conventionally scratch/output. */
const DIAGNOSTIC_DIR_SEGMENTS = new Set([
  'decompiled',
  'decompile',
  'decompiler-output',
  'jadx-output',
  'api-dump',
  'api-dumps',
  'apidump',
  'investigation',
  'scratch',
]);

/**
 * Conservative, deterministic heuristic for a *newly added* file that looks like a diagnostic
 * byproduct (decompiled class, extracted JAR, API dump, temporary Gradle experiment) rather than
 * a deliverable source change. Only ever called for ADDED files: a file that already existed, or
 * one Claude merely edited, is never reclassified as an artifact by this function. Returns the
 * reason string, or undefined when nothing in the path looks like an artifact.
 */
export function classifySuspectedArtifact(relPath: string): string | undefined {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  const name = segments[segments.length - 1] ?? '';
  const ext = path.extname(name).toLowerCase();
  if (DIAGNOSTIC_EXTENSIONS.has(ext)) return `new file with a diagnostic/build-byproduct extension "${ext}"`;
  const dirSegments = segments.slice(0, -1).map((s) => s.toLowerCase());
  const hit = dirSegments.find((s) => DIAGNOSTIC_DIR_SEGMENTS.has(s));
  if (hit) return `new file under a conventionally scratch/investigation directory ("${hit}")`;
  return undefined;
}

// ---------------------------------------------------------------------------
// Change collection
// ---------------------------------------------------------------------------

const STATUS_MAP: Record<string, FileChangeType> = {
  A: 'ADDED',
  M: 'MODIFIED',
  D: 'DELETED',
  R: 'RENAMED',
  C: 'COPIED',
  T: 'TYPE_CHANGED',
};

export type CollectedChanges = {
  headCommit: string;
  /** Tree hash of the worktree content at collection time (see worktreeTreeHash). */
  treeHash: string;
  files: FileChange[];
  diff: string;
  diffTruncated: boolean;
};

/**
 * Content fingerprint of a worktree (tracked + untracked, honouring .gitignore): the tree
 * object git would write for it. Uses a throw-away index; nothing in the repo changes.
 */
export async function worktreeTreeHash(worktree: string): Promise<string> {
  const tmpIndex = path.join(os.tmpdir(), `devcontrol-index-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    await git(worktree, ['read-tree', 'HEAD'], env);
    await git(worktree, ['add', '-A', '--', '.'], env);
    return (await git(worktree, ['write-tree'], env)).stdout.trim();
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

/**
 * Everything that differs between `baseCommit` and the worktree's current files —
 * commits made by Claude, staged and unstaged edits, deletions and untracked files.
 * Uses a throw-away index so the worktree's real index is untouched.
 */
export async function collectChanges(
  worktree: string,
  baseCommit: string,
  protectedPaths: string[],
  maxDiffBytes = 5 * 1024 * 1024,
): Promise<CollectedChanges> {
  const tmpIndex = path.join(os.tmpdir(), `devcontrol-index-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    await git(worktree, ['read-tree', 'HEAD'], env);
    await git(worktree, ['add', '-A', '--', '.'], env);
    const [nameStatus, numstat, diff, head, tree] = await Promise.all([
      git(worktree, ['diff', '--cached', '--name-status', '-z', '-M', baseCommit], env),
      git(worktree, ['diff', '--cached', '--numstat', '-z', '-M', baseCommit], env),
      // quotePath=false keeps non-ASCII names readable so per-file sections can be matched.
      git(
        worktree,
        ['-c', 'core.quotePath=false', 'diff', '--cached', '-M', '--no-color', '--no-ext-diff', baseCommit],
        env,
      ),
      git(worktree, ['rev-parse', 'HEAD']),
      git(worktree, ['write-tree'], env),
    ]);

    const stats = parseNumstat(numstat.stdout);
    const files: FileChange[] = [];
    const parts = nameStatus.stdout.split('\0').filter((s) => s !== '');
    for (let i = 0; i < parts.length; i++) {
      const status = parts[i] as string;
      const kind = STATUS_MAP[status[0] as string] ?? 'MODIFIED';
      let oldPath: string | undefined;
      let file: string;
      if (kind === 'RENAMED' || kind === 'COPIED') {
        oldPath = parts[++i];
        file = parts[++i] as string;
      } else file = parts[++i] as string;
      const stat = stats.get(file);
      const artifactReason = kind === 'ADDED' ? classifySuspectedArtifact(file) : undefined;
      files.push({
        path: file,
        ...(oldPath ? { oldPath } : {}),
        changeType: kind,
        binary: stat?.binary ?? false,
        ...(stat && !stat.binary ? { additions: stat.additions, deletions: stat.deletions } : {}),
        protectedPathViolation:
          matchesAny(file, protectedPaths) || (oldPath !== undefined && matchesAny(oldPath, protectedPaths)),
        ...(artifactReason ? { suspectedArtifact: { reason: artifactReason } } : {}),
      });
    }

    let diffText = diff.stdout;
    let truncated = false;
    if (Buffer.byteLength(diffText, 'utf8') > maxDiffBytes) {
      diffText = Buffer.from(diffText, 'utf8').subarray(0, maxDiffBytes).toString('utf8');
      diffText += `\n[diff truncated at ${maxDiffBytes} bytes]\n`;
      truncated = true;
    }
    return {
      headCommit: head.stdout.trim(),
      treeHash: tree.stdout.trim(),
      files,
      diff: diffText,
      diffTruncated: truncated,
    };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

function parseNumstat(out: string): Map<string, { binary: boolean; additions?: number; deletions?: number }> {
  const map = new Map<string, { binary: boolean; additions?: number; deletions?: number }>();
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    if (!entry) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(entry);
    if (!m) continue;
    let file = m[3] as string;
    if (file === '') {
      // rename: "<adds>\t<dels>\t\0old\0new"
      i += 2;
      file = parts[i] as string;
    }
    const binary = m[1] === '-' && m[2] === '-';
    map.set(file, binary ? { binary } : { binary, additions: Number(m[1]), deletions: Number(m[2]) });
  }
  return map;
}
