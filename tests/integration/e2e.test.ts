/**
 * Phase 0-1 acceptance scenarios (E2E-01 … E2E-12). Everything runs against the Fake
 * Claude CLI, a temporary git repository and a real daemon + CLI — no external API calls.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/client.js';
import { readDaemonInfo } from '../../src/daemon/info.js';
import type { Daemon } from '../../src/daemon/server.js';
import type { RunEvent } from '../../src/domain/event.js';
import type { Run, RunStatus } from '../../src/domain/run.js';
import { isProcessAlive } from '../../src/runner/process-manager.js';
import { Store } from '../../src/storage/store.js';
import { createLogger } from '../../src/util/logger.js';
import { cli, gitIn, makeHome, ROOT, startDaemon, type TestHome, tsxNodeArgs, waitFor } from '../helpers.js';

let h: TestHome;
let daemon: Daemon | undefined;
const extraCleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of extraCleanup.splice(0)) await fn();
  await daemon?.stop();
  daemon = undefined;
  h?.cleanup();
});

async function setup(options: Parameters<typeof makeHome>[0] = {}) {
  h = makeHome(options);
  daemon = await startDaemon(h);
  return daemon;
}

async function importAndStart(id: string, opts: Parameters<TestHome['writeTask']>[1] = {}): Promise<Run> {
  const file = h.writeTask(id, opts);
  const imp = await cli(h, ['task', 'import', file]);
  expect(imp.code, imp.stderr).toBe(0);
  const res = await cli(h, ['run', 'start', id, '--json']);
  expect(res.code, res.stderr + res.stdout).toBe(0);
  return (JSON.parse(res.stdout) as { run: Run }).run;
}

const runOf = (id: string) => (daemon as Daemon).store.runs.require(id);
const eventsOf = (id: string): RunEvent[] => (daemon as Daemon).store.events.list(id, { limit: 100_000 });
const waitStatus = (id: string, statuses: RunStatus[]) =>
  waitFor(() => statuses.includes(runOf(id).status) && runOf(id), 20_000);
const finished = (id: string) => (daemon as Daemon).service.waitForRun(id);

describe('Phase 0-1 E2E', () => {
  it('E2E-01: imports a Markdown task, runs it through Fake Claude and records success', async () => {
    await setup();
    const run = await importAndStart('E01', {
      directives: ['say Reading task specification', 'write hello.txt hi'],
    });
    expect(run.status).toBe('CREATED');
    const done = await finished(run.id);

    expect(done.status).toBe('SUCCEEDED');
    expect(done.exitCode).toBe(0);
    expect(done.claudeSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(done.claudeSessionId).not.toBe(done.id); // Run ID and Claude session ID are distinct
    // The spec reached Claude: the directive inside it was executed in the worktree.
    expect(fs.readFileSync(path.join(done.workspacePath as string, 'hello.txt'), 'utf8')).toBe('hi\n');

    const types = eventsOf(run.id).map((e) => e.type);
    for (const t of [
      'RUN_CREATED',
      'RUN_STARTED',
      'SESSION_STARTED',
      'ASSISTANT_MESSAGE',
      'TOOL_STARTED',
      'TOOL_FINISHED',
      'CLAUDE_RESULT',
      'FILE_CHANGED',
      'RUN_FINISHED',
    ] as const) {
      expect(types).toContain(t);
    }
    expect(types.at(-1)).toBe('RUN_FINISHED');

    // Success != completion: the task waits for human review.
    const show = await cli(h, ['run', 'show', run.id]);
    expect(show.stdout).toMatch(/Status:\s+SUCCEEDED/);
    expect(show.stdout).toMatch(/Task:\s+demo\/E01 \(AWAITING_REVIEW\)/);
    expect(show.stdout).toMatch(/Files changed: 1/);
    expect(show.stdout).toMatch(/Exit code:\s+0/);
    expect((await cli(h, ['run', 'status', run.id])).stdout.trim()).toBe('SUCCEEDED');
  });

  it('E2E-02: another terminal follows events live while the run is in progress', async () => {
    await setup();
    const run = await importAndStart('E02', {
      directives: ['say step one', 'sleep 1500', 'say step two', 'sleep 500', 'say step three'],
    });
    await waitStatus(run.id, ['RUNNING']);

    // A separate OS process, like a second terminal.
    const follower = spawn(
      process.execPath,
      [...tsxNodeArgs('src/cli/index.ts'), 'run', 'logs', run.id, '--follow'],
      {
        cwd: ROOT,
        env: h.env,
        windowsHide: true,
      },
    );
    let out = '';
    let sawStepOneWhileRunning = false;
    follower.stdout.on('data', (c: Buffer) => {
      out += c.toString('utf8');
      if (out.includes('Claude: step one') && runOf(run.id).status === 'RUNNING')
        sawStepOneWhileRunning = true;
    });
    const code = await new Promise<number>((r) => follower.on('exit', (c) => r(c ?? 1)));

    expect(code).toBe(0);
    expect(sawStepOneWhileRunning).toBe(true);
    const order = [
      'Claude: step one',
      'Claude: step two',
      'Claude: step three',
      'Run finished',
      'Run SUCCEEDED',
    ];
    const positions = order.map((s) => out.indexOf(s));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  }, 60_000);

  it("E2E-03: stop terminates only that run's process tree and does not restart it", async () => {
    await setup();
    const pidFile = path.join(h.home, 'grandchild.pid');
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
    extraCleanup.push(() => void bystander.kill());

    const run = await importAndStart('E03', {
      directives: [`spawn-child ${pidFile}`, 'ignore-sigterm', 'hang'],
    });
    const running = await waitStatus(run.id, ['RUNNING']);
    const grandchild = Number(
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')),
    );

    const stop = await cli(h, ['run', 'stop', run.id]);
    expect(stop.code).toBe(0);
    expect(stop.stdout).toMatch(/Stopping run/);
    const done = await finished(run.id);

    expect(done.status).toBe('CANCELLED');
    expect(done.stopReason).toBe('USER');
    expect(isProcessAlive(running.pid as number)).toBe(false);
    await waitFor(() => !isProcessAlive(grandchild), 5000);
    expect(isProcessAlive(bystander.pid as number)).toBe(true); // unrelated process untouched
    expect(eventsOf(run.id).map((e) => e.type)).toContain('STOP_REQUESTED');
    expect(eventsOf(run.id).at(-1)?.type).toBe('RUN_CANCELLED');

    // Task returns to READY; nothing restarts it automatically.
    expect(daemon?.store.tasks.get('demo', 'E03')?.status).toBe('READY');
    await new Promise((r) => setTimeout(r, 500));
    expect(daemon?.store.runs.list({ taskId: 'E03' })).toHaveLength(1);

    // Stopping again is a harmless no-op.
    const again = await cli(h, ['run', 'stop', run.id]);
    expect(again.code).toBe(0);
    expect(again.stdout).toMatch(/already finished: CANCELLED/);
  }, 60_000);

  it('E2E-04: a run exceeding its time limit is stopped automatically as TIMED_OUT', async () => {
    await setup();
    const run = await importAndStart('E04', { directives: ['hang'], timeoutSeconds: 1 });
    const done = await finished(run.id);
    expect(done.status).toBe('TIMED_OUT');
    expect(done.stopReason).toBe('TIMEOUT');
    expect(done.errorMessage).toMatch(/time limit of 1s/);
    expect(eventsOf(run.id).at(-1)?.type).toBe('RUN_TIMED_OUT');
    expect(isProcessAlive(done.pid as number)).toBe(false);
  }, 30_000);

  it('E2E-05: failures keep exit code, error and logs in the database', async () => {
    await setup();
    const run = await importAndStart('E05', {
      directives: ['stderr compiler exploded', 'result-error Build failed'],
    });
    const done = await finished(run.id);
    expect(done.status).toBe('FAILED');
    expect(done.exitCode).toBe(1);
    expect(done.errorCode).toBe('CLAUDE_ERROR_RESULT');
    expect(done.errorMessage).toMatch(/Build failed/);
    const events = eventsOf(run.id);
    expect(events.find((e) => e.type === 'STDERR')?.payload).toMatchObject({ line: 'compiler exploded' });
    expect(events.at(-1)?.type).toBe('RUN_FAILED');
    expect(daemon?.store.tasks.get('demo', 'E05')?.status).toBe('READY');

    const crash = await importAndStart('E05b', { directives: ['exit 3'] });
    const crashed = await finished(crash.id);
    expect(crashed).toMatchObject({ status: 'FAILED', exitCode: 3, errorCode: 'NONZERO_EXIT' });

    const show = await cli(h, ['run', 'show', run.id, '--json']);
    expect(JSON.parse(show.stdout).run).toMatchObject({ status: 'FAILED', exitCode: 1 });
  }, 30_000);

  it('E2E-06: after a daemon crash the orphaned run is detected, killed and marked INTERRUPTED', async () => {
    h = makeHome();
    const pidFile = path.join(h.home, 'grandchild.pid');
    h.writeTask('E06', { directives: [`spawn-child ${pidFile}`, 'hang'] });
    expect((await cli(h, ['task', 'import', 'tasks/demo/E06.md'])).code).toBe(0);

    // Daemon #1 runs as its own OS process.
    const proc = spawn(process.execPath, tsxNodeArgs('src/daemon/main.ts'), {
      cwd: ROOT,
      env: h.env,
      stdio: 'ignore',
      windowsHide: true,
    });
    extraCleanup.push(() => void proc.kill());
    const info = await waitFor(() => {
      const i = readDaemonInfo(h.config);
      return i?.pid === proc.pid ? i : undefined;
    }, 20_000);
    const client = new DaemonClient(info);
    const { run } = await client.request<{ run: Run }>('POST', '/runs', { task: 'E06' });

    const store = Store.open(h.config.dbPath);
    const running = await waitFor(() => {
      const r = store.runs.require(run.id);
      return r.status === 'RUNNING' && r.pid ? r : undefined;
    }, 20_000);
    const grandchild = Number(
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')),
    );
    store.close();

    // Hard crash of the daemon process only. On Windows the OS job object also ends Claude;
    // on POSIX Claude survives as an orphan and recovery must kill it.
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(proc.pid), '/F']);
    else process.kill(proc.pid as number, 'SIGKILL');
    await new Promise((r) => proc.once('exit', r));
    const stale = Store.open(h.config.dbPath);
    expect(stale.runs.require(run.id).status).toBe('RUNNING'); // owner is gone, DB still says RUNNING
    stale.close();

    // Daemon #2 recovers.
    daemon = await startDaemon(h);
    const recovered = runOf(run.id);
    expect(recovered.status).toBe('INTERRUPTED');
    expect(recovered.errorCode).toBe('DAEMON_RESTART');
    await waitFor(() => !isProcessAlive(running.pid as number), 5000);
    await waitFor(() => !isProcessAlive(grandchild), 5000);
    expect(daemon.store.tasks.get('demo', 'E06')?.status).toBe('READY');
    const types = eventsOf(run.id).map((e) => e.type);
    expect(types).toContain('RUN_INTERRUPTED');
    expect(types).toContain('SESSION_STARTED'); // history from before the crash is intact
  }, 90_000);

  it('E2E-07: a second run in the same project is rejected, also under a race', async () => {
    await setup();
    const first = await importAndStart('E07a', { directives: ['hang'] });
    h.writeTask('E07b');
    await cli(h, ['task', 'import', 'tasks/demo/E07b.md']);
    const second = await cli(h, ['run', 'start', 'E07b']);
    expect(second.code).toBe(4);
    expect(second.stderr).toMatch(/already has an active run/);
    const sameTask = await cli(h, ['run', 'start', 'E07a']);
    expect(sameTask.code).toBe(4);

    await cli(h, ['run', 'stop', first.id]);
    await finished(first.id);

    // Concurrent requests: exactly one wins.
    h.writeTask('E07c', { directives: ['hang'] });
    await cli(h, ['task', 'import', 'tasks/demo/E07c.md']);
    await cli(h, ['task', 'reopen', 'E07a']);
    const client = DaemonClient.connect(h.config);
    const results = await Promise.allSettled(
      ['E07a', 'E07b', 'E07c'].map((t) => client.request<{ run: Run }>('POST', '/runs', { task: t })),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(1);
    const winner = (ok[0] as PromiseFulfilledResult<{ run: Run }>).value.run;
    await cli(h, ['run', 'stop', winner.id]);
    await finished(winner.id);
  }, 60_000);

  it('E2E-08: added, modified, deleted, binary and committed files are all detected', async () => {
    await setup();
    const run = await importAndStart('E08', {
      directives: [
        'write docs/new.md fresh content',
        'append src/app.txt line 3',
        'delete obsolete.txt',
        'binary assets/logo.bin',
        'commit snapshot',
        'write after-commit.txt untracked',
      ],
    });
    expect((await finished(run.id)).status).toBe('SUCCEEDED');
    const diff = await cli(h, ['run', 'diff', run.id, '--json']);
    const files = (
      JSON.parse(diff.stdout).changes.files as { path: string; changeType: string; binary: boolean }[]
    )
      .map((f) => `${f.changeType}:${f.path}${f.binary ? ':bin' : ''}`)
      .sort();
    expect(files).toEqual([
      'ADDED:after-commit.txt',
      'ADDED:assets/logo.bin:bin',
      'ADDED:docs/new.md',
      'DELETED:obsolete.txt',
      'MODIFIED:src/app.txt',
    ]);
    const patch = await cli(h, ['run', 'diff', run.id]);
    expect(patch.stdout).toContain('+line 3');
    expect(eventsOf(run.id).filter((e) => e.type === 'FILE_CHANGED')).toHaveLength(5);
    expect((await cli(h, ['run', 'show', run.id])).stdout).toMatch(/Files changed: 5/);
  });

  it('E2E-09: failed runs never touch the original branch; changes stay in the run worktree', async () => {
    await setup();
    const mainBefore = gitIn(h.repo, 'rev-parse', 'refs/heads/main');
    const run = await importAndStart('E09', {
      directives: ['write feature.txt partial work', 'commit wip', 'result-error tests failed'],
    });
    const done = await finished(run.id);
    expect(done.status).toBe('FAILED');
    expect(gitIn(h.repo, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
    expect(gitIn(h.repo, 'status', '--porcelain')).toBe('');
    expect(fs.existsSync(path.join(h.repo, 'feature.txt'))).toBe(false);
    expect(fs.existsSync(path.join(done.workspacePath as string, 'feature.txt'))).toBe(true);
    expect(gitIn(h.repo, 'branch', '--list', done.branchName as string)).toContain(done.branchName as string);
    expect(daemon?.store.runs.getChanges(run.id)?.files.map((f) => f.path)).toEqual(['feature.txt']);

    // Touching a protected path fails the run even if Claude reports success.
    const prot = await importAndStart('E09b', { directives: ['write .env STOLEN=1'] });
    const protDone = await finished(prot.id);
    expect(protDone.status).toBe('FAILED');
    expect(protDone.errorCode).toBe('PROTECTION_VIOLATION');
    expect(fs.readFileSync(path.join(h.repo, '.env'), 'utf8')).toBe('PLACEHOLDER=1\n');
  }, 30_000);

  it('E2E-10: a run keeps the exact spec and hash it was given, even if the file changes', async () => {
    await setup();
    const file = h.writeTask('E10', { directives: ['say original'] });
    await cli(h, ['task', 'import', file]);
    const imported = daemon?.store.tasks.get('demo', 'E10');

    // Edit the Markdown after import but before running.
    fs.appendFileSync(path.join(h.home, file), '\n<!-- fake: say edited -->\n');
    const res = await cli(h, ['run', 'start', 'E10', '--json']);
    const run = (JSON.parse(res.stdout) as { run: Run }).run;
    const done = await finished(run.id);

    expect(done.taskSpecHash).toBe(imported?.specHash);
    expect(done.taskSpecContent).toBe(imported?.specContent);
    const events = eventsOf(run.id);
    expect(events.find((e) => e.type === 'SYSTEM_WARNING')?.payload).toMatchObject({
      code: 'SPEC_CHANGED_SINCE_IMPORT',
    });
    const said = events
      .filter((e) => e.type === 'ASSISTANT_MESSAGE')
      .map((e) => (e.payload as { text: string }).text);
    expect(said).toContain('original');
    expect(said).not.toContain('edited');

    // Re-importing changes the task, not history.
    await cli(h, ['task', 'import', file]);
    expect(daemon?.store.tasks.get('demo', 'E10')?.specHash).not.toBe(done.taskSpecHash);
    expect(runOf(run.id).taskSpecHash).toBe(imported?.specHash);
    expect((await cli(h, ['run', 'show', run.id])).stdout).toMatch(/task spec has changed since/);
  });

  it('E2E-11: full run history is readable after a daemon restart', async () => {
    await setup();
    const run = await importAndStart('E11', { directives: ['say one', 'write a.txt x', 'say two'] });
    await finished(run.id);
    const before = (await cli(h, ['run', 'logs', run.id, '--json'])).stdout;
    expect(before.split('\n').filter(Boolean).length).toBeGreaterThan(10);

    await daemon?.stop();
    daemon = undefined;
    // Without any daemon, the CLI still reads history from SQLite.
    const offline = await cli(h, ['run', 'logs', run.id, '--json']);
    expect(offline.stdout).toBe(before);

    daemon = await startDaemon(h);
    const after = (await cli(h, ['run', 'logs', run.id, '--json'])).stdout;
    expect(after).toBe(before);
    const seqs = after
      .split('\n')
      .filter(Boolean)
      .map((l) => (JSON.parse(l) as RunEvent).sequence);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    // Resuming from a cursor returns exactly the remainder.
    const tail = (await cli(h, ['run', 'logs', run.id, '--json', '--after', '5'])).stdout
      .split('\n')
      .filter(Boolean);
    expect(tail.length).toBe(seqs.length - 5);
  });

  it('E2E-12: API keys and secrets never reach the event DB or logs', async () => {
    const secret = 'sk-ant-api03-E2ESECRETVALUE-DO-NOT-STORE-1234567890';
    h = makeHome({ env: { ANTHROPIC_API_KEY: secret, DEVCONTROL_SKIP_AUTH_CHECK: 'true' } });
    let logText = '';
    daemon = await startDaemon(
      h,
      createLogger('debug', (l) => (logText += l)),
    );
    const run = await importAndStart('E12', {
      directives: ['secret', 'stderr token=sk-ant-api03-STDERRLEAK12345'],
    });
    const done = await finished(run.id);
    expect(done.status).toBe('SUCCEEDED');

    // Claude did receive the key (it was echoed), but storage only has the redacted form.
    const events = JSON.stringify(eventsOf(run.id));
    expect(events).toContain('[REDACTED]');
    for (const leak of [
      secret,
      'sk-ant-api03-FAKEFAKE',
      'sk-ant-api03-inputsecret',
      'sk-ant-api03-STDERRLEAK',
    ]) {
      expect(events).not.toContain(leak);
    }
    await daemon.stop();
    daemon = undefined;
    for (const f of fs.readdirSync(h.config.dataDir).filter((n) => n.startsWith('devcontrol.db'))) {
      const bytes = fs.readFileSync(path.join(h.config.dataDir, f)).toString('latin1');
      expect(bytes.includes(secret), f).toBe(false);
      expect(bytes.includes('sk-ant-api03-FAKEFAKE'), f).toBe(false);
    }
    expect(logText.length).toBeGreaterThan(0);
    expect(logText).not.toContain(secret);
    expect(JSON.stringify(done)).not.toContain(secret);
  });
});
