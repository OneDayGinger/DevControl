import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import type { IsolationStatus } from '../isolation/boundary.js';
import { ClaudeCliAdapter } from '../runner/claude-adapter.js';
import { MIGRATIONS, schemaVersion } from '../storage/database.js';
import type { Store } from '../storage/store.js';
import { auditProject, listWorktrees, sqliteIntegrity } from './integrity.js';
import { type Containment, probeContainment } from './process-guardian.js';
import { ResourceGuard } from './resource-guard.js';

/**
 * Operational doctor (P5-02). Reports state only — never calls Claude or GPT, never edits
 * specs, files, refs or the database. Each check: PASS / WARN / BLOCK, a code, and what a
 * human can do about it. "GPT off / no key" is the normal state, not an error.
 */
export type CheckStatus = 'PASS' | 'WARN' | 'BLOCK';
export type DoctorCheck = {
  id: string;
  status: CheckStatus;
  code: string;
  detail: string;
  remedy?: string;
  subject?: string;
};
export type DoctorReport = {
  status: CheckStatus;
  generatedAt: string;
  checks: DoctorCheck[];
  gpt: { callable: boolean; mode: string; blockReason: string | null };
  isolation: IsolationStatus | null;
  containment: Containment | null;
};

export type DoctorDeps = {
  config: AppConfig;
  env: NodeJS.ProcessEnv;
  /** Read-only store when the database exists. */
  store?: Store;
  storeError?: string;
  projects: () => ProjectConfig[];
  daemon: { running: boolean; pid?: number; port?: number; apiVersion?: number };
  supervisorStatus?: () => {
    mode: string;
    callable: boolean;
    blockReason: string | null;
    blockDetail: string | null;
    provider: string;
    keyConfigured: boolean;
    ledger: { state: string; detail?: string };
  };
  isolation?: IsolationStatus;
  /** Skip the live process-containment probe (it spawns two short-lived Node processes). */
  skipProbes?: boolean;
  diskProbe?: (dir: string) => number | undefined;
  projectFilter?: string;
};

function version(cmd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { windowsHide: true, timeout: 15_000 }, (err, stdout) => resolve(err ? undefined : String(stdout).trim()));
    } catch {
      resolve(undefined);
    }
  });
} // prettier-ignore

const worst = (checks: DoctorCheck[]): CheckStatus =>
  checks.some((c) => c.status === 'BLOCK')
    ? 'BLOCK'
    : checks.some((c) => c.status === 'WARN')
      ? 'WARN'
      : 'PASS';

export async function runDoctor(d: DoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);

  // ---- runtime ----
  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 22 ? { id: 'node', status: 'PASS', code: 'NODE_OK', detail: `Node.js ${process.versions.node}` } : { id: 'node', status: 'BLOCK', code: 'NODE_TOO_OLD', detail: `Node.js ${process.versions.node}`, remedy: 'install Node.js 22 or newer' });
  const gitV = await version('git', ['--version']);
  add(gitV ? { id: 'git', status: 'PASS', code: 'GIT_OK', detail: gitV } : { id: 'git', status: 'BLOCK', code: 'GIT_MISSING', detail: 'git is not on PATH', remedy: 'install Git' });
  try {
    const pre = await new ClaudeCliAdapter({ claudePath: d.config.claudePath, env: d.env, skipAuthCheck: d.config.skipAuthCheck }).preflight();
    add({ id: 'claude', status: 'PASS', code: pre.auth === 'skipped' ? 'CLAUDE_AUTH_NOT_CHECKED' : 'CLAUDE_OK', detail: `Claude Code ${pre.version}; authentication: ${pre.auth} (credentials are never read or shown)` });
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'CLAUDE_UNAVAILABLE';
    add({ id: 'claude', status: 'WARN', code, detail: (err as Error).message.slice(0, 300), remedy: code === 'CLAUDE_AUTH_FAILED' ? 'run `claude auth login` (or set ANTHROPIC_API_KEY)' : 'install Claude Code or set DEVCONTROL_CLAUDE_PATH; offline tests do not need it' });
  }
  add(d.daemon.running ? { id: 'daemon', status: 'PASS', code: 'DAEMON_RUNNING', detail: `pid ${d.daemon.pid} on 127.0.0.1:${d.daemon.port} (API v${d.daemon.apiVersion ?? '?'})` } : { id: 'daemon', status: 'WARN', code: 'DAEMON_NOT_RUNNING', detail: 'no daemon for this home', remedy: '`devcontrol daemon start`' });

  // ---- storage ----
  let usable = Boolean(d.store);
  if (d.store) {
    let v = 0;
    let integ: { ok: boolean; detail: string };
    try {
      v = schemaVersion(d.store.db);
      integ = sqliteIntegrity(d.store.db);
    } catch (err) {
      integ = { ok: false, detail: (err as Error).message };
    }
    if (!integ.ok || v !== MIGRATIONS.length) usable = false; // older schema: tables of later phases may not exist yet
    if (v > MIGRATIONS.length) add({ id: 'db', status: 'BLOCK', code: 'DB_NEWER_THAN_BUILD', detail: `schema v${v} > supported v${MIGRATIONS.length}`, remedy: 'use the newer DevControl build, or restore a backup made by this version' });
    else if (!integ.ok) add({ id: 'db', status: 'BLOCK', code: 'DB_CORRUPT', detail: `SQLite integrity: ${integ.detail}`, remedy: 'stop the daemon, keep the file as evidence and restore the last verified backup (nothing is repaired or deleted automatically)' });
    else add({ id: 'db', status: v < MIGRATIONS.length ? 'WARN' : 'PASS', code: v < MIGRATIONS.length ? 'DB_MIGRATION_PENDING' : 'DB_OK', detail: `schema v${v}/${MIGRATIONS.length}, integrity ok`, ...(v < MIGRATIONS.length ? { remedy: 'create a backup, then start the daemon (migrations are up-only)' } : {}) });
  } else {
    add(fs.existsSync(d.config.dbPath) ? { id: 'db', status: 'BLOCK', code: 'DB_UNREADABLE', detail: d.storeError ?? 'database cannot be opened', remedy: 'keep the file; restore the last verified backup' } : { id: 'db', status: 'PASS', code: 'DB_NOT_CREATED', detail: 'no database yet (created on first use)' });
  }
  const guard = new ResourceGuard(d.config, d.diskProbe);
  const pre = guard.preflight();
  add(pre.violations.length ? { id: 'resources', status: 'BLOCK', code: pre.violations[0]?.code ?? 'RESOURCE_LIMIT', detail: pre.violations.map((v) => v.detail).join('; '), remedy: 'free disk space / back up and archive; new runs are refused until then' } : { id: 'resources', status: 'PASS', code: 'RESOURCES_OK', detail: `${pre.metrics.freeDiskMb} MB free (min ${pre.metrics.minFreeDiskMb}), DB ${pre.metrics.dbMb} MB (max ${pre.metrics.maxDbMb})` });

  // ---- GPT (off is normal) ----
  let gpt: DoctorReport['gpt'] = { callable: false, mode: 'UNKNOWN', blockReason: null };
  if (d.supervisorStatus) {
    try {
      const s = d.supervisorStatus();
      gpt = { callable: s.callable, mode: s.mode, blockReason: s.blockReason };
      if (s.ledger.state === 'UNAVAILABLE') add({ id: 'gpt-ledger', status: s.provider === 'openai' ? 'BLOCK' : 'WARN', code: 'LEDGER_UNAVAILABLE', detail: s.ledger.detail ?? 'budget ledger unusable', remedy: 'do not delete or reset the ledger; restore its file from the location recorded in the marker or keep GPT off' });
      else add({ id: 'gpt-ledger', status: 'PASS', code: s.ledger.state === 'OK' ? 'LEDGER_OK' : 'LEDGER_NOT_CREATED', detail: `budget ledger ${s.ledger.state.toLowerCase()}` });
      add({ id: 'gpt', status: 'PASS', code: s.callable ? 'GPT_CALLABLE' : 'GPT_NOT_CALLABLE', detail: `mode ${s.mode}, provider ${s.provider}, key ${s.keyConfigured ? 'configured' : 'not configured'}; callable: ${s.callable ? 'yes' : `no (${s.blockReason})`} — GPT off is the normal state` });
    } catch (err) {
      add({ id: 'gpt', status: 'WARN', code: 'GPT_STATUS_UNKNOWN', detail: (err as Error).message });
    }
  }

  // ---- execution boundary / process containment ----
  const iso = d.isolation ?? null;
  if (iso) {
    if (iso.profile === 'HOST_RESTRICTED') add({ id: 'isolation', status: 'WARN', code: 'HOST_RESTRICTED_NOT_SANDBOX', detail: `${iso.reason ?? ''} DELEGATED plans cannot run.`, remedy: 'use GUIDED plans and review each run; for DELEGATED configure DEVCONTROL_ISOLATION=docker (Linux/WSL2, rootless) and pass its self-test' });
    else if (!iso.available || !iso.verified) add({ id: 'isolation', status: 'BLOCK', code: 'ISOLATION_UNAVAILABLE', detail: iso.reason ?? 'isolated profile not verified', remedy: 'fix the isolation setup; DevControl never falls back to host execution automatically' });
    else add({ id: 'isolation', status: 'PASS', code: 'ISOLATION_VERIFIED', detail: `${iso.adapter}: ${iso.guarantees.join('; ')}. Not guaranteed: ${iso.notGuaranteed.join('; ')}` });
  }
  let containment: Containment | null = null;
  if (!d.skipProbes) {
    containment = await probeContainment();
    add(containment.verified ? { id: 'process-containment', status: 'PASS', code: containment.mechanism, detail: containment.detail } : { id: 'process-containment', status: 'WARN', code: 'CONTAINMENT_UNVERIFIED', detail: containment.detail, remedy: 'stop works via taskkill/process groups, but descendants may survive a daemon crash; check `devcontrol recovery report` after crashes' });
  }

  // ---- projects: repo, candidates, approved tip, worktrees, verification ----
  if (d.store && usable) {
    let projects: ProjectConfig[] = [];
    try {
      projects = d.projects().filter((p) => !d.projectFilter || p.id === d.projectFilter);
    } catch (err) {
      add({ id: 'projects', status: 'BLOCK', code: 'PROJECT_CONFIG_INVALID', detail: (err as Error).message.slice(0, 400) });
    }
    for (const p of projects) {
      for (const f of await auditProject(d.store, p)) add({ id: `project:${p.id}`, status: f.severity, code: f.code, detail: f.detail, subject: f.subject, ...(f.severity === 'BLOCK' ? { remedy: 'do not promote; inspect with `devcontrol automation candidates` and restore refs from a verified backup' } : {}) });
      const wts = await listWorktrees(p.repoPath);
      const managed = wts.filter((w) => w.path.replace(/\\/g, '/').includes('/worktrees/'));
      add({ id: `project:${p.id}`, status: managed.some((w) => w.prunable) ? 'WARN' : 'PASS', code: 'WORKTREES', detail: `${managed.length} DevControl worktree(s)${managed.some((w) => w.prunable) ? `, ${managed.filter((w) => w.prunable).length} prunable` : ''}`, subject: p.id, ...(managed.some((w) => w.prunable) ? { remedy: '`devcontrol maintenance worktrees preview` (never deleted automatically)' } : {}) });
      add(p.verification.commands.length ? { id: `project:${p.id}`, status: 'PASS', code: 'VERIFICATION_COMMANDS', detail: `${p.verification.commands.length} approved verification command(s)`, subject: p.id } : { id: `project:${p.id}`, status: 'WARN', code: 'NO_VERIFICATION_COMMANDS', detail: 'no approved verification commands; checks can never PASS a test', subject: p.id, remedy: 'add verification.commands to project.yaml' });
    }
    const active = d.store.automation.listPlans({}).filter((pl) => pl.mode === 'DELEGATED' && !['COMPLETED', 'CANCELLED', 'FAILED', 'DRAFT'].includes(pl.status));
    if (active.length && !(iso?.profile === 'ISOLATED' && iso.verified)) add({ id: 'automation', status: 'BLOCK', code: 'DELEGATED_WITHOUT_ISOLATION', detail: `${active.length} DELEGATED plan(s) exist but no verified isolated profile; they will stop in NEEDS_HUMAN`, remedy: 'cancel them or verify isolation' });
    const open = d.store.operations.incidents({ unresolved: true });
    add(open.length ? { id: 'incidents', status: open.some((i) => i.severity === 'BLOCK') ? 'BLOCK' : 'WARN', code: 'UNRESOLVED_INCIDENTS', detail: `${open.length} unresolved incident(s): ${[...new Set(open.map((i) => i.kind))].join(', ')}`, remedy: '`devcontrol recovery report`, then `recovery resolve <id> --confirm`' } : { id: 'incidents', status: 'PASS', code: 'NO_INCIDENTS', detail: 'no unresolved incidents' });
    const last = d.store.operations.backups(20).find((b) => b.status === 'VERIFIED' || b.status === 'CREATED');
    const ageDays = last ? (Date.now() - Date.parse(last.createdAt)) / 86_400_000 : Infinity;
    add(ageDays <= 7 ? { id: 'backup', status: 'PASS', code: 'BACKUP_RECENT', detail: `last backup ${last?.id} (${last?.status}) ${ageDays.toFixed(1)} days ago` } : { id: 'backup', status: 'WARN', code: last ? 'BACKUP_OLD' : 'NO_BACKUP', detail: last ? `last backup ${ageDays.toFixed(0)} days ago` : 'no backup yet', remedy: '`devcontrol backup create --confirm`, then copy it to separate media' });
  }

  // ---- dashboard ----
  add(fs.existsSync(d.config.uiSecretPath) ? { id: 'dashboard', status: 'PASS', code: 'UI_KEY_PRESENT', detail: 'dashboard login key exists (not shown)' } : { id: 'dashboard', status: 'WARN', code: 'UI_KEY_MISSING', detail: 'no dashboard login key yet', remedy: '`devcontrol ui key`' });

  return { status: worst(checks), generatedAt: new Date().toISOString(), checks, gpt, isolation: iso, containment };
} // prettier-ignore
