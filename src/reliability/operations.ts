import fs from 'node:fs';
import path from 'node:path';
import { createBackup, previewBackup, verifyBackup } from '../backup/backup.js';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import { revParse, worktreeTreeHash } from '../git/git.js';
import type { IsolationStatus } from '../isolation/boundary.js';
import type { Store } from '../storage/store.js';
import { ConflictError, ValidationError } from '../util/errors.js';
import type { Logger } from '../util/logger.js';
import { type DoctorReport, runDoctor } from './doctor.js';
import type { Failpoints } from './failpoints.js';
import { auditProject, listWorktrees, sqliteIntegrity } from './integrity.js';
import type { ResourceGuard } from './resource-guard.js';

export type OperationsDeps = {
  store: Store;
  config: AppConfig;
  env: NodeJS.ProcessEnv;
  logger: Logger;
  projects: () => ProjectConfig[];
  isolation: () => IsolationStatus | undefined;
  resources: ResourceGuard;
  supervisorStatus: () => ReturnType<NonNullable<Parameters<typeof runDoctor>[0]['supervisorStatus']>>;
  ledgerPath: string;
  activeWork: () => string[];
  daemon: () => { pid: number; port: number; apiVersion: number; startedAt: string };
  version: string;
  failpoints?: Failpoints;
  diskProbe?: (dir: string) => number | undefined;
};

/**
 * Phase 5 operations API backend: read-only diagnostics plus human-approved backups.
 * Restore, PID kills, `git prune`/`merge` are deliberately not offered here (CLI only).
 */
export class OperationsService {
  private maintenanceReason?: string;
  private lastDoctor?: { at: number; report: DoctorReport };

  constructor(private readonly d: OperationsDeps) {}

  /** Non-empty while a backup holds the maintenance gate (no new run/review/promotion). */
  get maintenance(): string | undefined {
    return this.maintenanceReason;
  }

  assertNotMaintenance(what: string): void {
    if (this.maintenanceReason) throw new ConflictError(`MAINTENANCE: ${what} is paused while ${this.maintenanceReason}; retry in a moment`, { reason: 'MAINTENANCE' });
  } // prettier-ignore

  async doctor(projectId?: string, fresh = false): Promise<DoctorReport> {
    if (!fresh && !projectId && this.lastDoctor && Date.now() - this.lastDoctor.at < 10_000) return this.lastDoctor.report;
    const info = this.d.daemon();
    const report = await runDoctor({
      config: this.d.config,
      env: this.d.env,
      store: this.d.store,
      projects: this.d.projects,
      daemon: { running: true, pid: info.pid, port: info.port, apiVersion: info.apiVersion },
      supervisorStatus: this.d.supervisorStatus,
      isolation: this.d.isolation(),
      projectFilter: projectId,
      diskProbe: this.d.diskProbe,
    });
    if (!projectId) this.lastDoctor = { at: Date.now(), report };
    this.d.store.operations.audit('DOCTOR', 'api', projectId, { status: report.status });
    return report;
  } // prettier-ignore

  health() {
    const info = this.d.daemon();
    const pre = this.d.resources.preflight();
    const active = this.d.activeWork();
    const incidents = this.d.store.operations.incidents({ unresolved: true });
    const iso = this.d.isolation();
    const plans = this.d.store.automation.listPlans({}).filter((p) => !['DRAFT', 'COMPLETED', 'CANCELLED', 'FAILED'].includes(p.status));
    const lastBackup = this.d.store.operations.backups(20).find((b) => b.status !== 'FAILED' && b.status !== 'CREATING');
    let gpt: { callable: boolean; mode: string; blockReason: string | null; meters?: unknown } = { callable: false, mode: 'UNKNOWN', blockReason: null };
    try {
      const s = this.d.supervisorStatus() as ReturnType<OperationsDeps['supervisorStatus']> & { ledger: { meters?: unknown } };
      gpt = { callable: s.callable, mode: s.mode, blockReason: s.blockReason, meters: s.ledger.meters };
    } catch {
      /* status unavailable */
    }
    return {
      daemon: { ...info, version: this.d.version, maintenance: this.maintenanceReason ?? null },
      resources: { ok: pre.violations.length === 0, ...pre.metrics, violations: pre.violations, limits: this.d.resources.limits },
      activeWork: active,
      plans: plans.map((p) => ({ id: p.id, projectId: p.projectId, mode: p.mode, status: p.status, waitReason: p.waitReason ?? null })),
      incidents: { unresolved: incidents.length, block: incidents.filter((i) => i.severity === 'BLOCK').length },
      isolation: iso ?? null,
      gpt,
      lastBackup: lastBackup ? { id: lastBackup.id, status: lastBackup.status, createdAt: lastBackup.createdAt } : null,
    };
  } // prettier-ignore

  async integrity(projectId?: string) {
    const db = sqliteIntegrity(this.d.store.db);
    const projects = [];
    for (const p of this.d.projects().filter((x) => !projectId || x.id === projectId)) {
      projects.push({ projectId: p.id, findings: await auditProject(this.d.store, p) });
    }
    let gpt: { ledger: string; detail?: string } = { ledger: 'UNKNOWN' };
    try {
      const s = this.d.supervisorStatus();
      gpt = { ledger: s.ledger.state, ...(s.ledger.detail ? { detail: s.ledger.detail } : {}) };
    } catch {
      /* unknown */
    }
    return { db, projects, gpt };
  } // prettier-ignore

  /** Worktree cleanup preview (P5-05). Nothing is deleted here. */
  async worktrees(projectId: string) {
    const p = this.d.projects().find((x) => x.id === projectId);
    if (!p) throw new ValidationError(`unknown project ${projectId}`);
    return { projectId, worktrees: await worktreeCandidates(this.d.store, this.d.config, p) };
  }

  backups() {
    return { backups: this.d.store.operations.backups(100).map(({ manifest, ...b }) => ({ ...b, files: (manifest as { files?: unknown[] } | undefined)?.files?.length ?? null })) };
  } // prettier-ignore

  async backupPreview() {
    return previewBackup({ config: this.d.config, store: this.d.store, projects: this.d.projects(), ledgerPath: this.d.ledgerPath, activeWork: this.d.activeWork() });
  } // prettier-ignore

  /** Human-approved backup under a short maintenance gate. Idempotent by key. */
  async createBackup(body: { confirm?: boolean; idempotencyKey?: string }, actor: string) {
    if (body.confirm !== true) throw new ValidationError('confirm: true is required to create a backup');
    if (this.maintenanceReason) throw new ConflictError(`another maintenance operation is running (${this.maintenanceReason})`, { reason: 'MAINTENANCE' });
    const active = this.d.activeWork();
    if (active.length) throw new ConflictError(`backup refused while work is active (${active.join(', ')}); pause or wait first`, { reason: 'ACTIVE_WORK' });
    const pre = this.d.resources.preflight();
    if (pre.violations.some((v) => v.code === 'DISK_LOW')) throw new ConflictError(`RESOURCE_LIMIT: ${pre.violations.map((v) => v.detail).join('; ')}`, { reason: 'RESOURCE_LIMIT' });
    this.maintenanceReason = 'a backup is being created';
    try {
      const out = await createBackup({ config: this.d.config, store: this.d.store, projects: this.d.projects(), ledgerPath: this.d.ledgerPath, actor, idempotencyKey: body.idempotencyKey, version: this.d.version, failpoints: this.d.failpoints });
      const verify = await verifyBackup(out.path);
      this.d.store.operations.updateBackup(out.id, verify.ok ? 'VERIFIED' : 'FAILED', { detail: verify.ok ? 'verified after creation' : verify.problems.join('; ').slice(0, 500) });
      return { backup: this.d.store.operations.getBackup(out.id), verify };
    } finally {
      this.maintenanceReason = undefined;
    }
  } // prettier-ignore
}

export type WorktreeCandidate = {
  runId: string | null;
  path: string;
  branch: string | null;
  deletable: boolean;
  reasons: string[];
  /** Uncommitted content is byte-identical to a promoted candidate commit. */ preservedIn: string | null;
  dirty: boolean;
};

/**
 * Lists DevControl worktrees and whether a human could remove each one. Protected forever:
 * active runs, runs whose candidate is not promoted yet, runs of active plans, unfinished
 * (interrupted) runs that still hold the only copy of changes, and anything not created by DevControl.
 */
export async function worktreeCandidates(store: Store, config: AppConfig, p: ProjectConfig): Promise<WorktreeCandidate[]> {
  const out: WorktreeCandidate[] = [];
  const roots = [path.resolve(config.worktreesDir, p.id), path.resolve(config.dataDir, 'worktrees', p.id)];
  const activePlans = new Set(store.automation.listPlans({ projectId: p.id }).filter((pl) => !['COMPLETED', 'CANCELLED', 'FAILED'].includes(pl.status)).map((pl) => pl.id));
  for (const w of await listWorktrees(p.repoPath)) {
    const wp = path.resolve(w.path);
    if (!roots.some(root => wp.toLowerCase().startsWith(root.toLowerCase() + path.sep.toLowerCase()))) continue;
    const runId = path.basename(wp);
    const run = store.runs.get(runId);
    const reasons: string[] = [];
    if (!run) reasons.push('not a recorded DevControl run (kept)');
    else {
      if (run.projectId !== p.id || !run.workspacePath || path.resolve(run.workspacePath).toLowerCase() !== wp.toLowerCase()) reasons.push('recorded workspace path or project mismatch (kept)');
      if (['CREATED', 'STARTING', 'RUNNING', 'STOPPING'].includes(run.status)) reasons.push('run is active');
      if (run.status === 'INTERRUPTED') reasons.push('interrupted run (recovery evidence)');
      const planId = store.automation.planForRun(run.id);
      if (planId && activePlans.has(planId)) reasons.push(`belongs to active plan ${planId}`);
      const cand = store.automation.candidateForRun(run.id);
      if (cand && planId && !store.automation.promotions(planId).some((x) => x.candidateCommit === cand.candidateCommit)) reasons.push('candidate not promoted');
      const task = store.tasks.get(run.projectId, run.taskId);
      if (task && task.status === 'AWAITING_REVIEW') reasons.push('task awaiting human review');
    }
    if (w.locked) reasons.push('worktree is locked');
    let dirty = false;
    let preservedIn: string | null = null;
    if (!fs.existsSync(wp)) reasons.push('directory missing (prunable; use `git worktree prune` yourself)');
    else {
      const tree = await worktreeTreeHash(wp).catch(() => '');
      const headTree = w.head ? await revParse(wp, `${w.head}^{tree}`).catch(() => '') : '';
      dirty = !tree || tree !== headTree;
      const cand = run ? store.automation.candidateForRun(run.id) : undefined;
      if (dirty) {
        if (cand && tree === cand.treeHash) preservedIn = cand.candidateCommit;
        else reasons.push('uncommitted changes that exist nowhere else');
      }
    }
    out.push({ runId: run ? run.id : null, path: wp, branch: w.branch ?? null, deletable: reasons.length === 0, reasons, preservedIn, dirty });
  }
  return out;
} // prettier-ignore
