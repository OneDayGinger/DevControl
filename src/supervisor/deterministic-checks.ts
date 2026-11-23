import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { ProjectConfig } from '../config/schema.js';
import type { Run } from '../domain/run.js';
import type { Task } from '../domain/task.js';
import { matchesAny, worktreeTreeHash } from '../git/git.js';
import { parseTaskMarkdown } from '../parser/markdown-task.js';
import { buildChildEnv } from '../runner/claude-adapter.js';
import type { ProcessTreeKiller } from '../runner/process-manager.js';
import type { Store } from '../storage/store.js';
import { redactString } from '../util/redact.js';

/**
 * Mechanical verification (DC-P3-SPEC-v3 P3-03). Results come only from facts DevControl
 * observed itself — never from Claude's or GPT's text — so a self-reported "tests pass"
 * can never become a verified PASS, and no model output can change these results.
 */

export const CHECK_STATUSES = ['PASS', 'FAIL', 'NOT_RUN', 'UNKNOWN'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export type CheckResult = {
  name: string;
  kind: 'PROTECTED_PATHS' | 'PROTECTED_BRANCHES' | 'SCOPE_PATHS' | 'COMMAND';
  status: CheckStatus;
  detail: string;
  exitCode?: number;
  durationMs?: number;
  outputTail?: string;
  command?: string[];
};

export const OUTPUT_TAIL = 4000;

export function staticChecks(store: Store, run: Run, task: Task): CheckResult[] {
  const changes = store.runs.getChanges(run.id);
  const results: CheckResult[] = [];

  if (!changes) {
    results.push({ name: 'protected-paths', kind: 'PROTECTED_PATHS', status: 'UNKNOWN', detail: 'no recorded changes' });
  } else {
    const bad = changes.files.filter((f) => f.protectedPathViolation).map((f) => f.path);
    results.push({
      name: 'protected-paths',
      kind: 'PROTECTED_PATHS',
      status: bad.length ? 'FAIL' : 'PASS',
      detail: bad.length ? `protected paths modified: ${bad.join(', ')}` : `${changes.files.length} changed file(s), none protected`,
    });
  }

  const branchViolation = store.events
    .list(run.id, { types: ['SYSTEM_WARNING'], limit: 10_000 })
    .some((e) => /protected branches changed/.test(String((e.payload as { message?: string }).message ?? '')));
  const finished = !['CREATED', 'STARTING', 'RUNNING', 'STOPPING'].includes(run.status);
  results.push({
    name: 'protected-branches',
    kind: 'PROTECTED_BRANCHES',
    status: branchViolation ? 'FAIL' : finished ? 'PASS' : 'UNKNOWN',
    detail: branchViolation ? 'a protected branch moved during the run' : finished ? 'protected branch heads unchanged' : 'run not finished',
  });

  let scopePaths: string[] | undefined;
  try {
    scopePaths = parseTaskMarkdown(run.taskSpecContent, { specPath: task.specPath, defaultProjectId: task.projectId }).scopePaths;
  } catch {
    scopePaths = undefined;
  }
  if (!scopePaths?.length) {
    results.push({ name: 'scope-paths', kind: 'SCOPE_PATHS', status: 'NOT_RUN', detail: 'spec defines no scopePaths' });
  } else if (!changes) {
    results.push({ name: 'scope-paths', kind: 'SCOPE_PATHS', status: 'UNKNOWN', detail: 'no recorded changes' });
  } else {
    const outside = changes.files.filter((f) => !matchesAny(f.path, scopePaths as string[])).map((f) => f.path);
    results.push({
      name: 'scope-paths',
      kind: 'SCOPE_PATHS',
      status: outside.length ? 'FAIL' : 'PASS',
      detail: outside.length ? `outside scopePaths: ${outside.join(', ')}` : `all changes within ${scopePaths.join(', ')}`,
    });
  }
  return results;
} // prettier-ignore

/**
 * Spawns one trusted, admin-approved command (argv, no shell). Shared by the legacy
 * `run verify` path and DC-V2-05's independent verification mode. `killer`, when given, kills
 * the whole descendant process tree on timeout/abort instead of only the immediate child
 * (needed for commands like `npm test` that spawn further processes); omitting it preserves
 * the exact pre-DC-V2-05 behavior of the legacy path.
 */
export function runCommand(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  killer?: ProcessTreeKiller,
): Promise<{
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  durationMs: number;
  spawnError?: string;
  /** True when the AbortSignal fired, regardless of the eventual process exit code. */
  aborted?: boolean;
}> {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let aborted = false;
    let child;
    try {
      child = spawn(argv[0] as string, argv.slice(1), {
        cwd,
        shell: false,
        windowsHide: true,
        env: buildChildEnv(process.env, [], {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(killer && process.platform !== 'win32' ? { detached: true } : {}),
      });
    } catch (err) {
      resolve({
        exitCode: null,
        timedOut: false,
        output: '',
        durationMs: 0,
        spawnError: (err as Error).message,
      });
      return;
    }
    const append = (c: Buffer) => {
      output = (output + c.toString('utf8')).slice(-OUTPUT_TAIL * 2);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const kill = () => {
      if (killer && child.pid) {
        void killer.kill(child.pid);
        return;
      }
      try {
        child.kill('SIGKILL');
      } catch {
        /* gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: null,
        timedOut,
        aborted,
        output,
        durationMs: Date.now() - started,
        spawnError: err.message,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, timedOut, aborted, output, durationMs: Date.now() - started });
    });
  });
}

/** Static checks + the project's admin-approved commands, executed in the run's worktree. */
export async function runDeterministicChecks(
  store: Store,
  run: Run,
  task: Task,
  project: ProjectConfig,
  opts: { signal?: AbortSignal } = {},
): Promise<{ results: CheckResult[]; treeHash?: string }> {
  const results = staticChecks(store, run, task);
  const commands = project.verification.commands;
  const ws = run.workspacePath;
  if (commands.length === 0) {
    results.push({ name: 'commands', kind: 'COMMAND', status: 'NOT_RUN', detail: 'project.yaml defines no verification.commands' });
    return { results };
  }
  if (!ws || !fs.existsSync(ws)) {
    for (const c of commands) {
      results.push({ name: c.name, kind: 'COMMAND', status: 'NOT_RUN', detail: 'run worktree is not available', command: c.run });
    }
    return { results };
  }
  const before = await worktreeTreeHash(ws).catch(() => undefined);
  for (const c of commands) {
    const r = await runCommand(c.run, ws, c.timeoutSeconds * 1000, opts.signal);
    const tail = redactString(r.output.slice(-OUTPUT_TAIL));
    if (r.spawnError) {
      results.push({ name: c.name, kind: 'COMMAND', status: 'UNKNOWN', detail: `could not start: ${r.spawnError}`, command: c.run });
    } else if (r.timedOut) {
      results.push({ name: c.name, kind: 'COMMAND', status: 'FAIL', detail: `timed out after ${c.timeoutSeconds}s`, durationMs: r.durationMs, outputTail: tail, command: c.run });
    } else {
      results.push({
        name: c.name,
        kind: 'COMMAND',
        status: r.exitCode === 0 ? 'PASS' : 'FAIL',
        detail: `exit code ${r.exitCode}`,
        exitCode: r.exitCode ?? undefined,
        durationMs: r.durationMs,
        outputTail: tail,
        command: c.run,
      });
    }
  }
  const after = await worktreeTreeHash(ws).catch(() => undefined);
  if (before && after && before !== after) {
    // Something changed the tracked/untracked content while we were verifying.
    for (const r of results) {
      if (r.kind === 'COMMAND' && r.status === 'PASS') {
        r.status = 'UNKNOWN';
        r.detail += ' (worktree changed during verification)';
      }
    }
  }
  return { results, treeHash: after };
} // prettier-ignore
