/**
 * Phase 5 acceptance (P5-E2E-22..26, 39, 40): consistent backup, verified restore into a new
 * home, budget-ledger rollback protection, interrupted restore, upgrade/migration safety and the
 * complete guided rehearsal. Fake Claude + Fake GPT; no network.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { approvedTipRefName } from '../../src/automation/candidates.js';
import {
  createBackup,
  exportEncrypted,
  importEncrypted,
  restoreBackup,
  verifyBackup,
} from '../../src/backup/backup.js';
import { loadConfig } from '../../src/config/schema.js';
import { Daemon } from '../../src/daemon/server.js';
import { loadProjectConfig } from '../../src/services/project-service.js';
import { MIGRATIONS } from '../../src/storage/database.js';
import { Store } from '../../src/storage/store.js';
import { loadSupervisorConfig, supervisorEnv } from '../../src/supervisor/config.js';
import { silentLogger } from '../../src/util/logger.js';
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
import { cli, gitIn, makeHome, tempDir, waitFor } from '../helpers.js';

let c: Ctx | undefined;
const extra: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of extra.splice(0).reverse()) await f();
  await c?.d.stop();
  c?.h.cleanup();
  c = undefined;
  expect((globalThis as { __blockedExternalRequests?: string[] }).__blockedExternalRequests).toEqual([]);
});
const ctx = () => c as Ctx;
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function newTarget() {
  const base = tempDir('devcontrol-restore-');
  extra.push(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  return path.join(base, 'restored-home');
}

async function ask(taskId: string) {
  const c0 = ctx();
  if (!c0.d.store.tasks.get('demo', taskId)) expect((await cli(c0.h, ['task', 'import', c0.h.writeTask(taskId)])).code).toBe(0);
  const pv = (await c0.api('POST', `/tasks/${taskId}/supervisor/preview`, { kind: 'ASK', text: 'why?' })).body;
  const res = await c0.api('POST', `/tasks/${taskId}/supervisor/questions`, { question: 'why?', confirmExternalTransfer: true, manifestHash: pv.manifestHash, idempotencyKey: key() });
  await c0.d.reviews.waitFor(res.body.request.id);
  return c0.d.store.reviews.requireRequest(res.body.request.id);
} // prettier-ignore

/** GUIDED plan stopped at WAITING_CONSENT (a run, events, a candidate ref exist). */
async function planInProgress() {
  await importMarked(ctx().h, 'T1');
  const planId = await createActive(ctx(), ['T1']);
  await waitPlan(ctx(), planId, ['WAITING_CONSENT']);
  return { planId, runId: currentRunId(ctx(), planId) };
}

describe('P5-06 backup and restore', () => {
  it('P5-E2E-22: the SQLite snapshot is consistent while another connection keeps writing (WAL)', async () => {
    c = await startAutomation();
    await planInProgress();
    const writer = new Database(c.h.config.dbPath);
    let writes = 0;
    const t = setInterval(() => {
      for (let i = 0; i < 50; i++)
        writer
          .prepare(
            'INSERT INTO operations_audit (action, actor, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('LOAD', 'test', null, '{"x":1}', new Date().toISOString());
      writes += 50;
    }, 5);
    try {
      const b = await createBackup({
        config: c.h.config,
        store: c.d.store,
        projects: [loadProjectConfig(c.h.config, 'demo')],
        ledgerPath: c.h.env.DEVCONTROL_GPT_LEDGER_PATH as string,
        actor: 'test',
        version: 'test',
      });
      const snap = new Database(path.join(b.path, 'db', 'devcontrol.db'), { readonly: true });
      expect(snap.pragma('integrity_check', { simple: true })).toBe('ok');
      const n = (
        snap.prepare("SELECT COUNT(*) AS n FROM operations_audit WHERE action = 'LOAD'").get() as {
          n: number;
        }
      ).n;
      snap.close();
      expect(n).toBeLessThanOrEqual(writes);
      expect((await verifyBackup(b.path)).ok).toBe(true);
    } finally {
      clearInterval(t);
      writer.close();
    }
    expect(writes).toBeGreaterThan(0);
  }, 60_000);

  it('P5-E2E-23/24: a verified backup restores into a new home (plans PAUSED, refs intact); a corrupted one is refused', async () => {
    c = await startAutomation();
    const { planId, runId } = await planInProgress();
    const mainBefore = gitIn(c.h.repo, 'rev-parse', 'refs/heads/main');
    const bk = await c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: key() });
    expect(bk.status, JSON.stringify(bk.body)).toBe(201);
    expect(bk.body.backup.status).toBe('VERIFIED');
    const id = bk.body.backup.id as string;
    const counts = {
      tasks: c.d.store.tasks.list({}).length,
      runs: c.d.store.runs.list({}).length,
      events: c.d.store.events.list(runId, { limit: 1e6 }).length,
    };
    const candRef = c.d.store.automation.candidateForRun(runId)?.refName as string;

    // Restore needs the daemon stopped.
    const target = newTarget();
    expect((await cli(c.h, ['backup', 'restore', id, '--target', target, '--confirm'])).code).not.toBe(0);
    await c.d.stop();
    const dbBefore = sha(c.h.config.dbPath);

    // 23: tampering is detected and blocks restore.
    const tampered = path.join(c.h.config.backupsDir, `${id}`);
    const copy = path.join(c.h.config.backupsDir, 'bk_tampered_copy');
    fs.cpSync(tampered, copy, { recursive: true });
    const anyTask = fs.readdirSync(path.join(copy, 'home', 'tasks', 'demo'))[0] as string;
    fs.appendFileSync(path.join(copy, 'home', 'tasks', 'demo', anyTask), '\nevil');
    const v = await verifyBackup(copy);
    expect(v.ok).toBe(false);
    expect(v.problems.join(' ')).toMatch(/hash mismatch/);
    const t2 = newTarget();
    expect(
      (await cli(c.h, ['backup', 'restore', 'bk_tampered_copy', '--target', t2, '--confirm'])).code,
    ).not.toBe(0);
    expect(fs.existsSync(t2)).toBe(false);

    // 24: restore into a new home
    const r = await cli(c.h, [
      'backup',
      'restore',
      id,
      '--target',
      target,
      '--restore-refs',
      '--confirm',
      '--json',
    ]);
    expect(r.code, r.stderr).toBe(0);
    const rep = JSON.parse(r.stdout);
    expect(rep.pausedPlans).toEqual([planId]);
    expect(rep.refs.find((x: { ref: string }) => x.ref === candRef)).toMatchObject({
      result: 'ALREADY_PRESENT',
    });
    expect(sha(c.h.config.dbPath)).toBe(dbBefore); // source untouched
    const restored = Store.open(path.join(target, 'data', 'devcontrol.db'));
    expect(restored.tasks.list({}).length).toBe(counts.tasks);
    expect(restored.runs.list({}).length).toBe(counts.runs);
    expect(restored.events.list(runId, { limit: 1e6 }).length).toBe(counts.events);
    expect(restored.automation.requirePlan(planId)).toMatchObject({
      status: 'PAUSED',
      waitReason: 'RESTORED',
    });
    restored.close();
    expect(fs.existsSync(path.join(target, 'data', 'ui-secret'))).toBe(false);

    // Starting a daemon on the restored home keeps everything paused; nothing runs.
    const env = { ...c.h.env, DEVCONTROL_HOME: target };
    const config = loadConfig(env, target);
    const fake = (c as Ctx).fake;
    const d2 = await Daemon.start({
      config,
      logger: silentLogger,
      port: 0,
      env,
      supervisor: loadSupervisorConfig(supervisorEnv(target, env)),
      fakeSupervisor: fake,
      automationEnabled: true,
      automationTickMs: 100,
    });
    extra.push(() => d2.stop());
    await new Promise((res) => setTimeout(res, 500));
    expect(d2.store.automation.requirePlan(planId).status).toBe('PAUSED');
    expect(d2.store.runs.listActive()).toHaveLength(0);
    expect(fake.calls).toBe(0);
    expect(gitIn(c.h.repo, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
  }, 120_000);

  it('P5-E2E-25: rolling the budget ledger back (or restoring an old backup) never resets GPT limits', async () => {
    c = await startAutomation({ live: true });
    const ledger = c.h.env.DEVCONTROL_GPT_LEDGER_PATH as string;
    await ask('X1');
    const bk = await c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: key() });
    expect(bk.body.backup.manifest.ledger.highWater.rows).toBe(1);
    await c.d.stop();
    const old = `${ledger}.old`;
    fs.copyFileSync(ledger, old);
    fs.copyFileSync(`${ledger}.anchor.json`, `${old}.anchor.json`);
    c = await startAutomation({ home: c.h, live: true });
    await ask('X2');
    expect(c.transport.calls).toHaveLength(1);
    await c.d.stop();

    // Restoring the old backup into a new home does not roll the ledger back: it is not in the backup.
    const target = newTarget();
    expect(
      (await cli(c.h, ['backup', 'restore', bk.body.backup.id, '--target', target, '--confirm'])).code,
    ).toBe(0);
    const marker = JSON.parse(fs.readFileSync(path.join(target, 'data', 'gpt-ledger.json'), 'utf8'));
    expect(marker.highWater.rows).toBe(1);

    // Copying the old ledger (and its anchor) back is detected by the home marker's high-water mark.
    fs.copyFileSync(old, ledger);
    fs.copyFileSync(`${old}.anchor.json`, `${ledger}.anchor.json`);
    for (const f of [`${ledger}-wal`, `${ledger}-shm`]) fs.rmSync(f, { force: true });
    c = await startAutomation({ home: c.h, live: true });
    const st = (await c.api('GET', '/supervisor/status')).body;
    expect(st).toMatchObject({ callable: false, blockReason: 'LEDGER_UNAVAILABLE' });
    expect(st.ledger.detail).toMatch(/rolled back/);
    const req = await ask('X3');
    expect(req).toMatchObject({ status: 'BLOCKED', blockReason: 'LEDGER_UNAVAILABLE' });
    expect(c.transport.calls).toHaveLength(0);
  }, 120_000);

  it('P5-E2E-26: an interrupted restore leaves the source untouched and no half-restored target', async () => {
    c = await startAutomation();
    await planInProgress();
    const bk = await c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: key() });
    await c.d.stop();
    const dbBefore = sha(c.h.config.dbPath);
    const target = newTarget();
    await expect(restoreBackup({ backupDir: bk.body.backup.path, target, restoreRefs: false, actor: 'test', failpoints: (n) => { if (n === 'restore.mid') throw new Error('power cut'); } })).rejects.toThrow(/power cut/);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(path.dirname(target)).some((x) => x.includes('.restoring-'))).toBe(true);
    expect(sha(c.h.config.dbPath)).toBe(dbBefore);
    // A second attempt refuses until the leftover is inspected.
    await expect(restoreBackup({ backupDir: bk.body.backup.path, target, restoreRefs: false, actor: 'test' })).rejects.toThrow(/interrupted/);
  }, 60_000); // prettier-ignore

  it('encrypted export round-trips and refuses a wrong passphrase; plain copies are never produced', async () => {
    c = await startAutomation();
    const bk = await c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: key() });
    const out = path.join(newTarget() + '-x', 'export.dcbk');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    extra.push(() => fs.rmSync(path.dirname(out), { recursive: true, force: true }));
    exportEncrypted(bk.body.backup.path, out, 'correct horse battery staple');
    const raw = fs.readFileSync(out);
    expect(raw.includes(Buffer.from('devcontrol-backup-v1'))).toBe(false);
    const dest = path.join(path.dirname(out), 'imported');
    expect(() => importEncrypted(out, dest, 'wrong passphrase!!')).toThrow(/wrong passphrase/);
    const imp = importEncrypted(out, dest, 'correct horse battery staple');
    expect((await verifyBackup(path.join(dest, imp.id))).ok).toBe(true);
  }, 60_000);
});

describe('P5-13 install and upgrade', () => {
  it('P5-E2E-39: a v4 database is upgraded with a pre-migration copy; a newer schema is refused untouched; a clean home passes doctor', async () => {
    const dir = tempDir('devcontrol-upgrade-');
    extra.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'devcontrol.db');
    const raw = new Database(dbPath);
    raw.pragma('journal_mode = WAL');
    for (let v = 0; v < 4; v++) raw.exec(MIGRATIONS[v] as string);
    raw.pragma('user_version = 4');
    raw.prepare('INSERT INTO projects (id, name, repo_path, config_path, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('old', 'Old', '/r', '/c', '{}', 'x', 'x');
    raw.close();
    const s = Store.open(dbPath);
    expect(s.db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(s.projects.list().map((p) => p.id)).toEqual(['old']);
    s.close();
    const bak = `${dbPath}.pre-v${MIGRATIONS.length}.bak`;
    expect(fs.existsSync(bak)).toBe(true);
    const b = new Database(bak, { readonly: true });
    expect(b.pragma('user_version', { simple: true })).toBe(4);
    b.close();

    const newer = path.join(dir, 'newer.db');
    const n = new Database(newer);
    n.pragma('user_version = 99');
    n.close();
    const before = crypto.createHash('sha256').update(fs.readFileSync(newer)).digest('hex');
    expect(() => Store.open(newer)).toThrow(/newer than this DevControl build/);
    expect(crypto.createHash('sha256').update(fs.readFileSync(newer)).digest('hex')).toBe(before);

    const h = makeHome();
    extra.push(() => h.cleanup());
    // doctor is read-only: an older schema is reported (DB_MIGRATION_PENDING), never migrated.
    fs.mkdirSync(path.dirname(h.config.dbPath), { recursive: true });
    const old3 = new Database(h.config.dbPath);
    for (let v = 0; v < 3; v++) old3.exec(MIGRATIONS[v] as string);
    old3.pragma('user_version = 3');
    old3.close();
    const pend = await cli(h, ['doctor', '--json', '--no-probe']);
    expect(pend.code, pend.stderr).toBe(0);
    expect(JSON.parse(pend.stdout).checks.find((x: { id: string }) => x.id === 'db')).toMatchObject({ status: 'WARN', code: 'DB_MIGRATION_PENDING' });
    const chk = new Database(h.config.dbPath, { readonly: true });
    expect(chk.pragma('user_version', { simple: true })).toBe(3);
    chk.close();
    for (const f of [h.config.dbPath, `${h.config.dbPath}-wal`, `${h.config.dbPath}-shm`]) fs.rmSync(f, { force: true });
    const r = await cli(h, ['doctor', '--json', '--no-probe']);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).status).not.toBe('BLOCK');
    const ver = await cli(h, ['version', '--json']);
    expect(JSON.parse(ver.stdout)).toMatchObject({ apiVersion: 5, schemaVersion: MIGRATIONS.length });
  }, 60_000); // prettier-ignore
});

describe('P5-14 rehearsal', () => {
  it('P5-E2E-40: two tasks, one rework, human approval and promotion, pause/stop-now, backup + restore; main unchanged', async () => {
    c = await startAutomation();
    const mainBefore = gitIn(c.h.repo, 'rev-parse', 'refs/heads/main');
    await importMarked(c.h, 'T1', { marker: 'changes-then-pass', directives: ['append src/a.ts line'] });
    await importMarked(c.h, 'T2', { marker: 'pass', dependencies: ['T1'], directives: ['sleep 1500', 'append src/b.ts b'] });
    const planId = await createActive(c, ['T1', 'T2']);
    await waitPlan(c, planId, ['WAITING_CONSENT']);
    const r1 = currentRunId(c, planId);
    await humanReview(c, r1);
    const r2 = await waitFor(() => (ctx().d.store.automation.requirePlan(planId).status === 'WAITING_CONSENT' && currentRunId(ctx(), planId) !== r1 ? currentRunId(ctx(), planId) : undefined));
    await humanReview(c, r2);
    await waitPlan(c, planId, ['WAITING_APPROVAL']);
    await c.api('POST', '/tasks/T1/approve', { confirm: true });
    await waitPlan(c, planId, ['WAITING_PROMOTION']);
    const cand = c.d.store.automation.candidateForRun(r2);
    expect((await c.api('POST', `/automation/plans/${planId}/promote`, { confirm: true, taskId: 'T1', candidateCommit: cand?.candidateCommit })).status).toBe(200);
    // T2 is running: stop-now, then resume (one more run allowed within limits)
    await waitPlan(c, planId, ['RUNNING']);
    expect((await c.api('POST', `/automation/plans/${planId}/stop-now`, {})).body.plan.status).toBe('PAUSED');
    await waitFor(() => (ctx().d.store.runs.listActive('demo').length === 0 ? true : undefined));
    await c.api('POST', `/automation/plans/${planId}/resume`, { confirm: true });
    await waitPlan(c, planId, ['WAITING_CONSENT'], 30_000);
    await humanReview(c, currentRunId(c, planId));
    await waitPlan(c, planId, ['WAITING_APPROVAL']);
    await c.api('POST', '/tasks/T2/approve', { confirm: true });
    await waitPlan(c, planId, ['WAITING_PROMOTION']);
    const cand2 = c.d.store.automation.candidateForRun(currentRunId(c, planId));
    await c.api('POST', `/automation/plans/${planId}/promote`, { confirm: true, taskId: 'T2', candidateCommit: cand2?.candidateCommit });
    await waitPlan(c, planId, ['COMPLETED']);
    expect(gitIn(c.h.repo, 'rev-parse', approvedTipRefName('demo'))).toBe(cand2?.candidateCommit);

    const bk = await c.api('POST', '/ops/backups', { confirm: true, idempotencyKey: key() });
    expect(bk.body.backup.status).toBe('VERIFIED');
    await c.d.stop();
    const target = newTarget();
    const r = await cli(c.h, ['backup', 'restore', bk.body.backup.id, '--target', target, '--confirm', '--json']);
    expect(r.code, r.stderr).toBe(0);
    const rs = Store.open(path.join(target, 'data', 'devcontrol.db'));
    expect(rs.automation.requirePlan(planId).status).toBe('COMPLETED');
    expect(rs.automation.promotions(planId)).toHaveLength(2);
    rs.close();
    expect(gitIn(c.h.repo, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
    expect(gitIn(c.h.repo, 'status', '--porcelain')).toBe('');
    const ho = JSON.parse((await cli(c.h, ['project', 'handoff', 'demo', '--json'])).stdout);
    expect(ho).toMatchObject({ approvedTip: cand2?.candidateCommit, branchHead: mainBefore });
  }, 180_000);
}); // prettier-ignore
