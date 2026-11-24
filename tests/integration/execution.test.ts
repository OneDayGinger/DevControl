import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProjectFile } from '../../src/config/schema.js';
import { DaemonClient } from '../../src/daemon/client.js';
import { readDaemonInfo } from '../../src/daemon/info.js';
import { Daemon } from '../../src/daemon/server.js';
import { ClaudeCliAdapter, type ClaudeAdapter } from '../../src/runner/claude-adapter.js';
import { defaultTreeKiller, isProcessAlive } from '../../src/runner/process-manager.js';
import { processStartTime } from '../../src/reliability/process-guardian.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { importTasks, syncProjects } from '../../src/services/project-service.js';
import { Store } from '../../src/storage/store.js';
import { ConflictError, DevControlError } from '../../src/util/errors.js';
import { silentLogger } from '../../src/util/logger.js';
import { FAKE_CLAUDE, gitIn, makeHome, type TestHome, waitFor } from '../helpers.js';

let h: TestHome;
let store: Store | undefined;
let service: ExecutionService | undefined;
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  await service?.shutdown(10_000);
  service = undefined;
  for (const c of cleanups.splice(0)) await c();
  store?.close();
  store = undefined;
  h?.cleanup();
});

function setup(adapter?: ClaudeAdapter, overrides: { repoPath?: string; verificationCommand?: { name: string; run: string[] } } = {}) {
  h = makeHome();
  if (overrides.repoPath) {
    const file = path.join(h.config.projectsDir, 'demo', 'project.yaml');
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, 'utf8')
        .replace(/repoPath: .*/, `repoPath: ${JSON.stringify(overrides.repoPath)}`),
    );
  }
  store = Store.open(h.config.dbPath);
  syncProjects(store, h.config);
  service = new ExecutionService({
    store,
    config: h.config,
    adapter: adapter ?? new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: false, env: h.env }),
    killer: defaultTreeKiller(),
    logger: silentLogger,
    loadProject: (id) => {
      const project = readProjectFile(path.join(h.config.projectsDir, id, 'project.yaml'));
      if (overrides.verificationCommand) {
        return { ...project, verification: { ...project.verification, commands: [{ ...overrides.verificationCommand, timeoutSeconds: 600 }] } };
      }
      return project;
    },
  });
  return { store, service };
}

function addTask(id: string, opts: Parameters<TestHome['writeTask']>[1] = {}) {
  importTasks(store as Store, h.config, [h.writeTask(id, opts)]);
}

/** Adapter whose preflight blocks until released, to stop runs during STARTING. */
function gatedAdapter() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const real = new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: true });
  let started = 0;
  const adapter: ClaudeAdapter = {
    async preflight() {
      await gate;
      return real.preflight();
    },
    async start(o) {
      started++;
      return real.start(o);
    },
  };
  return { adapter, release, started: () => started };
}

describe('ExecutionService lifecycle', () => {
  it.each([['result-turn-limit', 'CLAUDE_TURN_LIMIT'], ['result-budget-limit', 'CLAUDE_BUDGET_LIMIT']])('preserves partial work and classifies %s', async (directive, code) => {
    const { service, store } = setup();
    addTask('T1', { directives: ['write partial.txt useful work', directive] });
    const done = await service.waitForRun(service.startRun({ task: 'T1', maxTurns: 20, maxBudgetUsd: 2 }).id);
    expect(done).toMatchObject({ status: 'FAILED', errorCode: code });
    expect(fs.readFileSync(path.join(done.workspacePath!, 'partial.txt'), 'utf8')).toContain('useful work');
    expect(store.runs.list({ taskId: 'T1', active: false })).toHaveLength(1);
  });

  it('blocks an explicit protected scope before starting the adapter', async () => {
    let called = false;
    const { service } = setup({ preflight: async () => { called = true; throw new Error('must not call'); }, start: async () => { throw new Error('must not start'); } });
    const rel = h.writeTask('T1');
    const file = path.join(h.home, rel);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('id: T1', 'id: T1\nscopePaths: [".env"]'));
    importTasks(store as Store, h.config, [rel]);
    const done = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(done).toMatchObject({ status: 'FAILED', errorCode: 'PREFLIGHT_BLOCKED' });
    expect(called).toBe(false);
    expect(done.workspacePath).toBeUndefined();
  });

  it('runs two explicitly approved independent workers and isolates failures (offline)', async () => {
    const gated = gatedAdapter();
    const { service, store } = setup(gated.adapter);
    fs.appendFileSync(path.join(h.config.projectsDir, 'demo', 'project.yaml'), '\nmultiplexing: { maxReservedBudgetUsd: 2 }\nclaude: { maxTurns: 20, maxBudgetUsd: 1 }\n');
    const addScoped = (id: string, scope: string, directives: string[]) => {
      const rel = h.writeTask(id, { directives });
      const file = path.join(h.home, rel);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(`id: ${id}`, `id: ${id}\nscopePaths: ["${scope}"]`));
      importTasks(store, h.config, [rel]);
    };
    addScoped('A', 'a.txt', ['write a.txt alpha', 'result-turn-limit']);
    addScoped('B', 'b.txt', ['write b.txt beta']);
    addScoped('C', 'c.txt', ['write c.txt gamma']);
    addScoped('D', 'a.txt', ['write a.txt duplicate']);
    try {
      const a = service.startRun({ task: 'A', parallel: true });
      expect(() => service.startRun({ task: 'D', parallel: true })).toThrow(/scope conflict/);
      const b = service.startRun({ task: 'B', parallel: true });
      expect(store.runs.listActive('demo')).toHaveLength(2);
      expect(() => service.startRun({ task: 'C', parallel: true })).toThrow(/capacity/);
      expect(gated.started()).toBe(0);
      gated.release();
      const [ra, rb] = await Promise.all([service.waitForRun(a.id), service.waitForRun(b.id)]);
      expect(gated.started()).toBe(2);
      expect(ra).toMatchObject({ status: 'FAILED', errorCode: 'CLAUDE_TURN_LIMIT' });
      expect(rb.status).toBe('SUCCEEDED');
      expect(ra.workspacePath).not.toBe(rb.workspacePath);
      expect(ra.baseCommit).toBe(rb.baseCommit);
      expect(fs.existsSync(path.join(ra.workspacePath!, 'b.txt'))).toBe(false);
      expect(fs.existsSync(path.join(rb.workspacePath!, 'a.txt'))).toBe(false);
      expect(gitIn(h.repo, 'status', '--porcelain')).toBe('');
      expect(store.runs.listActive()).toHaveLength(0);
      addScoped('E', 'e.txt', ['write outside.txt unexpected']);
      const outside = await service.waitForRun(service.startRun({ task: 'E', parallel: true }).id);
      expect(outside).toMatchObject({ status: 'FAILED', errorCode: 'PROTECTION_VIOLATION' });
    } finally {
      gated.release();
    }
  }, 60_000);

  it('runs a task repeatedly with increasing attempts and separate run/session ids', async () => {
    const { service, store } = setup();
    addTask('T1');
    const r1 = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const r2 = await service.waitForRun(service.startRun({ task: 'T1' }).id); // from AWAITING_REVIEW
    expect([r1.status, r2.status]).toEqual(['SUCCEEDED', 'SUCCEEDED']);
    expect([r1.attempt, r2.attempt]).toEqual([1, 2]);
    expect(r1.id).not.toBe(r2.id);
    expect(r1.claudeSessionId).not.toBe(r2.claudeSessionId);
    expect(r1.workspacePath).not.toBe(r2.workspacePath);
    expect(store.runs.list({ taskId: 'T1', active: false })).toHaveLength(2);
    expect(store.runs.list({ active: true })).toHaveLength(0);
  });

  it('rejects tasks with unmet dependencies until the dependency is approved', async () => {
    const { service, store } = setup();
    addTask('DEP');
    addTask('NEXT', { dependencies: ['DEP'] });
    expect(() => service.startRun({ task: 'NEXT' })).toThrow(/unmet dependencies: DEP/);
    await service.waitForRun(service.startRun({ task: 'DEP' }).id);
    expect(() => service.startRun({ task: 'NEXT' })).toThrowError(ConflictError);
    store.tasks.setStatus('demo', 'DEP', 'COMPLETED');
    expect(store.tasks.get('demo', 'NEXT')?.status).toBe('READY');
    expect((await service.waitForRun(service.startRun({ task: 'NEXT' }).id)).status).toBe('SUCCEEDED');
  });

  it('cancels a run stopped during STARTING without ever launching Claude', async () => {
    const gated = gatedAdapter();
    const { service, store } = setup(gated.adapter);
    addTask('T1');
    const run = service.startRun({ task: 'T1' });
    expect(store.runs.require(run.id).status).toBe('STARTING');
    const stop = await service.stopRun(run.id);
    expect(stop.result).toBe('stopping');
    expect((await service.stopRun(run.id)).result).toBe('already-stopping'); // duplicate stop
    gated.release();
    const done = await service.waitForRun(run.id);
    expect(done.status).toBe('CANCELLED');
    expect(gated.started()).toBe(0);
    const statuses = store.events
      .list(run.id)
      .filter((e) => e.type === 'RUN_STATUS_CHANGED')
      .map((e) => (e.payload as { to: string }).to);
    expect(statuses).toEqual(['STARTING', 'STOPPING', 'CANCELLED']);
  });

  it('times out during setup as TIMED_OUT', async () => {
    const gated = gatedAdapter();
    const { service } = setup(gated.adapter);
    addTask('T1');
    const run = service.startRun({ task: 'T1', timeoutSeconds: 1 });
    await new Promise((r) => setTimeout(r, 1300));
    gated.release();
    expect((await service.waitForRun(run.id)).status).toBe('TIMED_OUT');
  });

  it('treats stop right after completion as a no-op', async () => {
    const { service } = setup();
    addTask('T1');
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const res = await service.stopRun(run.id.slice(0, 8)); // prefix works too
    expect(res).toMatchObject({ result: 'already-finished', run: { status: 'SUCCEEDED' } });
  });

  it('records the terminal outcome exactly once', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['hang'] });
    const run = service.startRun({ task: 'T1' });
    await waitFor(() => store.runs.require(run.id).status === 'RUNNING');
    await Promise.all([service.stopRun(run.id), service.stopRun(run.id), service.stopRun(run.id)]);
    await service.waitForRun(run.id);
    const terminal = store.events
      .list(run.id)
      .filter((e) => /^RUN_(FINISHED|FAILED|CANCELLED|TIMED_OUT|INTERRUPTED)$/.test(e.type));
    expect(terminal.map((e) => e.type)).toEqual(['RUN_CANCELLED']);
    expect(store.events.count(run.id, 'STOP_REQUESTED')).toBe(1);
  });

  it('fails cleanly when preflight fails, leaving no worktree', async () => {
    const adapter: ClaudeAdapter = {
      preflight: () =>
        Promise.reject(new DevControlError('CLAUDE_AUTH_FAILED', 'Claude Code is not authenticated')),
      start: () => Promise.reject(new Error('must not start')),
    };
    const { service, store } = setup(adapter);
    addTask('T1');
    const done = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(done).toMatchObject({ status: 'FAILED', errorCode: 'CLAUDE_AUTH_FAILED' });
    expect(done.workspacePath).toBeUndefined();
    expect(store.tasks.get('demo', 'T1')?.status).toBe('READY');
  });

  it('blocks a missing required verification executable without starting Claude', async () => {
    const real = new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: true });
    let started = 0;
    const adapter: ClaudeAdapter = {
      preflight: () => real.preflight(),
      start: (opts) => {
        started++;
        return real.start(opts);
      },
    };
    const { service, store } = setup(adapter, {
      verificationCommand: { name: 'missing', run: ['definitely-unavailable-xyzzy-9271', '--version'] },
    });
    addTask('T1');
    const done = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(done).toMatchObject({ status: 'FAILED', errorCode: 'PREFLIGHT_BLOCKED' });
    expect(started).toBe(0);
    expect(store.tasks.get('demo', 'T1')?.status).toBe('READY');
    expect(
      store.events.list(done.id).find((e) =>
        e.type === 'CLAUDE_SYSTEM' && (e.payload as { subtype?: string }).subtype === 'run_preflight',
      )?.payload,
    ).toMatchObject({ status: 'BLOCK' });
    expect(store.events.list(done.id).some((e) => e.type === 'RUN_STARTED')).toBe(false);
    // A Git worktree is created before preflight so ignored local.properties is not
    // confused with the real run environment. It stays available for audit.
    expect(done.workspacePath).toBeTruthy();
  });

  it('fails with WORKSPACE_ERROR when the project repo is not a git repository', async () => {
    const plain = path.join(makeHome().home, 'not-a-repo');
    fs.mkdirSync(plain, { recursive: true });
    const { service } = setup(undefined, { repoPath: plain });
    addTask('T1');
    const done = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(done).toMatchObject({ status: 'FAILED', errorCode: 'WORKSPACE_ERROR' });
  });

  it('flags a run that exits 0 without a result message', async () => {
    const { service } = setup();
    addTask('T1', { directives: ['no-result'] });
    expect(await service.waitForRun(service.startRun({ task: 'T1' }).id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'NO_RESULT',
    });
  });

  it('keeps odd stream content: unknown types, garbage, split UTF-8, duplicates, thinking ticks', async () => {
    const { service, store } = setup();
    addTask('T1', {
      directives: ['thinking-ticks 50', 'unknown', 'garbage', 'say before', 'duplicate', 'split'],
    });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(run.status).toBe('SUCCEEDED');
    const events = store.events.list(run.id);
    expect(events.find((e) => e.type === 'UNKNOWN_EVENT')?.payload).toMatchObject({
      originalType: 'mystery_event',
    });
    expect(events.find((e) => e.type === 'SYSTEM_WARNING')?.payload).toMatchObject({
      code: 'INVALID_STREAM_JSON',
    });
    const texts = events
      .filter((e) => e.type === 'ASSISTANT_MESSAGE')
      .map((e) => (e.payload as { text: string }).text);
    expect(texts.filter((t) => t === 'before')).toHaveLength(1); // duplicate dropped
    expect(texts).toContain('분할된 UTF-8 메시지 — 한글과 emoji 🚀 테스트');
    // Ticks are aggregated, not stored. CLAUDE_SYSTEM contains the DC-V2-08 execution
    // policy, artifact reservation/summary, preflight, guard status and boundary attestation;
    // no per-tick events.
    expect(
      events
        .filter((e) => e.type === 'CLAUDE_SYSTEM')
        .map((e) => (e.payload as { subtype?: string }).subtype),
    ).toEqual([
      'execution_policy',
      'run_artifacts',
      'run_preflight',
      'pretool_guard',
      'execution_boundary',
      'pretool_guard',
      'run_artifacts_summary',
    ]);
    expect(
      (events.at(-1)?.payload as { stream: { thinkingTokenTicks: number } }).stream.thinkingTokenTicks,
    ).toBe(50);
  });

  it('survives event-store failures and reports dropped events', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['say a', 'say b', 'say c'] });
    const original = store.events.appendMany.bind(store.events);
    let failures = 0;
    store.events.appendMany = (runId, events) => {
      if (events.some((e) => e.type === 'ASSISTANT_MESSAGE') && failures < 2) {
        failures++;
        throw new Error('SQLITE_IOERR: disk I/O error');
      }
      return original(runId, events);
    };
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(run.status).toBe('SUCCEEDED');
    expect(store.events.list(run.id).find((e) => e.type === 'SYSTEM_WARNING')?.payload).toMatchObject({
      code: 'EVENTS_DROPPED',
    });
  });

  it('recovery kills only a verified orphan (pid + start time), never a recycled or unverifiable PID', async () => {
    const { service, store } = setup();
    addTask('T1');
    addTask('T2', { project: 'demo' });
    // Simulate runs left RUNNING by a crashed daemon.
    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], {
      stdio: 'ignore',
      detached: true,
    });
    const foreignCmd = process.platform === 'win32' ? ['ping', ['-n', '60', '127.0.0.1']] : ['sleep', ['60']];
    const foreign = spawn(foreignCmd[0] as string, foreignCmd[1] as string[], { stdio: 'ignore' });
    cleanups.push(
      () => orphan.kill(),
      () => foreign.kill(),
    );

    const mk = (id: string, task: string, pid: number) => {
      store.runs.create({
        id,
        projectId: 'demo',
        taskId: task,
        taskSpecHash: 'h',
        taskSpecContent: 'c',
        timeoutSeconds: 60,
      });
      store.tasks.setStatus('demo', task, 'IN_PROGRESS');
      store.runs.transition(id, 'STARTING');
      store.runs.transition(id, 'RUNNING', { pid });
    };
    mk('orphan-run', 'T1', orphan.pid as number);
    store.operations.recordProcess({
      runId: 'orphan-run',
      pid: orphan.pid as number,
      startedAtMs: await processStartTime(orphan.pid as number),
      containment: 'test',
      platform: process.platform,
    });
    const recovered1 = await service.recoverInterruptedRuns();
    expect(recovered1.map((r) => r.status)).toEqual(['INTERRUPTED']);
    await waitFor(() => !isProcessAlive(orphan.pid as number), 5000);
    expect(store.events.list('orphan-run').map((e) => (e.payload as { code?: string }).code)).toContain(
      'ORPHAN_KILLED',
    );
    expect(store.tasks.get('demo', 'T1')?.status).toBe('READY');

    // Recorded start time differs: the PID was recycled by another program.
    mk('foreign-run', 'T2', foreign.pid as number);
    store.operations.recordProcess({
      runId: 'foreign-run',
      pid: foreign.pid as number,
      startedAtMs: Date.now() - 3_600_000,
      containment: 'test',
      platform: process.platform,
    });
    await service.recoverInterruptedRuns();
    expect(isProcessAlive(foreign.pid as number)).toBe(true);
    expect(store.events.list('foreign-run').map((e) => (e.payload as { code?: string }).code)).toContain(
      'ORPHAN_PID_REUSED',
    );
    expect(store.runs.require('foreign-run').status).toBe('INTERRUPTED');

    // P5-E2E-14: a live PID without a recorded start time (even a `node` process) is not killed.
    addTask('T3', { project: 'demo' });
    const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
    cleanups.push(() => decoy.kill());
    mk('unverified-run', 'T3', decoy.pid as number);
    await service.recoverInterruptedRuns();
    expect(isProcessAlive(decoy.pid as number)).toBe(true);
    expect(store.events.list('unverified-run').map((e) => (e.payload as { code?: string }).code)).toContain(
      'ORPHAN_UNVERIFIED',
    );
    expect(store.operations.incidents().map((i) => [i.subject, i.severity])).toEqual(
      expect.arrayContaining([
        ['orphan-run', 'INFO'],
        ['foreign-run', 'WARN'],
        ['unverified-run', 'BLOCK'],
      ]),
    );
  });

  it('shutdown stops active runs as INTERRUPTED and refuses new ones', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['hang'] });
    addTask('T2');
    const run = service.startRun({ task: 'T1' });
    await waitFor(() => store.runs.require(run.id).status === 'RUNNING');
    await service.shutdown();
    expect(store.runs.require(run.id).status).toBe('INTERRUPTED');
    expect(() => service.startRun({ task: 'T2' })).toThrow(/shutting down/);
  });

  // DC-V2-02: scoped PreToolUse guard wiring.
  describe('PreToolUse guard (DC-V2-02)', () => {
    it('wires a SETUP_COMPLETE guard without claiming hook invocation for the fake CLI', async () => {
      const real = new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: false });
      let capturedArgs: string[] | undefined;
      let capturedGuardDir: string | undefined;
      const adapter: ClaudeAdapter = {
        preflight: () => real.preflight(),
        start: async (opts) => {
          capturedGuardDir = opts.extraEnv.DEVCONTROL_GUARD_DIR;
          const child = await real.start(opts);
          capturedArgs = child.invocation.args;
          return child;
        },
      };
      const { service, store } = setup(adapter);
      addTask('T1');
      const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
      expect(run.status).toBe('SUCCEEDED');

      expect(capturedArgs).toContain('--settings');
      expect(capturedGuardDir).toBeTruthy();
      expect(
        store.events
          .list(run.id)
          .find((e) => e.type === 'CLAUDE_SYSTEM' && (e.payload as { subtype?: string }).subtype === 'pretool_guard')
          ?.payload,
      ).toMatchObject({ status: 'SETUP_COMPLETE' });
      // The fake Claude process does not invoke our hook: avoid falsely marking it active.
      expect(store.events.list(run.id).some((e) =>
        e.type === 'CLAUDE_SYSTEM' &&
        (e.payload as { subtype?: string; status?: string }).subtype === 'pretool_guard' &&
        (e.payload as { status?: string }).status === 'NOT_OBSERVED',
      )).toBe(true);
      // The guard directory is DevControl-owned (under dataDir, never the run worktree) and is
      // removed once the run finishes.
      expect(capturedGuardDir).toContain(h.config.dataDir);
      expect(fs.existsSync(capturedGuardDir as string)).toBe(false);
    });

    it('stops a run after 3 same-intent denials, auditing each one, while preserving the worktree and protected branch', async () => {
      const real = new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: false });
      const adapter: ClaudeAdapter = {
        preflight: () => real.preflight(),
        start: async (opts) => {
          // Simulates what the real PreToolUse hook would have written to disk for three
          // distinct `npm test`-shaped commands sharing the "test" intent, before Claude's
          // own process is even spawned — exercising ExecutionService's limiter in isolation
          // from the (separately-tested) hook subprocess itself.
          const guardDir = opts.extraEnv.DEVCONTROL_GUARD_DIR as string;
          const denialsFile = path.join(guardDir, 'denials.jsonl');
          for (let i = 0; i < 3; i++) {
            fs.appendFileSync(
              denialsFile,
              JSON.stringify({
                ts: new Date().toISOString(),
                runId: opts.extraEnv.DEVCONTROL_RUN_ID,
                intent: 'test',
                reason: 'denied for test',
                alternative: 'no approved alternative',
                fingerprint: `test:${i}`,
                toolName: 'Bash',
              }) + '\n',
            );
          }
          return real.start(opts);
        },
      };
      const { service, store } = setup(adapter);
      const mainHeadBefore = gitIn(h.repo, 'rev-parse', 'main');
      addTask('T1', { directives: ['write src/partial.txt partial work', 'sleep 4000'] });
      const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);

      expect(run).toMatchObject({ status: 'FAILED', errorCode: 'POLICY_DENIAL_LIMIT' });
      const events = store.events.list(run.id);
      expect(events.filter((e) => e.type === 'PERMISSION_DENIAL')).toHaveLength(3);
      expect(
        events.find((e) => e.type === 'SYSTEM_WARNING' && (e.payload as { code?: string }).code === 'POLICY_DENIAL_LIMIT'),
      ).toBeDefined();
      expect(store.tasks.get('demo', 'T1')?.status).toBe('READY');

      // Preserved, not destroyed: the worktree (with the file Claude already wrote) and main.
      expect(run.workspacePath).toBeTruthy();
      expect(fs.existsSync(run.workspacePath as string)).toBe(true);
      expect(fs.existsSync(path.join(run.workspacePath as string, 'src', 'partial.txt'))).toBe(true);
      expect(gitIn(h.repo, 'rev-parse', 'main')).toBe(mainHeadBefore);
    }, 20_000);

    it('does not misclassify a different intent or a successful run as a repeated denial', async () => {
      const real = new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: false });
      const adapter: ClaudeAdapter = {
        preflight: () => real.preflight(),
        start: async (opts) => {
          const guardDir = opts.extraEnv.DEVCONTROL_GUARD_DIR as string;
          const denialsFile = path.join(guardDir, 'denials.jsonl');
          const write = (intent: string, i: number) =>
            fs.appendFileSync(
              denialsFile,
              JSON.stringify({
                ts: new Date().toISOString(),
                runId: opts.extraEnv.DEVCONTROL_RUN_ID,
                intent,
                reason: 'denied',
                alternative: 'no approved alternative',
                fingerprint: `${intent}:${i}`,
                toolName: 'Bash',
              }) + '\n',
            );
          write('test', 0);
          write('network', 0);
          write('test', 1);
          return real.start(opts);
        },
      };
      const { service, store } = setup(adapter);
      addTask('T1');
      const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
      // Only 2 "test" denials and 1 "network" denial were ever written: neither reaches the
      // limit of 3, and a legitimate successful run must not be stopped or marked FAILED.
      expect(run.status).toBe('SUCCEEDED');
      expect(store.events.list(run.id).filter((e) => e.type === 'PERMISSION_DENIAL')).toHaveLength(3);
    });
  });
});

describe('Daemon', () => {
  it('allows a single instance, requires its token and rejects foreign hosts', async () => {
    h = makeHome();
    const d = await Daemon.start({ config: h.config, logger: silentLogger, port: 0, env: h.env });
    cleanups.push(() => d.stop());
    await expect(Daemon.start({ config: h.config, logger: silentLogger, port: 0 })).rejects.toThrow(
      /already running/,
    );

    const info = readDaemonInfo(h.config);
    expect(info?.port).toBe(d.port);
    const base = `http://127.0.0.1:${d.port}/api/health`;
    expect((await fetch(base)).status).toBe(401);
    expect((await fetch(base, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(base, { headers: { authorization: `Bearer ${d.token}` } })).status).toBe(200);
    const health = await new DaemonClient(info!).health();
    expect(health.ok).toBe(true);
    // DNS-rebinding guard (fetch cannot override Host, so use node:http).
    const status = await new Promise<number>((resolve, reject) => {
      http
        .get(base, { headers: { authorization: `Bearer ${d.token}`, host: 'evil.example' } }, (r) => {
          r.resume();
          resolve(r.statusCode ?? 0);
        })
        .on('error', reject);
    });
    expect(status).toBe(403);
    const bad = await fetch(`http://127.0.0.1:${d.port}/api/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'x', rm: '-rf' }),
    });
    expect(bad.status).toBe(400);
  });
});
