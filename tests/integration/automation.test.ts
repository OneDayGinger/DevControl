/**
 * Phase 4 supervised automation (AUTO-* scenarios) against a real daemon, Fake Claude,
 * Fake GPT and (for DELEGATED) the real OpenAI SDK with a fake transport. No network.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvedTipRefName } from '../../src/automation/candidates.js';
import {
  type Ctx,
  createActive,
  currentRunId,
  humanReview,
  importMarked,
  key,
  startAutomation,
  waitPlan,
} from '../automation-helpers.js';
import { cli, gitIn, waitFor } from '../helpers.js';

let c: Ctx | undefined;
afterEach(async () => {
  await c?.d.stop();
  c?.h.cleanup();
  c = undefined;
  expect((globalThis as { __blockedExternalRequests?: string[] }).__blockedExternalRequests).toEqual([]);
});

describe('GUIDED loop', () => {
  it('AUTO-02..12, AUTO-07, AUTO-10: run → checks → consent → review → one rework → approval → promotion → next task', async () => {
    c = await startAutomation();
    const ls1 = path.join(c.h.home, 'ls-t1.jsonl');
    const ls2 = path.join(c.h.home, 'ls-t2.jsonl');
    await importMarked(c.h, 'T1', { marker: 'changes-then-pass', directives: [`ls-files ${ls1}`, 'append src/a.ts line', 'say done'] });
    await importMarked(c.h, 'T2', { marker: 'pass', dependencies: ['T1'], directives: [`ls-files ${ls2}`, 'append src/b.ts b'] });
    const mainBefore = gitIn(c.h.repo, 'rev-parse', 'refs/heads/main');

    const planId = await createActive(c, ['T1', 'T2']);
    // AUTO-02/03: first task only; checks record real exit codes; then the human gate.
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const run1 = currentRunId(c, planId);
    expect(c.d.store.runs.require(run1).taskId).toBe('T1');
    expect(c.d.store.reviews.latestChecks(run1).find((x) => x.name === 'unit-tests')).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(c.fake.calls).toBe(0); // AUTO-04: no GPT before consent
    expect(c.d.store.automation.candidateForRun(run1)).toBeDefined();

    // AUTO-05/06: human consents → review → CHANGES → fix instruction → rework run (AUTO-07).
    await humanReview(c, run1);
    const run2 = await waitFor(() => {
      const p = c!.d.store.automation.getPlan(planId);
      const r = currentRunId(c!, planId);
      return p?.status === 'WAITING_CONSENT' && r && r !== run1 ? r : undefined;
    }, 30_000);
    expect(c.fake.calls).toBe(1);
    const fixes = c.d.store.automation.fixes(planId);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ sourceRunId: run1, targetRunId: run2 });
    expect(fixes[0]?.content).toMatch(/Change does not satisfy the objective/);
    const cand1 = c.d.store.automation.candidateForRun(run1);
    expect(c.d.store.runs.require(run2).baseCommit).toBe(cand1?.candidateCommit);
    const listings = fs.readFileSync(ls1, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    expect(listings[0]).not.toContain('src/a.ts');
    expect(listings[1]).toContain('src/a.ts'); // previous candidate's files are present

    // AUTO-08/09: second review → PASS → WAITING_APPROVAL; nothing approved automatically.
    await humanReview(c, run2);
    await waitPlan(c, planId, ['WAITING_APPROVAL']);
    expect(c.fake.calls).toBe(2);
    expect(c.d.store.tasks.get('demo', 'T1')?.status).toBe('AWAITING_REVIEW');
    expect(c.d.store.automation.steps(planId, 'T2')).toHaveLength(0); // AUTO-11

    // AUTO-12: approval without promotion does not start T2.
    expect((await c.api('POST', '/tasks/T1/approve', { confirm: true, actor: 'dashboard' })).status).toBe(200);
    await waitPlan(c, planId, ['WAITING_PROMOTION']);
    await new Promise((r) => setTimeout(r, 500));
    expect(c.d.store.automation.steps(planId, 'T2')).toHaveLength(0);

    // AUTO-10: promotion moves only the internal ref; main is untouched.
    const cand2 = c.d.store.automation.candidateForRun(run2);
    const promo = await c.api('POST', `/automation/plans/${planId}/promote`, { confirm: true, taskId: 'T1', candidateCommit: cand2?.candidateCommit, idempotencyKey: key() });
    expect(promo.status, JSON.stringify(promo.body)).toBe(200);
    expect(gitIn(c.h.repo, 'rev-parse', approvedTipRefName('demo'))).toBe(cand2?.candidateCommit);
    expect(gitIn(c.h.repo, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
    expect(gitIn(c.h.repo, 'status', '--porcelain')).toBe('');

    // T2 starts from the approved tip and sees T1's work.
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const run3 = currentRunId(c, planId);
    expect(c.d.store.runs.require(run3).taskId).toBe('T2');
    expect(c.d.store.runs.require(run3).baseCommit).toBe(cand2?.candidateCommit);
    expect(JSON.parse(fs.readFileSync(ls2, 'utf8').trim())).toContain('src/a.ts');
    await humanReview(c, run3);
    await waitPlan(c, planId, ['WAITING_APPROVAL']);
    await c.api('POST', '/tasks/T2/approve', { confirm: true });
    await waitPlan(c, planId, ['WAITING_PROMOTION']);
    const cand3 = c.d.store.automation.candidateForRun(run3);
    await c.api('POST', `/automation/plans/${planId}/promote`, { confirm: true, taskId: 'T2', candidateCommit: cand3?.candidateCommit });
    await waitPlan(c, planId, ['COMPLETED']);
    expect(c.fake.calls).toBe(3);
    expect(gitIn(c.h.repo, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
    // Full lineage is recorded.
    const detail = (await c.api('GET', `/automation/plans/${planId}`)).body;
    expect(detail.candidates.map((x: { runId: string }) => x.runId)).toEqual([run1, run2, run3]);
    expect(detail.promotions).toHaveLength(2);
  }, 120_000);
}); // prettier-ignore

describe('CLI', () => {
  it('automation create/list/preview/activate/show/events/candidates/pause/cancel', async () => {
    c = await startAutomation();
    await importMarked(c.h, 'T1');
    const created = await cli(c.h, ['automation', 'create', '-p', 'demo', '-t', 'T1', '-m', 'GUIDED', '--json']);
    expect(created.code, created.stderr).toBe(0);
    const id = JSON.parse(created.stdout).plan.id as string;
    expect((await cli(c.h, ['automation', 'list'])).stdout).toContain(id);
    const pv = await cli(c.h, ['automation', 'preview', id]);
    expect(pv.stdout).toMatch(/Max GPT reviews: 2/);
    expect((await cli(c.h, ['automation', 'activate', id])).code).not.toBe(0); // --confirm required
    expect((await cli(c.h, ['automation', 'activate', id, '--confirm'])).code).toBe(0);
    await waitPlan(c, id, ['WAITING_CONSENT']);
    const show = await cli(c.h, ['automation', 'show', id]);
    expect(show.stdout).toMatch(/WAITING_CONSENT \(CONSENT_REQUIRED\)/);
    expect(show.stdout).toMatch(/Next \(human\): review the evidence manifest/);
    const ev = await cli(c.h, ['automation', 'events', id]);
    expect(ev.stdout).toMatch(/STEP_SNAPSHOT/);
    expect((await cli(c.h, ['automation', 'candidates', id])).stdout).toMatch(/unit-tests:PASS/);
    expect((await cli(c.h, ['automation', 'pause', id])).stdout).toMatch(/PAUSED/);
    expect((await cli(c.h, ['automation', 'cancel', id, '--confirm'])).stdout).toMatch(/CANCELLED/);
    expect((await cli(c.h, ['automation', 'events', id, '--follow'])).stdout).toMatch(/Plan CANCELLED/);
  }, 60_000);
}); // prettier-ignore
