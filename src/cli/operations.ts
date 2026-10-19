import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { approvedTipRefName } from '../automation/candidates.js';
import {
  createBackup,
  exportEncrypted,
  findBackup,
  importEncrypted,
  previewBackup,
  restoreBackup,
  verifyBackup,
} from '../backup/backup.js';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import { findDaemon } from '../daemon/client.js';
import { acquireDaemonLock } from '../daemon/info.js';
import { API_VERSION } from '../daemon/server.js';
import { createBoundary } from '../isolation/boundary.js';
import { type DoctorReport, runDoctor } from '../reliability/doctor.js';
import { worktreeCandidates } from '../reliability/operations.js';
import { loadProjectConfig } from '../services/project-service.js';
import { MIGRATIONS } from '../storage/database.js';
import { Store } from '../storage/store.js';
import { loadSupervisorConfig, supervisorEnv } from '../supervisor/config.js';
import { ReviewService } from '../supervisor/review-service.js';
import { ConflictError, DevControlError, ExitCode, NotFoundError, ValidationError } from '../util/errors.js';
import { silentLogger } from '../util/logger.js';
import { DEVCONTROL_VERSION } from '../util/version.js';
import { table } from './format.js';
import type { Context } from './program.js';

/** Project configs straight from disk (no database writes). */
export function projectConfigs(config: AppConfig): ProjectConfig[] {
  if (!fs.existsSync(config.projectsDir)) return [];
  return fs
    .readdirSync(config.projectsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(config.projectsDir, e.name, 'project.yaml')))
    .map((e) => loadProjectConfig(config, e.name));
}

/** A read-only store when the database exists and matches this build (doctor never migrates). */
function readOnlyStore(config: AppConfig): { store?: Store; error?: string } {
  if (!fs.existsSync(config.dbPath)) return {};
  try {
    return { store: Store.open(config.dbPath, { readonly: true }) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }),
    );
  });
}

const ICON: Record<string, string> = { PASS: 'PASS ', WARN: 'WARN ', BLOCK: 'BLOCK' };

function printDoctor(ctx: Context, r: DoctorReport) {
  for (const c of r.checks) {
    ctx.out(`${ICON[c.status]} ${c.id.padEnd(24)} ${c.code.padEnd(28)} ${c.detail}`);
    if (c.remedy && c.status !== 'PASS') ctx.out(`      → ${c.remedy}`);
  }
  ctx.out(`\nOverall: ${r.status}   GPT callable: ${r.gpt.callable ? 'yes' : 'no'} (${r.gpt.mode}${r.gpt.blockReason ? `, ${r.gpt.blockReason}` : ''})`);
} // prettier-ignore

/** Holds the daemon lock for offline maintenance (no daemon can start meanwhile). */
async function withOfflineLock<T>(config: AppConfig, what: string, fn: () => Promise<T>): Promise<T> {
  if (await findDaemon(config))
    throw new ConflictError(`${what} requires the daemon to be stopped (\`devcontrol daemon stop\`)`);
  const lock = acquireDaemonLock(config);
  if ('heldBy' in lock)
    throw new ConflictError(`${what}: the daemon lock is held by pid ${lock.heldBy}; stop it first`);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

export function registerOperations(program: Command, ctx: Context): void {
  // ---------------------------------------------------------------- version
  program
    .command('version')
    .description('DevControl, API and database schema versions')
    .option('--json', 'JSON output')
    .action(async (opts: { json?: boolean }) => {
      const d = await findDaemon(ctx.config);
      const daemon = d ? await d.health().catch(() => undefined) : undefined;
      const v = { devcontrol: DEVCONTROL_VERSION, apiVersion: API_VERSION, schemaVersion: MIGRATIONS.length, node: process.versions.node, platform: `${process.platform}-${process.arch}`, daemon: daemon ?? null };
      if (opts.json) return ctx.json(v);
      ctx.out(`DevControl ${v.devcontrol} (API v${v.apiVersion}, schema v${v.schemaVersion}) on Node.js ${v.node} ${v.platform}`);
      ctx.out(daemon ? `Daemon: ${JSON.stringify(daemon)}` : 'Daemon: not running');
    }); // prettier-ignore

  // ---------------------------------------------------------------- doctor
  program
    .command('doctor')
    .description('Operational checks (state only: never calls Claude or GPT, never changes anything)')
    .option('-p, --project <id>', 'only this project')
    .option('--no-probe', 'skip the live process-containment probe')
    .option('--json', 'JSON output')
    .action(async (opts: { project?: string; probe: boolean; json?: boolean }) => {
      const live = await findDaemon(ctx.config);
      let report: DoctorReport;
      if (live) {
        report = await live.request<DoctorReport>('GET', `/ops/doctor${opts.project ? `?project=${encodeURIComponent(opts.project)}&fresh=1` : '?fresh=1'}`);
      } else {
        const { store, error } = readOnlyStore(ctx.config);
        const statusStore = store ?? Store.open(':memory:');
        try {
          const reviews = new ReviewService({ store: statusStore, config: ctx.config, supervisor: loadSupervisorConfig(supervisorEnv(ctx.config.home, ctx.io.env)), loadProject: (id) => loadProjectConfig(ctx.config, id), logger: silentLogger });
          report = await runDoctor({
            config: ctx.config,
            env: ctx.io.env,
            store,
            storeError: error,
            projects: () => projectConfigs(ctx.config),
            daemon: { running: false },
            supervisorStatus: () => reviews.status(),
            isolation: await createBoundary(ctx.config.isolation, ctx.io.env).status(),
            skipProbes: !opts.probe,
            projectFilter: opts.project,
          });
        } finally {
          statusStore.close();
        }
      }
      if (opts.json) ctx.json(report);
      else printDoctor(ctx, report);
      if (report.status === 'BLOCK') ctx.exitCode = ExitCode.CONFLICT;
    }); // prettier-ignore

  // ---------------------------------------------------------------- maintenance
  const maint = program
    .command('maintenance')
    .description('Manual maintenance (preview first; nothing is removed automatically)');
  const wt = maint.command('worktrees').description('Run worktrees');
  wt.command('preview')
    .description('List DevControl worktrees and whether each could be removed (no changes)')
    .requiredOption('-p, --project <id>', 'project id')
    .option('--json', 'JSON output')
    .action(async (opts: { project: string; json?: boolean }) => {
      const project = loadProjectConfig(ctx.config, opts.project);
      const list = await worktreeCandidates(ctx.store, ctx.config, project);
      if (opts.json) return ctx.json({ projectId: project.id, worktrees: list });
      if (!list.length) return ctx.out('No DevControl worktrees.');
      ctx.out(table(['RUN', 'REMOVABLE', 'WHY KEPT', 'PATH'], list.map((w) => [w.runId?.slice(0, 8) ?? '-', w.deletable ? 'yes' : 'no', w.reasons.join('; '), w.path])));
      ctx.out('\nRemoval is manual: devcontrol maintenance worktrees remove -p <project> <run-id...> --confirm (never forced, never `git gc --prune`).');
    }); // prettier-ignore
  wt.command('remove')
    .description('Remove previewed, removable worktrees (git worktree remove, never --force)')
    .requiredOption('-p, --project <id>', 'project id')
    .argument('<runs...>', 'run ids from the preview')
    .option('--confirm', 'confirm the removal')
    .action(async (runs: string[], opts: { project: string; confirm?: boolean }) => {
      if (!opts.confirm) throw new ValidationError('--confirm is required');
      const project = loadProjectConfig(ctx.config, opts.project);
      const list = await worktreeCandidates(ctx.store, ctx.config, project);
      for (const id of runs) {
        const w = list.find((x) => x.runId === id || (x.runId && x.runId.startsWith(id)));
        if (!w) throw new NotFoundError(`no DevControl worktree for run ${id}`);
        if (!w.deletable) throw new ConflictError(`worktree of run ${w.runId} is protected: ${w.reasons.join('; ')}`);
        // --force only when every uncommitted byte is proven to live in a promoted candidate commit.
        const r = await git(project.repoPath, ['worktree', 'remove', ...(w.dirty && w.preservedIn ? ['--force'] : []), w.path]);
        if (!r.ok) throw new ConflictError(`git worktree remove refused (${r.stderr.trim()}); nothing was forced`);
        ctx.store.operations.audit('WORKTREE_REMOVE', 'cli', w.runId ?? w.path, { path: w.path });
        ctx.out(`Removed worktree of run ${w.runId} (branch ${w.branch ?? '-'} kept${w.preservedIn ? `; its changes are preserved in ${w.preservedIn.slice(0, 12)}` : ''}).`);
      }
    }); // prettier-ignore

  // ---------------------------------------------------------------- recovery
  const rec = program
    .command('recovery')
    .description('Crash/restore incidents (report and human resolution)');
  rec.command('report')
    .description('Unresolved incidents (or all with --all)')
    .option('--all', 'include resolved incidents')
    .option('--json', 'JSON output')
    .action((opts: { all?: boolean; json?: boolean }) => {
      const list = ctx.store.operations.incidents({ unresolved: !opts.all });
      if (opts.json) return ctx.json({ incidents: list });
      if (!list.length) return ctx.out(opts.all ? 'No incidents.' : 'No unresolved incidents.');
      ctx.out(table(['ID', 'SEVERITY', 'KIND', 'SUBJECT', 'AT', 'RESOLVED'], list.map((i) => [i.id, i.severity, i.kind, i.subject ?? '', i.createdAt, i.resolution ? `${i.resolution.resolution} by ${i.resolution.actor}` : ''])));
    }); // prettier-ignore
  rec.command('resolve')
    .description('Record a human resolution for an incident (append-only)')
    .argument('<incident>', 'incident id')
    .option('--resolution <r>', 'ACKNOWLEDGED | RESOLVED | ACCEPTED_RISK', 'RESOLVED')
    .option('--note <text>', 'what was done')
    .option('--confirm', 'required for BLOCK incidents and ACCEPTED_RISK')
    .action((id: string, opts: { resolution: string; note?: string; confirm?: boolean }) => {
      const inc = ctx.store.operations.getIncident(id);
      if (!inc) throw new NotFoundError(`incident ${id} not found`);
      if (!['ACKNOWLEDGED', 'RESOLVED', 'ACCEPTED_RISK'].includes(opts.resolution)) throw new ValidationError('resolution must be ACKNOWLEDGED, RESOLVED or ACCEPTED_RISK');
      if ((inc.severity === 'BLOCK' || opts.resolution === 'ACCEPTED_RISK') && !opts.confirm) throw new ValidationError(`incident ${id} is ${inc.severity}; resolving it needs --confirm (data-loss risk is a human decision)`);
      const r = ctx.store.operations.resolveIncident(id, opts.resolution as 'RESOLVED', 'cli', opts.note);
      ctx.store.operations.audit('INCIDENT_RESOLVE', 'cli', id, { resolution: opts.resolution });
      ctx.out(`Incident ${id}: ${r.resolution?.resolution} (${r.resolution?.actor} at ${r.resolution?.createdAt})`);
    }); // prettier-ignore

  // ---------------------------------------------------------------- backup
  const bk = program.command('backup').description('Consistent backup, verification and offline restore');
  const ledgerPath = () => loadSupervisorConfig(supervisorEnv(ctx.config.home, ctx.io.env)).ledgerPath;
  bk.command('preview')
    .description('What a backup would contain (no writes)')
    .option('--json', 'JSON output')
    .action(async (opts: { json?: boolean }) => {
      const live = await findDaemon(ctx.config);
      const pv = live ? await live.request('POST', '/ops/backups/preview', {}) : await previewBackup({ config: ctx.config, store: ctx.store, projects: projectConfigs(ctx.config), ledgerPath: ledgerPath(), activeWork: [] });
      if (opts.json) return ctx.json(pv);
      ctx.out(JSON.stringify(pv, null, 2));
    }); // prettier-ignore
  bk.command('create')
    .description('Create a verified backup (daemon: short maintenance gate; offline: holds the daemon lock)')
    .option('--confirm', 'confirm')
    .option('--idempotency-key <key>', 'repeat-safe key')
    .option('--json', 'JSON output')
    .action(async (opts: { confirm?: boolean; idempotencyKey?: string; json?: boolean }) => {
      if (!opts.confirm) throw new ValidationError('--confirm is required');
      const live = await findDaemon(ctx.config);
      let res: { backup?: { id: string; status: string; path: string }; verify: { ok: boolean; problems: string[] } };
      if (live) res = await live.request('POST', '/ops/backups', { confirm: true, idempotencyKey: opts.idempotencyKey, actor: 'api' });
      else {
        res = await withOfflineLock(ctx.config, 'offline backup', async () => {
          const b = await createBackup({ config: ctx.config, store: ctx.store, projects: projectConfigs(ctx.config), ledgerPath: ledgerPath(), actor: 'cli', idempotencyKey: opts.idempotencyKey, version: DEVCONTROL_VERSION });
          const v = await verifyBackup(b.path);
          ctx.store.operations.updateBackup(b.id, v.ok ? 'VERIFIED' : 'FAILED', { detail: v.ok ? 'verified after creation' : v.problems.join('; ') });
          return { backup: ctx.store.operations.getBackup(b.id), verify: v };
        });
      }
      if (opts.json) return ctx.json(res);
      ctx.out(`Backup ${res.backup?.id}: ${res.backup?.status} at ${res.backup?.path}`);
      if (!res.verify.ok) ctx.out(`Verification problems:\n- ${res.verify.problems.join('\n- ')}`);
      ctx.out('Copy it to separate media only as an encrypted export: devcontrol backup export <id> --out <file> --passphrase-env <VAR>');
    }); // prettier-ignore
  bk.command('list')
    .description('Local backups')
    .option('--json', 'JSON output')
    .action((opts: { json?: boolean }) => {
      const list = ctx.store.operations.backups(200);
      if (opts.json) return ctx.json({ backups: list.map(({ manifest: _m, ...b }) => b) });
      if (!list.length) return ctx.out('No backups.');
      ctx.out(table(['ID', 'STATUS', 'CREATED', 'BY', 'PATH'], list.map((b) => [b.id, b.status, b.createdAt, b.actor, b.path])));
    }); // prettier-ignore
  bk.command('verify')
    .description('Re-check hashes, the DB snapshot (integrity_check) and Git bundles')
    .argument('<backup>', 'backup id')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { json?: boolean }) => {
      const v = await verifyBackup(findBackup(ctx.config, id));
      if (ctx.store.operations.getBackup(id)) {
        const cur = ctx.store.operations.getBackup(id);
        if (cur && cur.status !== 'FAILED' && cur.status !== 'CREATING') ctx.store.operations.updateBackup(id, v.ok ? 'VERIFIED' : 'FAILED', { detail: v.ok ? 'verified' : v.problems.join('; ').slice(0, 500) });
      }
      if (opts.json) ctx.json(v);
      else ctx.out(v.ok ? `Backup ${id}: OK (${v.checked.files} files, db ${v.checked.db}, ${v.checked.bundles} bundle(s))` : `Backup ${id}: FAILED\n- ${v.problems.join('\n- ')}`);
      if (!v.ok) throw new DevControlError('CONFLICT', `backup ${id} failed verification`);
    }); // prettier-ignore
  bk.command('restore')
    .description('Restore into a NEW home directory (daemon must be stopped). Plans come back PAUSED.')
    .argument('<backup>', 'backup id')
    .requiredOption('--target <dir>', 'new, empty home directory')
    .option('--restore-refs', 'create missing DevControl refs from the bundles (never moves existing refs, never touches branches)')
    .option('--confirm', 'confirm the restore')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { target: string; restoreRefs?: boolean; confirm?: boolean; json?: boolean }) => {
      if (!opts.confirm) throw new ValidationError('--confirm is required');
      const dir = findBackup(ctx.config, id);
      const report = await withOfflineLock(ctx.config, 'restore', () => restoreBackup({ backupDir: dir, target: path.resolve(ctx.io.cwd, opts.target), restoreRefs: opts.restoreRefs ?? false, actor: 'cli' }));
      // The source home stays byte-for-byte untouched; the restore is audited in the restored DB.
      if (opts.json) return ctx.json(report);
      ctx.out(`Restored ${id} into ${report.target}: ${report.restoredFiles} files; ${report.pausedPlans.length} plan(s) PAUSED; ${report.interruptedRuns.length} run(s) INTERRUPTED; ${report.ledgerMarker}.`);
      for (const r of report.refs) ctx.out(`  ${r.result.padEnd(17)} ${r.projectId} ${r.ref}${r.detail ? ` (${r.detail})` : ''}`);
      ctx.out(`Start it with DEVCONTROL_HOME=${report.target} devcontrol daemon start, run \`devcontrol doctor\`, then resume plans explicitly.`);
    }); // prettier-ignore
  bk.command('export')
    .description('Encrypted copy for separate media (AES-256-GCM; passphrase read from an env var)')
    .argument('<backup>', 'backup id')
    .requiredOption('--out <file>', 'output file')
    .requiredOption('--passphrase-env <var>', 'environment variable holding the passphrase (never a CLI argument)')
    .action((id: string, opts: { out: string; passphraseEnv: string }) => {
      const pass = ctx.io.env[opts.passphraseEnv];
      if (!pass) throw new ValidationError(`environment variable ${opts.passphraseEnv} is empty`);
      const r = exportEncrypted(findBackup(ctx.config, id), path.resolve(ctx.io.cwd, opts.out), pass);
      ctx.store.operations.audit('BACKUP_EXPORT', 'cli', id, { bytes: r.bytes });
      ctx.out(`Encrypted export written (${r.bytes} bytes). Keep the passphrase separately; it is not recoverable.`);
    }); // prettier-ignore
  bk.command('import')
    .description('Decrypt an exported backup into this home’s backups directory (then verify/restore)')
    .argument('<file>', 'encrypted export')
    .requiredOption('--passphrase-env <var>', 'environment variable holding the passphrase')
    .action((file: string, opts: { passphraseEnv: string }) => {
      const pass = ctx.io.env[opts.passphraseEnv];
      if (!pass) throw new ValidationError(`environment variable ${opts.passphraseEnv} is empty`);
      fs.mkdirSync(ctx.config.backupsDir, { recursive: true });
      const r = importEncrypted(path.resolve(ctx.io.cwd, file), ctx.config.backupsDir, pass);
      ctx.out(`Imported backup ${r.id} (${r.files} files). Next: devcontrol backup verify ${r.id}`);
    }); // prettier-ignore

  // ---------------------------------------------------------------- project handoff
  const project = program.commands.find((c) => c.name() === 'project');
  project
    ?.command('handoff')
    .description('Print what a human needs to bring the approved tip into main (prints only; never merges or pushes)')
    .argument('<project>', 'project id')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { json?: boolean }) => {
      const p = loadProjectConfig(ctx.config, id);
      const tipRef = approvedTipRefName(p.id);
      const tip = (await git(p.repoPath, ['rev-parse', '--verify', '-q', tipRef])).stdout.trim() || null;
      const branch = p.protectedBranches[0] ?? 'main';
      const base = (await git(p.repoPath, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).stdout.trim() || null;
      const promotions = ctx.store.automation.listPlans({ projectId: p.id }).flatMap((pl) => ctx.store.automation.promotions(pl.id).map((x) => ({ planId: pl.id, taskId: x.taskId, commit: x.newApprovedTip, actor: x.actor, at: x.createdAt })));
      const stat = tip && base ? (await git(p.repoPath, ['diff', '--stat', `${base}...${tip}`])).stdout.trim() : '';
      const ff = tip && base ? (await git(p.repoPath, ['merge-base', '--is-ancestor', base, tip])).ok : false;
      const commands = tip ? [`cd ${JSON.stringify(p.repoPath)}`, `git log --oneline ${branch}..${tipRef}`, `git diff ${branch}...${tipRef}`, ff ? `git merge --ff-only ${tipRef}   # run on ${branch} yourself after review` : `git merge --no-ff ${tipRef}   # ${branch} moved since; review conflicts yourself`] : [];
      const out = { projectId: p.id, approvedTip: tip, branch, branchHead: base, fastForward: ff, promotions, diffStat: stat, manualCommands: commands, note: 'DevControl never merges or pushes; these commands are for a human to run.' };
      if (opts.json) return ctx.json(out);
      if (!tip) return ctx.out(`No approved tip for ${p.id} yet.`);
      ctx.out(`Approved tip: ${tip} (${tipRef})\n${branch}: ${base}\nFast-forward possible: ${ff ? 'yes' : 'no'}\n\nPromotions:`);
      for (const x of promotions) ctx.out(`  ${x.at} ${x.taskId} ${x.commit.slice(0, 12)} by ${x.actor}`);
      ctx.out(`\n${stat}\n\nManual steps (not executed):\n${commands.map((c) => `  ${c}`).join('\n')}`);
    }); // prettier-ignore
}
