/**
 * Phase 2 acceptance scenarios UI-E2E-01 … UI-E2E-16 (real browser, real daemon, real
 * Next.js production server, Fake Claude). Tests run serially and share one daemon.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import {
  BASE_URL,
  cli,
  importTask,
  isAlive,
  killTree,
  readDaemonInfo,
  saveState,
  startDaemon,
  state,
} from './harness';

type RunJson = { id: string; status: string; pid?: number; taskId: string };

async function login(page: Page) {
  await page.goto('/login');
  await page.getByTestId('login-key').fill(state().key);
  await page.getByTestId('login-submit').click();
  await page.waitForURL((u) => u.pathname === '/');
}

const runsOf = (task: string): RunJson[] =>
  (JSON.parse(cli(state().home, 'run', 'list', '--task', task, '--json').stdout) as { runs: RunJson[] }).runs;
const runJson = (id: string): RunJson =>
  (JSON.parse(cli(state().home, 'run', 'show', id, '--json').stdout) as { run: RunJson }).run;

async function startFromTaskPage(page: Page, project: string, task: string): Promise<string> {
  await page.goto(`/tasks/${task}?project=${project}`);
  await page.getByTestId('start-run').click();
  await page.getByTestId('start-run-confirm').click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  return page.url().split('/').pop() as string;
}

const runStatus = (page: Page) => page.getByTestId('run-status').locator('[data-run-status]');

async function stopIfActive(id: string) {
  const r = runJson(id);
  if (['CREATED', 'STARTING', 'RUNNING', 'STOPPING'].includes(r.status)) cli(state().home, 'run', 'stop', id);
  await expect
    .poll(() => runJson(id).status, { timeout: 20_000 })
    .not.toMatch(/CREATED|STARTING|RUNNING|STOPPING/);
}

test('UI-E2E-02: empty data is shown as empty, not as an error', async ({ page }) => {
  await login(page);
  await page.goto('/?project=empty');
  await expect(page.getByText('아직 실행 기록이 없습니다')).toBeVisible();
  await expect(page.getByTestId('api-error')).toHaveCount(0);
  await page.goto('/projects/empty');
  await expect(page.getByTestId('empty')).toContainText('작업이 없습니다');
  await expect(page.getByTestId('api-error')).toHaveCount(0);
});

test('UI-E2E-01: with the daemon online, projects/tasks/runs are listed and reachable in ≤3 clicks', async ({
  page,
}) => {
  const { home } = state();
  importTask(home, 'demo', 'T01', { directives: ['say hello', 'write one.txt 1'] });
  importTask(home, 'demo', 'T01B', { dependencies: ['T01'] });
  cli(home, 'run', 'start', 'T01', '--no-autostart');
  await expect.poll(() => runsOf('T01')[0]?.status, { timeout: 20_000 }).toBe('SUCCEEDED');

  await login(page);
  await expect(page.getByTestId('daemon-status')).toHaveAttribute('data-online', 'true');
  await expect(page.getByRole('link', { name: 'Demo Project' })).toBeVisible();
  await expect(page.getByTestId('awaiting-review')).toHaveText('1');
  // click 1: project
  await page.getByRole('link', { name: 'Demo Project' }).click();
  await expect(page.getByTestId('task-table')).toContainText('T01B');
  await expect(page.locator('[data-task-id="T01B"] [data-task-status]')).toHaveAttribute(
    'data-task-status',
    'PENDING',
  );
  // click 2: task
  await page.getByRole('link', { name: 'T01', exact: true }).click();
  await expect(page.locator('h1')).toContainText('T01');
  // click 3: latest run (with its result)
  await page.getByTestId('latest-run').click();
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'SUCCEEDED');
  await expect(page.getByText('Claude 실행 성공').first()).toBeVisible();
  await expect(page.getByTestId('files')).toContainText('one.txt');
});

test('UI-E2E-03: one confirmed start creates exactly one run and opens it', async ({ page }) => {
  importTask(state().home, 'demo', 'T03', { directives: ['say started'] });
  await login(page);
  const id = await startFromTaskPage(page, 'demo', 'T03');
  expect(runsOf('T03').map((r) => r.id)).toEqual([id]);
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'SUCCEEDED');
});

test('UI-E2E-04: tool start/finish events appear live while the run is RUNNING', async ({ page }) => {
  importTask(state().home, 'demo', 'T04', {
    directives: ['sleep 1500', 'write live.txt x', 'sleep 2500', 'say after'],
  });
  await login(page);
  const id = await startFromTaskPage(page, 'demo', 'T04');
  await expect(page.locator('[data-type="TOOL_STARTED"]').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-type="TOOL_FINISHED"]').first()).toBeVisible();
  expect(runJson(id).status).toBe('RUNNING'); // seen before the run ended
  await expect(page.getByTestId('current-activity')).toContainText('Write');
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'SUCCEEDED', { timeout: 20_000 });
});

test('UI-E2E-05: after a disconnect, missed events arrive once via the cursor', async ({ page, context }) => {
  importTask(state().home, 'demo', 'T05', {
    directives: ['say first', 'sleep 2000', 'say during-1', 'say during-2', 'sleep 3000', 'say last'],
  });
  await login(page);
  const id = await startFromTaskPage(page, 'demo', 'T05');
  await expect(page.getByText('first', { exact: true })).toBeVisible();
  await context.setOffline(true);
  await page.waitForTimeout(3000); // "during-*" are emitted while offline
  await context.setOffline(false);
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'SUCCEEDED', { timeout: 30_000 });
  await expect(page.getByText('last', { exact: true })).toBeVisible();
  const seqs = await page
    .locator('[data-testid="timeline"] [data-seq]')
    .evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-seq'))));
  expect(new Set(seqs).size).toBe(seqs.length); // no duplicates
  expect(seqs).toEqual(seqs.map((_, i) => i + 1)); // nothing missing
  const total = JSON.parse(
    cli(state().home, 'run', 'logs', id, '--json').stdout.split('\n').filter(Boolean).at(-1) as string,
  ).sequence as number;
  expect(seqs.at(-1)).toBe(total);
  await expect(page.getByText('during-1', { exact: true })).toHaveCount(1);
});

test('UI-E2E-06: Stop ends only that run, without any model, and shows CANCELLED', async ({ page }) => {
  const { home } = state();
  const pidFile = path.join(home, 't06-child.pid');
  importTask(home, 'demo', 'T06', { directives: [`spawn-child ${pidFile}`, 'hang'] });
  await login(page);
  const id = await startFromTaskPage(page, 'demo', 'T06');
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'RUNNING');
  await expect.poll(() => fs.existsSync(pidFile)).toBe(true);
  const child = Number(fs.readFileSync(pidFile, 'utf8'));
  const claudePid = runJson(id).pid as number;
  await page.getByTestId('stop-run').click();
  await expect(page.getByTestId('stop-run')).toBeDisabled();
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'CANCELLED', { timeout: 20_000 });
  await expect.poll(() => isAlive(claudePid)).toBe(false);
  await expect.poll(() => isAlive(child)).toBe(false);
  expect(isAlive(readDaemonInfo(home)?.pid as number)).toBe(true);
  await expect(page.locator('[data-type="RUN_CANCELLED"]')).toBeVisible();
});

test('UI-E2E-07: TIMED_OUT, FAILED and INTERRUPTED are shown distinctly', async ({ page }) => {
  const s = state();
  importTask(s.home, 'demo', 'T07T', { directives: ['hang'], timeoutSeconds: 1 });
  importTask(s.home, 'demo', 'T07F', { directives: ['result-error compile failed'] });
  importTask(s.home, 'demo', 'T07I', { directives: ['hang'] });
  await login(page);

  const timedOut = await startFromTaskPage(page, 'demo', 'T07T');
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'TIMED_OUT', { timeout: 20_000 });
  await expect(runStatus(page)).toHaveText('시간 초과');

  const failed = await startFromTaskPage(page, 'demo', 'T07F');
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'FAILED', { timeout: 20_000 });
  await expect(page.getByTestId('run-error')).toContainText('compile failed');

  const interrupted = await startFromTaskPage(page, 'demo', 'T07I');
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'RUNNING');
  // Graceful daemon shutdown marks active runs INTERRUPTED.
  cli(s.home, 'daemon', 'stop');
  saveState({ ...s, daemonPid: await startDaemon(s.home) });
  await page.goto(`/runs/${interrupted}`);
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'INTERRUPTED', { timeout: 20_000 });
  await expect(runStatus(page)).toHaveText('중단됨');
  expect([runJson(timedOut).status, runJson(failed).status]).toEqual(['TIMED_OUT', 'FAILED']);
});

test('UI-E2E-08: only AWAITING_REVIEW can be approved; approval never moves main', async ({ page }) => {
  const s = state();
  const mainBefore = fs.readFileSync(path.join(s.repo, '.git', 'refs', 'heads', 'main'), 'utf8');
  importTask(s.home, 'demo', 'T08', { directives: ['write feature.txt done'] });
  await login(page);
  await page.goto('/tasks/T08?project=demo');
  await expect(page.getByTestId('approve-task')).toBeDisabled(); // READY
  const id = await startFromTaskPage(page, 'demo', 'T08');
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'SUCCEEDED');
  await page.getByTestId('review-link').click();
  await expect(page.getByText('코드를 병합하지 않습니다')).toBeVisible();
  await page.getByTestId('approve-task').click();
  await expect(page.getByRole('dialog')).toContainText('Git merge는 일어나지 않습니다');
  await page.getByTestId('approve-task-confirm').click();
  await expect(page.locator('[data-task-status]').first()).toHaveAttribute('data-task-status', 'COMPLETED');
  await expect(page.getByTestId('approve-task')).toBeDisabled();
  expect(fs.readFileSync(path.join(s.repo, '.git', 'refs', 'heads', 'main'), 'utf8')).toBe(mainBefore);
  expect(fs.existsSync(path.join(s.repo, 'feature.txt'))).toBe(false);
  expect(cli(s.home, 'task', 'history', 'T08').stdout).toMatch(/APPROVE\s+dashboard\s+/);
  expect(runJson(id).status).toBe('SUCCEEDED');
});

test('UI-E2E-09: diff review classifies new/modified/deleted/untracked/binary files', async ({ page }) => {
  importTask(state().home, 'second', 'T09', {
    directives: [
      'write docs/new.md hello',
      'append src/app.txt line 3',
      'delete obsolete.txt',
      'binary img.bin',
      'commit c',
      'write untracked.txt u',
    ],
  });
  await login(page);
  await startFromTaskPage(page, 'second', 'T09');
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'SUCCEEDED');
  await page.getByTestId('review-link').click();
  const files = page.getByTestId('files').last();
  await expect(files.locator('li')).toHaveCount(5);
  await expect(files.locator('[data-change="ADDED"]')).toHaveCount(3);
  await expect(files.locator('[data-change="MODIFIED"]')).toHaveCount(1);
  await expect(files.locator('[data-change="DELETED"]')).toHaveCount(1);
  await expect(files.locator('[data-binary="true"]')).toContainText('바이너리');
  await files.getByRole('button', { name: 'src/app.txt' }).click();
  await expect(page.getByTestId('diff')).toContainText('+line 3');
  await expect(page.getByTestId('criteria').locator('[data-verdict="UNKNOWN"]')).toHaveCount(2);
});

test('UI-E2E-10: two tabs see the same state; only one concurrent start succeeds', async ({ context }) => {
  importTask(state().home, 'demo', 'T10', { directives: ['hang'] });
  const a = await context.newPage();
  await login(a);
  const b = await context.newPage();
  for (const p of [a, b]) {
    await p.goto('/tasks/T10?project=demo');
    await p.getByTestId('start-run').click();
  }
  await Promise.all([a.getByTestId('start-run-confirm').click(), b.getByTestId('start-run-confirm').click()]);
  await expect.poll(() => runsOf('T10').length).toBe(1);
  const id = runsOf('T10')[0]?.id as string;
  await expect.poll(() => [a.url(), b.url()].filter((u) => u.includes(id)).length).toBe(1);
  const winner = a.url().includes(id) ? a : b;
  const loser = winner === a ? b : a;
  await expect(loser.getByRole('dialog')).toContainText(/IN_PROGRESS|active run/);
  await loser.goto(`/runs/${id}`);
  await expect(runStatus(winner)).toHaveAttribute('data-run-status', 'RUNNING');
  await expect(runStatus(loser)).toHaveAttribute('data-run-status', 'RUNNING');
  // Stop from the CLI; both tabs follow.
  cli(state().home, 'run', 'stop', id);
  await expect(runStatus(winner)).toHaveAttribute('data-run-status', 'CANCELLED', { timeout: 20_000 });
  await expect(runStatus(loser)).toHaveAttribute('data-run-status', 'CANCELLED', { timeout: 20_000 });
});

test('UI-E2E-11: daemon crash shows offline, then views and stream recover', async ({ page }) => {
  const s = state();
  importTask(s.home, 'second', 'T11', { directives: ['say before-crash', 'hang'] });
  await login(page);
  const id = await startFromTaskPage(page, 'second', 'T11');
  await expect(page.getByText('before-crash', { exact: true })).toBeVisible();
  killTree(readDaemonInfo(s.home)?.pid as number); // hard crash (Claude dies with it on Windows)
  await expect(page.getByTestId('daemon-status')).toHaveAttribute('data-online', 'false', {
    timeout: 15_000,
  });
  await expect(page.getByTestId('connection')).toContainText(/연결 끊김|재연결/);
  saveState({ ...s, daemonPid: await startDaemon(s.home) });
  await expect(page.getByTestId('daemon-status')).toHaveAttribute('data-online', 'true', { timeout: 15_000 });
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'INTERRUPTED', { timeout: 20_000 });
  await expect(page.locator('[data-type="RUN_INTERRUPTED"]')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('before-crash', { exact: true })).toHaveCount(1);
  expect(runJson(id).status).toBe('INTERRUPTED');
});

test('UI-E2E-12: unauthenticated, CSRF-less and cross-origin requests are refused', async ({
  page,
  request,
  browser,
}) => {
  // No session
  const anon = await browser.newContext();
  const anonPage = await anon.newPage();
  await anonPage.goto('/');
  await expect(anonPage).toHaveURL(/\/login$/);
  expect((await anon.request.get('/api/dashboard/summary')).status()).toBe(401);
  expect((await anon.request.get('/api/dashboard/runs/x/stream')).status()).toBe(401);
  await anon.close();
  // Wrong key
  const bad = await request.post('/api/dashboard/session', {
    data: { key: 'nope' },
    headers: { origin: BASE_URL },
  });
  expect(bad.status()).toBe(401);

  await login(page);
  importTask(state().home, 'demo', 'T12', {});
  const csrf = await page.evaluate(async () => {
    const s = (await (await fetch('/api/dashboard/session')).json()) as { csrfToken: string };
    return s.csrfToken;
  });
  const post = (headers: Record<string, string>) =>
    page.evaluate(
      async ({ headers }) =>
        (
          await fetch('/api/dashboard/runs', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: '{"task":"T12"}',
          })
        ).status,
      { headers },
    );
  expect(await post({})).toBe(403); // no CSRF token
  expect(await post({ 'x-csrf-token': 'forged-token-forged-token' })).toBe(403);
  // Cross-origin: forged Origin header from a non-browser client with the real cookie.
  const cookies = await page.context().cookies();
  const res = await request.post('/api/dashboard/runs', {
    data: { task: 'T12' },
    headers: {
      origin: 'http://evil.example',
      'x-csrf-token': csrf,
      cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
    },
  });
  expect(res.status()).toBe(403);
  // Arbitrary daemon paths are not proxied.
  expect((await page.request.get('/api/dashboard/shutdown')).status()).toBe(404);
  expect(
    (
      await page.request.post('/api/dashboard/shutdown', {
        headers: { origin: BASE_URL, 'x-csrf-token': csrf },
      })
    ).status(),
  ).toBe(404);
  expect(runsOf('T12')).toHaveLength(0);
  // A valid request goes through.
  expect(await post({ 'x-csrf-token': csrf })).toBe(201);
  await expect.poll(() => runsOf('T12')[0]?.status, { timeout: 20_000 }).toBe('SUCCEEDED');
});

test('UI-E2E-13: the daemon token and login key never reach the browser', async ({ page }) => {
  const s = state();
  const token = readDaemonInfo(s.home)?.token as string;
  const seen: string[] = [];
  page.on('request', (r) => seen.push(JSON.stringify(r.headers()) + r.url()));
  page.on('response', async (r) => {
    try {
      seen.push(JSON.stringify(r.headers()) + (await r.text()));
    } catch {
      /* streams / redirects */
    }
  });
  await login(page);
  const run = runsOf('T01')[0] as RunJson;
  for (const url of [
    '/',
    '/projects/demo',
    '/tasks/T01?project=demo',
    `/runs/${run.id}`,
    `/runs/${run.id}/review`,
  ]) {
    await page.goto(url);
    await page.waitForLoadState('networkidle');
  }
  const blob = seen.join('\n');
  expect(blob).not.toContain(token);
  expect(blob).not.toContain(s.key);
  const storage = await page.evaluate(
    () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.cookie,
  );
  expect(storage).not.toContain(token);
  expect(storage).not.toContain('dc_session'); // HttpOnly
  // The session cookie is HttpOnly + SameSite=Strict.
  const cookie = (await page.context().cookies()).find((c) => c.name === 'dc_session');
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict' });
  // Thinking text is never forwarded.
  expect(blob).not.toMatch(/"thinking":"[^"]+/);
});

test('UI-E2E-14: script and HTML in logs, titles and notes render as text', async ({ page }) => {
  const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
  importTask(state().home, 'demo', 'T14', {
    title: `Title ${payload}`,
    directives: [`say ${payload}`, `stderr ${payload}`],
  });
  await login(page);
  const id = await startFromTaskPage(page, 'demo', 'T14');
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'SUCCEEDED');
  await expect(page.getByText(payload).first()).toBeVisible();
  await page.goto('/tasks/T14?project=demo');
  await expect(page.locator('h1')).toContainText('<script>');
  await page.getByTestId('note-text').fill(payload);
  await page.getByTestId('note-save').click();
  await expect(page.getByTestId('actions')).toContainText('<img src=x');
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  expect(await page.locator('img[src="x"]').count()).toBe(0);
  expect(runJson(id).status).toBe('SUCCEEDED');
});

test('UI-E2E-15: 10,000 events stay bounded in the DOM and Stop still works', async ({ page }) => {
  importTask(state().home, 'second', 'T15', { directives: ['flood 10000', 'hang'] });
  await login(page);
  const id = await startFromTaskPage(page, 'second', 'T15');
  await expect(page.getByTestId('last-seq')).toHaveText(/^1\d{4}$/, { timeout: 60_000 }); // ≥ 10,000
  const rows = await page.locator('[data-testid="timeline"] li').count();
  expect(rows).toBeLessThanOrEqual(300);
  await expect(page.getByTestId('not-shown')).toBeVisible();
  await page.getByTestId('stop-run').click();
  await expect(runStatus(page)).toHaveAttribute('data-run-status', 'CANCELLED', { timeout: 30_000 });
  const heap = await page.evaluate(
    () => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0,
  );
  expect(heap).toBeLessThan(300 * 1024 * 1024);
  await stopIfActive(id);
});

test('UI-E2E-16: CLI keeps working alongside the dashboard', async () => {
  const { home } = state();
  const list = cli(home, 'run', 'list', '--json');
  expect(list.code).toBe(0);
  const runs = (JSON.parse(list.stdout) as { runs: RunJson[] }).runs;
  expect(runs.length).toBeGreaterThan(5);
  const show = cli(home, 'run', 'show', runs[0]?.id as string);
  expect(show.code).toBe(0);
  expect(cli(home, 'task', 'show', 'T08').stdout).toMatch(/Status:\s+COMPLETED/);
  expect(cli(home, 'task', 'approve', 'T08').code).toBe(4); // already completed: same rule as the UI
  expect(cli(home, 'daemon', 'status').stdout).toMatch(/Daemon running/);
});
