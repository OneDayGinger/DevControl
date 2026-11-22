import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GuardPolicy } from './guard-core.d.mts';
import type { ProjectConfig } from '../config/schema.js';
import { redactString } from '../util/redact.js';

/**
 * DC-V2-02: scoped PreToolUse execution guard. Builds a run-specific policy + Claude Code
 * `--settings` file pointing at the static pretool-guard-hook.mjs, so a small, representative set
 * of commands that are confidently out-of-policy (`npm test`, `npx vitest`, `npx tsc`, `curl`,
 * `wget`, `git push`, `git reset --hard`, and their `&&`/`|`/`;` composites) are denied *before*
 * Claude spends a turn on them, with the actually-approved alternative named in the denial.
 *
 * Everything this module writes lives under `<dataDir>/run-guard/<runId>/` — a DevControl-owned
 * directory, never inside the run's git worktree — and is removed by `cleanup()`.
 *
 * This narrows, it never widens: the hook this wires in can only ever answer "deny" or stay
 * silent (see pretool-guard-hook.mjs); it is not capable of returning "allow", so it cannot relax
 * `--allowedTools`/`--disallowedTools`/protected-path rules even if its own logic is wrong.
 */

export type { GuardPolicy };

export type DenialRecord = {
  ts: string;
  runId: string;
  intent: string;
  reason: string;
  alternative: string;
  fingerprint: string;
  toolName: string;
};

export type PreparedGuard = {
  dir: string;
  settingsFile: string;
  denialsFile: string;
  /** Resolved absolute path to the hook script actually referenced by settingsFile. */
  hookScript: string;
  /** Exists only after a real invocation of the hook (not just settings file setup). */
  activationMarker: string;
  cleanup: () => Promise<void>;
};

/** Reads `package.json` scripts in the run workspace; never throws, never reveals file content. */
export function readWorkspaceNpmScripts(cwd: string): Record<string, boolean> {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    const out: Record<string, boolean> = {};
    for (const [name, value] of Object.entries(pkg.scripts ?? {})) {
      if (typeof value === 'string') out[name] = true;
    }
    return out;
  } catch {
    return {};
  }
}

export function buildGuardPolicy(project: ProjectConfig, worktreePath: string): GuardPolicy {
  return {
    allowedTools: project.claude.allowedTools,
    disallowedTools: project.claude.disallowedTools,
    npmScripts: readWorkspaceNpmScripts(worktreePath),
  };
}

/** Wraps in double quotes only when needed; safe for both cmd.exe and a POSIX sh command string. */
function quoteForHookCommand(p: string): string {
  return /[\s"]/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p;
}

/** Resolve standalone hook assets in either source mode or compiled dist/runner mode. */
export function locateGuardHookScript(moduleDir: string): string {
  // tsc alone does not copy .mjs assets. Compiled repository installations use src/runner;
  // standalone distributions without either asset location report GUARD_UNAVAILABLE.
  const candidates = [moduleDir, path.resolve(moduleDir, '..', '..', 'src', 'runner')];
  const assetsDir = candidates.find((candidate) =>
    fs.existsSync(path.join(candidate, 'pretool-guard-hook.mjs')) &&
    fs.existsSync(path.join(candidate, 'guard-core.mjs')),
  );
  if (!assetsDir) throw new Error('PreToolUse guard assets not found in runtime or source distribution');
  return path.join(assetsDir, 'pretool-guard-hook.mjs');
}

export type SetupGuardOptions = {
  dataDir: string;
  runId: string;
  policy: GuardPolicy;
};

/**
 * Creates the run's guard directory and writes `policy.json` + a Claude Code `--settings`
 * fragment that registers the PreToolUse hook. Throws on any filesystem failure; callers must
 * treat that as "guard unavailable for this run" (a WARN, never a silent, untracked regression)
 * rather than letting it abort the run.
 */
export function setupPreToolUseGuard(o: SetupGuardOptions): PreparedGuard {
  const dir = path.join(o.dataDir, 'run-guard', o.runId);
  fs.mkdirSync(dir, { recursive: true });

  const hookScript = locateGuardHookScript(path.dirname(fileURLToPath(import.meta.url)));

  const policyFile = path.join(dir, 'policy.json');
  fs.writeFileSync(policyFile, JSON.stringify(o.policy), 'utf8');

  const denialsFile = path.join(dir, 'denials.jsonl');
  fs.writeFileSync(denialsFile, '', 'utf8');

  const command = `${quoteForHookCommand(process.execPath)} ${quoteForHookCommand(hookScript)}`;
  const settings = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
    },
  };
  const settingsFile = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify(settings), 'utf8');

  return {
    dir,
    settingsFile,
    denialsFile,
    hookScript,
    activationMarker: path.join(dir, 'hook-invoked.marker'),
    cleanup: async () => {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

/**
 * Tails complete JSONL lines only: the offset never advances past an unfinished line,
 * so partial append and multibyte UTF-8 splits are reconstructed on a later poll.
 * Counts denials of the same intent in a sliding 30-second window, NOT across an entire
 * multi-hour run. Ordinary failures never enter this audit file.
 */
export const DENIAL_WINDOW_MS = 30_000;
const AUDIT_READ_BYTES = 256 * 1024;
const MAX_AUDIT_BATCHES = 16; // <=4 MiB per poll

export class DenialAuditWatcher {
  private offset = 0;
  private readonly recent = new Map<string, number[]>();

  constructor(private readonly filePath: string) {}

  poll(): Array<{ record: DenialRecord; countForIntent: number }> {
    let size: number;
    try {
      size = fs.statSync(this.filePath).size;
    } catch {
      return [];
    }
    if (size < this.offset) {
      this.offset = 0; // file was truncated/rotated
      this.recent.clear();
    }
    if (size === this.offset) return [];
    const out: Array<{ record: DenialRecord; countForIntent: number }> = [];
    const fd = fs.openSync(this.filePath, 'r');
    try {
      for (let batch = 0; batch < MAX_AUDIT_BATCHES && this.offset < size; batch++) {
        const len = Math.min(AUDIT_READ_BYTES, size - this.offset);
        const buf = Buffer.allocUnsafe(len);
        const read = fs.readSync(fd, buf, 0, len, this.offset);
        if (read <= 0) break;
        const lastNewline = buf.lastIndexOf(0x0a, read - 1);
        if (lastNewline < 0) {
          if (read === AUDIT_READ_BYTES) {
            // A >256 KiB line is malformed/oversized. Discard this chunk to avoid
            // unbounded rereads/memory, and continue looking for a record boundary.
            this.offset += read;
          }
          break; // incomplete line: retain bytes on disk for the next poll
        }
        const complete = buf.subarray(0, lastNewline + 1);
        this.offset += lastNewline + 1;
        for (const rawLine of complete.toString('utf8').split('\n')) {
          const line = rawLine.trim();
          if (!line) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isDenialRecord(parsed)) continue;
          const record: DenialRecord = {
            ts: parsed.ts,
            runId: parsed.runId,
            intent: parsed.intent,
            reason: redactString(parsed.reason),
            alternative: redactString(parsed.alternative),
            fingerprint: redactString(parsed.fingerprint),
            toolName: parsed.toolName,
          };
          const t = Date.parse(record.ts);
          const now = Number.isFinite(t) ? t : Date.now();
          const previous = this.recent.get(record.intent) ?? [];
          const inWindow = previous.filter((at) => now >= at && now - at <= DENIAL_WINDOW_MS);
          inWindow.push(now);
          this.recent.set(record.intent, inWindow);
          out.push({ record, countForIntent: inWindow.length });
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return out;
  }
}

function isDenialRecord(v: unknown): v is DenialRecord {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.ts === 'string' &&
    typeof r.runId === 'string' &&
    typeof r.intent === 'string' &&
    typeof r.reason === 'string' &&
    typeof r.alternative === 'string' &&
    typeof r.fingerprint === 'string' &&
    typeof r.toolName === 'string'
  );
}

/** Same-intent denials within DENIAL_WINDOW_MS before DevControl stops the run. */
export const REPEATED_DENIAL_LIMIT = 3;
