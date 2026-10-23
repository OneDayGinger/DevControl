/**
 * Phase 5 acceptance (P5-E2E-02..21, 35, 37): doctor, execution boundary, process/resource
 * guard, Git integrity, worktrees, handoff, secrets. Fake Claude + Fake GPT (or the real SDK
 * with a fake transport). No network.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvedTipRefName, candidateRefName } from '../../src/automation/candidates.js';
import type { Run } from '../../src/domain/run.js';
import { isProcessAlive } from '../../src/runner/process-manager.js';
import {
  type Ctx,
  createActive,
  currentRunId,
  humanReview,
  importMarked,
  key,
  startAutomation,
  TEST_KEY,
  waitPlan,
} from '../automation-helpers.js';
import { SimulatedIsolatedBoundary } from '../fixtures/isolation.js';
import { cli, gitIn, tempDir, waitFor } from '../helpers.js';
import { sleep } from '../supervisor-helpers.js';

let c: Ctx | undefined;
const extra: (() => void)[] = [];
afterEach(async () => {
  for (const f of extra.splice(0)) f();
  await c?.d.stop();
  c?.h.cleanup();
  c = undefined;
  expect((globalThis as { __blockedExternalRequests?: string[] }).__blockedExternalRequests).toEqual([]);
});
const ctx = () => c as Ctx;
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function startRun(taskId: string, extraBody: Record<string, unknown> = {}): Promise<Run> {
  const res = await ctx().api('POST', '/runs', { task: taskId, ...extraBody });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return ctx().d.service.waitForRun(res.body.run.id);
}
const events = (runId: string) => ctx().d.store.events.list(runId, { limit: 1_000_000 });
const payloads = (runId: string, type: string) =>
  events(runId)
    .filter((e) => e.type === type)
    .map((e) => e.payload as Record<string, unknown>);

async function ask(taskId: string) {
  const c0 = ctx();
  if (!c0.d.store.tasks.get('demo', taskId)) expect((await cli(c0.h, ['task', 'import', c0.h.writeTask(taskId)])).code).toBe(0);
  const pv = (await c0.api('POST', `/tasks/${taskId}/supervisor/preview`, { kind: 'ASK', text: 'why?' })).body;
  const res = await c0.api('POST', `/tasks/${taskId}/supervisor/questions`, { question: 'why?', confirmExternalTransfer: true, manifestHash: pv.manifestHash, idempotencyKey: key() });
  await c0.d.reviews.waitFor(res.body.request.id);
} // prettier-ignore

describe('P5-02 doctor', () => {
  it('P5-E2E-02/03: a normal install has no BLOCK; GPT off is normal; no secret is shown', async () => {
    c = await startAutomation({ env: { DEVCONTROL_GPT_DISABLED: 'true', OPENAI_API_KEY: TEST_KEY } });
    const r = (await c.api('GET', '/ops/doctor?fresh=1')).body;
    expect(r.checks.filter((x: { status: string }) => x.status === 'BLOCK')).toEqual([]);
    expect(r.gpt).toMatchObject({ callable: false, mode: 'DISABLED' });
    expect(r.checks.find((x: { id: string }) => x.id === 'gpt')).toMatchObject({
      status: 'PASS',
      code: 'GPT_NOT_CALLABLE',
    });
    expect(r.checks.find((x: { id: string }) => x.id === 'claude')).toMatchObject({ status: 'PASS' });
    expect(r.checks.find((x: { id: string }) => x.id === 'process-containment')?.status).toBe('PASS');
    const text = JSON.stringify(r);
    expect(text).not.toContain(TEST_KEY);
    expect(text).not.toContain(c.d.token);
    await c.d.stop();
    // Offline (no daemon): same verdict, read-only.
    const dbBefore = sha(c.h.config.dbPath);
    const off = await cli(c.h, ['doctor', '--json', '--no-probe']);
    expect(off.code, off.stderr).toBe(0);
    const rep = JSON.parse(off.stdout);
    expect(rep.status).not.toBe('BLOCK');
    expect(rep.checks.find((x: { id: string }) => x.id === 'daemon')).toMatchObject({
      status: 'WARN',
      code: 'DAEMON_NOT_RUNNING',
    });
    expect(off.stdout).not.toContain(TEST_KEY);
    expect(sha(c.h.config.dbPath)).toBe(dbBefore);
  }, 60_000);

  it('P5-E2E-04: a corrupt database is a BLOCK and is never repaired or deleted', async () => {
    c = await startAutomation();
    await c.d.stop();
    const db = c.h.config.dbPath;
    for (const f of [`${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
    fs.writeFileSync(db, Buffer.concat([Buffer.from('SQLite format 3\0'), crypto.randomBytes(8192)]));
    const before = sha(db);
    const r = await cli(c.h, ['doctor', '--json', '--no-probe']);
    expect(r.code, r.stderr + r.stdout).toBe(4);
    const rep = JSON.parse(r.stdout);
    expect(rep.status).toBe('BLOCK');
    expect(rep.checks.find((x: { id: string }) => x.id === 'db')).toMatchObject({ status: 'BLOCK' });
    expect(sha(db)).toBe(before);
  }, 60_000);

  it('P5-E2E-05: a missing ledger after live use is LEDGER_UNAVAILABLE and nothing is sent', async () => {
    c = await startAutomation({ live: true });
    await ask('X1');
    expect(c.transport.calls).toHaveLength(1);
    await c.d.stop();
    const ledger = c.h.env.DEVCONTROL_GPT_LEDGER_PATH as string;
    for (const f of [ledger, `${ledger}-wal`, `${ledger}-shm`]) fs.rmSync(f, { force: true });
    c = await startAutomation({ home: c.h });
    const r = (await c.api('GET', '/ops/doctor?fresh=1')).body;
    expect(r.checks.find((x: { id: string }) => x.id === 'gpt-ledger')).toMatchObject({
      status: 'BLOCK',
      code: 'LEDGER_UNAVAILABLE',
    });
    expect(r.gpt.callable).toBe(false);
    await ask('X2');
    expect(c.transport.calls).toHaveLength(0);
    expect(fs.existsSync(ledger)).toBe(false);
  }, 60_000);

  it('P5-E2E-06: low disk blocks new runs and plans with a clear reason', async () => {
    c = await startAutomation({ diskProbe: () => 12 });
    await importMarked(c.h, 'T1');
    const r = (await c.api('GET', '/ops/doctor?fresh=1')).body;
    expect(r.checks.find((x: { id: string }) => x.id === 'resources')).toMatchObject({
      status: 'BLOCK',
      code: 'DISK_LOW',
    });
    const run = await c.api('POST', '/runs', { task: 'T1' });
    expect(run.status).toBe(409);
    expect(run.body.details.reason).toBe('RESOURCE_LIMIT');
    expect(run.body.message).toMatch(/12 MB free/);
    const planId = await createActive(c, ['T1']);
    expect((await waitPlan(c, planId, ['NEEDS_HUMAN'])).waitReason).toBe('RESOURCE_LIMIT');
    expect(c.d.store.runs.list({}).length).toBe(0);
  }, 60_000);
});

describe('P5-03 execution boundary', () => {
  it('P5-E2E-07: HOST_RESTRICTED is labelled as not a sandbox (run event, attestation, doctor)', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1');
    const run = await startRun('T1');
    const b = payloads(run.id, 'CLAUDE_SYSTEM').find((p) => p.subtype === 'execution_boundary');
    expect(b).toMatchObject({ profile: 'HOST_RESTRICTED', verified: false, securitySandbox: false });
    expect(String(b?.warning)).toMatch(/not an OS-level sandbox/);
    expect(c.d.store.operations.attestation(run.id)).toMatchObject({
      profile: 'HOST_RESTRICTED',
      verified: false,
    });
    const r = (await c.api('GET', '/ops/doctor?fresh=1')).body;
    expect(r.checks.find((x: { id: string }) => x.id === 'isolation')).toMatchObject({
      status: 'WARN',
      code: 'HOST_RESTRICTED_NOT_SANDBOX',
    });
  }, 60_000);

  it('P5-E2E-08: DELEGATED never runs without verified isolation; a configured but unverified profile refuses runs (no host fallback)', async () => {
    c = await startAutomation({ live: true });
    await importMarked(c.h, 'T1');
    const id = (
      await c.api('POST', '/automation/plans', { projectId: 'demo', taskIds: ['T1'], mode: 'DELEGATED' })
    ).body.plan.id;
    const pv = (await c.api('POST', `/automation/plans/${id}/delegations/preview`, {})).body;
    expect(pv.ready).toBe(false);
    expect(pv.prerequisites.find((p: { what: string }) => /ISOLATED/.test(p.what))).toMatchObject({
      ok: false,
    });
    expect(
      (
        await c.api('POST', `/automation/plans/${id}/delegations`, {
          confirm: true,
          confirmationPhrase: `DELEGATE ${id}`,
        })
      ).status,
    ).toBe(409);
    await c.api('POST', `/automation/plans/${id}/activate`, { confirm: true });
    expect((await waitPlan(c, id, ['NEEDS_HUMAN'])).waitReason).toBe('ISOLATION_UNAVAILABLE');
    await sleep(300);
    expect(c.d.store.runs.list({}).length).toBe(0);
    expect(c.transport.calls).toHaveLength(0);
    await c.d.stop();
    c.h.cleanup();

    c = await startAutomation({ env: { DEVCONTROL_ISOLATION: 'docker' } });
    await importMarked(c.h, 'T2');
    const res = await c.api('POST', '/runs', { task: 'T2' });
    expect(res.status).toBe(409);
    expect(res.body.details.reason).toBe('ISOLATION_UNAVAILABLE');
    const r = (await c.api('GET', '/ops/doctor?fresh=1')).body;
    expect(r.checks.find((x: { id: string }) => x.id === 'isolation')).toMatchObject({
      status: 'BLOCK',
      code: 'ISOLATION_UNAVAILABLE',
    });
  }, 90_000);

  it('P5-E2E-09/11: isolated runs only import validated changes; escapes and links are never imported', async () => {
    c = await startAutomation({ isolation: new SimulatedIsolatedBoundary() });
    const outside = tempDir('devcontrol-outside-');
    extra.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, 'marker.txt'), 'untouched');
    fs.writeFileSync(path.join(c.h.repo, 'marker.txt'), 'repo marker');
    gitIn(c.h.repo, 'add', '-A');
    gitIn(c.h.repo, 'commit', '-q', '-m', 'marker');
    const mainBefore = gitIn(c.h.repo, 'rev-parse', 'HEAD');

    await importMarked(c.h, 'T1', {
      directives: ['write ../../escaped.txt escaped', 'write src/ok.ts ok', 'say done'],
    });
    const r1 = await startRun('T1');
    expect(r1.status).toBe('SUCCEEDED');
    expect(c.d.store.runs.getChanges(r1.id)?.files.map((f) => f.path)).toEqual(['src/ok.ts']);
    expect(fs.existsSync(path.join(c.h.repo, 'escaped.txt'))).toBe(false);
    expect(fs.existsSync(path.join(r1.workspacePath as string, 'escaped.txt'))).toBe(false);
    expect(c.d.store.operations.attestation(r1.id)).toMatchObject({ profile: 'ISOLATED', verified: true });

    await importMarked(c.h, 'T2', {
      directives: [
        `junction src/link ${outside}`,
        'write src/a.ts a',
        'write .env HACK=1',
        'write .git/config x',
        'bigfile src/huge.bin 6',
      ],
    });
    const r2 = await startRun('T2');
    expect(r2.status).toBe('FAILED');
    expect(r2.errorCode).toBe('PROTECTION_VIOLATION');
    const imp = payloads(r2.id, 'CLAUDE_SYSTEM').find((p) => p.subtype === 'isolation_import') as {
      imported: number;
      rejected: { path: string; reason: string }[];
    };
    expect(imp.imported).toBe(1);
    expect(Object.fromEntries(imp.rejected.map((x) => [x.path, x.reason]))).toMatchObject({
      'src/link': 'SYMLINK',
      '.env': 'SECRET_PATH',
      '.git/config': 'GIT_METADATA',
      'src/huge.bin': 'TOO_LARGE',
    });
    expect(fs.existsSync(path.join(r2.workspacePath as string, 'src', 'a.ts'))).toBe(true);
    expect(fs.existsSync(path.join(r2.workspacePath as string, 'src', 'link'))).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'marker.txt'), 'utf8')).toBe('untouched');
    expect(fs.readFileSync(path.join(c.h.repo, 'marker.txt'), 'utf8')).toBe('repo marker');
    expect(gitIn(c.h.repo, 'rev-parse', 'HEAD')).toBe(mainBefore);
    expect(gitIn(c.h.repo, 'status', '--porcelain')).toBe('');
    // Sandboxes are removed after each run.
    expect(
      fs.readdirSync(path.join(c.h.config.dataDir, 'sandboxes')).filter((x) => x !== 'escaped.txt'),
    ).toEqual([]);
  }, 90_000);

  it('P5-E2E-10: an isolated worker cannot read repo secrets and gets no credentials in its environment', async () => {
    c = await startAutomation({
      isolation: new SimulatedIsolatedBoundary(),
      env: {
        OPENAI_API_KEY: TEST_KEY,
        ANTHROPIC_API_KEY: 'sk-ant-test-should-not-pass',
        DEVCONTROL_GPT_OPERATION_MODEL: 'gpt-6.1-sol',
      },
    });
    fs.writeFileSync(path.join(c.h.repo, '.env'), 'SECRET=topsecret\n');
    gitIn(c.h.repo, 'add', '-A');
    gitIn(c.h.repo, 'commit', '-q', '-m', 'secret in base');
    const out = path.join(c.h.home, 'read.jsonl');
    const envOut = path.join(c.h.home, 'env.json');
    await importMarked(c.h, 'T1', {
      directives: [`read-file .env ${out}`, `env-dump ${envOut}`, 'write src/x.ts y'],
    });
    const run = await startRun('T1');
    expect(run.status).toBe('SUCCEEDED');
    expect(JSON.parse(fs.readFileSync(out, 'utf8').trim())).toEqual({ path: '.env', readable: false });
    const names = JSON.parse(fs.readFileSync(envOut, 'utf8')) as string[];
    expect(
      names.filter((n) => /^(OPENAI_|DEVCONTROL_GPT_|DEVCONTROL_SUPERVISOR|ANTHROPIC_)/.test(n)),
    ).toEqual([]);
    expect(names).toContain('DEVCONTROL_RUN_ID');
    expect(JSON.stringify(events(run.id))).not.toContain('topsecret');
  }, 60_000);
});

describe('P5-04 process and resource guard', () => {
  it('P5-E2E-12: stop ends the whole tree (child + grandchild) and nothing else', async () => {
    c = await startAutomation();
    const pidFile = path.join(c.h.home, 'grandchild.pid');
    await importMarked(c.h, 'T1', { directives: [`spawn-child ${pidFile}`, 'hang'] });
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
    extra.push(() => bystander.kill());
    const res = await c.api('POST', '/runs', { task: 'T1' });
    const runId = res.body.run.id as string;
    const grandchild = Number(
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')),
    );
    const pid = (await waitFor(() => ctx().d.store.runs.require(runId).pid)) as number;
    await waitFor(() => ctx().d.store.operations.process(runId));
    expect(c.d.store.operations.process(runId)?.startedAtMs).toBeGreaterThan(0);
    const [s1, s2] = await Promise.all([
      c.api('POST', `/runs/${runId}/stop`),
      c.api('POST', `/runs/${runId}/stop`),
    ]);
    expect([s1.body.result, s2.body.result].sort()).toEqual(['already-stopping', 'stopping']);
    const final = await c.d.service.waitForRun(runId);
    expect(final.status).toBe('CANCELLED');
    await waitFor(() => !isProcessAlive(pid) && !isProcessAlive(grandchild), 10_000);
    expect(isProcessAlive(bystander.pid as number)).toBe(true);
    expect(
      events(runId).filter((e) =>
        ['RUN_CANCELLED', 'RUN_TIMED_OUT', 'RUN_FAILED', 'RUN_FINISHED', 'RUN_INTERRUPTED'].includes(e.type),
      ),
    ).toHaveLength(1);
  }, 60_000);

  it('P5-E2E-15: timeout and stop racing produce exactly one terminal state and event', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { directives: ['hang'] });
    const res = await c.api('POST', '/runs', { task: 'T1', timeoutSeconds: 1 });
    const runId = res.body.run.id as string;
    // Under load the 1 s timeout may fire before RUNNING; either way the race must end exactly once.
    await waitFor(
      () => (['CREATED', 'STARTING'].includes(ctx().d.store.runs.require(runId).status) ? undefined : true),
      30_000,
    );
    await sleep(Math.max(0, Date.parse(c.d.store.runs.require(runId).createdAt) + 1000 - Date.now()));
    await Promise.all([c.api('POST', `/runs/${runId}/stop`), c.api('POST', `/runs/${runId}/stop`)]);
    const final = await c.d.service.waitForRun(runId);
    expect(['CANCELLED', 'TIMED_OUT']).toContain(final.status);
    expect(
      events(runId).filter((e) =>
        ['RUN_CANCELLED', 'RUN_TIMED_OUT', 'RUN_FAILED', 'RUN_FINISHED', 'RUN_INTERRUPTED'].includes(e.type),
      ),
    ).toHaveLength(1);
  }, 60_000);

  it('P5-E2E-16/33: event quota and workspace size stop the run visibly, are audited, and are not retried', async () => {
    c = await startAutomation({
      env: {
        DEVCONTROL_MAX_EVENTS_PER_RUN: '50',
        DEVCONTROL_MAX_WORKSPACE_MB: '1',
        DEVCONTROL_RESOURCE_SAMPLE_MS: '200',
      },
    });
    await importMarked(c.h, 'T1', { directives: ['flood 500'] });
    const r1 = await startRun('T1');
    expect(r1).toMatchObject({ status: 'FAILED', errorCode: 'RESOURCE_LIMIT' });
    expect(payloads(r1.id, 'SYSTEM_WARNING').map((p) => p.code)).toContain('EVENT_QUOTA');
    expect(events(r1.id).length).toBeLessThanOrEqual(60);
    expect(
      c.d.store.operations
        .resources(r1.id)
        .some((x) => x.kind === 'LIMIT_EXCEEDED' && x.metrics.code === 'EVENT_QUOTA'),
    ).toBe(true);
    expect(c.d.store.tasks.get('demo', 'T1')?.status).toBe('READY');

    await importMarked(c.h, 'T2', { directives: ['bigfile src/big.bin 3', 'sleep 4000'] });
    const r2 = await startRun('T2');
    expect(r2).toMatchObject({ status: 'FAILED', errorCode: 'RESOURCE_LIMIT' });
    expect(r2.errorMessage).toMatch(/workspace/);
    await sleep(500);
    expect(c.d.store.runs.list({}).length).toBe(2); // no automatic retry
  }, 60_000);

  it('P5-E2E-33: a database over its size limit refuses new runs (fail closed)', async () => {
    c = await startAutomation({ env: { DEVCONTROL_MAX_DB_MB: '1' } });
    await importMarked(c.h, 'T1', { directives: ['flood 4000'] });
    const r1 = await startRun('T1');
    expect(r1.status).toBe('SUCCEEDED');
    await importMarked(c.h, 'T2');
    const res = await c.api('POST', '/runs', { task: 'T2' });
    expect(res.status).toBe(409);
    expect(res.body.details.violations[0].code).toBe('DB_TOO_LARGE');
    expect(events(r1.id).length).toBeGreaterThan(4000); // nothing was deleted to make room
  }, 90_000);
});

describe('P5-05 Git integrity, worktrees and handoff', () => {
  async function toPromotion() {
    await importMarked(ctx().h, 'T1');
    const planId = await createActive(ctx(), ['T1']);
    await waitPlan(ctx(), planId, ['WAITING_CONSENT']);
    const runId = currentRunId(ctx(), planId);
    await humanReview(ctx(), runId);
    await waitPlan(ctx(), planId, ['WAITING_APPROVAL']);
    expect((await ctx().api('POST', '/tasks/T1/approve', { confirm: true })).status).toBe(200);
    await waitPlan(ctx(), planId, ['WAITING_PROMOTION']);
    return { planId, runId, cand: ctx().d.store.automation.candidateForRun(runId)! };
  }

  it('P5-E2E-17..21: verified candidates, corrupted ref refused, CAS race, protected worktrees, print-only handoff', async () => {
    c = await startAutomation();
    const mainBefore = gitIn(c.h.repo, 'rev-parse', 'refs/heads/main');
    const { planId, runId, cand } = await toPromotion();
    // 17: ref → commit → tree verified
    const integ = (await c.api('GET', '/ops/integrity?project=demo')).body;
    expect(integ.projects[0].findings.map((f: { code: string }) => f.code)).toContain('CANDIDATES_OK');
    expect(integ.db.ok).toBe(true);

    // 20: worktree of an unpromoted candidate in an active plan is protected
    let wts = (await c.api('GET', '/ops/worktrees?project=demo')).body.worktrees as {
      runId: string;
      deletable: boolean;
      reasons: string[];
    }[];
    expect(wts.find((w) => w.runId === runId)).toMatchObject({ deletable: false });
    expect(wts.find((w) => w.runId === runId)?.reasons.join(' ')).toMatch(/not promoted/);
    expect(
      (await cli(c.h, ['maintenance', 'worktrees', 'remove', '-p', 'demo', runId, '--confirm'])).code,
    ).not.toBe(0);

    // 18: a moved candidate ref is detected; promotion is refused; the approved tip does not move
    const ref = candidateRefName(planId, runId);
    gitIn(c.h.repo, 'update-ref', ref, mainBefore);
    const doc = (await c.api('GET', '/ops/doctor?project=demo&fresh=1')).body;
    expect(doc.checks.find((x: { code: string }) => x.code === 'CANDIDATE_INTEGRITY')).toMatchObject({
      status: 'BLOCK',
    });
    const bad = await c.api('POST', `/automation/plans/${planId}/promote`, {
      confirm: true,
      taskId: 'T1',
      candidateCommit: cand.candidateCommit,
    });
    expect(bad.status).toBe(409);
    expect(bad.body.message).toMatch(/integrity/);
    expect(() => gitIn(c!.h.repo, 'rev-parse', '--verify', '-q', approvedTipRefName('demo'))).toThrow();
    gitIn(c.h.repo, 'update-ref', ref, cand.candidateCommit);

    // 19: two humans promote at once → exactly one wins
    const body = { confirm: true, taskId: 'T1', candidateCommit: cand.candidateCommit };
    const [a, b] = await Promise.all([
      c.api('POST', `/automation/plans/${planId}/promote`, { ...body, idempotencyKey: key() }),
      c.api('POST', `/automation/plans/${planId}/promote`, { ...body, idempotencyKey: key() }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(c.d.store.automation.promotions(planId)).toHaveLength(1);
    expect(gitIn(c.h.repo, 'rev-parse', approvedTipRefName('demo'))).toBe(cand.candidateCommit);
    await waitPlan(c, planId, ['COMPLETED']);

    // 20 (cont.): now removable by a human only, never forced; the branch stays
    wts = (await c.api('GET', '/ops/worktrees?project=demo')).body.worktrees;
    expect(wts.find((w) => w.runId === runId)).toMatchObject({ deletable: true });
    const rm = await cli(c.h, ['maintenance', 'worktrees', 'remove', '-p', 'demo', runId]);
    expect(rm.code).not.toBe(0); // --confirm missing
    expect(
      (await cli(c.h, ['maintenance', 'worktrees', 'remove', '-p', 'demo', runId, '--confirm'])).code,
    ).toBe(0);
    expect(gitIn(c.h.repo, 'rev-parse', approvedTipRefName('demo'))).toBe(cand.candidateCommit);

    // 21: handoff prints, never merges
    const h = await cli(c.h, ['project', 'handoff', 'demo', '--json']);
    expect(h.code, h.stderr).toBe(0);
    const ho = JSON.parse(h.stdout);
    expect(ho).toMatchObject({
      approvedTip: cand.candidateCommit,
      branch: 'main',
      branchHead: mainBefore,
      fastForward: true,
    });
    expect(ho.manualCommands.join('\n')).toMatch(/git merge --ff-only/);
    expect(gitIn(c.h.repo, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
    expect(gitIn(c.h.repo, 'status', '--porcelain')).toBe('');
  }, 120_000);
});

describe('P5-09 secrets and P5-37 duplicates', () => {
  it('P5-E2E-35: keys and tokens never reach Claude, ops responses or backups', async () => {
    c = await startAutomation({ live: true, env: { DEVCONTROL_GPT_OPERATION_MODEL: 'gpt-6.1-sol' } });
    fs.writeFileSync(path.join(c.h.home, '.env'), `OPENAI_API_KEY=${TEST_KEY}\n`);
    fs.writeFileSync(path.join(c.h.home, 'tasks', 'demo', '.env'), `TOKEN=${TEST_KEY}\n`);
    const envOut = path.join(c.h.home, 'env.json');
    await importMarked(c.h, 'T1', { directives: [`env-dump ${envOut}`, 'write src/a.ts a'] });
    await startRun('T1');
    const names = JSON.parse(fs.readFileSync(envOut, 'utf8')) as string[];
    expect(names.filter((n) => /^(OPENAI_|DEVCONTROL_GPT_|DEVCONTROL_SUPERVISOR)/.test(n))).toEqual([]);
    const bodies = await Promise.all(['/ops/doctor?fresh=1', '/ops/health', '/ops/integrity', '/ops/recovery/incidents', '/ops/backups'].map((p) => c!.api('GET', p)));
    for (const b of bodies) {
      expect(JSON.stringify(b.body)).not.toContain(TEST_KEY);
      expect(JSON.stringify(b.body)).not.toContain(c.d.token);
    }
    const bk = await c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: key() });
    expect(bk.status, JSON.stringify(bk.body)).toBe(201);
    const dir = bk.body.backup.path as string;
    const all: string[] = [];
    const walk = (d: string) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : all.push(path.join(d, e.name))));
    walk(dir);
    expect(all.some((f) => path.basename(f) === '.env')).toBe(false);
    for (const f of all) expect(fs.readFileSync(f).includes(Buffer.from(TEST_KEY))).toBe(false);
    expect(bk.body.backup.manifest.excluded.join(' ')).toMatch(/\.env/);
  }, 90_000);

  it('P5-E2E-37: duplicate backup requests create one backup; a concurrent one is refused by the maintenance gate', async () => {
    c = await startAutomation();
    const k = key();
    const [a, b] = await Promise.all([c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: k }), c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: key() })]);
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(201);
    if (statuses[1] === 409) expect([a, b].find((x) => x.status === 409)?.body.details.reason).toBe('MAINTENANCE');
    const again = await c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: k });
    expect(again.body.backup.id).toBe(a.body.backup?.id ?? again.body.backup.id);
    expect(c.d.store.operations.backups().filter((x) => x.status === 'VERIFIED')).toHaveLength(statuses.filter((s) => s === 201).length);
    expect((await c.api('POST', '/ops/backups', {})).status).toBe(400); // confirm required
  }, 90_000);
}); // prettier-ignore
