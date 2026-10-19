/**
 * Phase 4 automation in the browser (Fake Claude + Fake GPT, no key, no network).
 * Uses project "second" and ends its plans; the file sorts after dashboard.spec (which counts
 * tasks awaiting review across the shared home).
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { cli, importTask, state } from './harness';

async function login(page: Page) {
  await page.goto('/login');
  await page.getByTestId('login-key').fill(state().key);
  await page.getByTestId('login-submit').click();
  await page.waitForURL((u) => u.pathname === '/');
}

const planStatus = (page: Page) => page.getByTestId('plan-status');

async function createPlan(page: Page, tasks: string[], mode = 'GUIDED'): Promise<string> {
  await page.goto('/automation');
  await page.getByTestId('plan-project').selectOption('second');
  await page.getByTestId('plan-mode').selectOption(mode);
  for (const t of tasks) await page.getByTestId(`plan-task-${t}`).check();
  await page.getByTestId('plan-create').click();
  await page.waitForURL(/\/automation\/plan_[0-9a-f-]+$/);
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', 'DRAFT');
  return page.url().split('/').pop() as string;
}

test('AUTO-UI-01: GUIDED loop — consent, review, human approval, promotion; main untouched', async ({ page }) => {
  const s = state();
  const mainBefore = fs.readFileSync(path.join(s.repo, '.git', 'refs', 'heads', 'main'), 'utf8');
  importTask(s.home, 'second', 'A01', { directives: ['write src/auto.txt automated'] });
  await login(page);
  const planId = await createPlan(page, ['A01']);

  await page.getByTestId('plan-activate').click();
  await expect(page.getByRole('dialog')).toContainText('작업 승인과 후보 승격은 항상 사람이 합니다');
  await page.getByTestId('plan-activate-confirm').click();
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', 'WAITING_CONSENT', { timeout: 30_000 });
  await expect(page.getByTestId('next-action')).toContainText('evidence manifest');
  await expect(page.getByTestId('candidates')).toContainText('unit-tests:PASS');
  await expect(page.getByTestId('plan-timeline')).toContainText('STEP_SNAPSHOT');

  // Consent happens on the Phase 3 review page (manifest dialog).
  await page.getByTestId('go-review').click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}\/review$/);
  await page.getByTestId('request-review').click();
  await expect(page.getByTestId('request-review-dialog').getByTestId('manifest-files')).toContainText('src/auto.txt');
  await page.getByTestId('request-review-consent').check();
  await page.getByTestId('request-review-confirm').click();
  await expect(page.getByTestId('reviews').locator('li[data-review-status]').first()).toHaveAttribute('data-verdict', 'PASS_RECOMMENDATION', { timeout: 20_000 });

  await page.goto(`/automation/${planId}`);
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', 'WAITING_APPROVAL', { timeout: 20_000 });
  await expect(page.getByTestId('promote')).toHaveCount(0); // nothing to promote before approval
  await page.getByTestId('go-approve').click();
  await page.waitForURL(/\/tasks\/A01/);
  const shown = cli(s.home, 'automation', 'show', planId, '--json').stdout;
  const rid = (JSON.parse(shown) as { steps: { stepType: string; runId?: string }[] }).steps.find((x) => x.stepType === 'RUN')?.runId as string;
  await page.goto(`/runs/${rid}/review`);
  await page.getByTestId('approve-task').click();
  await page.getByTestId('approve-task-confirm').click();
  await expect(page.locator('[data-task-status]').first()).toHaveAttribute('data-task-status', 'COMPLETED');

  await page.goto(`/automation/${planId}`);
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', 'WAITING_PROMOTION', { timeout: 20_000 });
  await page.getByTestId('promote').click();
  await expect(page.getByRole('dialog')).toContainText('main 브랜치는 변경되지 않습니다');
  await page.getByTestId('promote-confirm').click();
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', 'COMPLETED', { timeout: 20_000 });
  await expect(page.getByTestId('candidates')).toContainText('승격됨');

  expect(fs.readFileSync(path.join(s.repo, '.git', 'refs', 'heads', 'main'), 'utf8')).toBe(mainBefore);
  expect(fs.existsSync(path.join(s.repo, 'src', 'auto.txt'))).toBe(false);
  const show = JSON.parse(cli(s.home, 'automation', 'show', planId, '--json').stdout) as { promotions: { actor: string }[] };
  expect(show.promotions[0]?.actor).toBe('dashboard');
}); // prettier-ignore

test('AUTO-UI-02: pause, resume and cancel are explicit; untrusted text stays text', async ({ page }) => {
  const s = state();
  importTask(s.home, 'second', 'A02', { title: '<img src=x onerror="window.__xss=1">', directives: ['sleep 1500', 'write src/a02.txt x'] });
  await login(page);
  const planId = await createPlan(page, ['A02']);
  await page.getByTestId('plan-activate').click();
  await page.getByTestId('plan-activate-confirm').click();
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', /RUNNING|WAITING_CONSENT/, { timeout: 20_000 });
  await page.getByTestId('plan-pause').click();
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', 'PAUSED', { timeout: 20_000 });
  await page.getByTestId('plan-resume').click();
  await page.getByTestId('plan-resume-confirm').click();
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', 'WAITING_CONSENT', { timeout: 20_000 });
  await page.getByTestId('plan-cancel').click();
  await page.getByTestId('plan-cancel-confirm').click();
  await expect(planStatus(page)).toHaveAttribute('data-plan-status', 'CANCELLED');
  await expect(page.getByTestId('plan-controls').locator('button')).toHaveCount(0);
  await page.goto('/automation');
  await expect(page.getByTestId('plan-list')).toContainText(planId.slice(0, 13));
  await page.getByTestId('plan-project').selectOption('second');
  await expect(page.getByTestId('create-plan')).toContainText('<img src=x');
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  // The daemon token never reaches the browser.
  const html = await page.content();
  const token = fs.readFileSync(path.join(s.home, 'data', 'daemon.json'), 'utf8');
  expect(html).not.toContain((JSON.parse(token) as { token: string }).token);
}); // prettier-ignore

test('AUTO-UI-03: BFF refuses automation commands without CSRF/session', async ({ request }) => {
  const res = await request.post('/api/dashboard/automation/plans', {
    data: { projectId: 'second', taskIds: ['A01'], mode: 'GUIDED' },
  });
  expect([401, 403]).toContain(res.status());
  const res2 = await request.get('/api/dashboard/automation/plans');
  expect(res2.status()).toBe(401);
});
