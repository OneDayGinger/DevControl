import { describe, expect, it } from 'vitest';
import type { IndependentVerificationDTO, RunDTO } from '@core/api/contracts';
import { deriveRunProposals, latestVerificationPassed } from '../lib/chat';
import { BFF_ROUTES, filterBody, matchRoute } from '../lib/routes';

const run = (status: RunDTO['status']): Pick<RunDTO, 'id' | 'status'> => ({ id: 'run-1', status });
const verification = (status: IndependentVerificationDTO['status'], id = 'v-1'): IndependentVerificationDTO => ({
  id,
  runId: 'run-1',
  status,
  fingerprint: 'f',
  policyVersion: 'dc-v2-05-v1',
  actor: 'dashboard',
  startedAt: '2026-01-01T00:00:00.000Z',
});

describe('deriveRunProposals (actionable, read-only status view)', () => {
  it('suggests nothing for an active run — resume/verify only make sense once a run has ended', () => {
    for (const status of ['CREATED', 'STARTING', 'RUNNING', 'STOPPING'] as const) {
      expect(deriveRunProposals(run(status), [])).toEqual([]);
    }
  });

  it('suggests both resume and independent verification for a resumable terminal run', () => {
    for (const status of ['FAILED', 'TIMED_OUT', 'INTERRUPTED'] as const) {
      const proposals = deriveRunProposals(run(status), []);
      expect(proposals.map((p) => p.kind)).toEqual(['RESUME', 'VERIFY']);
    }
  });

  it('suggests only independent verification for a successful run (never resume)', () => {
    expect(deriveRunProposals(run('SUCCEEDED'), []).map((p) => p.kind)).toEqual(['VERIFY']);
  });

  it('never suggests resume for a cancelled run but still allows independent verification', () => {
    expect(deriveRunProposals(run('CANCELLED'), []).map((p) => p.kind)).toEqual(['VERIFY']);
  });

  it('attaches the most recent verification record to the VERIFY proposal, newest first', () => {
    const verifications = [verification('PASS', 'v-2'), verification('FAIL', 'v-1')];
    const proposals = deriveRunProposals(run('SUCCEEDED'), verifications);
    expect(proposals).toEqual([{ kind: 'VERIFY', runId: 'run-1', latest: verifications[0] }]);
  });
});

describe('latestVerificationPassed', () => {
  it('is true only when the newest independent verification is itself PASS', () => {
    expect(latestVerificationPassed([])).toBe(false);
    expect(latestVerificationPassed([verification('FAIL')])).toBe(false);
    expect(latestVerificationPassed([verification('PASS')])).toBe(true);
    // A later FAIL after an earlier PASS must not read as passed — only the newest counts.
    expect(latestVerificationPassed([verification('FAIL', 'v-2'), verification('PASS', 'v-1')])).toBe(false);
  });

  it('is independent of Run.status — a SUCCEEDED Claude process is not an independent PASS', () => {
    // No verification exists yet; the run merely succeeded. This must still read as not-passed.
    expect(latestVerificationPassed([])).toBe(false);
  });
});

describe('Chat dashboard BFF routes (resume / independent verification)', () => {
  it('maps the new routes to the existing guarded daemon endpoints, not a new or CLI-wrapper path', () => {
    const q = new URLSearchParams();
    expect(matchRoute('POST', ['runs', 'abc', 'resume'], q)?.daemonPath).toBe('/runs/abc/resume');
    expect(matchRoute('POST', ['runs', 'abc', 'verify-independent'], q)?.daemonPath).toBe(
      '/runs/abc/verify-independent',
    );
    expect(matchRoute('GET', ['runs', 'abc', 'verifications'], q)?.daemonPath).toBe('/runs/abc/verifications');
  });

  it('only resume and verify-independent accept POST; verifications is read-only', () => {
    const q = new URLSearchParams();
    expect(matchRoute('GET', ['runs', 'abc', 'resume'], q)).toBeUndefined();
    expect(matchRoute('GET', ['runs', 'abc', 'verify-independent'], q)).toBeUndefined();
    expect(matchRoute('POST', ['runs', 'abc', 'verifications'], q)).toBeUndefined();
  });

  it('strips any client-sent actor and forces actor:"dashboard" on confirm (no operator-identity bypass)', () => {
    const resume = BFF_ROUTES.find((r) => r.pattern === 'runs/:id/resume')!;
    expect(filterBody(resume, { confirm: true, actor: 'api', skipConfirm: true })).toEqual({
      confirm: true,
      actor: 'dashboard',
    });
    const verify = BFF_ROUTES.find((r) => r.pattern === 'runs/:id/verify-independent')!;
    expect(filterBody(verify, { confirm: true, actor: 'api' })).toEqual({ confirm: true, actor: 'dashboard' });
    // Omitting confirm forwards nothing truthy for it either — the daemon's own strict schema
    // (confirm: z.literal(true)) is the real gate; this just proves the BFF cannot be used to
    // smuggle a different value past it.
    expect(filterBody(resume, { actor: 'api' })).toEqual({ actor: 'dashboard' });
  });

  it('the routes the chat page polls automatically are all GET; no page load or refresh can reach a GPT-calling route', () => {
    const autoPolled = [
      'projects',
      'tasks',
      'tasks/:id',
      'supervisor/status',
      'tasks/:id/supervisor',
      'runs/:id/verifications',
    ];
    for (const pattern of autoPolled) {
      const route = BFF_ROUTES.find((r) => r.pattern === pattern);
      expect(route?.method, pattern).toBe('GET');
    }
    // Every route that can trigger a GPT request is POST and requires an explicit consent/submit
    // field the chat UI only sends after a human confirms a preview dialog.
    const gptCalling = ['runs/:id/reviews', 'tasks/:id/supervisor/questions', 'tasks/:id/supervisor/plan-drafts'];
    for (const pattern of gptCalling) {
      const route = BFF_ROUTES.find((r) => r.pattern === pattern && r.method === 'POST')!;
      expect(route.body, pattern).toContain('idempotencyKey');
    }
  });
});

/** Static contract checks complement the existing pure-function tests: the UI must not
 * dispatch a Claude run on load, and all starts must be behind the existing confirm dialog. */
describe('Chat page gated run start', () => {
  it('exposes run start only to READY tasks through ConfirmButton and the existing BFF route', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const page = readFileSync(fileURLToPath(new URL('../app/(app)/chat/page.tsx', import.meta.url)), 'utf8');
    expect(page).toContain("task.status === 'READY'");
    expect(page).toContain('testId="confirm-start-run"');
    expect(page).toContain("'runs',");
    expect(page).toContain('{ task: task.id, project: projectId }');
    expect(BFF_ROUTES.find((r) => r.method === 'POST' && r.pattern === 'runs')?.body).toEqual([
      'task', 'project', 'timeoutSeconds', 'parallel',
    ]);
  });

  it('does not show proposals without current verification data, and remounts when the Run changes', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const page = readFileSync(fileURLToPath(new URL('../app/(app)/chat/page.tsx', import.meta.url)), 'utf8');
    const panel = readFileSync(fileURLToPath(new URL('../components/chat/ProposalsPanel.tsx', import.meta.url)), 'utf8');
    expect(page).toContain('key={latestRun.id}');
    expect(panel).toContain('verifications.error || !verifications.data');
    expect(panel).toContain('proposals-unavailable');
  });
});

describe('project plan execution gate', () => {
  it('is POST-only and forwards no caller-supplied capabilities or worker overrides', () => {
    const segments = ['projects','demo','plans','abc','execute'];
    expect(matchRoute('GET',segments,new URLSearchParams())).toBeUndefined();
    expect(matchRoute('POST',segments,new URLSearchParams())?.daemonPath).toBe('/projects/demo/plans/abc/execute');
    const r = BFF_ROUTES.find(r=>r.pattern==='projects/:id/plans/:planId/execute')!;
    expect(filterBody(r,{hash:'abc',confirm:true,maxBudgetUsd:1,actor:'api',plannedWrites:['secret'],baseCommit:'unsafe',parallel:true})).toEqual({hash:'abc',confirm:true,maxBudgetUsd:1,actor:'dashboard'});
  });
});
