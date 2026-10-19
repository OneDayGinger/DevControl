import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { approvedTipRefName } from '../automation/candidates.js';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import { matchesAny } from '../git/git.js';
import { type Failpoints, hit } from '../reliability/failpoints.js';
import { MIGRATIONS } from '../storage/database.js';
import { Store } from '../storage/store.js';
import { type HighWater, inspectLedger } from '../supervisor/budget-guard.js';
import { SENSITIVE_PATHS } from '../supervisor/evidence-collector.js';
import { ConflictError, NotFoundError, ValidationError } from '../util/errors.js';

/**
 * Consistent backup and verified restore (P5-06).
 *
 * A backup is a directory `<home>/backups/<id>/` with:
 *   manifest.json        hashes of every file, schema version, Git refs, ledger high-water
 *   home/projects, home/tasks   project and task sources (secret-looking files excluded)
 *   db/devcontrol.db     SQLite Online Backup API snapshot (never a raw copy of a WAL file)
 *   git/<project>.bundle candidate refs, the approved tip and the base branch
 *
 * Never included: OpenAI keys, `.env` files, Claude login data, the dashboard login key, the
 * daemon token, and the GPT budget ledger itself (only its id + high-water mark, so restoring an
 * old backup can never roll the permanent budget back).
 */
export const BACKUP_FORMAT = 'devcontrol-backup-v1';
const EXCLUDED_ALWAYS = [
  '.env',
  '**/.env',
  '**/.env.*',
  'data/ui-secret',
  'data/daemon.json',
  'data/daemon.lock',
  'data/gpt-ledger.json',
  '**/*.key',
  '**/*.pem',
];

export type BackupManifest = {
  format: typeof BACKUP_FORMAT;
  id: string;
  createdAt: string;
  schemaVersion: number;
  devcontrolVersion: string;
  source: { home: string; host: string; platform: string };
  files: { path: string; sha256: string; size: number }[];
  db: { path: string; sha256: string; integrity: string; schemaVersion: number };
  git: {
    projectId: string;
    repoPath: string;
    bundle?: string;
    sha256?: string;
    refs: Record<string, string>;
    error?: string;
  }[];
  ledger: { ledgerPath: string; exists: boolean; ledgerId?: string; highWater?: HighWater; error?: string };
  excluded: string[];
  permissions: string;
};

function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }),
    );
  });
}

export const sha256File = (file: string) =>
  crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');

export function newBackupId(now = new Date()): string {
  return `bk_${now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}_${crypto.randomBytes(3).toString('hex')}`;
}

/** Owner-only permissions (POSIX chmod; Windows ACL via icacls, best effort). */
async function restrict(dir: string): Promise<string> {
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700);
    return 'owner-only (0700)';
  }
  const user = process.env.USERNAME;
  if (!user) return 'default ACL (USERNAME unknown)';
  return new Promise((resolve) => {
    execFile(
      'icacls',
      [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`],
      { windowsHide: true },
      (err) => resolve(err ? 'default ACL (icacls failed)' : `owner-only ACL (${user})`),
    );
  });
}

function copyTree(src: string, dest: string, rel: string, out: BackupManifest['files'], excluded: string[]): void {
  if (!fs.existsSync(src)) return;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const r = `${rel}/${e.name}`;
    const s = path.join(src, e.name);
    if (e.isSymbolicLink()) {
      excluded.push(`${r} (symlink)`);
      continue;
    }
    if (matchesAny(r, EXCLUDED_ALWAYS) || matchesAny(e.name, SENSITIVE_PATHS) || matchesAny(r.replace(/^home\//, ''), SENSITIVE_PATHS)) {
      excluded.push(`${r} (secret-looking)`);
      continue;
    }
    if (e.isDirectory()) copyTree(s, path.join(dest, e.name), r, out, excluded);
    else if (e.isFile()) {
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(s, path.join(dest, e.name));
      out.push({ path: r, sha256: sha256File(s), size: fs.statSync(s).size });
    }
  }
} // prettier-ignore

/** Refs a backup bundles for one project (never more than DevControl's own refs + base branch). */
async function projectRefs(store: Store, p: ProjectConfig): Promise<Record<string, string>> {
  const refs: Record<string, string> = {};
  for (const plan of store.automation.listPlans({ projectId: p.id })) {
    for (const c of store.automation.candidates(plan.id)) {
      const r = await git(p.repoPath, ['rev-parse', '--verify', '-q', c.refName]);
      if (r.ok) refs[c.refName] = r.stdout.trim();
    }
  }
  const tip = await git(p.repoPath, ['rev-parse', '--verify', '-q', approvedTipRefName(p.id)]);
  if (tip.ok) refs[approvedTipRefName(p.id)] = tip.stdout.trim();
  for (const b of p.protectedBranches) {
    const r = await git(p.repoPath, ['rev-parse', '--verify', '-q', `refs/heads/${b}`]);
    if (r.ok) refs[`refs/heads/${b}`] = r.stdout.trim();
  }
  return refs;
}

export type BackupPreview = {
  home: string;
  target: string;
  projects: { projectId: string; refs: number }[];
  dbBytes: number;
  sourceFiles: number;
  excluded: string[];
  ledger: BackupManifest['ledger'];
  blockers: string[];
};

export async function previewBackup(o: { config: AppConfig; store: Store; projects: ProjectConfig[]; ledgerPath: string; activeWork: string[] }): Promise<BackupPreview> {
  let files = 0;
  const excluded: string[] = [];
  const count = (dir: string, rel: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isSymbolicLink() || matchesAny(r, EXCLUDED_ALWAYS) || matchesAny(e.name, SENSITIVE_PATHS)) excluded.push(r);
      else if (e.isDirectory()) count(path.join(dir, e.name), r);
      else files++;
    }
  };
  count(o.config.projectsDir, 'home/projects');
  count(o.config.tasksDir, 'home/tasks');
  const projects = [];
  for (const p of o.projects) projects.push({ projectId: p.id, refs: Object.keys(await projectRefs(o.store, p)).length });
  const li = inspectLedger(o.ledgerPath);
  return {
    home: o.config.home,
    target: o.config.backupsDir,
    projects,
    dbBytes: fs.existsSync(o.config.dbPath) ? fs.statSync(o.config.dbPath).size : 0,
    sourceFiles: files,
    excluded: [...excluded, 'OpenAI/Claude credentials, dashboard key, daemon token, budget ledger file (only its id/high-water)'],
    ledger: { ledgerPath: o.ledgerPath, exists: li.exists, ledgerId: li.ledgerId, highWater: li.highWater, error: li.error },
    blockers: o.activeWork.map((w) => `active work must finish first: ${w}`),
  };
} // prettier-ignore

/**
 * Creates a backup. The caller holds the maintenance gate (no new run/review/promotion) for the
 * duration, so DB snapshot and Git refs describe the same moment.
 */
export async function createBackup(o: { config: AppConfig; store: Store; projects: ProjectConfig[]; ledgerPath: string; actor: string; idempotencyKey?: string; version: string; failpoints?: Failpoints }): Promise<{ id: string; path: string; manifest: BackupManifest; manifestSha: string }> {
  if (o.idempotencyKey) {
    const prev = o.store.operations.backupByKey(o.idempotencyKey);
    if (prev) {
      if (prev.status === 'CREATED' || prev.status === 'VERIFIED') return { id: prev.id, path: prev.path, manifest: prev.manifest as BackupManifest, manifestSha: prev.manifestSha as string };
      throw new ConflictError(`backup ${prev.id} for this idempotency key is ${prev.status}`);
    }
  }
  const id = newBackupId();
  const dir = path.join(o.config.backupsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const permissions = await restrict(dir);
  o.store.operations.createBackupRecord({ id, path: dir, actor: o.actor, idempotencyKey: o.idempotencyKey });
  try {
    const files: BackupManifest['files'] = [];
    const excluded: string[] = [];
    copyTree(o.config.projectsDir, path.join(dir, 'home', 'projects'), 'home/projects', files, excluded);
    copyTree(o.config.tasksDir, path.join(dir, 'home', 'tasks'), 'home/tasks', files, excluded);

    // SQLite Online Backup API: a consistent snapshot even while the daemon writes (WAL).
    fs.mkdirSync(path.join(dir, 'db'), { recursive: true });
    const dbFile = path.join(dir, 'db', 'devcontrol.db');
    await o.store.db.backup(dbFile);
    await hit(o.failpoints, 'backup.mid', { id });
    const snap = new Database(dbFile, { readonly: true });
    const integrity = String(snap.pragma('integrity_check', { simple: true }));
    const schemaVersion = Number(snap.pragma('user_version', { simple: true }));
    snap.close();
    if (integrity !== 'ok') throw new Error(`database snapshot failed integrity_check: ${integrity}`);

    const gitInfo: BackupManifest['git'] = [];
    fs.mkdirSync(path.join(dir, 'git'), { recursive: true });
    for (const p of o.projects) {
      const refs = await projectRefs(o.store, p);
      const names = Object.keys(refs);
      if (!names.length) {
        gitInfo.push({ projectId: p.id, repoPath: p.repoPath, refs });
        continue;
      }
      const bundle = path.join(dir, 'git', `${p.id}.bundle`);
      const r = await git(p.repoPath, ['bundle', 'create', bundle, ...names]);
      gitInfo.push(r.ok ? { projectId: p.id, repoPath: p.repoPath, bundle: `git/${p.id}.bundle`, sha256: sha256File(bundle), refs } : { projectId: p.id, repoPath: p.repoPath, refs, error: r.stderr.trim().slice(0, 300) });
    }
    const li = inspectLedger(o.ledgerPath);
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      id,
      createdAt: new Date().toISOString(),
      schemaVersion,
      devcontrolVersion: o.version,
      source: { home: o.config.home, host: os.hostname(), platform: process.platform },
      files,
      db: { path: 'db/devcontrol.db', sha256: sha256File(dbFile), integrity, schemaVersion },
      git: gitInfo,
      ledger: { ledgerPath: o.ledgerPath, exists: li.exists, ledgerId: li.ledgerId, highWater: li.highWater, error: li.error },
      excluded: [...excluded, 'credentials, dashboard key, daemon token, budget ledger file'],
      permissions,
    };
    const text = JSON.stringify(manifest, null, 2);
    fs.writeFileSync(path.join(dir, 'manifest.json'), text);
    const manifestSha = sha256(text);
    fs.writeFileSync(path.join(dir, 'manifest.json.sha256'), `${manifestSha}  manifest.json\n`);
    o.store.operations.updateBackup(id, 'CREATED', { manifest, manifestSha });
    o.store.operations.audit('BACKUP_CREATE', o.actor, id, { files: files.length, refs: gitInfo.reduce((n, g) => n + Object.keys(g.refs).length, 0) });
    return { id, path: dir, manifest, manifestSha };
  } catch (err) {
    try {
      o.store.operations.updateBackup(id, 'FAILED', { detail: (err as Error).message.slice(0, 500) });
    } catch {
      /* keep the original error */
    }
    throw err;
  }
} // prettier-ignore

export type VerifyResult = {
  ok: boolean;
  id: string;
  problems: string[];
  checked: { files: number; db: string; bundles: number };
};

/** Checks hashes, the DB snapshot (integrity_check) and every Git bundle (in a scratch repo). */
export async function verifyBackup(dir: string): Promise<VerifyResult> {
  const problems: string[] = [];
  const id = path.basename(dir);
  const mPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(mPath)) return { ok: false, id, problems: ['manifest.json missing'], checked: { files: 0, db: 'not checked', bundles: 0 } };
  const text = fs.readFileSync(mPath, 'utf8');
  const shaFile = path.join(dir, 'manifest.json.sha256');
  if (!fs.existsSync(shaFile) || !fs.readFileSync(shaFile, 'utf8').startsWith(sha256(text))) problems.push('manifest hash mismatch');
  let m: BackupManifest;
  try {
    m = JSON.parse(text) as BackupManifest;
  } catch {
    return { ok: false, id, problems: [...problems, 'manifest.json is not valid JSON'], checked: { files: 0, db: 'not checked', bundles: 0 } };
  }
  if (m.format !== BACKUP_FORMAT) problems.push(`unknown format ${String(m.format)}`);
  if (m.schemaVersion > MIGRATIONS.length) problems.push(`backup schema v${m.schemaVersion} is newer than this build (v${MIGRATIONS.length})`);
  for (const f of m.files) {
    const p = path.join(dir, ...f.path.split('/'));
    if (!fs.existsSync(p)) problems.push(`missing ${f.path}`);
    else if (sha256File(p) !== f.sha256) problems.push(`hash mismatch ${f.path}`);
  }
  let dbState = 'missing';
  const dbFile = path.join(dir, ...m.db.path.split('/'));
  if (fs.existsSync(dbFile)) {
    if (sha256File(dbFile) !== m.db.sha256) problems.push('database snapshot hash mismatch');
    try {
      const db = new Database(dbFile, { readonly: true, fileMustExist: true });
      dbState = String(db.pragma('integrity_check', { simple: true }));
      db.close();
      if (dbState !== 'ok') problems.push(`database integrity_check: ${dbState}`);
    } catch (err) {
      dbState = 'unreadable';
      problems.push(`database unreadable: ${(err as Error).message}`);
    }
  } else problems.push('database snapshot missing');
  let bundles = 0;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'devcontrol-verify-'));
  try {
    await git(scratch, ['init', '-q']);
    for (const g of m.git) {
      if (g.error) problems.push(`git ${g.projectId}: bundle was not created (${g.error})`);
      if (!g.bundle) continue;
      const b = path.join(dir, ...g.bundle.split('/'));
      if (!fs.existsSync(b)) {
        problems.push(`missing ${g.bundle}`);
        continue;
      }
      if (sha256File(b) !== g.sha256) problems.push(`hash mismatch ${g.bundle}`);
      const v = await git(scratch, ['bundle', 'verify', b]);
      if (!v.ok) problems.push(`git bundle verify failed for ${g.projectId}: ${v.stderr.trim().slice(0, 200)}`);
      const heads = await git(scratch, ['bundle', 'list-heads', b]);
      const listed = new Map(heads.stdout.split(/\r?\n/).filter(Boolean).map((l) => [l.split(' ')[1], l.split(' ')[0]]));
      for (const [ref, sha] of Object.entries(g.refs)) if (listed.get(ref) !== sha) problems.push(`bundle ${g.projectId} lacks ${ref}@${sha.slice(0, 12)}`);
      bundles++;
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { ok: problems.length === 0, id: m.id ?? id, problems, checked: { files: m.files.length, db: dbState, bundles } };
} // prettier-ignore

export type RestoreReport = {
  target: string;
  restoredFiles: number;
  pausedPlans: string[];
  interruptedRuns: string[];
  refs: {
    projectId: string;
    ref: string;
    result: 'CREATED' | 'ALREADY_PRESENT' | 'CONFLICT_SKIPPED' | 'FAILED';
    detail?: string;
  }[];
  ledgerMarker: string;
};

/**
 * Restores into a NEW home directory (never over an existing one). Work happens in
 * `<target>.restoring-<id>` and is renamed only at the end, so an interrupted restore leaves the
 * source untouched and no half-restored target. Restored plans are PAUSED (RESTORED), active runs
 * INTERRUPTED; nothing runs or calls a model. Git refs are only created (never moved) and the
 * base branch is never written.
 */
export async function restoreBackup(o: { backupDir: string; target: string; restoreRefs: boolean; actor: string; failpoints?: Failpoints }): Promise<RestoreReport> {
  const v = await verifyBackup(o.backupDir);
  if (!v.ok) throw new ConflictError(`backup ${v.id} failed verification; restore refused:\n- ${v.problems.join('\n- ')}`);
  const target = path.resolve(o.target);
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw new ValidationError(`restore target ${target} exists and is not empty; choose a new directory`);
  const m = JSON.parse(fs.readFileSync(path.join(o.backupDir, 'manifest.json'), 'utf8')) as BackupManifest;
  const work = `${target}.restoring-${m.id}`;
  if (fs.existsSync(work)) throw new ConflictError(`${work} exists (a previous restore was interrupted); inspect and remove it manually`);
  fs.mkdirSync(work, { recursive: true });
  await restrict(work);
  let restoredFiles = 0;
  for (const f of m.files) {
    const rel = f.path.replace(/^home\//, '');
    const dest = path.join(work, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(o.backupDir, ...f.path.split('/')), dest);
    restoredFiles++;
  }
  await hit(o.failpoints, 'restore.mid', { id: m.id });
  const dbPath = path.join(work, 'data', 'devcontrol.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.copyFileSync(path.join(o.backupDir, ...m.db.path.split('/')), dbPath);

  const store = Store.open(dbPath); // migrates an older snapshot up (up-only)
  const pausedPlans: string[] = [];
  const interruptedRuns: string[] = [];
  try {
    store.transaction(() => {
      for (const r of store.runs.listActive()) {
        store.runs.transition(r.id, 'INTERRUPTED', { endedAt: new Date().toISOString(), errorCode: 'RESTORED', errorMessage: 'restored from backup while active; not restarted' }, [{ type: 'RUN_INTERRUPTED', payload: { reason: 'RESTORED', previousStatus: r.status } }]);
        const t = store.tasks.get(r.projectId, r.taskId);
        if (t?.status === 'IN_PROGRESS') store.tasks.setStatus(r.projectId, r.taskId, 'READY');
        interruptedRuns.push(r.id);
      }
      for (const p of store.automation.listPlans({})) {
        if (['DRAFT', 'PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED'].includes(p.status)) continue;
        store.automation.transition(p.id, 'PAUSED', { actor: o.actor, reason: 'RESTORED', detail: `restored from backup ${m.id}; check the state, then resume explicitly` });
        pausedPlans.push(p.id);
      }
    });
    // Delegations never survive a restore: consent is re-given by a human.
    for (const p of store.automation.listPlans({})) {
      if (p.delegationId) {
        const d = store.automation.getDelegation(p.delegationId);
        if (d && !d.revokedAt) store.automation.revokeDelegation(d.consentId, o.actor, `restored from backup ${m.id}`);
      }
    }

    const refs: RestoreReport['refs'] = [];
    if (o.restoreRefs) {
      for (const g of m.git) {
        if (!g.bundle || !fs.existsSync(g.repoPath)) continue;
        const bundle = path.join(o.backupDir, ...g.bundle.split('/'));
        for (const [ref, sha] of Object.entries(g.refs)) {
          if (!ref.startsWith('refs/devcontrol/')) continue; // branches (main) are never written
          const cur = await git(g.repoPath, ['rev-parse', '--verify', '-q', ref]);
          if (cur.ok) {
            refs.push({ projectId: g.projectId, ref, result: cur.stdout.trim() === sha ? 'ALREADY_PRESENT' : 'CONFLICT_SKIPPED', ...(cur.stdout.trim() !== sha ? { detail: `repo has ${cur.stdout.trim().slice(0, 12)}, backup has ${sha.slice(0, 12)}` } : {}) });
            continue;
          }
          const tmpRef = `refs/devcontrol-restore/${m.id}/${crypto.randomUUID()}`;
          const f = await git(g.repoPath, ['fetch', '--no-tags', '-q', bundle, `${ref}:${tmpRef}`]);
          const u = f.ok ? await git(g.repoPath, ['update-ref', ref, sha, '0000000000000000000000000000000000000000']) : f;
          await git(g.repoPath, ['update-ref', '-d', tmpRef]);
          refs.push({ projectId: g.projectId, ref, result: u.ok ? 'CREATED' : 'FAILED', ...(u.ok ? {} : { detail: u.stderr.trim().slice(0, 200) }) });
        }
      }
    }
    store.operations.audit('BACKUP_RESTORE', o.actor, m.id, { target, pausedPlans, interruptedRuns, refs: refs.length });
    store.operations.recordIncident({ kind: 'RESTORED_FROM_BACKUP', severity: 'WARN', subject: m.id, detail: { target, pausedPlans, note: 'review the state; every plan is paused and delegations were revoked' }, dedupeKey: `restored:${m.id}` });

    // Budget ledger: never restored. The new home's marker carries the backup's high-water mark,
    // so a ledger that is *behind* the backup (rolled back) is refused (LEDGER_UNAVAILABLE).
    let ledgerMarker = 'no ledger recorded in the backup';
    if (m.ledger.exists && m.ledger.ledgerId && m.ledger.highWater) {
      fs.writeFileSync(path.join(work, 'data', 'gpt-ledger.json'), JSON.stringify({ ledgerId: m.ledger.ledgerId, ledgerPath: m.ledger.ledgerPath, createdAt: m.createdAt, highWater: m.ledger.highWater }, null, 2), { mode: 0o600 });
      ledgerMarker = `marker written (ledger ${m.ledger.ledgerId}, high-water ${m.ledger.highWater.rows} rows)`;
    }
    store.close();
    fs.renameSync(work, target);
    return { target, restoredFiles, pausedPlans, interruptedRuns, refs, ledgerMarker };
  } finally {
    store.close();
  }
} // prettier-ignore

// ---------------------------------------------------------------------------
// Encrypted export (plain-text copies must never leave the machine)
// ---------------------------------------------------------------------------

const MAGIC = Buffer.from('DCBK1\n');
const MAX_EXPORT_BYTES = 1024 * 1024 * 1024;

function listFiles(dir: string, rel = ''): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? listFiles(path.join(dir, e.name), `${rel}${e.name}/`)
        : e.isFile()
          ? [`${rel}${e.name}`]
          : [],
    );
}

/** AES-256-GCM with a scrypt-derived key. The passphrase is never stored. */
export function exportEncrypted(backupDir: string, outFile: string, passphrase: string): { bytes: number } {
  if (passphrase.length < 12) throw new ValidationError('passphrase must be at least 12 characters');
  if (fs.existsSync(outFile)) throw new ValidationError(`${outFile} already exists`);
  const files = listFiles(backupDir);
  let total = 0;
  const parts: Buffer[] = [];
  const index = files.map((f) => {
    const buf = fs.readFileSync(path.join(backupDir, ...f.split('/')));
    total += buf.length;
    if (total > MAX_EXPORT_BYTES)
      throw new ValidationError('backup too large for a single encrypted export (1 GB)');
    parts.push(buf);
    return { path: f, size: buf.length };
  });
  const header = Buffer.from(JSON.stringify({ id: path.basename(backupDir), files: index }));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  const plain = zlib.gzipSync(Buffer.concat([len, header, ...parts]));
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plain), c.final()]);
  const out = Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), enc]);
  fs.writeFileSync(outFile, out, { mode: 0o600 });
  return { bytes: out.length };
}

export function importEncrypted(
  inFile: string,
  destDir: string,
  passphrase: string,
): { id: string; files: number } {
  const buf = fs.readFileSync(inFile);
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC))
    throw new ValidationError('not a DevControl encrypted backup');
  let o = MAGIC.length;
  const salt = buf.subarray(o, (o += 16));
  const iv = buf.subarray(o, (o += 12));
  const tag = buf.subarray(o, (o += 16));
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  let plain: Buffer;
  try {
    plain = zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(o)), d.final()]));
  } catch {
    throw new ValidationError('wrong passphrase or damaged file');
  }
  const hl = plain.readUInt32BE(0);
  const header = JSON.parse(plain.subarray(4, 4 + hl).toString('utf8')) as {
    id: string;
    files: { path: string; size: number }[];
  };
  const dest = path.join(destDir, header.id);
  if (fs.existsSync(dest)) throw new ValidationError(`${dest} already exists`);
  let off = 4 + hl;
  for (const f of header.files) {
    if (f.path.split('/').some((x) => x === '..' || x === '') || path.isAbsolute(f.path))
      throw new ValidationError(`unsafe path in archive: ${f.path}`);
    const p = path.join(dest, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, plain.subarray(off, off + f.size));
    off += f.size;
  }
  return { id: header.id, files: header.files.length };
}

export function findBackup(config: AppConfig, id: string): string {
  if (!/^bk_[0-9A-Za-z_]+$/.test(id)) throw new ValidationError(`invalid backup id ${id}`);
  const dir = path.join(config.backupsDir, id);
  if (!fs.existsSync(dir)) throw new NotFoundError(`backup ${id} not found in ${config.backupsDir}`);
  return dir;
}
