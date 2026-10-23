/**
 * MANUAL, OPT-IN smoke test with the REAL Claude Code CLI (P5-14). Never run by npm test/test:ui.
 * It may use your Claude subscription/API quota. Double opt-in:
 *   DEVCONTROL_CLAUDE_SMOKE=YES npm run smoke:claude -- --confirm-real-claude
 *
 * In a throw-away temp home + git repo it: runs one tiny task (edit a file), checks events,
 * changes and that main/HEAD did not move; then starts a second run and stops it mid-way to check
 * the process tree is gone. GPT stays OFF (fake provider, never called). Prints a JSON report.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/schema.js';
import { Daemon } from '../src/daemon/server.js';
import { isProcessAlive } from '../src/runner/process-manager.js';
import { importTasks, syncProjects } from '../src/services/project-service.js';
import { silentLogger } from '../src/util/logger.js';

if (process.env.DEVCONTROL_CLAUDE_SMOKE !== 'YES' || !process.argv.includes('--confirm-real-claude')) {
  process.stderr.write(
    'Refusing: set DEVCONTROL_CLAUDE_SMOKE=YES and pass --confirm-real-claude (this calls the real Claude Code CLI).\n',
  );
  process.exit(2);
}

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'devcontrol-claude-smoke-')));
const home = path.join(base, 'home');
const repo = path.join(base, 'repo');
fs.mkdirSync(repo, { recursive: true });
git(repo, 'init', '-q', '-b', 'main');
git(repo, 'config', 'user.name', 'Smoke');
git(repo, 'config', 'user.email', 'smoke@example.com');
fs.writeFileSync(path.join(repo, 'README.md'), '# smoke\n');
git(repo, 'add', '-A');
git(repo, 'commit', '-q', '-m', 'init');
fs.mkdirSync(path.join(home, 'projects', 'smoke'), { recursive: true });
fs.mkdirSync(path.join(home, 'tasks', 'smoke'), { recursive: true });
fs.writeFileSync(
  path.join(home, 'projects', 'smoke', 'project.yaml'),
  `id: smoke\nrepoPath: ${JSON.stringify(repo)}\nprotectedPaths: [".env"]\ndefaultTimeoutSeconds: 300\nclaude:\n  permissionMode: acceptEdits\n  maxTurns: 6\n`,
);
const task = (id: string, objective: string) =>
  fs.writeFileSync(
    path.join(home, 'tasks', 'smoke', `${id}.md`),
    `---\nid: ${id}\n---\n# ${id}\n## Objective\n${objective}\n## Scope\n- hello.txt\n## Out of Scope\n- everything else\n## Acceptance Criteria\n- hello.txt contains the word hello\n## Verification\n- read the file\n`,
  );
task('S1', 'Create a file named hello.txt containing exactly the line: hello from DevControl smoke');
task(
  'S2',
  'Write a long, detailed essay (at least 3000 words) into essay.txt about version control, section by section.',
);

const env = {
  ...process.env,
  DEVCONTROL_HOME: home,
  DEVCONTROL_SUPERVISOR_PROVIDER: 'fake',
  DEVCONTROL_GPT_DISABLED: 'true',
  DEVCONTROL_GPT_LEDGER_PATH: path.join(base, 'ledger.sqlite'),
};
const config = loadConfig(env, home);
const daemon = await Daemon.start({ config, logger: silentLogger, port: 0, env });
const report: Record<string, unknown> = { base, claudePath: config.claudePath ?? '(PATH)' };
try {
  syncProjects(daemon.store, config);
  importTasks(daemon.store, config, ['tasks/smoke/S1.md', 'tasks/smoke/S2.md']);
  const mainBefore = git(repo, 'rev-parse', 'main');
  const r1 = await daemon.service.waitForRun(daemon.service.startRun({ task: 'S1', projectId: 'smoke' }).id);
  const ev1 = daemon.store.events.list(r1.id, { limit: 100000 });
  const changes = daemon.store.runs.getChanges(r1.id);
  report.run1 = {
    status: r1.status,
    errorCode: r1.errorCode ?? null,
    events: ev1.length,
    types: [...new Set(ev1.map((e) => e.type))],
    changed: changes?.files.map((f) => f.path) ?? [],
    helloInWorktree: fs.existsSync(path.join(r1.workspacePath ?? '', 'hello.txt')),
  };
  const s2 = daemon.service.startRun({ task: 'S2', projectId: 'smoke' });
  const started = Date.now();
  while (daemon.store.runs.require(s2.id).status !== 'RUNNING' && Date.now() - started < 60_000)
    await new Promise((r) => setTimeout(r, 250));
  await new Promise((r) => setTimeout(r, 4000));
  const pid = daemon.store.runs.require(s2.id).pid;
  await daemon.service.stopRun(s2.id);
  const r2 = await daemon.service.waitForRun(s2.id);
  await new Promise((r) => setTimeout(r, 1500));
  report.run2 = { status: r2.status, pid, processGone: pid ? !isProcessAlive(pid) : null };
  report.git = {
    mainUnchanged: git(repo, 'rev-parse', 'main') === mainBefore,
    repoClean: git(repo, 'status', '--porcelain') === '',
    head: git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'),
  };
  report.pass =
    r1.status === 'SUCCEEDED' &&
    (report.run1 as { helloInWorktree: boolean }).helloInWorktree &&
    r2.status === 'CANCELLED' &&
    (report.run2 as { processGone: boolean }).processGone &&
    (report.git as { mainUnchanged: boolean }).mainUnchanged;
} finally {
  await daemon.stop();
}
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
process.exit(report.pass ? 0 : 1);
