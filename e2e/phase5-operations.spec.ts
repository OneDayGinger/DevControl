/**
 * Phase 5 operations page (P5-10, P5-E2E-36 UI): honest isolation labelling, doctor/integrity
 * findings, human-approved backup, safe text rendering and BFF protection. Fake Claude/GPT only.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, type Page, test } from '@playwright/test';
import { state } from './harness';

async function login(page: Page) {
  await page.goto('/login');
  await page.getByTestId('login-key').fill(state().key);
  await page.getByTestId('login-submit').click();
  await page.waitForURL((u) => u.pathname === '/');
}

test('OPS-UI-01: host execution is never shown as a sandbox; doctor/integrity surface a broken ref; nothing is auto-repaired', async ({ page }) => {
  const s = state();
  await login(page);
  await page.goto('/operations');
  await expect(page.getByTestId('isolation')).toHaveAttribute('data-profile', 'HOST_RESTRICTED');
  await expect(page.getByTestId('host-warning')).toContainText('보안 샌드박스가 아닙니다');
  await expect(page.getByTestId('ops-gpt')).toContainText(/호출/);
  await expect(page.getByTestId('control-differences')).toContainText('Claude Run에는 중지 신호를 보내지 않으며');

  // Simulate a damaged approved tip (moved behind DevControl's back), then restore it.
  const ref = 'refs/devcontrol/projects/second/approved-tip';
  let original: string;
  try {
    original = execFileSync('git', ['rev-parse', ref], { cwd: s.repo, encoding: 'utf8' }).trim();
  } catch {
    original = '';
  }
  const main = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: s.repo, encoding: 'utf8' }).trim();
  execFileSync('git', ['update-ref', ref, main], { cwd: s.repo });
  try {
    await page.getByTestId('run-doctor').click();
    await expect(page.getByTestId('doctor-status')).toBeVisible({ timeout: 30_000 });
    const code = original ? 'APPROVED_TIP_MISMATCH' : 'APPROVED_TIP_UNRECORDED';
    await expect(page.getByTestId('doctor-checks').locator(`tr[data-code="${code}"]`)).toHaveAttribute('data-status', original ? 'BLOCK' : 'WARN');
    await expect(page.getByTestId('doctor-status')).not.toHaveAttribute('data-status', 'PASS');
    expect(execFileSync('git', ['rev-parse', ref], { cwd: s.repo, encoding: 'utf8' }).trim()).toBe(main); // not repaired
  } finally {
    if (original) execFileSync('git', ['update-ref', ref, original], { cwd: s.repo });
    else execFileSync('git', ['update-ref', '-d', ref], { cwd: s.repo });
  }
}); // prettier-ignore

test('OPS-UI-02: a human-confirmed backup is created and verified; restore is not offered in the browser', async ({ page }) => {
  await login(page);
  await page.goto('/operations');
  await page.getByTestId('backup-preview').click();
  await expect(page.getByTestId('backup-preview-result')).toContainText('원본 파일');
  await page.getByTestId('backup-create').click();
  await expect(page.getByRole('dialog')).toContainText('유지보수 게이트');
  await page.getByTestId('backup-create-confirm').click();
  await expect(page.getByTestId('backup-result')).toContainText('VERIFIED', { timeout: 60_000 });
  await expect(page.getByTestId('backup-list').locator('tr[data-backup-status="VERIFIED"]').first()).toBeVisible();
  await expect(page.getByTestId('backups')).toContainText('복원은 보안상 웹에서 제공하지 않습니다');
  await expect(page.getByRole('button', { name: /복원|restore/i })).toHaveCount(0);
  const res = await page.request.post('/api/dashboard/ops/restore', { data: {} });
  expect([403, 404]).toContain(res.status()); // refused (CSRF first, and not allow-listed)
  expect((await page.request.get('/api/dashboard/ops/restore')).status()).toBe(404);
}); // prettier-ignore

test('OPS-UI-03: incident text is rendered as text (no XSS) and ops POSTs need session + CSRF', async ({ page, request }) => {
  const s = state();
  const db = new Database(path.join(s.home, 'data', 'devcontrol.db'));
  db.prepare('INSERT INTO operations_incidents (id, kind, severity, subject, detail_json, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(`inc_xss_${Date.now()}`, 'TEST_XSS', 'WARN', '<b>subject</b>', JSON.stringify({ note: '<img src=x onerror="window.__xss=1">' }), null, new Date().toISOString());
  db.close();
  await login(page);
  await page.goto('/operations');
  await expect(page.getByTestId('incidents').locator('tr[data-kind="TEST_XSS"]')).toContainText('<img src=x');
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();

  const anon = await request.post('/api/dashboard/ops/backups', { data: { confirm: true } });
  expect([401, 403]).toContain(anon.status());
  const noCsrf = await page.request.post('/api/dashboard/ops/backups', { data: { confirm: true } });
  expect(noCsrf.status()).toBe(403);
}); // prettier-ignore
