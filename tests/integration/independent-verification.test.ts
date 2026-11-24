/**
 * DC-V2-05: independent deterministic verification. DevControl's own PASS/FAIL/BLOCKED/
 * INCONCLUSIVE verdict on a terminal run, separate from Claude's reported result and from the
 * legacy `run verify` static checks (left untouched — see the "legacy path unchanged" tests).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProjectFile } from '../../src/config/schema.js';
import type { Daemon } from '../../src/daemon/server.js';
import { isTerminalRunStatus } from '../../src/domain/run.js';
import { git, statusPorcelain } from '../../src/git/git.js';
import { verifyRefName } from '../../src/git/checkpoint.js';
import { workspaceRoot } from '../../src/git/workspace-layout.js';
import { ClaudeCliAdapter } from '../../src/runner/claude-adapter.js';
import { defaultTreeKiller } from '../../src/runner/process-manager.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { importTasks, syncProjects } from '../../src/services/project-service.js';
import { runIndependentVerification } from '../../src/supervisor/independent-verification.js';
import { Store } from '../../src/storage/store.js';
import { ConflictError, ValidationError, ExitCode } from '../../src/util/errors.js';
import { silentLogger } from '../../src/util/logger.js';
import { cli, FAKE_CLAUDE, gitIn, makeHome, startDaemon, type TestHome, waitFor } from '../helpers.js';

let h: TestHome;
let store: Store | undefined;
let service: ExecutionService | undefined;
let daemon: Daemon | undefined;

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  await service?.shutdown(10_000);
  service = undefined;
  store?.close();
  store = undefined;
  h?.cleanup();
});

function setup(opts: { projectYaml?: string[] } = {}) {
  h = makeHome({ projectYaml: opts.projectYaml });
  store = Store.open(h.config.dbPath);
  syncProjects(store, h.config);
  service = new ExecutionService({
    store,
    config: h.config,
    adapter: new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: false, env: h.env }),
    killer: defaultTreeKiller(),
    logger: silentLogger,
    loadProject: (id) => readProjectFile(path.join(h.config.projectsDir, id, 'project.yaml')),
  });
  return { store, service };
}

function addTask(id: string, opts: Parameters<TestHome['writeTask']>[1] = {}) {
  importTasks(store as Store, h.config, [h.writeTask(id, opts)]);
}

function project() {
  return readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml'));
}

const node = (code: string) => [process.execPath, '-e', code];
const yaml = (commands: string[]) => ['verification:', '  commands:', ...commands];
const cmdLine = (name: string, run: string[], timeoutSeconds = 30) =>
  `    - { name: ${name}, run: ${JSON.stringify(run)}, timeoutSeconds: ${timeoutSeconds} }`;

describe('independent verification: pinning and basic verdicts', () => {
  it('PASS: every configured command actually ran (outside Claude) and exited 0', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    expect(r.status).toBe('SUCCEEDED');
    const statusBefore = await statusPorcelain(r.workspacePath as string);

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });

    expect(report.status).toBe('PASS');
    expect(report.checks).toEqual([expect.objectContaining({ name: 'unit-tests', status: 'PASS', exitCode: 0 })]);
    expect(report.checkpointCommit).toBeTruthy();
    expect(report.checkpointTree).toBeTruthy();
    expect(report.policyHash).toBeTruthy();

    // Bound to an immutable ref; the source worktree and its commits are untouched.
    expect((await git(h.repo, ['rev-parse', '--verify', verifyRefName(r.id)])).stdout.trim()).toBe(report.checkpointCommit);
    expect(await statusPorcelain(r.workspacePath as string)).toEqual(statusBefore);
    expect(gitIn(h.repo, 'status', '--porcelain')).toBe('');

    // The throwaway verification worktree/branch were cleaned up; nothing lingers.
    expect(fs.existsSync(path.join(workspaceRoot(h.home), 'verify-worktrees', report.id))).toBe(false);
    expect((await git(h.repo, ['branch', '--list', `devcontrol/verify/${report.id}`])).stdout.trim()).toBe('');
  });

  it('does not inherit DevControl package type for a CommonJS project without package.json', async () => {
    setup({ projectYaml: yaml([cmdLine('smoke-test', [process.execPath, 'verify.cjs'])]) });
    fs.writeFileSync(path.join(h.home, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(h.repo, 'math.js'), 'module.exports = { clamp: value => value };\n');
    fs.writeFileSync(path.join(h.repo, 'verify.cjs'), 'require("node:assert/strict").equal(require("./math.js").clamp(3), 3);\n');
    gitIn(h.repo, 'add', 'math.js', 'verify.cjs');
    gitIn(h.repo, 'commit', '-m', 'CommonJS smoke project');
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    expect(r.status).toBe('SUCCEEDED');
    expect(r.workspacePath).toBe(path.join(h.config.worktreesDir, 'demo', r.id));
    const report = await runIndependentVerification(store as Store, {
      run: r, task: store!.tasks.get(r.projectId, r.taskId)!, project: project(),
      actor: 'test', confirmed: true, dataDir: h.config.dataDir,
    });
    expect(report.status, report.checks?.[0]?.outputTail).toBe('PASS');
    expect(fs.existsSync(path.join(workspaceRoot(h.home), 'verify-worktrees', report.id))).toBe(false);
    expect(gitIn(h.repo, 'status', '--porcelain')).toBe('');
  });

  it('INCONCLUSIVE: a command that rewrites the pinned checkout is never reported PASS', async () => {
    setup({ projectYaml: yaml([cmdLine('mutate', node('require("node:fs").writeFileSync("src/feature.ts", "altered")'))]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    const original = fs.readFileSync(path.join(r.workspacePath as string, 'src', 'feature.ts'), 'utf8');

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('INCONCLUSIVE');
    expect(report.blockReason).toBe('WORKTREE_MUTATED');
    expect(report.checks?.[0]?.status).toBe('INCONCLUSIVE');
    // The source worktree remains unchanged even if the throwaway checkout was modified.
    expect(fs.readFileSync(path.join(r.workspacePath as string, 'src', 'feature.ts'), 'utf8')).toBe(original);
  });

  it('INCONCLUSIVE: a command moving the temporary Git HEAD without editing files is never PASS', async () => {
    const moveHead = 'require("node:child_process").execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "tampered"], {stdio:"ignore"})';
    setup({ projectYaml: yaml([cmdLine('mutate-history', node(moveHead))]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('INCONCLUSIVE');
    expect(report.blockReason).toBe('WORKTREE_MUTATED');
  });

  it('INCONCLUSIVE: a pre-aborted verification does not start any commands', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    const controller = new AbortController();
    controller.abort();
    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
      signal: controller.signal,
    });
    expect(report.status).toBe('INCONCLUSIVE');
    expect(report.blockReason).toBe('ABORTED');
    expect(report.checks).toEqual([]);
  });

  it('FAIL: a nonzero exit is reported FAIL, never PASS, even when another command passes', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)')), cmdLine('lint', node('process.exit(3)'))]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('FAIL');
    const by = Object.fromEntries((report.checks ?? []).map((c) => [c.name, c]));
    expect(by['unit-tests']).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(by.lint).toMatchObject({ status: 'FAIL', exitCode: 3 });
  });

  it('BLOCKED: an unavailable/unauthorized command never yields PASS', async () => {
    setup({ projectYaml: yaml([cmdLine('build', ['definitely-not-a-real-binary-xyz'])]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('BLOCKED');
    expect(report.blockReason).toBe('COMMAND_UNAVAILABLE');
    expect(report.checks?.[0]).toMatchObject({ status: 'BLOCKED' });
  });

  it('INCONCLUSIVE: a hung command times out and is never reported PASS', async () => {
    setup({ projectYaml: yaml([cmdLine('hang', node('setTimeout(()=>{}, 60000)'), 1)]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('INCONCLUSIVE');
    expect(report.blockReason).toBe('TIMEOUT');
    expect(report.checks?.[0]).toMatchObject({ status: 'INCONCLUSIVE' });
  }, 15_000);

  it('INCONCLUSIVE: no configured verification.commands means nothing was authorized to run', async () => {
    setup();
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('INCONCLUSIVE');
    expect(report.blockReason).toBe('NO_COMMANDS');
  });

  it("Claude's reported success never overrides a failing independent check", async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(1)'))]) });
    addTask('T1', { directives: ['say All tests pass!', 'write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    expect(r.status).toBe('SUCCEEDED'); // Claude's own process exit is clean

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('FAIL');
    // The run's own terminal status is never rewritten by verification.
    expect(store!.runs.require(r.id).status).toBe('SUCCEEDED');
  });

  it('a FAILED run (Claude CLI exit 1) can still be independently verified, unmodified', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    addTask('T1', { directives: ['write src/feature.ts hi', 'result-error boom'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    expect(r.status).toBe('FAILED');

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('PASS');
    expect(store!.runs.require(r.id).status).toBe('FAILED');
  });
});

describe('independent verification: blocking preconditions', () => {
  it('refuses an active (non-terminal) run', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    addTask('T1', { directives: ['hang'] });
    const active = service!.startRun({ task: 'T1' });
    await expect(
      runIndependentVerification(store as Store, {
        run: store!.runs.require(active.id),
        task: store!.tasks.get(active.projectId, active.taskId)!,
        project: project(),
        actor: 'test',
        confirmed: true,
        dataDir: h.config.dataDir,
      }),
    ).rejects.toThrow(ConflictError);
    await service!.stopRun(active.id);
    await service!.waitForRun(active.id);
  });

  it('refuses without --confirm/confirmed, and runs nothing', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    await expect(
      runIndependentVerification(store as Store, {
        run: r,
        task: store!.tasks.get(r.projectId, r.taskId)!,
        project: project(),
        actor: 'test',
        confirmed: false,
        dataDir: h.config.dataDir,
      }),
    ).rejects.toThrow(ValidationError);
    expect(store!.verifications.listForRun(r.id)).toEqual([]);
  });

  it('blocks on a worktree that drifted after the run finished (stale source, never silently skipped)', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    fs.appendFileSync(path.join(r.workspacePath as string, 'src', 'app.txt'), 'mutated-after-the-fact\n');

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('BLOCKED');
    expect(report.blockReason).toBe('REVIEW_STALE');
  });

  it('blocks on a protected-path change instead of silently excluding it', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    addTask('T1', { directives: ['write .env HACK=1'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);

    const report = await runIndependentVerification(store as Store, {
      run: r,
      task: store!.tasks.get(r.projectId, r.taskId)!,
      project: project(),
      actor: 'test',
      confirmed: true,
      dataDir: h.config.dataDir,
    });
    expect(report.status).toBe('BLOCKED');
    expect(report.blockReason).toBe('POLICY_VIOLATION');
    expect(report.blockDetail).toContain('.env');
  });
});

describe('independent verification: concurrency, idempotency, crash recovery', () => {
  it('two simultaneous independent verifications of the same run never both execute', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'), 5)]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    const task = store!.tasks.get(r.projectId, r.taskId)!;
    const proj = project();

    const results = await Promise.allSettled([
      runIndependentVerification(store as Store, { run: r, task, project: proj, actor: 'a', confirmed: true, dataDir: h.config.dataDir }),
      runIndependentVerification(store as Store, { run: r, task, project: proj, actor: 'b', confirmed: true, dataDir: h.config.dataDir }),
    ]);
    const fulfilled = results.filter((x) => x.status === 'fulfilled');
    const rejected = results.filter((x) => x.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
    expect(store!.verifications.listForRun(r.id)).toHaveLength(1);
  });

  it('repeated attempts reuse the same immutable checkpoint', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    const task = store!.tasks.get(r.projectId, r.taskId)!;
    const proj = project();

    const first = await runIndependentVerification(store as Store, { run: r, task, project: proj, actor: 'a', confirmed: true, dataDir: h.config.dataDir });
    const second = await runIndependentVerification(store as Store, { run: r, task, project: proj, actor: 'a', confirmed: true, dataDir: h.config.dataDir });
    expect(second.checkpointCommit).toBe(first.checkpointCommit);
    expect(second.id).not.toBe(first.id);
    expect(store!.verifications.listForRun(r.id)).toHaveLength(2);
  });

  it('an orphaned RUNNING row (simulated crash) is marked INCONCLUSIVE and does not block a fresh attempt', async () => {
    setup({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'), 1)]) });
    addTask('T1', { directives: ['write src/feature.ts hi'] });
    const r = await service!.waitForRun(service!.startRun({ task: 'T1' }).id);
    const task = store!.tasks.get(r.projectId, r.taskId)!;
    const proj = project();

    // Simulate a crashed previous attempt: a RUNNING row whose start time is already far in the past.
    store!.db
      .prepare(
        `INSERT INTO independent_verifications (id, run_id, status, fingerprint, policy_version, actor, started_at, created_at, updated_at)
         VALUES ('orphan-1', ?, 'RUNNING', 'fp', 'dc-v2-05-v1', 'test', ?, ?, ?)`,
      )
      .run(r.id, new Date(Date.now() - 10 * 60 * 1000).toISOString(), new Date().toISOString(), new Date().toISOString());

    const report = await runIndependentVerification(store as Store, { run: r, task, project: proj, actor: 'a', confirmed: true, dataDir: h.config.dataDir });
    expect(report.status).toBe('PASS');
    const orphan = store!.verifications.require('orphan-1');
    expect(orphan.status).toBe('INCONCLUSIVE');
    expect(orphan.blockReason).toBe('ORPHANED');
  });
});

async function api(method: string, p: string, body?: unknown, token = daemon?.token) {
  const res = await fetch(`http://127.0.0.1:${daemon?.port}/api${p}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> & { [k: string]: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe('DC-V2-06: deterministic gateway for independent verification (HTTP)', () => {
  it('rejects without the daemon token', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });
    const res = await api('POST', `/runs/${runId}/verify-independent`, { confirm: true, actor: 'dashboard' }, '');
    expect(res.status).toBe(401);
  });

  it('refuses without an explicit confirm:true, before any command runs', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });
    const res = await api('POST', `/runs/${runId}/verify-independent`, { actor: 'dashboard' });
    expect(res.status).toBe(400);
    const s = Store.open(h.config.dbPath);
    try {
      expect(s.verifications.listForRun(runId)).toEqual([]);
    } finally {
      s.close();
    }
  });

  it('confirm:true routes to the exact same service method as the CLI and reports PASS/FAIL truthfully', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });

    const res = await api('POST', `/runs/${runId}/verify-independent`, { confirm: true, actor: 'dashboard' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const verification = res.body.verification as { status: string; runId: string };
    expect(verification.status).toBe('PASS');
    expect(verification.runId).toBe(runId);

    const list = await api('GET', `/runs/${runId}/verifications`);
    expect(list.status).toBe(200);
    expect((list.body.verifications as unknown[]).length).toBe(1);
  });

  it('a non-terminal run is rejected (409) and never silently queued', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    daemon = await startDaemon(h);
    const file = h.writeTask('T1', { directives: ['hang'] });
    expect((await cli(h, ['task', 'import', file])).code).toBe(0);
    const started = await api('POST', '/runs', { task: 'T1' });
    expect(started.status).toBe(201);
    const runId = (started.body.run as { id: string }).id;

    const res = await api('POST', `/runs/${runId}/verify-independent`, { confirm: true, actor: 'dashboard' });
    expect(res.status).toBe(409);

    await (daemon as Daemon).service.stopRun(runId);
    await (daemon as Daemon).service.waitForRun(runId);
  });

  it('two concurrent confirmed HTTP requests for the same run never both execute: one PASSes, the other is rejected', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'), 5)]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });

    const [a, b] = await Promise.all([
      api('POST', `/runs/${runId}/verify-independent`, { confirm: true, actor: 'dashboard' }),
      api('POST', `/runs/${runId}/verify-independent`, { confirm: true, actor: 'api' }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const s = Store.open(h.config.dbPath);
    try {
      expect(s.verifications.listForRun(runId)).toHaveLength(1);
    } finally {
      s.close();
    }
  });
});

async function startAndFinish(id: string, opts: Parameters<TestHome['writeTask']>[1] = {}): Promise<string> {
  const file = h.writeTask(id, opts);
  expect((await cli(h, ['task', 'import', file])).code).toBe(0);
  const started = await cli(h, ['run', 'start', id, '--json']);
  expect(started.code, started.stderr + started.stdout).toBe(0);
  const runId = (JSON.parse(started.stdout) as { run: { id: string } }).run.id;
  await waitFor(() => isTerminalRunStatus((daemon as Daemon).store.runs.require(runId).status) || undefined);
  return runId;
}

describe('CLI: devcontrol run verify --independent', () => {
  it('leaves the legacy `run verify` (no --independent) exactly as before', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });

    const legacy = await cli(h, ['run', 'verify', runId, '--json']);
    expect(legacy.code, legacy.stderr).toBe(ExitCode.OK);
    const { checks } = JSON.parse(legacy.stdout) as { checks: { name: string }[] };
    expect(checks.map((c) => c.name)).toContain('unit-tests');
  });

  it('requires --confirm with --independent and runs nothing without it', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });

    const res = await cli(h, ['run', 'verify', runId, '--independent', '--json']);
    expect(res.code).not.toBe(ExitCode.OK);

    const store2 = Store.open(h.config.dbPath);
    try {
      expect(store2.verifications.listForRun(runId)).toEqual([]);
    } finally {
      store2.close();
    }
  });

  it('--independent --confirm executes the approved commands and reports PASS/FAIL via --json', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('unit-tests', node('process.exit(0)'))]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });

    const res = await cli(h, ['run', 'verify', runId, '--independent', '--confirm', '--json']);
    expect(res.code, res.stderr + res.stdout).toBe(ExitCode.OK);
    const { verification } = JSON.parse(res.stdout) as { verification: { status: string; runId: string } };
    expect(verification.status).toBe('PASS');
    expect(verification.runId).toBe(runId);
  });

  it('JSON output also returns a nonzero exit code when independent verification FAILS', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('lint', node('process.exit(2)'))]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });

    const res = await cli(h, ['run', 'verify', runId, '--independent', '--confirm', '--json']);
    expect(res.code).toBe(ExitCode.CONFLICT);
    expect((JSON.parse(res.stdout) as { verification: { status: string } }).verification.status).toBe('FAIL');
  });

  it('non-JSON output reports a non-PASS exit code without claiming success', async () => {
    h = makeHome({ projectYaml: yaml([cmdLine('lint', node('process.exit(2)'))]) });
    daemon = await startDaemon(h);
    const runId = await startAndFinish('T1', { directives: ['write src/feature.ts hi'] });

    const res = await cli(h, ['run', 'verify', runId, '--independent', '--confirm']);
    expect(res.code).toBe(ExitCode.CONFLICT);
    expect(res.stdout).toMatch(/FAIL/);
  });
});
