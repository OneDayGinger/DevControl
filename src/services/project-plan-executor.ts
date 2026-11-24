import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectPlan, ProjectPlanExecution } from '../api/contracts.js';
import type { AppConfig, ProjectConfig } from '../config/schema.js';
import type { Task } from '../domain/task.js';
import { addWorktree, git, worktreeTreeHash } from '../git/git.js';
import { assertCleanWorkspaceParents, workspaceRoot } from '../git/workspace-layout.js';
import { casRef } from '../automation/candidates.js';
import { parseTaskMarkdown } from '../parser/markdown-task.js';
import { literalFilePath } from '../runner/multiplexing.js';
import { resolveExecutionLimits } from '../runner/execution-policy.js';
import { defaultTreeKiller } from '../runner/process-manager.js';
import type { Store } from '../storage/store.js';
import { runCommand } from '../supervisor/deterministic-checks.js';
import { runIndependentVerification } from '../supervisor/independent-verification.js';
import { hashPlan, readPlannerContext, validatePlanTree, validateProjectPlan } from '../supervisor/project-planner.js';
import { ConflictError, ValidationError } from '../util/errors.js';
import { redactString } from '../util/redact.js';
import type { ExecutionService, StartRunRequest } from './execution-service.js';

const now = () => new Date().toISOString();
const generatedPrefix = 'DCPLAN-';
type Planned = ProjectPlan['output']['tasks'][number];
type Step = ProjectPlanExecution['steps'][number];
const taskId = (plan: ProjectPlan, t: Planned) => `${generatedPrefix}${plan.id.replace(/-/g, '').slice(0, 24)}-${t.id}`;
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** A generated spec is stored in SQLite, not in the main checkout. The DAG is owned by this
 * executor, not by the legacy human-approval Task status machine. No Task is auto-approved. */
export function compilePlannedTask(plan: ProjectPlan, t: Planned) {
  const id = taskId(plan, t);
  const front = { id, project: plan.projectId, title: oneLine(t.title), dependencies: [],
    scopePaths: t.allowedPaths, contextFiles: t.contextFiles,
    limits: { maxTurns: t.worker.maxTurns, maxBudgetUsd: t.worker.maxBudgetUsd } };
  const bullets = (xs: string[]) => xs.map(x => `- ${oneLine(x)}`).join('\n');
  const content = [ '---', JSON.stringify(front), '---', '## Objective', `Goal: ${oneLine(t.objective)}`,
    '## Scope', bullets(t.allowedPaths), '## Out of Scope', bullets(t.outOfScope),
    '## Acceptance Criteria', bullets(t.acceptanceCriteria), '## Verification',
    '- DevControl runs the project-approved independent commands after execution.',
    `- Plan dependencies: ${t.dependencies.join(', ') || 'none'}.`, '' ].join('\n');
  return parseTaskMarkdown(content, { specPath: `data/generated-plans/${plan.id}/${id}.md`, defaultProjectId: plan.projectId });
}

/** Exact approved plan binding, including the project configuration and current main/base. */
export function checkExecutablePlan(plan: ProjectPlan, project: ProjectConfig) {
  if (plan.status !== 'APPROVED' || !plan.approvedAt || !plan.output.tasks.length) throw new ConflictError('Approve a nonempty plan first');
  if (!/^[a-f0-9-]{36}$/i.test(plan.id)) throw new ValidationError('Invalid plan identifier');
  if (plan.provider === 'fake') throw new ConflictError('Fake plans cannot authorize real execution');
  const fields = { id: plan.id, projectId: plan.projectId, baseCommit: plan.baseCommit, policyHash: plan.policyHash,
    provider: plan.provider, output: plan.output, layers: plan.layers };
  if (hashPlan(fields) !== plan.hash) throw new ConflictError('Plan contents do not match approval hash');
  const current = readPlannerContext(project, [...new Set(plan.output.tasks.flatMap(t => t.contextFiles))]);
  if (current.baseCommit !== plan.baseCommit || current.policyHash !== plan.policyHash) throw new ConflictError('Base or policy changed; request a new plan');
  const validated = validateProjectPlan(plan.output, project, current.inventory);
  if (hashPlan(validated.layers) !== hashPlan(plan.layers)) throw new ConflictError('Invalid plan DAG');
  validatePlanTree(project, plan.baseCommit, plan.output);
  if (!project.verification.commands.length) throw new ConflictError('Configure independent verification commands before execution');
  if (!/^sonnet$|^claude-sonnet-/i.test(project.claude.model ?? '')) throw new ConflictError('Configure a Sonnet worker explicitly; no implicit model substitution');
  if (project.claude.permissionMode === 'bypassPermissions' || project.claude.permissionMode === 'plan') throw new ConflictError('Unsupported permission mode for plan execution');
  for (const t of plan.output.tasks) {
    if (!['sonnet', 'auto'].includes(t.worker.preferred) || t.worker.maxBudgetUsd <= 0) throw new ConflictError(`Task ${t.id}: Qwen/native and zero-budget workers are not available yet`);
    if (![...t.allowedPaths, ...t.contextFiles].every(literalFilePath)) throw new ConflictError(`Task ${t.id}: literal portable file targets required`);
    compilePlannedTask(plan, t);
  }
}

type Dependencies = { store: Store; config: AppConfig; execution: ExecutionService; loadProject: (id: string) => ProjectConfig; enabled: boolean; maintenance: () => boolean };
export class ProjectPlanExecutor {
  private readonly jobs = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private closing = false;
  // Only the synchronous dispatch call holds this capability. HTTP/CLI never receive it.
  private permit?: { planId: string; taskId: string; request: StartRunRequest };
  constructor(private readonly d: Dependencies) {}
  private get store() { return this.d.store; }
  get(projectId: string, id: string): ProjectPlanExecution | null {
    const row = this.store.db.prepare('SELECT payload FROM project_plan_executions WHERE plan_id=? AND project_id=?').get(id, projectId) as { payload: string } | undefined;
    return row ? JSON.parse(row.payload) as ProjectPlanExecution : null;
  }
  active(): string | undefined {
    return (this.store.db.prepare("SELECT plan_id FROM project_plan_executions WHERE status='RUNNING'").get() as { plan_id: string } | undefined)?.plan_id;
  }
  list(projectId: string): ProjectPlanExecution[] {
    return (this.store.db.prepare('SELECT payload FROM project_plan_executions WHERE project_id=? ORDER BY rowid DESC LIMIT 20').all(projectId) as { payload: string }[]).map(r => JSON.parse(r.payload) as ProjectPlanExecution);
  }
  private save(e: ProjectPlanExecution) {
    e.updatedAt = now();
    this.store.db.prepare('UPDATE project_plan_executions SET status=?, payload=? WHERE plan_id=? AND status=\'RUNNING\'').run(e.status, JSON.stringify(e), e.planId);
  }
  recover() {
    const rows = this.store.db.prepare("SELECT payload FROM project_plan_executions WHERE status='RUNNING'").all() as { payload: string }[];
    for (const row of rows) {
      const e = JSON.parse(row.payload) as ProjectPlanExecution;
      // Discover a run even if the crash occurred between startRun and saving its ID.
      for (const step of e.steps) {
        const run = this.store.runs.list({ projectId: e.projectId, taskId: step.taskId, limit: 1 })[0];
        if (run && !step.runId) step.runId = run.id;
        if (run) {
          const report = this.store.verifications.active(run.id);
          if (report) this.store.verifications.finish(report.id,{status:'INCONCLUSIVE',endedAt:now(),durationMs:Math.max(0,Date.now()-Date.parse(report.startedAt)),blockReason:'ORPHANED',blockDetail:'Project plan interrupted by daemon restart; no retry.'});
        }
        if (step.status === 'RUNNING' || step.status === 'VERIFYING') step.status = 'BLOCKED';
      }
      e.status = 'INTERRUPTED'; e.detail = 'Daemon restarted; no automatic retry or further model invocation.'; this.save(e);
    }
  }
  startGuard(task: Task, req: StartRunRequest) {
    const active = this.active();
    if (active && this.permit?.planId === active && this.permit.taskId === task.id && this.permit.request === req) return;
    if (active || task.id.startsWith(generatedPrefix)) throw new ConflictError('An approved project-plan executor owns dispatch; use plan controls, not manual starts/resume');
  }
  start(projectId: string, id: string, input: { hash: string; confirm: boolean; maxBudgetUsd: number; actor: string }): ProjectPlanExecution {
    if (input.confirm !== true) throw new ValidationError('Explicit execution approval required (Claude and host verification commands)');
    const plan = this.store.projectPlans.get(projectId, id);
    if (plan.hash !== input.hash) throw new ConflictError('Plan hash changed');
    const existing = this.get(projectId, id);
    if (existing) {
      if (existing.maxBudgetUsd !== input.maxBudgetUsd) throw new ConflictError('Execution already recorded with a different budget');
      return existing; // one execution per immutable plan, including failed or interrupted ones
    }
    if (!this.d.enabled || this.closing || this.d.maintenance()) throw new ConflictError('Project-plan execution disabled, stopping or in maintenance (DEVCONTROL_AUTOMATION=on required)');
    const project = this.d.loadProject(projectId);
    const request = this.store.chat.requireRequest(id);
    if (request.status !== 'COMPLETED' || request.intent !== 'PLAN' || request.provider !== plan.provider) throw new ConflictError('Planning request is not a completed matching plan');
    checkExecutablePlan(plan, project);
    const total = plan.output.tasks.reduce((n,t) => n + t.worker.maxBudgetUsd, 0);
    if (!Number.isFinite(input.maxBudgetUsd) || input.maxBudgetUsd <= 0 || input.maxBudgetUsd > 9 || total > input.maxBudgetUsd + 1e-9) throw new ValidationError('Approved total budget must cover the sum of all proposed ceilings (maximum $9)');
    const specs = plan.output.tasks.map(t => compilePlannedTask(plan, t));
    const e: ProjectPlanExecution = { planId: id, projectId, status: 'RUNNING', maxBudgetUsd: input.maxBudgetUsd, reservedUsd: 0,
      actor: input.actor, approvedAt: now(), updatedAt: now(), baseCommit: plan.baseCommit, steps: specs.map((s,i) => ({ taskId:s.id, plannedId: plan.output.tasks[i]!.id, status:'PENDING', specHash:s.specHash })), integrationChecks: [] };
    this.store.transaction(() => {
      if (this.active() || this.store.runs.listActive().length || this.store.projects.list().some(p => this.store.automation.activePlanFor(p.id)) ||
        this.store.db.prepare("SELECT 1 FROM independent_verifications WHERE status='RUNNING' LIMIT 1").get()) throw new ConflictError('Other execution or independent verification is active');
      for (const spec of specs) {
        if (this.store.tasks.get(projectId, spec.id)) throw new ConflictError('Generated Task ID already exists');
        this.store.tasks.importSpec(spec);
      }
      this.store.db.prepare('INSERT INTO project_plan_executions(plan_id,project_id,status,payload) VALUES (?,?,?,?)').run(id,projectId,e.status,JSON.stringify(e));
    });
    const controller = new AbortController();
    const done = Promise.resolve().then(() => this.drive(plan, e, controller.signal)).finally(() => this.jobs.delete(id));
    this.jobs.set(id, { controller, done });
    return structuredClone(e);
  }
  async waitFor(id: string) { await this.jobs.get(id)?.done; }
  async stop(projectId: string, id: string) {
    const e = this.get(projectId,id);
    if (!e) throw new ConflictError('No execution to stop');
    this.jobs.get(id)?.controller.abort();
    // Only stop runs belonging to this plan. The driver awaits their terminal state.
    for (const s of e.steps) if (s.runId) await this.d.execution.stopRun(s.runId);
    await this.waitFor(id);
    return this.get(projectId,id) ?? e;
  }
  async close() {
    this.closing = true;
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.all([...this.jobs.values()].map(j => j.done));
  }
  private assertCurrent(plan: ProjectPlan, signal: AbortSignal) {
    if (signal.aborted || this.closing || this.d.maintenance()) throw new ConflictError('Execution stopped or maintenance active');
    const project = this.d.loadProject(plan.projectId);
    const current = readPlannerContext(project, []);
    if (current.baseCommit !== plan.baseCommit || current.policyHash !== plan.policyHash) throw new ConflictError('Base or policy changed; no further dispatch');
    return project;
  }
  private dispatch(plan: ProjectPlan, e: ProjectPlanExecution, t: Planned, step: Step, base: string, parallel: boolean, project: ProjectConfig) {
    validatePlanTree(project,base,{summary:plan.output.summary,tasks:[t]});
    const spec = compilePlannedTask(plan,t);
    const task = this.store.tasks.get(e.projectId,step.taskId);
    if (!task || task.specHash !== step.specHash || spec.specHash !== step.specHash || task.status !== 'READY' || this.store.runs.list({ projectId:e.projectId, taskId:step.taskId, limit:1 }).length) throw new ConflictError('Generated task drift or previous attempt; refusing dispatch');
    const limits = resolveExecutionLimits(project.claude, spec.limits);
    const reservation = limits.maxBudgetUsd!;
    if (e.reservedUsd + reservation > e.maxBudgetUsd + 1e-9) throw new ConflictError('Plan budget exhausted');
    // Charge the entire ceiling before dispatch; no refunds, no retry on uncertain outcome.
    e.reservedUsd += reservation; step.status = 'RUNNING'; this.save(e);
    const req: StartRunRequest = { task: task.id, projectId:e.projectId, baseCommit:base, parallel, plannedWrites:t.allowedPaths,
      maxTurns:limits.maxTurns, maxBudgetUsd:reservation };
    this.permit = { planId:e.planId, taskId:task.id, request:req };
    try { step.runId = this.d.execution.startRun(req).id; this.save(e); }
    finally { this.permit = undefined; }
  }
  private async drive(plan: ProjectPlan, e: ProjectPlanExecution, signal: AbortSignal) {
    let base = plan.baseCommit;
    try {
      for (const layer of plan.layers) {
        const tasks = layer.map(id => plan.output.tasks.find(t => t.id === id)!);
        for (let i = 0; i < tasks.length;) {
          const project = this.assertCurrent(plan, signal);
          const pair = tasks.slice(i, i+2);
          const cap = pair.reduce((n,t) => n + (resolveExecutionLimits(project.claude, t.worker).maxBudgetUsd ?? 0),0);
          const parallel = pair.length === 2 && !!project.multiplexing && cap <= project.multiplexing.maxReservedBudgetUsd;
          const batch = parallel ? pair : pair.slice(0,1);
          const steps = batch.map(t => e.steps.find(s => s.plannedId === t.id)!);
          try { for (let j=0;j<batch.length;j++) this.dispatch(plan,e,batch[j]!,steps[j]!,base,parallel,project); }
          finally {
            // If the second start fails, still await the first worker; never leave it unmanaged.
            await Promise.all(steps.flatMap(s => s.runId ? [this.d.execution.waitForRun(s.runId)] : []));
          }
          this.assertCurrent(plan,signal);
          let blocked = false;
          const commits: string[] = [];
          for (const s of steps) {
            const run = this.store.runs.resolve(s.runId!);
            if (run.status !== 'SUCCEEDED' || run.baseCommit !== base || run.taskSpecHash !== s.specHash) { s.status = 'BLOCKED'; s.detail = `${run.status}: ${run.errorCode ?? 'execution failed'}`; blocked = true; this.save(e); continue; }
            s.status='VERIFYING'; this.save(e);
            const current = this.assertCurrent(plan,signal);
            const task = this.store.tasks.resolve(s.taskId,e.projectId);
            const report = await runIndependentVerification(this.store,{ run, task, project:current, actor:e.actor, confirmed:true, dataDir:this.d.config.dataDir, signal, projectPlanId:e.planId });
            s.verificationId=report.id;
            if (report.status !== 'PASS' || !report.checkpointCommit || !report.checkpointTree || report.checkpointTree !== this.store.runs.getChanges(run.id)?.treeHash || (await git(current.repoPath,['rev-parse',`${report.checkpointCommit}^{tree}`])).stdout.trim() !== report.checkpointTree) {
              const failed = report.checks?.find(c => c.status !== 'PASS');
              const reason = failed ? `${failed.name}: ${failed.detail}\n${failed.outputTail ?? ''}` : report.blockDetail ?? 'checkpoint or tree mismatch';
              s.status='BLOCKED'; s.detail=redactString(`Independent verification rejected: ${report.status} — ${reason}`).slice(0,1500); blocked=true;
            }
            else { s.status='VERIFIED'; s.checkpointCommit=report.checkpointCommit; commits.push(report.checkpointCommit); }
            this.save(e);
          }
          if (blocked) throw new ConflictError('A worker or independent check failed; no dependent work started');
          this.assertCurrent(plan,signal);
          if (commits.length===2) {
            base = await integratePair(project, base, commits[0]!, commits[1]!);
            const ref = `refs/devcontrol/project-plan/${plan.id}/${crypto.randomUUID()}`;
            await casRef(project.repoPath,ref,base,undefined);
            e.candidateCommit=base; this.save(e);
            await this.verifyCombined(plan,e,project,base,signal);
          } else base=commits[0]!;
          e.candidateCommit=base; this.save(e);
          i+=batch.length;
        }
      }
      this.assertCurrent(plan,signal);
      e.status='AWAITING_REVIEW'; e.detail='Configured checks passed. Human acceptance and promotion are still required; main untouched by the executor.';
    } catch (err) {
      for (const s of e.steps) if (s.status==='RUNNING'||s.status==='VERIFYING') s.status='BLOCKED';
      e.status=signal.aborted?'INTERRUPTED':'NEEDS_HUMAN'; e.detail=redactString(String((err as Error).message ?? err)).slice(0,1500);
    } finally { this.save(e); }
  }
  private async verifyCombined(plan: ProjectPlan,e: ProjectPlanExecution,project: ProjectConfig,commit: string,signal: AbortSignal) {
    const name = `devcontrol/plan-verify/${crypto.randomUUID()}`;
    const ws = path.join(workspaceRoot(this.d.config.home),'verify-worktrees',crypto.randomUUID());
    assertCleanWorkspaceParents(ws);
    await addWorktree(project.repoPath,ws,name,commit);
    try {
      const tree=(await git(ws,['rev-parse','HEAD^{tree}'])).stdout.trim();
      for (const c of project.verification.commands) {
        this.assertCurrent(plan,signal);
        const r=await runCommand(c.run,ws,c.timeoutSeconds*1000,signal,defaultTreeKiller());
        const pass=r.exitCode===0 && !r.aborted && !r.timedOut && !r.spawnError && !signal.aborted &&
          (await git(ws,['rev-parse','HEAD'])).stdout.trim()===commit && await worktreeTreeHash(ws)===tree;
        e.integrationChecks.push({commit,name:c.name,status:pass?'PASS':'FAIL',detail:redactString(r.output.slice(-1500))}); this.save(e);
        if (!pass) throw new ConflictError(`Combined candidate verification failed: ${c.name}`);
      }
    } finally {
      await git(project.repoPath,['worktree','remove','--force',ws]).catch(()=>undefined);
      await git(project.repoPath,['branch','-D',name]).catch(()=>undefined);
    }
  }
}

/** Git object-only integration; never switches, edits, or merges the user's main checkout. */
export async function integratePair(project: ProjectConfig, base: string, a: string, b: string): Promise<string> {
  const paths = async (ref: string) => (await git(project.repoPath,['diff','--name-only','--no-renames','-z',base,ref])).stdout.split('\0').filter(Boolean);
  const [left,right] = await Promise.all([paths(a),paths(b)]);
  if (left.some(p=>right.some(q=>p.toLowerCase()===q.toLowerCase() || p.toLowerCase().startsWith(q.toLowerCase()+'/') || q.toLowerCase().startsWith(p.toLowerCase()+'/')))) throw new ConflictError('Actual candidate changes overlap');
  // Only disjoint changes are admitted above; no content-level merge is needed.
  // A private index supports older Git versions without merge-tree --write-tree.
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcontrol-plan-index-'));
  let tree: string;
  try {
    const env = { GIT_INDEX_FILE: path.join(indexDir, 'index') };
    await git(project.repoPath, ['read-tree', '-i', '-m', '--aggressive', base, a, b], env);
    // write-tree rejects unresolved index entries; never resolve a conflict implicitly.
    tree = (await git(project.repoPath, ['write-tree'], env)).stdout.trim();
  } finally {
    fs.rmSync(indexDir, { recursive: true, force: true });
  }
  if (!/^[a-f0-9]{40,64}$/.test(tree)) throw new ConflictError('Candidate integration is ambiguous or conflicted');
  const actual = await paths(tree);
  const expected = new Set([...left,...right]);
  if (actual.length !== expected.size || actual.some(p=>!expected.has(p))) throw new ConflictError('Integration changed unexpected paths');
  // Verify each changed path has exactly the blob and mode of its verified worker.
  for (const [ref,files] of [[a,left],[b,right]] as const) for (const file of files) {
    const entry = async (obj:string) => (await git(project.repoPath,['ls-tree','-z',obj,'--',file])).stdout;
    if (await entry(tree) !== await entry(ref)) throw new ConflictError('Integrated file differs from verified worker');
  }
  return (await git(project.repoPath,['commit-tree',tree,'-p',a,'-p',b,'-m','DevControl private plan candidate'],{
    GIT_AUTHOR_NAME:'DevControl',GIT_AUTHOR_EMAIL:'devcontrol@localhost',GIT_COMMITTER_NAME:'DevControl',GIT_COMMITTER_EMAIL:'devcontrol@localhost',
  })).stdout.trim();
}
