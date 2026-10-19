import fs from 'node:fs';
import { approvedTipRefName, readRef } from '../automation/candidates.js';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import type { Run } from '../domain/run.js';
import type { Store } from '../storage/store.js';
import type { Logger } from '../util/logger.js';
import { auditProject } from './integrity.js';

/**
 * Startup reconciliation (P5-07). Runs after the run/review/plan recovery of Phases 1–4 and
 * only *records* what it finds (`operations_incidents`, deduplicated so a second restart does
 * not report the same thing twice). It never kills unverified processes, never re-sends a GPT
 * request, never promotes, and never resumes a plan.
 */
export async function reconcileOnStartup(o: {
  store: Store;
  config: AppConfig;
  projects: () => ProjectConfig[];
  recoveredRuns: Run[];
  pausedPlans: string[];
  logger: Logger;
}): Promise<number> {
  const ops = o.store.operations;
  let n = 0;
  const rec = (...a: Parameters<typeof ops.recordIncident>) => {
    if (ops.recordIncident(...a).created) n++;
  };

  for (const r of o.recoveredRuns) {
    rec({ kind: 'RUN_INTERRUPTED', severity: 'INFO', subject: r.id, detail: { taskId: r.taskId, projectId: r.projectId, note: 'the daemon restarted while the run was active; it was not restarted' }, dedupeKey: `run-interrupted:${r.id}` });
  }
  for (const planId of o.pausedPlans) {
    const p = o.store.automation.getPlan(planId);
    rec({ kind: 'PLAN_PAUSED_ON_RESTART', severity: 'WARN', subject: planId, detail: { projectId: p?.projectId, note: 'resume explicitly after checking the state; no automatic resume or GPT request' }, dedupeKey: `plan-paused:${planId}:${p?.version ?? 0}` });
  }

  // Backups left half-written by a crash: marked FAILED, files kept for inspection.
  for (const b of ops.backups(200).filter((x) => x.status === 'CREATING')) {
    ops.updateBackup(b.id, 'FAILED', { detail: 'interrupted (daemon/CLI stopped during the backup); partial files kept' });
    rec({ kind: 'BACKUP_INTERRUPTED', severity: 'WARN', subject: b.id, detail: { path: b.path }, dedupeKey: `backup-interrupted:${b.id}` });
  }

  // Git refs vs records (crash between a ref update and its DB record).
  let projects: ProjectConfig[] = [];
  try {
    projects = o.projects();
  } catch (err) {
    o.logger.warn('recovery: project configs unreadable', { error: String(err) });
  }
  for (const p of projects) {
    try {
      for (const f of await auditProject(o.store, p)) {
        if (f.severity === 'PASS') continue;
        rec({ kind: f.code, severity: f.severity === 'BLOCK' ? 'BLOCK' : 'WARN', subject: f.subject ?? p.id, detail: { detail: f.detail, projectId: p.id }, dedupeKey: `${f.code}:${p.id}:${f.subject ?? ''}:${f.detail}` });
      }
      const tip = await readRef(p.repoPath, approvedTipRefName(p.id));
      if (tip) o.logger.info('approved tip', { projectId: p.id, tip });
    } catch (err) {
      o.logger.warn('recovery: project audit failed', { projectId: p.id, error: String(err) });
    }
  }

  // Leftover isolation sandboxes from interrupted runs (kept; reported).
  const sandboxes = `${o.config.dataDir}/sandboxes`;
  if (fs.existsSync(sandboxes)) {
    const left = fs.readdirSync(sandboxes).filter((x) => !o.store.runs.get(x) || !['CREATED', 'STARTING', 'RUNNING', 'STOPPING'].includes(o.store.runs.get(x)?.status ?? ''));
    if (left.length) rec({ kind: 'SANDBOX_LEFTOVER', severity: 'INFO', subject: 'sandboxes', detail: { count: left.length, path: sandboxes }, dedupeKey: `sandbox-leftover:${left.sort().join(',')}` });
  }
  if (n) o.logger.warn('recovery incidents recorded', { count: n });
  return n;
} // prettier-ignore
