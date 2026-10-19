/**
 * Browser E2E harness: a temporary DevControl home (git repo + projects + Fake Claude),
 * a real daemon process and a real `next start` server. Shared through e2e/.state.json.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = path.join(ROOT, 'e2e', '.state.json');
export const FAKE_CLAUDE = path.join(ROOT, 'tests', 'fixtures', 'fake-claude.mjs');
export const DASHBOARD_PORT = 3311;
export const BASE_URL = `http://127.0.0.1:${DASHBOARD_PORT}`;

export type State = {
  base: string;
  home: string;
  repo: string;
  daemonPid: number;
  nextPid: number;
  key: string;
};

export const state = (): State => JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as State;
export const saveState = (s: State) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

export function daemonEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.OPENAI_API_KEY; // browser E2E never has a real key
  return {
    ...env,
    DEVCONTROL_SUPERVISOR_PROVIDER: 'fake',
    DEVCONTROL_GPT_DISABLED: 'false',
    DEVCONTROL_GPT_LEDGER_PATH: path.join(home, '..', 'ledger', 'gpt-budget.sqlite'),
    DEVCONTROL_HOME: home,
    DEVCONTROL_CLAUDE_PATH: FAKE_CLAUDE,
    DEVCONTROL_PORT: '0',
    DEVCONTROL_STOP_GRACE_MS: '500',
    DEVCONTROL_SSE_HEARTBEAT_MS: '2000',
    DEVCONTROL_LOG_LEVEL: 'warn',
    DEVCONTROL_AUTOMATION: 'on',
  };
}

export function createHome(): { base: string; home: string; repo: string } {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'devcontrol-ui-')));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n');
  fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'line 1\nline 2\n');
  fs.writeFileSync(path.join(repo, 'obsolete.txt'), 'remove me\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'initial');
  for (const project of ['demo', 'second', 'empty']) {
    fs.mkdirSync(path.join(home, 'projects', project), { recursive: true });
    fs.mkdirSync(path.join(home, 'tasks', project), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'projects', project, 'project.yaml'),
      `id: ${project}\nname: ${project === 'demo' ? 'Demo Project' : project}\nrepoPath: ${JSON.stringify(repo)}\nprotectedPaths: [".env"]\ndefaultTimeoutSeconds: 300\n` +
        `verification:\n  commands:\n    - { name: unit-tests, run: ${JSON.stringify([process.execPath, '-e', 'process.exit(0)'])}, timeoutSeconds: 60 }\n`,
    );
  }
  return { base, home, repo };
}

export function writeTask(
  home: string,
  project: string,
  id: string,
  opts: { directives?: string[]; title?: string; timeoutSeconds?: number; dependencies?: string[] } = {},
): string {
  const fm = [`id: ${id}`];
  if (opts.title) fm.push(`title: ${JSON.stringify(opts.title)}`);
  if (opts.dependencies?.length) fm.push(`dependencies: [${opts.dependencies.join(', ')}]`);
  if (opts.timeoutSeconds) fm.push('limits:', `  timeoutSeconds: ${opts.timeoutSeconds}`);
  const body = [
    '---',
    ...fm,
    '---',
    `# Task ${id}`,
    '## Objective',
    `Objective of ${id}.`,
    '## Scope',
    '- Edit files',
    '## Out of Scope',
    '- Anything else',
    '## Acceptance Criteria',
    '- The run finishes',
    '- Files are changed',
    '## Verification',
    '- Inspect the diff',
    ...(opts.directives ?? []).map((d) => `<!-- fake: ${d} -->`),
    '',
  ].join('\n');
  const file = path.join(home, 'tasks', project, `${id}.md`);
  fs.writeFileSync(file, body);
  return path.relative(home, file);
}

export function cli(home: string, ...args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      process.execPath,
      ['--import', 'tsx', path.join(ROOT, 'src/cli/index.ts'), ...args],
      {
        cwd: ROOT,
        env: daemonEnv(home),
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

export function importTask(
  home: string,
  project: string,
  id: string,
  opts: Parameters<typeof writeTask>[3] = {},
) {
  const file = writeTask(home, project, id, opts);
  const r = cli(home, 'task', 'import', file);
  if (r.code !== 0) throw new Error(`import failed: ${r.stderr}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function readDaemonInfo(home: string): { pid: number; port: number; token: string } | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'data', 'daemon.json'), 'utf8')) as {
      pid: number;
      port: number;
      token: string;
    };
  } catch {
    return undefined;
  }
}

export async function startDaemon(home: string): Promise<number> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src/daemon/main.ts')], {
    cwd: ROOT,
    env: daemonEnv(home),
    stdio: ['ignore', 'ignore', fs.openSync(path.join(home, 'daemon-e2e.log'), 'a')],
    windowsHide: true,
    detached: true,
  });
  child.unref();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (readDaemonInfo(home)?.pid === child.pid) return child.pid as number;
    await sleep(100);
  }
  throw new Error('daemon did not start');
}

export function killTree(pid: number): void {
  try {
    if (process.platform === 'win32')
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function startNext(home: string): Promise<number> {
  const nextBin = path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [nextBin, 'start', '-H', '127.0.0.1', '-p', String(DASHBOARD_PORT)], {
    cwd: path.join(ROOT, 'apps', 'dashboard'),
    env: { ...process.env, DEVCONTROL_HOME: home, NODE_ENV: 'production' },
    stdio: ['ignore', 'ignore', fs.openSync(path.join(home, 'next-e2e.log'), 'a')],
    windowsHide: true,
    detached: true,
  });
  child.unref();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/login`);
      if (res.ok) return child.pid as number;
    } catch {
      /* not yet */
    }
    await sleep(250);
  }
  throw new Error('next did not start');
}
