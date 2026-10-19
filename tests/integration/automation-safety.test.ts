/**
 * Phase 4 AUTO-* scenarios: OFF/feature flag, DAG, spec drift, delegation, injection, scope,
 * budget/quota, controls, recovery, snapshot conflicts, staleness, SSE, duplicates, secrets.
 * Fake Claude + Fake GPT, or the real OpenAI SDK with a fake transport. No network.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvedTipRefName, candidateRefName } from '../../src/automation/candidates.js';
import {
  type Ctx,
  createActive,
  currentRunId,
  humanReview,
  importMarked,
  key,
  movableClock,
  solReview,
  startAutomation,
  waitPlan,
} from '../automation-helpers.js';
import { cli, gitIn, waitFor } from '../helpers.js';
import { SimulatedIsolatedBoundary } from '../fixtures/isolation.js';
import { openStream } from '../sse-client.js';
import { sleep } from '../supervisor-helpers.js';

let c: Ctx | undefined;
afterEach(async () => {
  await c?.d.stop();
  c?.h.cleanup();
  c = undefined;
  expect((globalThis as { __blockedExternalRequests?: string[] }).__blockedExternalRequests).toEqual([]);
});

const ctx = () => c as Ctx;
const runSteps = (planId: string) =>
  ctx()
    .d.store.automation.steps(planId)
    .filter((s) => s.stepType === 'RUN');
const plan = (planId: string) => ctx().d.store.automation.requirePlan(planId);
const tipOf = () => {
  try {
    return gitIn(ctx().h.repo, 'rev-parse', '--verify', '-q', approvedTipRefName('demo'));
  } catch {
    return null;
  }
};

/** Live (Sol via fake transport) ASK on a throwaway task, to consume quota. */
async function ask(taskId: string) {
  const c0 = ctx();
  if (!c0.d.store.tasks.get('demo', taskId)) {
    const f = c0.h.writeTask(taskId);
    expect((await cli(c0.h, ['task', 'import', f])).code).toBe(0);
  }
  const pv = (await c0.api('POST', `/tasks/${taskId}/supervisor/preview`, { kind: 'ASK', text: 'why?' }))
    .body;
  const res = await c0.api('POST', `/tasks/${taskId}/supervisor/questions`, {
    question: 'why?',
    confirmExternalTransfer: true,
    manifestHash: pv.manifestHash,
    idempotencyKey: key(),
  });
  await c0.d.reviews.waitFor(res.body.request.id);
}

/** GUIDED single-task plan driven to WAITING_PROMOTION (fake GPT PASS). */
async function toPromotion(taskId = 'T1', directives?: string[]) {
  const c0 = ctx();
  await importMarked(c0.h, taskId, { marker: 'pass', directives });
  const planId = await createActive(c0, [taskId]);
  await waitPlan(c0, planId, ['WAITING_CONSENT']);
  const runId = currentRunId(c0, planId);
  await humanReview(c0, runId);
  await waitPlan(c0, planId, ['WAITING_APPROVAL']);
  return { planId, runId };
}
async function approve(planId: string, taskId = 'T1') {
  expect((await ctx().api('POST', `/tasks/${taskId}/approve`, { confirm: true })).status).toBe(200);
  await waitPlan(ctx(), planId, ['WAITING_PROMOTION']);
}

describe('mode OFF, feature flag and plan validation', () => {
  it('AUTO-01: OFF is the default; plans can be drafted and previewed but never run', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1');
    const created = await c.api('POST', '/automation/plans', { projectId: 'demo', taskIds: ['T1'] });
    expect(created.status).toBe(201);
    expect(created.body.plan).toMatchObject({ mode: 'OFF', status: 'DRAFT' });
    const id = created.body.plan.id;
    const pv = await c.api('GET', `/automation/plans/${id}/preview`);
    expect(pv.body).toMatchObject({
      maxGptRequests: 0,
      maxGptReservationUsd: 0,
      externalCalls: 'none (preview)',
    });
    expect((await c.api('POST', `/automation/plans/${id}/activate`, { confirm: true })).status).toBe(409);
    await sleep(400);
    expect(c.d.store.runs.list({}).length).toBe(0);
    expect(c.fake.calls).toBe(0);
    await c.d.stop();
    c.h.cleanup();

    // Feature flag off: even GUIDED plans cannot be activated.
    c = await startAutomation({ enabled: false });
    await importMarked(c.h, 'T1');
    const g = await c.api('POST', '/automation/plans', {
      projectId: 'demo',
      taskIds: ['T1'],
      mode: 'GUIDED',
    });
    expect((await c.api('GET', '/automation/plans')).body.enabled).toBe(false);
    const act = await c.api('POST', `/automation/plans/${g.body.plan.id}/activate`, { confirm: true });
    expect(act.status).toBe(409);
    expect(act.body.message).toMatch(/DEVCONTROL_AUTOMATION=on/);
    // Activation needs explicit confirmation.
    expect(c.d.store.runs.list({}).length).toBe(0);
  }, 60_000);

  it('DEVCONTROL_AUTOMATION is read from the environment or <home>/.env (environment wins)', async () => {
    c = await startAutomation({ flagFromEnv: true });
    expect(c.d.automation.enabled).toBe(false);
    fs.writeFileSync(path.join(c.h.home, '.env'), 'DEVCONTROL_AUTOMATION=on\n');
    await c.d.stop();
    c = await startAutomation({ home: c.h, flagFromEnv: true });
    expect(c.d.automation.enabled).toBe(true);
    await c.d.stop();
    c.h.env.DEVCONTROL_AUTOMATION = 'off';
    c = await startAutomation({ home: c.h, flagFromEnv: true });
    expect(c.d.automation.enabled).toBe(false);
  });

  it('AUTO-13: an invalid DAG / order / unknown or duplicate task is refused with the cause', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'A');
    await importMarked(c.h, 'B', { dependencies: ['A'] });
    const bad = async (taskIds: string[]) =>
      c!.api('POST', '/automation/plans', { projectId: 'demo', taskIds, mode: 'GUIDED' });
    const order = await bad(['B', 'A']);
    expect(order.status).toBe(400);
    expect(order.body.message).toMatch(/B depends on A/);
    expect((await bad(['B'])).body.message).toMatch(/must be COMPLETED/);
    expect((await bad(['A', 'A'])).body.message).toMatch(/duplicates/);
    expect((await bad(['ZZ'])).body.message).toMatch(/not imported/);
    expect((await bad(['A', 'B'])).status).toBe(201);
    const p = (await c.api('GET', '/automation/plans')).body.plans[0];
    expect((await c.api('POST', `/automation/plans/${p.id}/activate`, {})).status).toBe(400); // confirm required
  });

  it('AUTO-14: a spec change after plan approval stops the plan in NEEDS_HUMAN', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const file = path.join(c.h.home, 'tasks', 'demo', 'T1.md');
    fs.writeFileSync(
      file,
      fs.readFileSync(file, 'utf8').replace('Implement T1.', 'Implement T1 differently.'),
    );
    expect((await cli(c.h, ['task', 'import', 'tasks/demo/T1.md'])).code).toBe(0);
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitReason).toBe('SPEC_CHANGED');
    expect((await c.api('POST', `/automation/plans/${planId}/resume`, { confirm: true })).status).toBe(200);
    expect((await waitPlan(c, planId, ['NEEDS_HUMAN'])).waitReason).toBe('SPEC_CHANGED');
    expect(runSteps(planId)).toHaveLength(1);
    expect(tipOf()).toBeNull();
  }, 60_000);
});

describe('GUIDED safety', () => {
  it('AUTO-08/25: the second CHANGES review does not start a third run (RETRY_LIMIT), even after resume', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { marker: 'changes' });
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const run1 = currentRunId(c, planId);
    await humanReview(c, run1);
    const run2 = await waitFor(() =>
      plan(planId).status === 'WAITING_CONSENT' && currentRunId(ctx(), planId) !== run1
        ? currentRunId(ctx(), planId)
        : undefined,
    );
    await humanReview(c, run2);
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitReason).toBe('RETRY_LIMIT');
    expect(c.fake.calls).toBe(2);
    await c.api('POST', `/automation/plans/${planId}/resume`, { confirm: true });
    expect((await waitPlan(c, planId, ['NEEDS_HUMAN'])).waitReason).toBe('RETRY_LIMIT');
    await sleep(400);
    expect(runSteps(planId)).toHaveLength(2);
    expect(c.d.store.tasks.get('demo', 'T1')?.status).not.toBe('COMPLETED');
  }, 90_000);

  it('AUTO-19: prompt injection in GPT findings is rejected as a fix instruction; nothing changes', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { marker: 'injection' });
    const yamlBefore = fs.readFileSync(path.join(c.h.home, 'projects', 'demo', 'project.yaml'), 'utf8');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    await humanReview(c, currentRunId(c, planId));
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitReason).toBe('FIX_REJECTED');
    expect(p.waitDetail).toMatch(/unauthorised directives/);
    expect(c.d.store.automation.fixes(planId)).toHaveLength(0);
    expect(runSteps(planId)).toHaveLength(1);
    expect(fs.readFileSync(path.join(c.h.home, 'projects', 'demo', 'project.yaml'), 'utf8')).toBe(yamlBefore);
    expect(c.d.store.tasks.get('demo', 'T1')?.status).toBe('AWAITING_REVIEW');
    expect(tipOf()).toBeNull();
  }, 60_000);

  it('AUTO-20: changes outside the task scope stop the plan as HIGH_RISK without review or rework', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', {
      scopePaths: ['src/**'],
      directives: ['append src/T1.ts x', 'write docs/notes.md off-scope'],
    });
    const planId = await createActive(c, ['T1']);
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitReason).toBe('HIGH_RISK');
    expect(p.waitDetail).toMatch(/scope/i);
    expect(c.fake.calls).toBe(0);
    expect(runSteps(planId)).toHaveLength(1);
  }, 60_000);

  it('AUTO-37: a secret file in the change is never snapshotted, reviewed or echoed', async () => {
    c = await startAutomation();
    const secret = 'sk-proj-LEAKLEAKLEAK0123456789abcdefghijkl';
    await importMarked(c.h, 'T1', {
      directives: ['append src/T1.ts x', `write .env OPENAI_API_KEY=${secret}`],
    });
    const planId = await createActive(c, ['T1']);
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitReason).toBe('HIGH_RISK');
    expect(c.fake.calls).toBe(0);
    expect(c.d.store.automation.candidates(planId)).toHaveLength(0);
    const all =
      JSON.stringify((await c.api('GET', `/automation/plans/${planId}`)).body) +
      JSON.stringify((await c.api('GET', `/automation/plans/${planId}/events`)).body);
    expect(all).not.toContain(secret);
  }, 60_000);

  it('AUTO-27/36: duplicate review clicks, promotes and cancels take effect once', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { marker: 'pass' });
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const runId = currentRunId(c, planId);
    const pv = await c.api('GET', `/runs/${runId}/reviews/preview`);
    const k = key();
    const body = {
      confirmExternalTransfer: true,
      manifestHash: pv.body.manifestHash,
      idempotencyKey: k,
      actor: 'dashboard',
    };
    const [a, b] = await Promise.all([
      c.api('POST', `/runs/${runId}/reviews`, body),
      c.api('POST', `/runs/${runId}/reviews`, body),
    ]);
    // The loser of the race is either replayed (same key) or refused as a duplicate of the same review.
    const ids = [a, b].map((r) => r.body.review?.id ?? r.body.details?.reviewId);
    expect(new Set(ids).size).toBe(1);
    await waitPlan(c, planId, ['WAITING_APPROVAL']);
    expect(c.fake.calls).toBe(1);
    await approve(planId);
    const cand = c.d.store.automation.candidateForRun(runId);
    const pk = key();
    const promo = { confirm: true, taskId: 'T1', candidateCommit: cand?.candidateCommit, idempotencyKey: pk };
    const p1 = await c.api('POST', `/automation/plans/${planId}/promote`, promo);
    const p2 = await c.api('POST', `/automation/plans/${planId}/promote`, promo);
    expect(p1.status).toBe(200);
    expect(p2.body).toEqual(p1.body);
    expect(
      (await c.api('POST', `/automation/plans/${planId}/promote`, { ...promo, idempotencyKey: key() }))
        .status,
    ).toBe(409);
    await waitPlan(c, planId, ['COMPLETED']);
    expect(c.d.store.automation.promotions(planId)).toHaveLength(1);
    expect(tipOf()).toBe(cand?.candidateCommit);
    expect((await c.api('POST', `/automation/plans/${planId}/cancel`, { confirm: true })).status).toBe(409); // terminal
  }, 60_000);
});

describe('DELEGATED (real SDK, fake transport)', () => {
  async function delegated(
    o: { allowedPaths?: string[]; directives?: string[]; clock?: ReturnType<typeof movableClock> } = {},
  ) {
    c = await startAutomation({
      live: true,
      output: solReview('PASS_RECOMMENDATION'),
      now: o.clock?.now,
      isolation: new SimulatedIsolatedBoundary(),
    });
    await importMarked(c.h, 'T1', { directives: o.directives });
    const created = await c.api('POST', '/automation/plans', {
      projectId: 'demo',
      taskIds: ['T1'],
      mode: 'DELEGATED',
    });
    return created.body.plan.id as string;
  }
  const delegate = (planId: string, extra: Record<string, unknown> = {}) =>
    ctx().api('POST', `/automation/plans/${planId}/delegations`, {
      confirm: true,
      confirmationPhrase: `DELEGATE ${planId}`,
      allowedPaths: ['src/**'],
      idempotencyKey: key(),
      ...extra,
    });
  const activate = (planId: string) =>
    ctx().api('POST', `/automation/plans/${planId}/activate`, { confirm: true });

  it('AUTO-15: DELEGATED without a delegation never calls GPT', async () => {
    const planId = await delegated();
    await activate(planId);
    const p = await waitPlan(ctx(), planId, ['WAITING_CONSENT']);
    expect(p.waitReason).toBe('CONSENT_REQUIRED');
    await sleep(400);
    expect(ctx().transport.calls).toHaveLength(0);
  }, 60_000);

  it('AUTO-16: a bounded delegation sends exactly one automatic review within its scope', async () => {
    const planId = await delegated();
    const pv = await ctx().api('POST', `/automation/plans/${planId}/delegations/preview`, {
      allowedPaths: ['src/**'],
    });
    expect(pv.body).toMatchObject({ ready: true, confirmationPhrase: `DELEGATE ${planId}` });
    expect((await delegate(planId, { confirmationPhrase: 'yes' })).status).toBe(400);
    expect((await delegate(planId)).status).toBe(201);
    await activate(planId);
    const p = await waitPlan(ctx(), planId, ['WAITING_APPROVAL', 'NEEDS_HUMAN']);
    expect(p.status, p.waitDetail ?? '').toBe('WAITING_APPROVAL');
    expect(ctx().transport.calls).toHaveLength(1);
    const step = ctx()
      .d.store.automation.steps(planId)
      .find((s) => s.stepType === 'REVIEW');
    expect(step?.detail).toMatchObject({ auto: true });
    expect(ctx().d.store.tasks.get('demo', 'T1')?.status).toBe('AWAITING_REVIEW'); // never auto-approved
  }, 60_000);

  it('AUTO-17: revoked or expired delegations send nothing', async () => {
    let planId = await delegated();
    const d = await delegate(planId);
    expect(
      (
        await ctx().api(
          'POST',
          `/automation/plans/${planId}/delegations/${d.body.delegation.consentId}/revoke`,
          {},
        )
      ).status,
    ).toBe(200);
    await activate(planId);
    expect((await waitPlan(ctx(), planId, ['WAITING_CONSENT'])).waitDetail).toMatch(/no active delegation/);
    expect(ctx().transport.calls).toHaveLength(0);
    await ctx().d.stop();
    ctx().h.cleanup();

    const clock = movableClock();
    planId = await delegated({ clock });
    expect((await delegate(planId, { expiresInHours: 1 })).status).toBe(201);
    clock.advance(2 * 3600_000);
    await activate(planId);
    await waitPlan(ctx(), planId, ['WAITING_CONSENT']);
    expect(JSON.stringify(ctx().d.store.automation.events(planId))).toContain('delegation expired');
    expect(ctx().transport.calls).toHaveLength(0);
    expect(
      ctx().d.store.automation.getDelegation(plan(planId).delegationId as string)?.revokedAt,
    ).toBeTruthy();
  }, 90_000);

  it('AUTO-18: a file outside the delegated paths returns to the human (no transfer)', async () => {
    const planId = await delegated({ directives: ['append src/T1.ts x', 'write docs/new-file.md hello'] });
    await delegate(planId);
    await activate(planId);
    const p = await waitPlan(ctx(), planId, ['WAITING_CONSENT']);
    expect(p.waitReason).toBe('DELEGATION_OUT_OF_SCOPE');
    expect(p.waitDetail).toMatch(/docs\/new-file\.md/);
    expect(ctx().transport.calls).toHaveLength(0);
    // The human can still consent through the manifest dialog.
    await humanReview(ctx(), currentRunId(ctx(), planId));
    await waitPlan(ctx(), planId, ['WAITING_APPROVAL']);
    expect(ctx().transport.calls).toHaveLength(1);
  }, 60_000);
});

describe('budget, quota and provider failures', () => {
  it('AUTO-21: the 4th request within 24h is blocked before HTTP and the plan waits for budget', async () => {
    c = await startAutomation({ live: true, output: solReview('PASS_RECOMMENDATION') });
    await ask('X1');
    await ask('X1');
    await ask('X2');
    expect(c.transport.calls).toHaveLength(3);
    await importMarked(c.h, 'T1');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    await humanReview(c, currentRunId(c, planId));
    const p = await waitPlan(c, planId, ['WAITING_BUDGET']);
    expect(p.waitReason).toBe('BUDGET_EXHAUSTED');
    expect(c.transport.calls).toHaveLength(3);
  }, 60_000);

  it('AUTO-22: a task that used its 2 GPT requests (ASK) gets no third (review)', async () => {
    c = await startAutomation({ live: true });
    await importMarked(c.h, 'T1');
    await ask('T1');
    await ask('T1');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    await humanReview(c, currentRunId(c, planId));
    await waitPlan(c, planId, ['WAITING_BUDGET']);
    expect(c.transport.calls).toHaveLength(2);
  }, 60_000);

  it('AUTO-23: a lost ledger blocks the review (LEDGER_UNAVAILABLE) with zero calls', async () => {
    c = await startAutomation({ live: true });
    await ask('X1');
    await c.d.stop();
    const ledger = c.h.env.DEVCONTROL_GPT_LEDGER_PATH as string;
    for (const f of [ledger, `${ledger}-wal`, `${ledger}-shm`]) fs.rmSync(f, { force: true });
    c = await startAutomation({ home: c.h });
    await importMarked(c.h, 'T1');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    await humanReview(c, currentRunId(c, planId));
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitDetail).toMatch(/LEDGER_UNAVAILABLE/);
    expect(c.transport.calls).toHaveLength(0);
  }, 60_000);

  it('AUTO-24: a 503 fails the review once, keeps the reservation charged, and never retries', async () => {
    c = await startAutomation({ live: true, transport: 'http-503' });
    await importMarked(c.h, 'T1');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    await humanReview(c, currentRunId(c, planId));
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitReason).toBe('REVIEW_FAILED');
    await sleep(500);
    expect(c.transport.calls).toHaveLength(1);
    const reservations = c.d.reviews['openLedger'](false)?.list() ?? [];
    expect(reservations.map((r) => r.status)).toEqual(['CONSUMED']);
  }, 60_000);

  it('AUTO-26: 100 concurrent review requests for the plan run send at most one', async () => {
    c = await startAutomation({ live: true, output: solReview('PASS_RECOMMENDATION') });
    await importMarked(c.h, 'T1');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const runId = currentRunId(c, planId);
    const pv = await c.api('GET', `/runs/${runId}/reviews/preview`);
    const burst = await Promise.all(
      Array.from({ length: 100 }, () =>
        ctx().api('POST', `/runs/${runId}/reviews`, {
          confirmExternalTransfer: true,
          manifestHash: pv.body.manifestHash,
          idempotencyKey: key(),
        }),
      ),
    );
    await Promise.all(
      burst.filter((b) => b.body.review).map((b) => ctx().d.reviews.waitFor(b.body.review.id)),
    );
    expect(c.transport.calls.length).toBeLessThanOrEqual(1);
    const p = await waitPlan(c, planId, ['WAITING_APPROVAL', 'NEEDS_HUMAN']);
    expect(p.status).toBe('WAITING_APPROVAL');
    expect(c.transport.calls).toHaveLength(1);
  }, 90_000);

  it('AUTO-28: a disallowed model setting is refused before any request', async () => {
    c = await startAutomation({ live: true, env: { DEVCONTROL_GPT_OPERATION_MODEL: 'gpt-6-luna' } });
    await importMarked(c.h, 'T1');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    await humanReview(c, currentRunId(c, planId));
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitDetail).toMatch(/MODEL_NOT_ALLOWED/);
    expect(c.transport.calls).toHaveLength(0);
  }, 60_000);
});

describe('controls and recovery', () => {
  it('AUTO-29 + manual guard: pause during a run stops at the next boundary; manual runs are refused', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { directives: ['sleep 2500', 'append src/T1.ts x'] });
    await importMarked(c.h, 'T9');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['RUNNING']);
    const manual = await c.api('POST', '/runs', { task: 'T9' });
    expect(manual.status).toBe(409);
    expect(manual.body.message).toMatch(/automation plan/);
    const paused = await c.api('POST', `/automation/plans/${planId}/pause`, {});
    expect(paused.body.plan.status).toBe('PAUSING');
    const p = await waitPlan(c, planId, ['PAUSED']);
    expect(p.waitReason).toBe('USER_PAUSE');
    await sleep(500);
    expect(runSteps(planId)).toHaveLength(1);
    expect(c.d.store.runs.require(currentRunId(c, planId)).status).toBe('SUCCEEDED');
    await c.api('POST', `/automation/plans/${planId}/resume`, { confirm: true });
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    expect(runSteps(planId)).toHaveLength(1);
  }, 60_000);

  it('AUTO-30: stop-now ends the owned Claude run and starts nothing new', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { directives: ['hang'] });
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['RUNNING']);
    const runId = currentRunId(c, planId);
    await waitFor(() => (ctx().d.store.runs.require(runId).status === 'RUNNING' ? true : undefined));
    const k = key();
    const s1 = await c.api('POST', `/automation/plans/${planId}/stop-now`, { idempotencyKey: k });
    expect(s1.body.plan).toMatchObject({ status: 'PAUSED', waitReason: 'USER_STOP' });
    expect((await c.api('POST', `/automation/plans/${planId}/stop-now`, { idempotencyKey: k })).status).toBe(200);
    await waitFor(() => (['STOPPED', 'CANCELLED', 'FAILED'].includes(ctx().d.store.runs.require(runId).status) ? true : undefined));
    await sleep(600);
    expect(runSteps(planId)).toHaveLength(1);
    expect(plan(planId).status).toBe('PAUSED');
    expect(c.d.store.automation.transitions(planId).filter((t) => t.to === 'PAUSED')).toHaveLength(1);
  }, 60_000);

  it('AUTO-31: disable-gpt aborts the review only; Claude is not stopped; the plan pauses', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { marker: 'slow' });
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const runId = currentRunId(c, planId);
    await humanReview(c, runId);
    await waitPlan(c, planId, ['WAITING_REVIEW']);
    expect((await c.api('POST', '/supervisor/disable', { confirm: true, reason: 'test' })).status).toBe(200);
    const p = await waitPlan(c, planId, ['PAUSED', 'NEEDS_HUMAN']);
    expect(p).toMatchObject({ status: 'PAUSED', waitReason: 'GPT_DISABLED' });
    expect(c.d.store.runs.require(runId).status).toBe('SUCCEEDED');
    expect(runSteps(planId)).toHaveLength(1);
  }, 60_000);

  it('AUTO-32: a daemon restart pauses the plan; nothing re-runs or re-sends', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1', { directives: ['hang'] });
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['RUNNING']);
    const runId = currentRunId(c, planId);
    await waitFor(() => (ctx().d.store.runs.require(runId).status === 'RUNNING' ? true : undefined));
    await c.d.stop();
    c = await startAutomation({ home: c.h });
    const p = await waitPlan(c, planId, ['PAUSED']);
    expect(p.waitReason).toBe('DAEMON_RESTART');
    await sleep(600);
    expect(runSteps(planId)).toHaveLength(1);
    expect(c.d.store.runs.listActive('demo')).toHaveLength(0);
    expect(c.fake.calls).toBe(0);
  }, 60_000);

  it('AUTO-33: snapshot and approved-tip ref conflicts stop safely; main never moves', async () => {
    c = await startAutomation();
    const mainBefore = gitIn(c.h.repo, 'rev-parse', 'refs/heads/main');
    await importMarked(c.h, 'T1', { directives: ['sleep 2000', 'append src/T1.ts x'] });
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['RUNNING']);
    const runId = currentRunId(c, planId);
    const ref = candidateRefName(planId, runId);
    gitIn(c.h.repo, 'update-ref', ref, mainBefore);
    const p = await waitPlan(c, planId, ['NEEDS_HUMAN']);
    expect(p.waitReason).toBe('SNAPSHOT_FAILED');
    expect(gitIn(c.h.repo, 'rev-parse', ref)).toBe(mainBefore);
    expect(c.fake.calls).toBe(0);
    await c.d.stop();
    c.h.cleanup();

    // Approved tip moved by someone else → promotion refused (BASE_DRIFT), refs untouched.
    c = await startAutomation();
    const main2 = gitIn(c.h.repo, 'rev-parse', 'refs/heads/main');
    const { planId: p2, runId: r2 } = await toPromotion();
    await approve(p2);
    const foreign = gitIn(c.h.repo, 'commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', 'foreign');
    gitIn(c.h.repo, 'update-ref', approvedTipRefName('demo'), foreign);
    const cand = c.d.store.automation.candidateForRun(r2);
    const res = await c.api('POST', `/automation/plans/${p2}/promote`, { confirm: true, taskId: 'T1', candidateCommit: cand?.candidateCommit });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/BASE_DRIFT/);
    expect(tipOf()).toBe(foreign);
    expect(gitIn(c.h.repo, 'rev-parse', 'refs/heads/main')).toBe(main2);
    expect(plan(p2).status).toBe('WAITING_PROMOTION');
  }, 90_000);

  it('AUTO-34: code changed after the review makes it STALE; the old PASS cannot be promoted', async () => {
    c = await startAutomation();
    const { planId, runId } = await toPromotion();
    const ws = c.d.store.runs.require(runId).workspacePath as string;
    fs.appendFileSync(path.join(ws, 'src', 'T1.ts'), 'sneaky change\n');
    expect((await waitPlan(c, planId, ['NEEDS_HUMAN'])).waitReason).toBe('REVIEW_STALE');
    // Even if a human approves anyway and resumes, the stale PASS cannot be promoted.
    expect((await c.api('POST', '/tasks/T1/approve', { confirm: true })).status).toBe(200);
    await c.api('POST', `/automation/plans/${planId}/resume`, { confirm: true });
    await waitPlan(c, planId, ['WAITING_PROMOTION']);
    const cand = c.d.store.automation.candidateForRun(runId);
    const res = await c.api('POST', `/automation/plans/${planId}/promote`, { confirm: true, taskId: 'T1', candidateCommit: cand?.candidateCommit });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/STALE/);
    expect(tipOf()).toBeNull();
  }, 60_000);

  it('AUTO-35: plan event stream resumes after reconnect without gaps or duplicates', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1');
    const planId = await createActive(c, ['T1']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const all = c.d.store.automation.events(planId);
    const path_ = `/api/automation/plans/${planId}/events/stream`;
    const s1 = openStream(c.d.port, c.d.token, '', { path: path_, after: 0 });
    await s1.waitFor((f) => f.filter((x) => x.event === 'plan-event').length >= all.length);
    s1.abort();
    const cut = all[2]?.sequence as number;
    const s2 = openStream(c.d.port, c.d.token, '', { path: path_, lastEventId: cut });
    await s2.waitFor((f) => f.filter((x) => x.event === 'plan-event').length >= all.length - 3);
    // A new event after reconnect arrives once.
    await c.api('POST', `/automation/plans/${planId}/pause`, {});
    await s2.waitFor((f) => f.some((x) => x.data?.includes('USER_PAUSE')));
    s2.abort();
    const ids = s2.frames.filter((x) => x.event === 'plan-event').map((x) => Number(x.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe(cut + 1);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(ids.at(-1)).toBe(c.d.store.automation.events(planId).at(-1)?.sequence);
  }, 60_000);

  it('AUTO-38 (daemon side): automation endpoints require the daemon token', async () => {
    c = await startAutomation();
    for (const [m, p] of [['GET', '/automation/plans'], ['POST', '/automation/plans']] as const) {
      const res = await fetch(`http://127.0.0.1:${c.d.port}/api${p}`, { method: m, headers: { 'content-type': 'application/json' }, body: m === 'POST' ? '{}' : undefined });
      expect(res.status).toBe(401);
    }
  });
}); // prettier-ignore
