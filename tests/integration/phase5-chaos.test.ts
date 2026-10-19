/**
 * Phase 5 fault injection and load (P5-E2E-13, 27..31, 38 + SQLite I/O error simulation).
 * Crash scenarios run the daemon as its own OS process (tests/fixtures/fault-injection/daemon.ts)
 * that hard-kills itself at a named failpoint; recovery happens in a fresh daemon.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvedTipRefName, candidateRefName } from '../../src/automation/candidates.js';
import { DaemonClient } from '../../src/daemon/client.js';
import { readDaemonInfo } from '../../src/daemon/info.js';
import type { AutomationPlan } from '../../src/automation/domain.js';
import type { Run } from '../../src/domain/run.js';
import { isProcessAlive } from '../../src/runner/process-manager.js';
import { Store } from '../../src/storage/store.js';
import { type Ctx, importMarked, key, startAutomation, TEST_KEY, waitPlan } from '../automation-helpers.js';
import { gitIn, makeHome, ROOT, type TestHome, tsxNodeArgs, waitFor } from '../helpers.js';
import { openStream } from '../sse-client.js';
import { sleep } from '../supervisor-helpers.js';

let c: Ctx | undefined;
const procs: ChildProcess[] = [];
afterEach(async () => {
  for (const p of procs.splice(0)) if (p.exitCode === null) p.kill();
  await c?.d.stop();
  c?.h.cleanup();
  c = undefined;
  expect((globalThis as { __blockedExternalRequests?: string[] }).__blockedExternalRequests).toEqual([]);
});

const VERIFY = [
  'externalReview: { enabled: true }',
  'verification:',
  '  commands:',
  `    - { name: unit-tests, run: ${JSON.stringify([process.execPath, '-e', 'process.exit(0)'])}, timeoutSeconds: 30 }`,
];

/** Starts the fault-injection daemon as a separate process; returns a client for it. */
async function faultDaemon(h: TestHome, failpoint: string, env: Record<string, string> = {}) {
  const proc = spawn(process.execPath, [...tsxNodeArgs('tests/fixtures/fault-injection/daemon.ts'), failpoint, '1'], { cwd: ROOT, env: { ...h.env, ...env }, stdio: 'ignore', windowsHide: true });
  procs.push(proc);
  const exited = new Promise<void>((r) => proc.once('exit', () => r()));
  const info = await waitFor(() => {
    const i = readDaemonInfo(h.config);
    return i?.pid === proc.pid ? i : undefined;
  }, 30_000);
  return { proc, exited, client: new DaemonClient(info) };
} // prettier-ignore

const store = (h: TestHome) => Store.open(h.config.dbPath);
async function waitStatus(h: TestHome, planId: string, statuses: string[]): Promise<AutomationPlan> {
  return waitFor(() => {
    const s = store(h);
    try {
      const p = s.automation.getPlan(planId);
      return p && statuses.includes(p.status) ? p : undefined;
    } finally {
      s.close();
    }
  }, 30_000);
}
function latestRun(h: TestHome, planId: string): Run {
  const s = store(h);
  try {
    const step = s.automation
      .steps(planId)
      .filter((x) => x.stepType === 'RUN')
      .at(-1);
    return s.runs.require(step?.runId as string);
  } finally {
    s.close();
  }
}
async function guidedPlan(client: DaemonClient, taskIds: string[]): Promise<string> {
  const { plan } = await client.request<{ plan: AutomationPlan }>('POST', '/automation/plans', {
    projectId: 'demo',
    taskIds,
    mode: 'GUIDED',
  });
  await client.request('POST', `/automation/plans/${plan.id}/activate`, {
    confirm: true,
    idempotencyKey: key(),
  });
  return plan.id;
}
async function consent(client: DaemonClient, runId: string) {
  const pv = await client.request<{ manifestHash: string }>('GET', `/runs/${runId}/reviews/preview`);
  return client.request<{ review: { id: string } }>('POST', `/runs/${runId}/reviews`, {
    confirmExternalTransfer: true,
    manifestHash: pv.manifestHash,
    idempotencyKey: key(),
    actor: 'dashboard',
  });
}
const incidents = (cc: Ctx, kind: string) => cc.d.store.operations.incidents().filter((i) => i.kind === kind);

describe('P5-07/P5-11 crash recovery via failpoints', () => {
  it('P5-E2E-13/30: hard daemon kill during a run → run INTERRUPTED, plan PAUSED, incidents once, nothing restarts', async () => {
    const h = makeHome({ projectYaml: VERIFY });
    const pidFile = path.join(h.home, 'child.pid');
    c = { h } as Ctx;
    await importMarked(h, 'T1', { directives: [`spawn-child ${pidFile}`, 'hang'] });
    const f = await faultDaemon(h, 'never');
    const planId = await guidedPlan(f.client, ['T1']);
    await waitStatus(h, planId, ['RUNNING']);
    const child = Number(
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'), 20_000),
    );
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(f.proc.pid), '/F']);
    else f.proc.kill('SIGKILL');
    await f.exited;
    c = await startAutomation({ home: h });
    const run = latestRun(h, planId);
    expect(run.status).toBe('INTERRUPTED');
    expect(c.d.store.automation.requirePlan(planId)).toMatchObject({
      status: 'PAUSED',
      waitReason: 'DAEMON_RESTART',
    });
    await waitFor(() => !isProcessAlive(child), 10_000);
    expect(incidents(c, 'RUN_INTERRUPTED')).toHaveLength(1);
    expect(incidents(c, 'PLAN_PAUSED_ON_RESTART')).toHaveLength(1);
    await sleep(500);
    expect(c.d.store.runs.list({}).length).toBe(1);
    // A second restart reports nothing new.
    await c.d.stop();
    c = await startAutomation({ home: h });
    expect(incidents(c, 'RUN_INTERRUPTED')).toHaveLength(1);
    expect(c.fake.calls).toBe(0);
  }, 120_000);

  it('P5-E2E-27: crash right after the candidate ref was written → no duplicate/orphan, adopted on resume', async () => {
    const h = makeHome({ projectYaml: VERIFY });
    c = { h } as Ctx;
    await importMarked(h, 'T1');
    const f = await faultDaemon(h, 'snapshot.after-ref');
    const planId = await guidedPlan(f.client, ['T1']);
    await f.exited;
    expect(fs.readFileSync(path.join(h.config.dataDir, 'failpoint-hit'), 'utf8')).toBe('snapshot.after-ref');
    const runId = latestRun(h, planId).id;
    const ref = candidateRefName(planId, runId);
    const refSha = gitIn(h.repo, 'rev-parse', ref);
    c = await startAutomation({ home: h });
    expect(c.d.store.automation.candidates(planId)).toHaveLength(0);
    expect(incidents(c, 'ORPHAN_CANDIDATE_REF')).toHaveLength(1);
    expect(c.d.store.automation.requirePlan(planId).status).toBe('PAUSED');
    await c.api('POST', `/automation/plans/${planId}/resume`, { confirm: true });
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const cands = c.d.store.automation.candidates(planId);
    expect(cands).toHaveLength(1);
    expect(cands[0]?.candidateCommit).toBe(refSha);
    expect(
      gitIn(h.repo, 'for-each-ref', '--format=%(refname)', `refs/devcontrol/candidates/${planId}/`)
        .split('\n')
        .filter(Boolean),
    ).toHaveLength(1);
    expect(c.fake.calls).toBe(0);
  }, 120_000);

  it('P5-E2E-28: crash after the GPT reservation → charged in full, never re-sent, plan stops for a human', async () => {
    const h = makeHome({
      projectYaml: VERIFY,
      env: { DEVCONTROL_SUPERVISOR_PROVIDER: 'openai', OPENAI_API_KEY: TEST_KEY },
    });
    c = { h } as Ctx;
    await importMarked(h, 'T1');
    const log = path.join(h.home, 'transport.log');
    const f = await faultDaemon(h, 'review.after-reservation', { FAULT_TRANSPORT_LOG: log });
    const planId = await guidedPlan(f.client, ['T1']);
    await waitStatus(h, planId, ['WAITING_CONSENT']);
    await consent(f.client, latestRun(h, planId).id).catch(() => undefined);
    await f.exited;
    c = await startAutomation({ home: h });
    const reviews = c.d.store.reviews.list({ runId: latestRun(h, planId).id, kind: 'REVIEW' });
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ status: 'FAILED', errorCode: 'INTERRUPTED' });
    const ledger = c.d.reviews['openLedger'](false);
    expect(ledger?.get(reviews[0]?.reservationId as string)?.status).toBe('CONSUMED');
    expect(incidents(c, 'GPT_RESERVATION_CONSUMED')).toHaveLength(1);
    await c.api('POST', `/automation/plans/${planId}/resume`, { confirm: true });
    const after = await waitPlan(c, planId, ['NEEDS_HUMAN', 'WAITING_CONSENT']);
    if (after.status === 'WAITING_CONSENT') {
      // The interrupted request was dismissed; a new human consent cannot re-send (one review per run).
      const pv = await c.api('GET', `/runs/${latestRun(h, planId).id}/reviews/preview`);
      const again = await c.api('POST', `/runs/${latestRun(h, planId).id}/reviews`, {
        confirmExternalTransfer: true,
        manifestHash: pv.body.manifestHash,
        idempotencyKey: key(),
      });
      await c.d.reviews.waitFor(again.body.review.id);
      expect(c.d.store.reviews.requireRequest(again.body.review.id)).toMatchObject({
        status: 'BLOCKED',
        blockReason: 'QUOTA_EXHAUSTED',
      });
      await waitPlan(c, planId, ['WAITING_BUDGET', 'NEEDS_HUMAN']);
    } else expect(after.waitReason).toBe('REVIEW_FAILED');
    await sleep(500);
    expect(c.transport.calls).toHaveLength(0);
    expect(
      fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [],
    ).toHaveLength(0);
    expect(
      (await c.api('GET', '/supervisor/status?project=demo&task=T1')).body.ledger.meters.operational.lifetime,
    ).toBe(1);
  }, 120_000);

  it('P5-E2E-29: crash right after moving the approved tip → no automatic promotion; a human re-confirms once', async () => {
    const h = makeHome({ projectYaml: VERIFY });
    c = { h } as Ctx;
    await importMarked(h, 'T1');
    const f = await faultDaemon(h, 'promote.after-ref');
    const planId = await guidedPlan(f.client, ['T1']);
    await waitStatus(h, planId, ['WAITING_CONSENT']);
    const runId = latestRun(h, planId).id;
    await consent(f.client, runId);
    await waitStatus(h, planId, ['WAITING_APPROVAL']);
    await f.client.request('POST', '/tasks/T1/approve', { confirm: true });
    await waitStatus(h, planId, ['WAITING_PROMOTION']);
    const s = store(h);
    const cand = s.automation.candidateForRun(runId);
    s.close();
    await f.client
      .request('POST', `/automation/plans/${planId}/promote`, {
        confirm: true,
        taskId: 'T1',
        candidateCommit: cand?.candidateCommit,
      })
      .catch(() => undefined);
    await f.exited;
    expect(gitIn(h.repo, 'rev-parse', approvedTipRefName('demo'))).toBe(cand?.candidateCommit);
    c = await startAutomation({ home: h });
    expect(c.d.store.automation.promotions(planId)).toHaveLength(0);
    expect(incidents(c, 'APPROVED_TIP_UNRECORDED')).toHaveLength(1);
    expect(c.d.store.automation.requirePlan(planId).status).toBe('PAUSED');
    await c.api('POST', `/automation/plans/${planId}/resume`, { confirm: true });
    await waitPlan(c, planId, ['WAITING_PROMOTION']);
    await sleep(500);
    expect(c.d.store.automation.promotions(planId)).toHaveLength(0); // never automatic
    const ok = await c.api('POST', `/automation/plans/${planId}/promote`, {
      confirm: true,
      taskId: 'T1',
      candidateCommit: cand?.candidateCommit,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    await waitPlan(c, planId, ['COMPLETED']);
    expect(c.d.store.automation.promotions(planId)).toHaveLength(1);
  }, 120_000);

  it('SQLite I/O errors while storing events are never silent (EVENTS_DROPPED) and the run still ends once', async () => {
    let n = 0;
    c = await startAutomation({ failpoints: (name) => { if (name === 'event.append' && ++n >= 3 && n <= 5) throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }); } });
    await importMarked(c.h, 'T1', { directives: ['say a', 'say b', 'say c', 'say d', 'append src/x.ts y'] });
    const res = await c.api('POST', '/runs', { task: 'T1' });
    const run = await c.d.service.waitForRun(res.body.run.id);
    expect(['SUCCEEDED', 'FAILED']).toContain(run.status);
    const evs = c.d.store.events.list(run.id, { limit: 1e6 });
    expect(evs.filter((e) => e.type === 'SYSTEM_WARNING').map((e) => (e.payload as { code: string }).code)).toContain('EVENTS_DROPPED');
    expect(evs.filter((e) => ['RUN_FINISHED', 'RUN_FAILED'].includes(e.type))).toHaveLength(1);
  }, 60_000); // prettier-ignore
});

describe('P5-08/P5-12 events under load', () => {
  it('P5-E2E-31: 50,000 events replay in order with cursor resume and bounded memory', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { directives: ['flood 50000'] });
    const res = await c.api('POST', '/runs', { task: 'T1' });
    const run = await c.d.service.waitForRun(res.body.run.id);
    expect(run.status).toBe('SUCCEEDED');
    const total = c.d.store.events.lastSequence(run.id);
    expect(total).toBeGreaterThan(50_000);
    global.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const s1 = openStream(c.d.port, c.d.token, run.id, { after: 0 });
    await s1.waitFor((f) => f.filter((x) => x.event === 'run-event').length >= 20_000, 60_000);
    s1.abort();
    const cut = Math.max(...s1.frames.filter((x) => x.event === 'run-event').map((x) => Number(x.id)));
    const s2 = openStream(c.d.port, c.d.token, run.id, { lastEventId: cut });
    await s2.waitFor((f) => f.some((x) => x.event === 'stream-end'), 120_000);
    const ids = [...s1.frames, ...s2.frames].filter((x) => x.event === 'run-event').map((x) => Number(x.id));
    const tail = s2.frames.filter((x) => x.event === 'run-event').map((x) => Number(x.id));
    expect(tail[0]).toBe(cut + 1);
    expect(new Set(ids).size).toBe(total); // no gap, no duplicate across the reconnect
    expect(ids.at(-1)).toBe(total);
    s1.frames.length = 0;
    s2.frames.length = 0;
    global.gc?.();
    expect(process.memoryUsage().heapUsed - heap0).toBeLessThan(200 * 1024 * 1024);
  }, 240_000);

  it('P5-E2E-38 (short soak; long: npm run test:soak): repeated floods with reconnecting viewers lose nothing and do not grow memory', async () => {
    c = await startAutomation();
    const rounds = Number(process.env.DEVCONTROL_SOAK_ROUNDS ?? 3);
    const perRun = Number(process.env.DEVCONTROL_SOAK_EVENTS ?? 8000);
    const heaps: number[] = [];
    for (let i = 0; i < rounds; i++) {
      await importMarked(c.h, `S${i}`, { directives: [`flood ${perRun}`] });
      const res = await c.api('POST', '/runs', { task: `S${i}` });
      const runId = res.body.run.id as string;
      const viewers = [0, 1, 2].map(() => openStream(c!.d.port, c!.d.token, runId, { after: 0 }));
      await sleep(300);
      viewers[0]?.abort(); // a viewer drops and comes back mid-run
      const back = openStream(c.d.port, c.d.token, runId, { after: 0 });
      const run = await c.d.service.waitForRun(runId);
      expect(run.status).toBe('SUCCEEDED');
      const total = c.d.store.events.lastSequence(runId);
      for (const v of [viewers[1], viewers[2], back]) {
        await v?.waitFor((f) => f.some((x) => x.event === 'stream-end'), 120_000);
        const ids = v?.frames.filter((x) => x.event === 'run-event').map((x) => Number(x.id)) ?? [];
        expect(new Set(ids).size).toBe(total);
        v?.abort();
      }
      for (const v of viewers) if (v) v.frames.length = 0;
      back.frames.length = 0;
      global.gc?.();
      heaps.push(process.memoryUsage().heapUsed);
    }
    // No unbounded growth: the last round uses at most 2x the first round's heap (+64 MB slack).
    expect(heaps.at(-1) as number).toBeLessThan(2 * (heaps[0] as number) + 64 * 1024 * 1024);
  }, 600_000);
}); // prettier-ignore
