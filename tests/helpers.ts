import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type AppConfig, loadConfig } from '../src/config/schema.js';
import { main } from '../src/cli/program.js';
import { Daemon } from '../src/daemon/server.js';
import { type Logger, silentLogger } from '../src/util/logger.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FAKE_CLAUDE = path.join(ROOT, 'tests', 'fixtures', 'fake-claude.mjs');

export function tempDir(prefix = 'devcontrol-test-'): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function rmrf(dir: string): void {
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Windows: files may be briefly locked by exiting processes.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

/** A git repository with a couple of committed files on `main`. */
export function makeRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'config', 'user.name', 'Test');
  gitIn(dir, 'config', 'user.email', 'test@example.com');
  gitIn(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.txt'), 'line 1\nline 2\n');
  fs.writeFileSync(path.join(dir, 'obsolete.txt'), 'remove me\n');
  fs.writeFileSync(path.join(dir, '.env'), 'PLACEHOLDER=1\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', 'initial');
  return dir;
}

export type TestHome = {
  home: string;
  repo: string;
  config: AppConfig;
  env: NodeJS.ProcessEnv;
  writeTask(id: string, opts?: TaskOpts): string;
  cleanup(): void;
};

export type TaskOpts = {
  directives?: string[];
  dependencies?: string[];
  timeoutSeconds?: number;
  project?: string;
  extraBody?: string;
};

export function taskMarkdown(id: string, opts: TaskOpts = {}): string {
  const fm = [`id: ${id}`];
  if (opts.dependencies?.length) fm.push(`dependencies: [${opts.dependencies.join(', ')}]`);
  if (opts.timeoutSeconds) fm.push('limits:', `  timeoutSeconds: ${opts.timeoutSeconds}`);
  return [
    '---',
    ...fm,
    '---',
    `# Task ${id}`,
    '',
    '## Objective',
    `Do the work for ${id}.`,
    '',
    '## Scope',
    '- Edit files in the repository',
    '',
    '## Out of Scope',
    '- Anything else',
    '',
    '## Acceptance Criteria',
    '- The fake run finishes',
    '',
    '## Verification',
    '- Inspect the diff',
    '',
    ...(opts.directives ?? []).map((d) => `<!-- fake: ${d} -->`),
    opts.extraBody ?? '',
  ].join('\n');
}

export function makeHome(
  options: {
    project?: string;
    protectedPaths?: string[];
    env?: Record<string, string>;
    /** Extra project.yaml lines (e.g. externalReview / verification). */
    projectYaml?: string[];
  } = {},
): TestHome {
  const base = tempDir();
  const home = path.join(base, 'home');
  const repo = makeRepo(path.join(base, 'repo'));
  const project = options.project ?? 'demo';
  fs.mkdirSync(path.join(home, 'projects', project), { recursive: true });
  fs.mkdirSync(path.join(home, 'tasks', project), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'projects', project, 'project.yaml'),
    [
      `id: ${project}`,
      `name: Demo Project`,
      `repoPath: ${JSON.stringify(repo)}`,
      `protectedBranches: [main]`,
      `protectedPaths: ${JSON.stringify(options.protectedPaths ?? ['.env'])}`,
      `defaultTimeoutSeconds: 120`,
      ...(options.projectYaml ?? []),
    ].join('\n'),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DEVCONTROL_HOME: home,
    DEVCONTROL_CLAUDE_PATH: FAKE_CLAUDE,
    DEVCONTROL_PORT: '0',
    DEVCONTROL_STOP_GRACE_MS: '500',
    DEVCONTROL_LOG_LEVEL: 'error',
    // Supervisor: offline fake by default, per-home budget ledger (never the real per-user one).
    DEVCONTROL_SUPERVISOR_PROVIDER: 'fake',
    DEVCONTROL_GPT_DISABLED: 'false',
    DEVCONTROL_GPT_LEDGER_PATH: path.join(base, 'ledger', 'gpt-budget.sqlite'),
    ...options.env,
  };
  delete env.DEVCONTROL_DB_PATH;
  const config = loadConfig(env, home);
  return {
    home,
    repo,
    config,
    env,
    writeTask(id, opts = {}) {
      const file = path.join(home, 'tasks', opts.project ?? project, `${id}.md`);
      fs.writeFileSync(file, taskMarkdown(id, opts));
      return path.relative(home, file);
    },
    cleanup() {
      // Worktrees live in the home; prune them from the repo first so git releases them.
      try {
        gitIn(repo, 'worktree', 'prune');
      } catch {
        /* ignore */
      }
      rmrf(base);
    },
  };
}

export async function startDaemon(h: TestHome, logger: Logger = silentLogger): Promise<Daemon> {
  return Daemon.start({ config: h.config, logger, port: 0, env: h.env });
}

export type CliResult = { code: number; stdout: string; stderr: string };

export async function cli(
  h: TestHome,
  argv: string[],
  extra: { signal?: AbortSignal } = {},
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    env: h.env,
    cwd: h.home,
    signal: extra.signal,
    pollMs: 50,
  });
  return { code, stdout, stderr };
}

export async function waitFor<T>(
  fn: () => T | undefined | false,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Command line for running TypeScript entry points in a child node process. */
export function tsxNodeArgs(entry: string): string[] {
  return ['--import', 'tsx', path.join(ROOT, entry)];
}
