import fs from 'node:fs';
import path from 'node:path';
import { ID_PATTERN } from '../config/schema.js';

/**
 * Per-run diagnostic artifact root (DC-V2-03). Investigation logs, decompiled/extracted JARs,
 * API dumps and temporary Gradle experiments a run produces are not deliverable code: this
 * reserves `<dataDir>/run-artifacts/<runId>/`, a DevControl-owned directory strictly outside the
 * project worktree and `.git`, so they never need to compete with Git change collection.
 *
 * This is bookkeeping, not a write channel: no existing adapter or tool gives Claude Code a way
 * to write into this directory (Claude's Edit/Write tools act on the run's working directory;
 * Bash runs as the host user but DevControl grants it no additional permission to reach this
 * path). `artifactWriteAvailability()` always reports NOT_AVAILABLE for exactly that reason —
 * adding such a bridge would be a new execution tool/widened permission, out of scope here.
 */

export type ArtifactRootResult = {
  runId: string;
  /** Absolute path even when `created` is false, for logging; never treat it as usable then. */
  root: string;
  created: boolean;
  reason?: string;
};

/** Creates (or re-validates) `<dataDir>/run-artifacts/<runId>`. Never touches the project worktree. */
export function prepareArtifactRoot(dataDir: string, runId: string): ArtifactRootResult {
  if (!ID_PATTERN.test(runId)) {
    return { runId, root: path.join(dataDir, 'run-artifacts', String(runId)), created: false, reason: 'INVALID_RUN_ID' };
  }
  const parent = path.join(dataDir, 'run-artifacts');
  const root = path.join(parent, runId);
  // Defence in depth: ID_PATTERN already forbids '/', '\\' and '..', but re-verify the resolved
  // path is actually inside `parent` before ever creating or writing through it.
  const resolvedParent = path.resolve(parent) + path.sep;
  const resolvedRoot = path.resolve(root) + path.sep;
  if (!resolvedRoot.startsWith(resolvedParent)) {
    return { runId, root, created: false, reason: 'PATH_ESCAPE' };
  }
  try {
    fs.mkdirSync(parent, { recursive: true });
    // A pre-existing parent junction/symlink can redirect creation outside dataDir.
    // Check the parent itself, not only the final run directory.
    const parentStat = fs.lstatSync(parent);
    if (parentStat.isSymbolicLink()) {
      return { runId, root, created: false, reason: 'SYMLINK_AT_PARENT' };
    }
    if (!parentStat.isDirectory()) {
      return { runId, root, created: false, reason: 'PARENT_NOT_A_DIRECTORY' };
    }
    if (fs.existsSync(root)) {
      const st = fs.lstatSync(root);
      if (st.isSymbolicLink()) return { runId, root, created: false, reason: 'SYMLINK_AT_ROOT' };
      if (!st.isDirectory()) return { runId, root, created: false, reason: 'NOT_A_DIRECTORY' };
    } else {
      fs.mkdirSync(root);
    }
    return { runId, root, created: true };
  } catch (err) {
    return { runId, root, created: false, reason: `WRITE_FAILED: ${(err as Error).message}` };
  }
} // prettier-ignore

export type ArtifactManifest = {
  root: string;
  fileCount: number;
  totalBytes: number;
  /** True once a resource bound was hit; walking stops early rather than scanning unbounded trees. */
  truncated: boolean;
  /** Symlinks/junctions (never followed) and unreadable entries; never counted or imported. */
  rejectedEntries: { path: string; reason: string }[];
  withinLimits: boolean;
};

export const DEFAULT_ARTIFACT_LIMITS = { maxFiles: 5000, maxBytes: 512 * 1024 * 1024 };

/**
 * Walks the artifact root and reports what is there — never deletes, moves or imports anything.
 * Symlinks/junctions inside the root are reported as rejected and never followed (no escape to
 * an arbitrary target). Bounded by `limits`; exceeding either bound sets `truncated`/`withinLimits`
 * but never throws.
 */
export function collectArtifactManifest(
  root: string,
  limits: { maxFiles: number; maxBytes: number } = DEFAULT_ARTIFACT_LIMITS,
): ArtifactManifest {
  const rejectedEntries: ArtifactManifest['rejectedEntries'] = [];
  let fileCount = 0;
  let totalBytes = 0;
  let truncated = false;
  if (fs.existsSync(root)) {
    // Re-check the top-level directory: a replaced run root must not be followed.
    try {
      const rootStat = fs.lstatSync(root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        rejectedEntries.push({ path: '.', reason: rootStat.isSymbolicLink() ? 'SYMLINK_AT_ROOT' : 'NOT_A_DIRECTORY' });
        truncated = true;
      }
    } catch (err) {
      rejectedEntries.push({ path: '.', reason: `STAT_FAILED: ${(err as Error).message}` });
      truncated = true;
    }

    // Count all encountered entries, not just regular files. An attacker-controlled
    // tree may contain only directories or symlinks. Stream directory entries instead
    // of allocating an unbounded array via readdirSync, and avoid recursive stack growth.
    const maxEntries = Math.max(64, Math.min(20_000, Math.max(0, limits.maxFiles) * 4));
    let visitedEntries = 0;
    const pending: string[] = truncated ? [] : [root];
    while (pending.length > 0 && !truncated) {
      const dir = pending.pop() as string;
      let handle: fs.Dir;
      try {
        handle = fs.opendirSync(dir);
      } catch (err) {
        rejectedEntries.push({ path: path.relative(root, dir) || '.', reason: `READ_FAILED: ${(err as Error).message}` });
        continue;
      }
      try {
        while (true) {
          const entry = handle.readSync();
          if (entry === null) break;
          visitedEntries++;
          if (visitedEntries > maxEntries || fileCount >= limits.maxFiles || totalBytes > limits.maxBytes) {
            truncated = true;
            break;
          }
          const abs = path.join(dir, entry.name);
          const rel = path.relative(root, abs);
          let st: fs.Stats;
          try {
            st = fs.lstatSync(abs);
          } catch (err) {
            rejectedEntries.push({ path: rel, reason: `STAT_FAILED: ${(err as Error).message}` });
            continue;
          }
          if (st.isSymbolicLink()) {
            rejectedEntries.push({ path: rel, reason: 'SYMLINK' });
          } else if (st.isDirectory()) {
            pending.push(abs);
          } else if (st.isFile()) {
            fileCount++;
            totalBytes += st.size;
          } else {
            rejectedEntries.push({ path: rel, reason: 'SPECIAL_FILE' });
          }
        }
      } catch (err) {
        rejectedEntries.push({ path: path.relative(root, dir) || '.', reason: `READ_FAILED: ${(err as Error).message}` });
      } finally {
        handle.closeSync();
      }
    }
  }
  const withinLimits = !truncated && fileCount <= limits.maxFiles && totalBytes <= limits.maxBytes;
  return { root, fileCount, totalBytes, truncated, rejectedEntries, withinLimits };
}

export type ArtifactWriteAvailability = { status: 'NOT_AVAILABLE'; reason: string };

/** Always NOT_AVAILABLE: see module header. Centralised so the claim is made in exactly one place. */
export function artifactWriteAvailability(): ArtifactWriteAvailability {
  return {
    status: 'NOT_AVAILABLE',
    reason:
      'No DevControl execution tool bridges Claude Code to this path, and no additional Bash permission is granted for it; Claude Code cannot be assumed to write here.',
  };
}

/** Run-prompt guidance: states the artifact root's purpose honestly, including when it is unusable. */
export function buildArtifactGuidance(info: ArtifactRootResult): string {
  const avail = artifactWriteAvailability();
  return [
    "Diagnostic artifacts (investigation logs, decompiled/extracted JARs, API dumps, temporary Gradle experiments) are not part of your deliverable change:",
    info.created
      ? `- DevControl reserves ${info.root} for this run's diagnostic artifacts, kept outside the worktree and outside Git change collection.`
      : `- DevControl could not reserve a diagnostic-artifact directory for this run (${info.reason}); none exists for it.`,
    `- Claude Code write access to that path is ${avail.status}: ${avail.reason} Do not claim you saved anything there.`,
    '- Prefer not to create investigation/decompile/dump output inside the worktree at all. If you must, to do your work, remove it again before finishing; anything left behind is reported to the human reviewer as a suspected artifact, never committed automatically, and never silently hidden.',
  ].join('\n');
}
