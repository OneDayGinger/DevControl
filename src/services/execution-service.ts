import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { blockedPathReason } from '../isolation/staging.js';
import { literalFilePath, type ParallelReservation } from '../runner/multiplexing.js';
import fs from 'node:fs';
import path from 'node:path';
import { type AppConfig, canonicalPath, type ProjectConfig } from '../config/schema.js';
import { assertCleanWorkspaceParents } from '../git/workspace-layout.js';
import type { NewRunEvent, RunEventType } from '../domain/event.js';
import {
  isTerminalRunStatus,
  type Run,
  type RunStatus,
  type StopReason,
  storedStopReason,
  terminalStatusForStop,
} from '../domain/run.js';
import {
  type ExecutionBoundary,
  HostRestrictedBoundary,
  type IsolationStatus,
  type PreparedBoundary,
} from '../isolation/boundary.js';
import {
  type ArtifactRootResult,
  artifactWriteAvailability,
  buildArtifactGuidance,
  collectArtifactManifest,
  prepareArtifactRoot,
} from '../isolation/run-artifacts.js';
import { type Failpoints, hit, hitSync } from '../reliability/failpoints.js';
import { processStartTime, processTreeSize, verifyOwnership } from '../reliability/process-guardian.js';
import type { ResourceGuard, ResourceViolation } from '../reliability/resource-guard.js';
import { STARTABLE_TASK_STATUSES, type Task } from '../domain/task.js';
import {
  addWorktree,
  branchHeads,
  collectChanges,
  currentBranch,
  isGitRepo,
  revParse,
  statusPorcelain,
} from '../git/git.js';
import { SnapshotError } from '../automation/candidates.js';
import { createResumeCheckpoint } from '../git/checkpoint.js';
import { hashSpec, normalizeSpec, parseTaskMarkdown } from '../parser/markdown-task.js';
import { protectedScopeConflicts, RepeatedFailureMonitor, resolveExecutionLimits, type ExecutionLimits } from '../runner/execution-policy.js';
import type { ClaudeAdapter, ClaudeExit, ClaudeProcess } from '../runner/claude-adapter.js';
import { protectedPathRules } from '../runner/claude-adapter.js';
import { type ProcessTreeKiller, stopProcessTree } from '../runner/process-manager.js';
import { buildPermissionGuidance, computeRunPreflight } from '../runner/preflight.js';
import {
  buildGuardPolicy,
  DenialAuditWatcher,
  DENIAL_WINDOW_MS,
  type PreparedGuard,
  REPEATED_DENIAL_LIMIT,
  setupPreToolUseGuard,
} from '../runner/pretool-guard.js';
import { buildPrompt } from '../runner/prompt.js';
import { ClaudeStreamTranslator, JsonLineDecoder } from '../runner/stream-parser.js';
import type { Store } from '../storage/store.js';
import { ConflictError, DevControlError, InvalidTransitionError } from '../util/errors.js';
import type { Logger } from '../util/logger.js';
import { redactString } from '../util/redact.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { loadProjectConfig, syncProjects } from './project-service.js';
import { previewResume as previewResumeReport, type ResumePreview } from './resume.js';

export type ExecutionServiceDeps = {
  store: Store;
  config: AppConfig;
  adapter: ClaudeAdapter;
  killer: ProcessTreeKiller;
  logger: Logger;
  clock?: Clock;
  newId?: () => string;
  /** Overrides project loading (tests). */
  loadProject?: (projectId: string) => ProjectConfig;
  /** Phase 4: may throw to refuse a start (e.g. manual run while a plan is active). */
  startGuard?: (task: Task, req: StartRunRequest) => void;
  /** Phase 5: execution boundary and its probed status (resolved once at daemon start). */
  boundary?: ExecutionBoundary;
  isolation?: () => IsolationStatus | undefined;
  /** Phase 5: resource limits (disk, DB, events, workspace, processes). */
  resources?: ResourceGuard;
  /** Phase 5: test-only fault injection (never configurable at runtime). */
  failpoints?: Failpoints;
  /** DC-V2-01: environment read for run preflight checks (names/presence only, never logged as values). */
  env?: NodeJS.ProcessEnv;
};

export type StartRunRequest = {
  task: string;
  projectId?: string;
  /** Explicit operator request; never inferred from plan approval. */
  parallel?: boolean;
  /** Internal project-plan capability; never accepted by HTTP/CLI. Exact final write scope. */
  plannedWrites?: string[];
  timeoutSeconds?: number;
  /** Phase 4: who asks. Manual starts are refused while an automation plan owns the project. */
  origin?: 'manual' | 'automation';
  /** Phase 4: commit the worktree is created from (candidate / approved tip) instead of baseRef. */
  baseCommit?: string;
  /** Phase 4: lower (never higher) max turns for this run. */
  maxTurns?: number;
  /** Optional lower per-run native CLI spend ceiling. */
  maxBudgetUsd?: number;
  /** Phase 4: rework context appended to the prompt below the spec. */
  rework?: { candidateCommit: string; fixInstruction: string; instructionHash: string };
  /**
   * DC-V2-04: set only by `ExecutionService.resumeRun`. Links the new run to the terminal run
   * it resumes and its immutable checkpoint, recorded atomically with run creation (the
   * `run_resumes.source_run_id` unique constraint is what stops two resumes of the same run).
   */
  resumeOf?: {
    sourceRunId: string;
    sourceStatus: string;
    checkpointCommit: string;
    checkpointTree: string;
    refName: string;
    changedFiles: string[];
    confirmedBy: string;
  };
};
export type StopRunResult = { run: Run; result: 'stopping' | 'already-stopping' | 'already-finished' };

const MAX_STDERR_EVENTS = 2000;
const STDERR_TAIL_CHARS = 2000;

/** In-memory state for a run this daemon owns. */
type ActiveRun = {
  runId: string;
  stopReason?: StopReason;
  process?: ClaudeProcess;
  stopping?: Promise<unknown>;
  timeoutTimer?: NodeJS.Timeout;
  finalized: boolean;
  droppedEvents: number;
  parallelWrites?: string[];
  done: Promise<void>;
  /** Phase 5 */
  eventCount?: number;
  resourceTimer?: NodeJS.Timeout;
  resourceViolation?: ResourceViolation;
  cleanup?: () => Promise<void>;
  /** DC-V2-02 */
  guardTimer?: NodeJS.Timeout;
  guardActivationSeen?: boolean;
  policyViolation?: { intent: string };
};

/**
 * Owns the whole run lifecycle: CREATED -> STARTING -> RUNNING -> terminal.
 * Lives inside the long-running daemon, never inside a CLI process, so runs survive the
 * terminal that started them and can be stopped from any other terminal.
 */
export class ExecutionService {
  private readonly active = new Map<string, ActiveRun>();
  private readonly clock: Clock;
  private readonly newId: () => string;
  private shuttingDown = false;

  constructor(private readonly deps: ExecutionServiceDeps) {
    this.clock = deps.clock ?? systemClock;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  private get store() {
    return this.deps.store;
  }
  private get log() {
    return this.deps.logger;
  }

  private projectConfig(projectId: string): ProjectConfig {
    return this.deps.loadProject
      ? this.deps.loadProject(projectId)
      : loadProjectConfig(this.deps.config, projectId);
  }

  // -------------------------------------------------------------------------
  // Start
  // -------------------------------------------------------------------------

  startRun(req: StartRunRequest): Run {
    if (this.shuttingDown) throw new ConflictError('Daemon is shutting down; not accepting new runs');
    if (!this.deps.loadProject) syncProjects(this.store, this.deps.config);
    const task = this.store.tasks.resolve(req.task, req.projectId);
    const project = this.projectConfig(task.projectId);

    if (!STARTABLE_TASK_STATUSES.includes(task.status)) {
      const unmet = this.store.tasks.unmetDependencies(task);
      const hint =
        task.status === 'PENDING' && unmet.length
          ? `unmet dependencies: ${unmet.join(', ')}`
          : task.status === 'COMPLETED'
            ? 'reopen it first with `devcontrol task reopen`'
            : `it must be ${STARTABLE_TASK_STATUSES.join(' or ')}`;
      throw new ConflictError(`Task ${task.projectId}/${task.id} is ${task.status}; ${hint}`);
    }
    const unmet = this.store.tasks.unmetDependencies(task);
    if (unmet.length) throw new ConflictError(`Task ${task.id} has unmet dependencies: ${unmet.join(', ')}`);
    (this.startGuard ?? this.deps.startGuard)?.(task, req);
    this.preflightResources(task.projectId);

    const configured =
      task.limits.timeoutSeconds ?? project.defaultTimeoutSeconds ?? this.deps.config.defaultTimeoutSeconds;
    // Automation may only lower the configured limit; a manual --timeout keeps its Phase 1 meaning.
    const timeoutSeconds =
      req.origin === 'automation' && req.timeoutSeconds
        ? Math.min(req.timeoutSeconds, configured)
        : (req.timeoutSeconds ?? configured);

    const executionLimits = resolveExecutionLimits(project.claude, task.limits, req);
    let reservation: ParallelReservation | undefined;
    if (req.parallel) {
      if (!project.multiplexing || req.origin === 'automation' || req.resumeOf || req.rework || (req.baseCommit && !req.plannedWrites) || task.dependencies.length) {
        throw new ConflictError('Parallel mode requires explicit project opt-in and an independent root task (no resume/rework/dependencies)');
      }
      if (executionLimits.maxTurns === undefined || executionLimits.maxBudgetUsd === undefined) {
        throw new ConflictError('Parallel mode requires finite turn and spend ceilings');
      }
      const spec = parseTaskMarkdown(task.specContent, { specPath: task.specPath, defaultProjectId: task.projectId });
      const writes = spec.scopePaths ?? [];
      const reads = spec.contextFiles ?? [];
      if (!writes.length || [...writes, ...reads].some(p => !literalFilePath(p) || blockedPathReason(p, project.protectedPaths))) {
        throw new ConflictError('Parallel mode requires safe literal scopePaths and contextFiles (no globs)');
      }
      const baseCommit = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${req.baseCommit ?? project.baseRef ?? 'HEAD'}^{commit}`], {
        cwd: project.repoPath, encoding: 'utf8', timeout: 5000, windowsHide: true,
      }).trim();
      // Check aliases, directory collisions, symlinks and submodules on the pinned tree.
      const entries = execFileSync('git', ['ls-tree', '-r', '-z', baseCommit], {
        cwd: project.repoPath, encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      }).split('\0').filter(Boolean);
      for (const target of [...writes, ...reads]) {
        const key = target.toLowerCase();
        if (reads.includes(target) && !entries.some(e => /^100(?:644|755) blob /.test(e) && e.slice(e.indexOf('\t') + 1) === target)) {
          throw new ConflictError('Parallel context file is absent from the pinned base');
        }
        for (const entry of entries) {
          const file = entry.slice(entry.indexOf('\t') + 1);
          const lower = file.toLowerCase();
          const targetParts = target.split('/');
          const fileParts = file.split('/');
          for (let i = 0; i < Math.min(targetParts.length, fileParts.length); i++) {
            const a = targetParts[i];
            const b = fileParts[i];
            if (a?.toLowerCase() !== b?.toLowerCase()) break;
            if (a !== b) throw new ConflictError('Parallel scope aliases a Git path segment');
          }
          if ((key === lower && (file !== target || !/^100(?:644|755) blob /.test(entry))) ||
              key.startsWith(lower + '/') || lower.startsWith(key + '/')) {
            throw new ConflictError('Parallel scope aliases or collides with a non-regular Git path');
          }
        }
      }
      reservation = { baseCommit, writes, reads, maxBudgetUsd: executionLimits.maxBudgetUsd, maxReservedBudgetUsd: project.multiplexing.maxReservedBudgetUsd };
      req = { ...req, baseCommit };
    }
    const runId = this.newId();
    // Run creation and the task status change are one atomic unit.
    const run = this.store.transaction(() => {
      const created = this.store.runs.create({
        id: runId,
        projectId: task.projectId,
        taskId: task.id,
        taskSpecHash: task.specHash,
        taskSpecContent: task.specContent,
        timeoutSeconds,
        parallelReservation: reservation,
      });
      this.store.tasks.setStatus(task.projectId, task.id, 'IN_PROGRESS');
      // DC-V2-04: the resume link is recorded in the SAME transaction as the run row, so the
      // `run_resumes.source_run_id` unique constraint either commits both together or rolls
      // both back — a racing or retried resume of the same source run can never create a
      // second run.
      if (req.resumeOf) {
        this.store.resumes.record({
          sourceRunId: req.resumeOf.sourceRunId,
          newRunId: created.id,
          checkpointCommit: req.resumeOf.checkpointCommit,
          checkpointTree: req.resumeOf.checkpointTree,
          refName: req.resumeOf.refName,
          filesChanged: req.resumeOf.changedFiles.length,
          confirmedBy: req.resumeOf.confirmedBy,
        });
      }
      return created;
    });

    let resolveDone!: () => void;
    const handle: ActiveRun = {
      runId,
      finalized: false,
      droppedEvents: 0,
      parallelWrites: reservation?.writes ?? req.plannedWrites,
      done: new Promise<void>((r) => (resolveDone = r)),
    };
    this.active.set(runId, handle);
    this.log.info('run created', { runId, taskId: task.id, projectId: task.projectId, timeoutSeconds });

    void this.execute(handle, task, project, req, executionLimits)
      .catch((err: unknown) => this.log.error('run execution crashed', { runId, error: String(err) }))
      .finally(async () => {
        if (handle.timeoutTimer) clearTimeout(handle.timeoutTimer);
        if (handle.resourceTimer) clearInterval(handle.resourceTimer);
        if (handle.guardTimer) clearInterval(handle.guardTimer);
        await handle.cleanup?.().catch(() => undefined);
        this.active.delete(runId);
        resolveDone();
        for (const l of this.finishedListeners) {
          try {
            l(runId);
          } catch (err) {
            this.log.error('run-finished listener failed', { runId, error: String(err) });
          }
        }
      });
    return run;
  }

  /** Refuses new work on isolation or resource problems (fail closed, nothing is cleaned up). */
  private preflightResources(projectId: string): void {
    const iso = this.deps.isolation?.();
    if (iso && iso.profile === 'ISOLATED' && !(iso.available && iso.verified)) {
      throw new ConflictError(`ISOLATION_UNAVAILABLE: the configured isolated profile (${iso.adapter}) is not verified on this host: ${iso.reason ?? 'unknown'}. DevControl never falls back to host execution automatically.`, { reason: 'ISOLATION_UNAVAILABLE' });
    }
    const guard = this.deps.resources;
    if (!guard) return;
    const pre = guard.preflight();
    if (pre.violations.length) {
      try {
        this.store.operations.recordResource(undefined, 'LIMIT_EXCEEDED', { projectId, ...pre.metrics, violations: pre.violations });
      } catch {
        /* recording must not mask the refusal */
      }
      throw new ConflictError(`RESOURCE_LIMIT: ${pre.violations.map((v) => v.detail).join('; ')}`, { reason: 'RESOURCE_LIMIT', violations: pre.violations });
    }
  } // prettier-ignore

  private readonly finishedListeners = new Set<(runId: string) => void>();
  private startGuard?: (task: Task, req: StartRunRequest) => void;

  /** Phase 4: installed by the daemon once the automation coordinator exists. */
  setStartGuard(guard: (task: Task, req: StartRunRequest) => void): void {
    this.startGuard = guard;
  }

  /** Called after a run owned by this daemon reached its terminal state (Phase 4 coordinator). */
  onRunFinished(listener: (runId: string) => void): () => void {
    this.finishedListeners.add(listener);
    return () => this.finishedListeners.delete(listener);
  }

  /** Resolves when the run has reached a terminal state (or immediately if not owned here). */
  async waitForRun(runId: string): Promise<Run> {
    await this.active.get(runId)?.done;
    return this.store.runs.require(runId);
  }

  activeRunIds(): string[] {
    return [...this.active.keys()];
  }

  // -------------------------------------------------------------------------
  // Resume (DC-V2-04): explicit checkpoint-based resume of a terminal run.
  // -------------------------------------------------------------------------

  /** Side-effect-free report for `devcontrol run resume --dry-run`. */
  async previewResume(ref: string): Promise<ResumePreview> {
    if (!this.deps.loadProject) syncProjects(this.store, this.deps.config);
    const run = this.store.runs.resolve(ref);
    const task = this.store.tasks.get(run.projectId, run.taskId);
    const project = this.projectConfig(run.projectId);
    return previewResumeReport(this.store, project, run, task);
  }

  /**
   * Validates eligibility, snapshots the source run's worktree into an immutable checkpoint
   * commit, then starts exactly one new run from it. The source run, its worktree and events
   * are never touched. Idempotent: a repeated or racing call for the same source run never
   * starts a second Claude process — it returns the run that already won (see the
   * `run_resumes.source_run_id` unique constraint in `startRun`).
   */
  async resumeRun(ref: string, opts: { confirmedBy: string }): Promise<Run> {
    if (!this.deps.loadProject) syncProjects(this.store, this.deps.config);
    const source = this.store.runs.resolve(ref);
    const already = this.store.resumes.bySourceRun(source.id);
    if (already) return this.store.runs.require(already.newRunId);

    const task = this.store.tasks.get(source.projectId, source.taskId);
    const project = this.projectConfig(source.projectId);
    const preview = await previewResumeReport(this.store, project, source, task);
    if (!preview.eligible) {
      throw new ConflictError(`Run ${source.id} cannot be resumed: ${preview.blockers.join('; ')}`, {
        blockers: preview.blockers,
      });
    }

    let checkpoint;
    try {
      checkpoint = await createResumeCheckpoint(this.store, { run: source, project });
    } catch (err) {
      if (err instanceof SnapshotError) {
        throw new ConflictError(`Run ${source.id} cannot be resumed: ${err.message}`, { reason: err.reason });
      }
      throw err;
    }
    const changedFiles = (this.store.runs.getChanges(source.id)?.files ?? []).map((f) => f.path);

    try {
      return this.startRun({
        task: `${source.projectId}/${source.taskId}`,
        projectId: source.projectId,
        origin: 'manual',
        baseCommit: checkpoint.checkpointCommit,
        resumeOf: {
          sourceRunId: source.id,
          sourceStatus: source.status,
          checkpointCommit: checkpoint.checkpointCommit,
          checkpointTree: checkpoint.treeHash,
          refName: checkpoint.refName,
          changedFiles,
          confirmedBy: opts.confirmedBy,
        },
      });
    } catch (err) {
      // Lost a race against another resume of the same source run: replay its result instead
      // of starting a second Claude process (the unique constraint fired inside startRun).
      if (err instanceof ConflictError) {
        const row = this.store.resumes.bySourceRun(source.id);
        if (row) return this.store.runs.require(row.newRunId);
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  private appendEvent(handle: ActiveRun, event: NewRunEvent): void {
    this.appendEvents(handle, [event]);
  }

  private appendEvents(handle: ActiveRun, events: NewRunEvent[]): void {
    if (events.length === 0) return;
    const quota = this.deps.resources;
    if (quota && !handle.resourceViolation) {
      const v = quota.events((handle.eventCount ?? 0) + events.length);
      if (v) {
        // Keep what fits, record the limit visibly (never a silent drop), then stop the run.
        const room = Math.max(0, v.limit - (handle.eventCount ?? 0) - 1);
        events = [
          ...events.slice(0, room),
          {
            type: 'SYSTEM_WARNING',
            payload: {
              code: 'EVENT_QUOTA',
              message: `${v.detail}; the run is being stopped. Later output is not stored.`,
            },
          },
        ];
        this.flagResource(handle, v);
      }
    } else if (handle.resourceViolation?.code === 'EVENT_QUOTA') {
      handle.droppedEvents += events.length;
      return;
    }
    try {
      hitSync(this.deps.failpoints, 'event.append', { runId: handle.runId, count: events.length });
      this.store.events.appendMany(handle.runId, events);
      handle.eventCount = (handle.eventCount ?? 0) + events.length;
    } catch (err) {
      handle.droppedEvents += events.length;
      this.log.error('failed to persist run events', {
        runId: handle.runId,
        count: events.length,
        error: String(err),
      });
    }
  }

  /** Records PID + OS start time so recovery can tell this process from a recycled PID. */
  private async recordProcess(runId: string, pid: number): Promise<void> {
    const startedAtMs = await processStartTime(pid).catch(() => undefined);
    try {
      this.store.operations.recordProcess({
        runId,
        pid,
        startedAtMs,
        groupId: process.platform === 'win32' ? undefined : String(pid),
        containment: process.platform === 'win32' ? 'JOB_OBJECT+TASKKILL_TREE' : 'PROCESS_GROUP',
        platform: process.platform,
      });
    } catch (err) {
      this.log.warn('failed to record run process', { runId, error: String(err) });
    }
  }

  /** Isolated profiles: import validated changes; anything rejected is a protection violation. */
  private async importFromBoundary(handle: ActiveRun, prepared: PreparedBoundary | undefined): Promise<string[]> {
    if (!prepared) return [];
    const result = await prepared.finish();
    if (!result) return [];
    this.appendEvent(handle, { type: 'CLAUDE_SYSTEM', payload: { subtype: 'isolation_import', imported: result.imported.length, rejected: result.rejected.slice(0, 200) } });
    if (!result.rejected.length) return [];
    const list = result.rejected.slice(0, 10).map((r) => `${r.path} (${r.reason})`).join(', ');
    this.appendEvent(handle, { type: 'SYSTEM_WARNING', payload: { code: 'ISOLATION_IMPORT_REJECTED', message: `${result.rejected.length} change(s) were not imported: ${list}` } });
    return [`isolated changes rejected: ${list}`];
  } // prettier-ignore

  /** A resource limit was hit: audit it once and stop the run (no retry). */
  private flagResource(handle: ActiveRun, v: ResourceViolation): void {
    if (handle.resourceViolation) return;
    handle.resourceViolation = v;
    try {
      this.store.operations.recordResource(handle.runId, 'LIMIT_EXCEEDED', { ...v });
    } catch {
      /* best effort */
    }
    void this.requestStop(handle.runId, 'RESOURCE').catch((err: unknown) =>
      this.log.error('resource stop failed', { runId: handle.runId, error: String(err) }),
    );
  }

  /**
   * DC-V2-02: consumes newly-written denial audit lines, turns each into a typed
   * PERMISSION_DENIAL event, and stops the run after REPEATED_DENIAL_LIMIT denials
   * of the same intent inside a bounded time window (not accumulated forever).
   */
  private pollGuardDenials(handle: ActiveRun, watcher: DenialAuditWatcher, activationMarker: string): void {
    if (!handle.guardActivationSeen && fs.existsSync(activationMarker)) {
      handle.guardActivationSeen = true;
      this.appendEvent(handle, {
        type: 'CLAUDE_SYSTEM',
        payload: { subtype: 'pretool_guard', status: 'VERIFIED_ACTIVE' },
      });
    }
    for (const { record, countForIntent } of watcher.poll()) {
      this.appendEvent(handle, {
        type: 'PERMISSION_DENIAL',
        payload: {
          intent: record.intent,
          reason: record.reason,
          alternative: record.alternative,
          fingerprint: record.fingerprint,
          countForIntent,
          limit: REPEATED_DENIAL_LIMIT,
          windowSeconds: DENIAL_WINDOW_MS / 1000,
        },
      });
      if (countForIntent >= REPEATED_DENIAL_LIMIT) this.flagPolicyViolation(handle, record.intent);
    }
  }

  /** A same-intent denial limit was hit: audit it once and stop the run (no retry). */
  private flagPolicyViolation(handle: ActiveRun, intent: string): void {
    if (handle.policyViolation) return;
    handle.policyViolation = { intent };
    this.appendEvent(handle, {
      type: 'SYSTEM_WARNING',
      payload: {
        code: 'POLICY_DENIAL_LIMIT',
        message: `Run stopped after ${REPEATED_DENIAL_LIMIT} denied commands sharing intent "${intent}" within ${DENIAL_WINDOW_MS / 1000}s; see PERMISSION_DENIAL events for alternatives. No automatic retry.`,
      },
    });
    void this.requestStop(handle.runId, 'POLICY').catch((err: unknown) =>
      this.log.error('policy stop failed', { runId: handle.runId, error: String(err) }),
    );
  }

  /** Periodic workspace/process sampling for an owned run. */
  private startResourceSampling(handle: ActiveRun, cwd: string, pid: number): void {
    const guard = this.deps.resources;
    if (!guard) return;
    let busy = false;
    handle.resourceTimer = setInterval(() => {
      if (busy || handle.finalized || handle.stopReason) return;
      busy = true;
      void (async () => {
        const ws = guard.workspace(cwd);
        const procs = await processTreeSize(pid);
        const v = ws ?? guard.processes(procs);
        try {
          this.store.operations.recordResource(handle.runId, 'SAMPLE', { processes: procs ?? null, events: handle.eventCount ?? 0 });
        } catch {
          /* best effort */
        }
        if (v && !handle.finalized) this.flagResource(handle, v);
      })().finally(() => (busy = false));
    }, guard.limits.sampleMs);
    handle.resourceTimer.unref();
  } // prettier-ignore

  private async execute(
    handle: ActiveRun,
    task: Task,
    project: ProjectConfig,
    req: StartRunRequest,
    executionLimits: ExecutionLimits,
  ): Promise<void> {
    const { runId } = handle;
    const run = this.store.runs.require(runId);
    handle.timeoutTimer = setTimeout(() => {
      void this.requestStop(runId, 'TIMEOUT').catch((err: unknown) =>
        this.log.error('timeout stop failed', { runId, error: String(err) }),
      );
    }, run.timeoutSeconds * 1000);
    handle.timeoutTimer.unref();

    let workspacePath: string | undefined;
    let baseCommit: string | undefined;
    let protectedHeadsBefore: Record<string, string> = {};
    let prepared: PreparedBoundary | undefined;
    let artifactRoot: ArtifactRootResult | undefined;
    try {
      this.store.runs.transition(runId, 'STARTING');

      // Spec drift: the run always uses the imported (approved) snapshot.
      const specFile = path.join(this.deps.config.home, task.specPath);
      if (fs.existsSync(specFile)) {
        const onDisk = hashSpec(normalizeSpec(fs.readFileSync(specFile, 'utf8')));
        if (onDisk !== task.specHash) {
          this.appendEvent(handle, {
            type: 'SYSTEM_WARNING',
            payload: {
              code: 'SPEC_CHANGED_SINCE_IMPORT',
              message: `${task.specPath} changed after import; running the imported version. Re-import to use the new one.`,
              importedHash: task.specHash,
              onDiskHash: onDisk,
            },
          });
        }
      }

      const spec = parseTaskMarkdown(run.taskSpecContent, { specPath: task.specPath, defaultProjectId: task.projectId });
      const conflicts = protectedScopeConflicts(spec.scopePaths ?? [], project.protectedPaths);
      this.appendEvent(handle, {
        type: 'CLAUDE_SYSTEM',
        payload: { subtype: 'execution_policy', ...executionLimits, scopeConflicts: conflicts, contextHintCount: spec.contextFiles?.length ?? 0 },
      });
      if (conflicts.length) throw new DevControlError('PREFLIGHT_BLOCKED', `Declared write scope conflicts with protected paths: ${conflicts.join(', ')}`);
      const preflight = await this.deps.adapter.preflight();
      if (handle.stopReason) return await this.finishWithoutProcess(handle);

      // ---- Workspace isolation: a fresh git worktree per run ----
      if (!(await isGitRepo(project.repoPath))) {
        throw new DevControlError(
          'WORKSPACE_ERROR',
          `Project repository is not a git work tree: ${project.repoPath}`,
        );
      }
      // Phase 4 passes an exact candidate/approved-tip commit; otherwise the project's base ref.
      const baseRef = req.baseCommit ?? project.baseRef ?? 'HEAD';
      baseCommit = await revParse(project.repoPath, baseRef).catch(() => '');
      if (!baseCommit) {
        throw new DevControlError(
          'WORKSPACE_ERROR',
          `Cannot resolve base ref ${baseRef} in ${project.repoPath}`,
        );
      }
      const [repoBranch, repoStatus] = await Promise.all([
        currentBranch(project.repoPath),
        statusPorcelain(project.repoPath),
      ]);
      protectedHeadsBefore = await branchHeads(project.repoPath, project.protectedBranches);
      this.appendEvent(handle, {
        type: 'WORKSPACE_SNAPSHOT',
        payload: {
          phase: 'start',
          repoPath: project.repoPath,
          repoBranch,
          baseRef,
          baseCommit,
          repoDirtyFiles: repoStatus.length,
          repoStatus: repoStatus.slice(0, 200),
          protectedBranchHeads: protectedHeadsBefore,
        },
      });
      if (repoStatus.length > 0) {
        this.appendEvent(handle, {
          type: 'SYSTEM_WARNING',
          payload: {
            code: 'REPO_DIRTY',
            message: `Repository has ${repoStatus.length} uncommitted change(s); they are NOT part of the run worktree (based on ${baseCommit.slice(0, 12)}).`,
          },
        });
      }

      const branchName = `devcontrol/${task.id}/${runId.slice(0, 8)}`;

      workspacePath = path.join(this.deps.config.worktreesDir, project.id, runId);
      assertCleanWorkspaceParents(workspacePath);
      await addWorktree(project.repoPath, workspacePath, branchName, baseCommit);
      this.store.runs.update(runId, { workspacePath, branchName, baseCommit });
      if (handle.stopReason) return await this.finishWithoutProcess(handle);

      // ---- Diagnostic artifact root (DC-V2-03): reserved outside the worktree/.git before
      // Claude starts, so prompt guidance and the final report always describe the same path. ----
      artifactRoot = prepareArtifactRoot(this.deps.config.dataDir, runId);
      this.appendEvent(handle, {
        type: 'CLAUDE_SYSTEM',
        payload: {
          subtype: 'run_artifacts',
          root: artifactRoot.root,
          created: artifactRoot.created,
          ...(artifactRoot.reason ? { reason: artifactRoot.reason } : {}),
          writeAvailability: artifactWriteAvailability().status,
        },
      });
      if (!artifactRoot.created) {
        this.appendEvent(handle, {
          type: 'SYSTEM_WARNING',
          payload: {
            code: 'ARTIFACT_ROOT_UNAVAILABLE',
            message: `Diagnostic artifact directory could not be reserved for this run (${artifactRoot.reason}); it was never available for this run.`,
          },
        });
      }

      // ---- Run preflight (DC-V2-01): use the actual run workspace, after its
      // creation but before boundary setup or any paid Claude invocation. ----
      const runPreflight = computeRunPreflight({
        runId,
        task,
        project,
        branchName,
        baseRef,
        baseCommit,
        env: this.deps.env ?? process.env,
        worktreePath: workspacePath,
      });
      this.appendEvent(handle, {
        type: 'CLAUDE_SYSTEM',
        payload: {
          subtype: 'run_preflight',
          status: runPreflight.status,
          os: runPreflight.os,
          model: runPreflight.model,
          permissionMode: runPreflight.permissionMode,
          allowedTools: runPreflight.allowedTools,
          disallowedTools: runPreflight.disallowedTools,
          verificationCommandNames: runPreflight.verificationCommandNames,
          checks: runPreflight.checks,
        },
      });
      if (runPreflight.blocked) {
        const blockers = runPreflight.checks.filter((c) => c.required && c.status === 'BLOCK');
        throw new DevControlError(
          'PREFLIGHT_BLOCKED',
          `Run preflight failed before Claude was started: ${blockers.map((b) => b.detail).join('; ')}`,
        );
      }

      // ---- PreToolUse execution guard (DC-V2-02): deny a small set of representative,
      // confidently out-of-policy commands (npm test, npx vitest/tsc, curl/wget, git push/reset
      // --hard, and their shell composites) before Claude spends a turn on them. Narrows only:
      // the hook can never return "allow", so a setup failure here must never block the run —
      // it is recorded as a WARN and the run proceeds exactly as it did before DC-V2-02. ----
      let guard: PreparedGuard | undefined;
      try {
        guard = setupPreToolUseGuard({
          dataDir: this.deps.config.dataDir,
          runId,
          policy: buildGuardPolicy(project, workspacePath),
        });
        this.appendEvent(handle, {
          type: 'CLAUDE_SYSTEM',
          payload: { subtype: 'pretool_guard', status: 'SETUP_COMPLETE', denialLimit: REPEATED_DENIAL_LIMIT },
        });
      } catch (err) {
        this.appendEvent(handle, {
          type: 'SYSTEM_WARNING',
          payload: {
            code: 'GUARD_UNAVAILABLE',
            message: `PreToolUse guard could not be set up for this run; continuing without it (no behavior change from before DC-V2-02): ${String((err as Error)?.message ?? err)}`,
          },
        });
      }

      // ---- Execution boundary (Phase 5): host-restricted or verified isolated ----
      const boundary = this.deps.boundary ?? new HostRestrictedBoundary();
      const iso = this.deps.isolation?.() ?? (await boundary.status());
      prepared = await boundary.prepare({
        runId,
        workspace: workspacePath,
        repoPath: project.repoPath,
        baseCommit,
        protectedPaths: project.protectedPaths,
        sandboxRoot: path.join(this.deps.config.dataDir, 'sandboxes'),
        maxImportBytes: this.deps.config.resources.maxWorkspaceMb * 1024 * 1024,
        maxChildProcesses: this.deps.config.resources.maxChildProcesses,
      });
      handle.cleanup = async () => {
        await prepared?.cleanup().catch(() => undefined);
        await guard?.cleanup().catch(() => undefined);
      };
      this.store.operations.attest({
        runId,
        profile: boundary.profile,
        adapter: boundary.adapter,
        verified: iso.verified,
        policy: { ...prepared.policy, available: iso.available },
      });
      this.appendEvent(handle, {
        type: 'CLAUDE_SYSTEM',
        payload: {
          subtype: 'execution_boundary',
          profile: boundary.profile,
          adapter: boundary.adapter,
          verified: iso.verified,
          securitySandbox: boundary.profile === 'ISOLATED' && iso.verified,
          network: iso.network,
          excludedFromInput: prepared.excluded.length,
          ...(boundary.profile === 'HOST_RESTRICTED' ? { warning: iso.reason } : {}),
        },
      });
      await hit(this.deps.failpoints, 'run.before-spawn', { runId });
      if (handle.stopReason) return await this.finishWithoutProcess(handle);

      // ---- Launch Claude ----
      const translator = new ClaudeStreamTranslator();
      const decoder = new JsonLineDecoder();
      const failureMonitor = new RepeatedFailureMonitor();
      const child = await this.deps.adapter.start({
        boundary: { transformEnv: prepared.transformEnv, launch: prepared.launch },
        cwd: canonicalPath(prepared.cwd),
        prompt: buildPrompt({
          task,
          specContent: run.taskSpecContent,
          specHash: run.taskSpecHash,
          branchName,
          protectedPaths: project.protectedPaths,
          executionLimits,
          contextFiles: spec.contextFiles,
          scopePaths: spec.scopePaths,
          independentVerification: project.verification.commands.length > 0,
          permissionGuidance: [buildPermissionGuidance(runPreflight), buildArtifactGuidance(artifactRoot)].join('\n\n'),
          rework: req.rework,
          resume: req.resumeOf
            ? {
                sourceRunId: req.resumeOf.sourceRunId,
                sourceStatus: req.resumeOf.sourceStatus,
                checkpointCommit: req.resumeOf.checkpointCommit,
                changedFiles: req.resumeOf.changedFiles,
              }
            : undefined,
        }),
        model: project.claude.model,
        permissionMode: project.claude.permissionMode,
        allowedTools: project.claude.allowedTools,
        disallowedTools: [...project.claude.disallowedTools, ...protectedPathRules(project.protectedPaths)],
        ...executionLimits,
        passEnv: project.claude.passEnv,
        settingsFile: guard?.settingsFile,
        extraEnv: {
          DEVCONTROL_RUN_ID: runId,
          DEVCONTROL_TASK_ID: task.id,
          DEVCONTROL_PROJECT_ID: project.id,
          ...(guard ? { DEVCONTROL_GUARD_DIR: guard.dir } : {}),
        },
      });
      handle.process = child;
      void this.recordProcess(runId, child.pid);
      this.startResourceSampling(handle, prepared.cwd, child.pid);
      const denialWatcher = guard ? new DenialAuditWatcher(guard.denialsFile) : undefined;
      if (denialWatcher) {
        handle.guardTimer = setInterval(() => this.pollGuardDenials(handle, denialWatcher, guard!.activationMarker), 250);
        handle.guardTimer.unref();
      }
      await hit(this.deps.failpoints, 'run.after-spawn', { runId, pid: child.pid });

      const runStarted: NewRunEvent = {
        type: 'RUN_STARTED',
        payload: {
          pid: child.pid,
          claudeVersion: preflight.version,
          auth: preflight.auth,
          command: child.invocation.command,
          args: child.invocation.args,
          envNames: child.invocation.envNames,
          cwd: child.invocation.cwd,
        },
      };
      if (handle.stopReason) {
        // Stop arrived while spawning: record the process, then stop it right away.
        this.store.runs.update(runId, { pid: child.pid, startedAt: isoNow(this.clock) });
        this.appendEvent(handle, runStarted);
        handle.stopping = stopProcessTree(
          child.pid,
          child.exited,
          this.deps.killer,
          this.deps.config.stopGraceMs,
        );
      } else {
        this.store.runs.transition(runId, 'RUNNING', { pid: child.pid, startedAt: isoNow(this.clock) }, [
          runStarted,
        ]);
      }

      // ---- Pump output ----
      let stderrEvents = 0;
      let stderrTail = '';
      const stderrDecoder = new LineSplitter();
      child.stdout.on('data', (chunk: Buffer) => {
        const events = decoder.push(chunk).flatMap((r) => translator.translate(r));
        this.recordSession(handle, translator);
        this.appendEvents(handle, events);
        for (const event of events) {
          const warning = failureMonitor.observe(event);
          if (warning) this.appendEvent(handle, warning);
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
        const lines = stderrDecoder.push(text);
        for (const line of lines) {
          stderrEvents++;
          if (stderrEvents <= MAX_STDERR_EVENTS)
            this.appendEvent(handle, { type: 'STDERR', payload: { line } });
        }
      });

      const exit = await child.exited;
      if (handle.timeoutTimer) clearTimeout(handle.timeoutTimer);
      if (handle.stopping) await handle.stopping;
      // The hook runs synchronously inside the (now-exited) Claude process, so every denial it
      // could have written is already on disk; this final poll is deterministic, not racy.
      if (denialWatcher) {
        this.pollGuardDenials(handle, denialWatcher, guard!.activationMarker);
        if (!handle.guardActivationSeen) {
          this.appendEvent(handle, {
            type: 'CLAUDE_SYSTEM',
            payload: { subtype: 'pretool_guard', status: 'NOT_OBSERVED' },
          });
        }
      }

      const tailEvents = decoder.end().flatMap((r) => translator.translate(r));
      this.recordSession(handle, translator);
      this.appendEvents(handle, tailEvents);
      for (const event of tailEvents) {
        const warning = failureMonitor.observe(event);
        if (warning) this.appendEvent(handle, warning);
      }
      const lastStderr = stderrDecoder.end();
      if (lastStderr) this.appendEvent(handle, { type: 'STDERR', payload: { line: lastStderr } });
      if (stderrEvents > MAX_STDERR_EVENTS) {
        this.appendEvent(handle, {
          type: 'SYSTEM_WARNING',
          payload: {
            code: 'STDERR_TRUNCATED',
            message: `${stderrEvents - MAX_STDERR_EVENTS} stderr lines not stored`,
          },
        });
      }

      const importViolations = await this.importFromBoundary(handle, prepared);
      const violations = [
        ...importViolations,
        ...(await this.collectWorkspaceChanges(
          handle,
          project,
          workspacePath,
          baseCommit,
          protectedHeadsBefore,
        )),
      ];
      this.reportArtifactManifest(handle, artifactRoot);
      await hit(this.deps.failpoints, 'run.after-file-change', { runId });
      await this.finalizeAfterExit(handle, exit, translator, stderrTail, violations);
    } catch (err) {
      const error =
        err instanceof DevControlError
          ? err
          : new DevControlError('INTERNAL', (err as Error)?.message ?? String(err));
      this.log.warn('run failed before completion', { runId, code: error.code, error: error.message });
      if (handle.process && !handle.finalized) {
        // Never leave a process behind on an internal error.
        await stopProcessTree(handle.process.pid, handle.process.exited, this.deps.killer, 0).catch(
          () => undefined,
        );
      }
      if (workspacePath && baseCommit && fs.existsSync(workspacePath)) {
        await this.collectWorkspaceChanges(
          handle,
          project,
          workspacePath,
          baseCommit,
          protectedHeadsBefore,
        ).catch(() => undefined);
        this.reportArtifactManifest(handle, artifactRoot);
      }
      if (handle.stopReason && !handle.process) {
        await this.finishWithoutProcess(handle);
      } else {
        this.finalize(
          handle,
          'FAILED',
          { errorCode: error.code, errorMessage: error.message },
          {
            type: 'RUN_FAILED',
            payload: { errorCode: error.code, message: error.message },
          },
        );
      }
    }
  }

  private recordSession(handle: ActiveRun, translator: ClaudeStreamTranslator): void {
    if (!translator.sessionId) return;
    try {
      const run = this.store.runs.require(handle.runId);
      if (run.claudeSessionId !== translator.sessionId) {
        this.store.runs.update(handle.runId, { claudeSessionId: translator.sessionId });
      }
    } catch (err) {
      this.log.error('failed to record session id', { runId: handle.runId, error: String(err) });
    }
  }

  /** Records file changes and returns protection violations (empty when clean). */
  private async collectWorkspaceChanges(
    handle: ActiveRun,
    project: ProjectConfig,
    workspacePath: string,
    baseCommit: string,
    protectedHeadsBefore: Record<string, string>,
  ): Promise<string[]> {
    const violations: string[] = [];
    try {
      const changes = await collectChanges(workspacePath, baseCommit, project.protectedPaths);
      this.store.runs.saveChanges({
        runId: handle.runId,
        baseCommit,
        ...changes,
        collectedAt: isoNow(this.clock),
      });
      this.appendEvents(
        handle,
        changes.files.map((f) => ({ type: 'FILE_CHANGED' as RunEventType, payload: f })),
      );
      const protectedFiles = changes.files.filter((f) => f.protectedPathViolation).map((f) => f.path);
      if (protectedFiles.length) violations.push(`protected paths modified: ${protectedFiles.join(', ')}`);
      if (handle.parallelWrites) {
        const outside = changes.files.flatMap(f => [f.path, ...(f.oldPath ? [f.oldPath] : [])])
          .filter(p => !handle.parallelWrites?.includes(p));
        if (outside.length) violations.push(`parallel scope exceeded: ${outside.join(', ')}`);
      }
      // DC-V2-03: shown, never hidden, never auto-removed/auto-reverted, and never a violation by
      // itself — a conservative heuristic can be wrong, so a human decides what to do about it.
      const suspected = changes.files.filter((f) => f.suspectedArtifact);
      if (suspected.length) {
        this.appendEvent(handle, {
          type: 'SYSTEM_WARNING',
          payload: {
            code: 'SUSPECTED_ARTIFACT',
            message: `${suspected.length} new file(s) look like diagnostic/investigation byproducts rather than deliverable changes; review before merging: ${suspected.slice(0, 20).map((f) => `${f.path} (${f.suspectedArtifact?.reason})`).join('; ')}`,
          },
        });
      }
      this.appendEvent(handle, {
        type: 'WORKSPACE_SNAPSHOT',
        payload: {
          phase: 'end',
          workspacePath,
          headCommit: changes.headCommit,
          filesChanged: changes.files.length,
          diffTruncated: changes.diffTruncated,
        },
      });
    } catch (err) {
      if (handle.parallelWrites) violations.push('parallel scope could not be verified');
      this.appendEvent(handle, {
        type: 'SYSTEM_WARNING',
        payload: { code: 'CHANGE_COLLECTION_FAILED', message: String((err as Error).message ?? err) },
      });
    }
    try {
      const after = await branchHeads(project.repoPath, project.protectedBranches);
      const moved = Object.keys({ ...protectedHeadsBefore, ...after }).filter(
        (b) => protectedHeadsBefore[b] !== after[b],
      );
      if (moved.length) violations.push(`protected branches changed: ${moved.join(', ')}`);
    } catch (err) {
      this.appendEvent(handle, {
        type: 'SYSTEM_WARNING',
        payload: { code: 'BRANCH_CHECK_FAILED', message: String((err as Error).message ?? err) },
      });
    }
    for (const v of violations) {
      this.appendEvent(handle, {
        type: 'SYSTEM_WARNING',
        payload: { code: 'PROTECTION_VIOLATION', message: v },
      });
    }
    return violations;
  }

  /** DC-V2-03: mechanical record of the run's diagnostic artifact directory, never its own violation. */
  private reportArtifactManifest(handle: ActiveRun, artifactRoot: ArtifactRootResult | undefined): void {
    if (!artifactRoot?.created) return;
    const manifest = collectArtifactManifest(artifactRoot.root);
    this.appendEvent(handle, {
      type: 'CLAUDE_SYSTEM',
      payload: {
        subtype: 'run_artifacts_summary',
        root: manifest.root,
        fileCount: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        truncated: manifest.truncated,
        withinLimits: manifest.withinLimits,
        rejectedEntries: manifest.rejectedEntries.slice(0, 50),
      },
    });
    if (!manifest.withinLimits) {
      this.appendEvent(handle, {
        type: 'SYSTEM_WARNING',
        payload: {
          code: 'ARTIFACT_LIMIT_EXCEEDED',
          message: `Diagnostic artifact directory exceeded its bounds (files=${manifest.fileCount}, bytes=${manifest.totalBytes}); review ${manifest.root} manually.`,
        },
      });
    }
  }

  private async finalizeAfterExit(
    handle: ActiveRun,
    exit: ClaudeExit,
    translator: ClaudeStreamTranslator,
    stderrTail: string,
    violations: string[],
  ): Promise<void> {
    const exitFields = { exitCode: exit.code ?? undefined, signal: exit.signal ?? undefined };
    const summary = {
      ...exitFields,
      result: translator.result,
      sessionId: translator.sessionId,
      stream: translator.stats,
    };
    if (handle.stopReason) {
      const status = terminalStatusForStop[handle.stopReason];
      const type: RunEventType =
        status === 'TIMED_OUT'
          ? 'RUN_TIMED_OUT'
          : status === 'CANCELLED'
            ? 'RUN_CANCELLED'
            : status === 'FAILED'
              ? 'RUN_FAILED'
              : 'RUN_INTERRUPTED';
      const message = this.stopMessage(handle);
      const errorCode =
        handle.stopReason === 'RESOURCE'
          ? 'RESOURCE_LIMIT'
          : handle.stopReason === 'POLICY'
            ? 'POLICY_DENIAL_LIMIT'
            : `STOPPED_${handle.stopReason}`;
      this.finalize(
        handle,
        status,
        { ...exitFields, errorCode, errorMessage: message },
        {
          type,
          payload: { ...summary, reason: handle.stopReason, message },
        },
      );
      return;
    }

    let failure: { code: string; message: string } | undefined;
    const result = translator.result;
    if (violations.length) failure = { code: 'PROTECTION_VIOLATION', message: violations.join('; ') };
    else if (!result && exit.code === 0)
      failure = { code: 'NO_RESULT', message: 'Claude exited without a result message' };
    else if (result?.subtype === 'error_max_turns') {
      failure = { code: 'CLAUDE_TURN_LIMIT', message: 'Claude reached its turn ceiling. Existing changes are preserved; inspect or independently verify them before an explicitly approved resume.' };
    } else if (result?.subtype === 'error_max_budget_usd') {
      failure = { code: 'CLAUDE_BUDGET_LIMIT', message: 'Claude reached its native spend ceiling. Existing changes are preserved; inspect or independently verify them before an explicitly approved resume.' };
    } else if (result?.isError) {
      const text = `${result.subtype ?? ''} ${result.result ?? ''}`;
      failure = /auth|login|api key|unauthori[sz]ed|401/i.test(text)
        ? {
            code: 'CLAUDE_AUTH_FAILED',
            message: `Claude authentication failed: ${(result.result ?? '').slice(0, 500)}`,
          }
        : {
            code: 'CLAUDE_ERROR_RESULT',
            message: `Claude reported an error (${result.subtype}): ${(result.result ?? '').slice(0, 500)}`,
          };
    } else if (exit.code !== 0) {
      failure = {
        code: 'NONZERO_EXIT',
        message: `Claude exited with ${exit.code === null ? `signal ${exit.signal}` : `code ${exit.code}`}${stderrTail.trim() ? `: ${redactString(stderrTail.trim()).slice(-500)}` : ''}`,
      };
    }
    if (handle.droppedEvents > 0) {
      this.appendEvent(handle, {
        type: 'SYSTEM_WARNING',
        payload: { code: 'EVENTS_DROPPED', message: `${handle.droppedEvents} event(s) could not be stored` },
      });
    }

    if (failure) {
      this.finalize(
        handle,
        'FAILED',
        { ...exitFields, errorCode: failure.code, errorMessage: failure.message },
        {
          type: 'RUN_FAILED',
          payload: { ...summary, errorCode: failure.code, message: failure.message },
        },
      );
    } else {
      this.finalize(handle, 'SUCCEEDED', exitFields, { type: 'RUN_FINISHED', payload: summary });
    }
  }

  /** Terminal bookkeeping when a stop arrived before Claude was launched. */
  private async finishWithoutProcess(handle: ActiveRun): Promise<void> {
    const reason = handle.stopReason ?? 'USER';
    const status = terminalStatusForStop[reason];
    const type: RunEventType =
      status === 'TIMED_OUT'
        ? 'RUN_TIMED_OUT'
        : status === 'CANCELLED'
          ? 'RUN_CANCELLED'
          : status === 'FAILED'
            ? 'RUN_FAILED'
            : 'RUN_INTERRUPTED';
    const message = `${this.stopMessage(handle)} (before Claude was launched)`;
    this.finalize(
      handle,
      status,
      {
        errorCode:
          reason === 'RESOURCE' ? 'RESOURCE_LIMIT' : reason === 'POLICY' ? 'POLICY_DENIAL_LIMIT' : `STOPPED_${reason}`,
        errorMessage: message,
      },
      {
        type,
        payload: { reason, message, beforeLaunch: true },
      },
    );
  }

  private stopMessage(handle: ActiveRun): string {
    switch (handle.stopReason) {
      case 'TIMEOUT':
        return `Run exceeded its time limit of ${this.store.runs.require(handle.runId).timeoutSeconds}s`;
      case 'SHUTDOWN':
        return 'Interrupted by daemon shutdown';
      case 'RESOURCE':
        return `Stopped by a resource limit: ${handle.resourceViolation?.detail ?? 'limit exceeded'} (no automatic retry)`;
      case 'POLICY':
        return `Stopped after ${REPEATED_DENIAL_LIMIT} denied commands sharing intent "${handle.policyViolation?.intent ?? 'unknown'}" within ${DENIAL_WINDOW_MS / 1000}s (no automatic retry)`;
      default:
        return 'Stopped by user request';
    }
  }

  /**
   * Single exit point: run -> terminal status and task -> AWAITING_REVIEW (success) or READY,
   * atomically. Idempotent: a second call is ignored, so duplicate exit/terminal signals
   * can never record two outcomes.
   */
  private finalize(
    handle: ActiveRun,
    status: RunStatus,
    fields: { exitCode?: number; signal?: string; errorCode?: string; errorMessage?: string },
    terminalEvent: NewRunEvent,
  ): void {
    if (handle.finalized) {
      this.log.warn('ignoring duplicate finalize', { runId: handle.runId, status });
      return;
    }
    handle.finalized = true;
    const attempt = () =>
      this.store.transaction(() => {
        const run = this.store.runs.require(handle.runId);
        if (isTerminalRunStatus(run.status)) return run;
        this.store.runs.transition(handle.runId, status, { ...fields, endedAt: isoNow(this.clock) }, [
          terminalEvent,
        ]);
        const task = this.store.tasks.get(run.projectId, run.taskId);
        if (task?.status === 'IN_PROGRESS') {
          this.store.tasks.setStatus(
            run.projectId,
            run.taskId,
            status === 'SUCCEEDED' ? 'AWAITING_REVIEW' : 'READY',
          );
        }
        return run;
      });
    try {
      attempt();
    } catch (err) {
      if (err instanceof InvalidTransitionError) {
        this.log.warn('finalize skipped', { runId: handle.runId, error: err.message });
        return;
      }
      // Storage failure: the run stays active in the DB and is reconciled as INTERRUPTED on next start.
      this.log.error('failed to finalize run', { runId: handle.runId, status, error: String(err) });
      throw err;
    }
    this.log.info('run finished', { runId: handle.runId, status });
  }

  // -------------------------------------------------------------------------
  // Stop / timeout / shutdown
  // -------------------------------------------------------------------------

  /** Human stop: needs no approval from any model, and never triggers a retry. */
  async stopRun(ref: string): Promise<StopRunResult> {
    const run = this.store.runs.resolve(ref);
    return this.requestStop(run.id, 'USER');
  }

  private async requestStop(runId: string, reason: StopReason): Promise<StopRunResult> {
    const run = this.store.runs.require(runId);
    if (isTerminalRunStatus(run.status)) return { run, result: 'already-finished' };
    const handle = this.active.get(runId);
    if (run.status === 'STOPPING' || handle?.stopReason) {
      return { run, result: 'already-stopping' };
    }
    if (!handle) {
      // Active in the DB but not owned by this daemon (stale): close it out directly.
      const updated = this.store.transaction(() => {
        const r = this.store.runs.transition(
          runId,
          'INTERRUPTED',
          {
            endedAt: isoNow(this.clock),
            stopReason: storedStopReason(reason),
            errorCode: 'ORPHANED',
            errorMessage: 'Run was not owned by the running daemon',
          },
          [{ type: 'RUN_INTERRUPTED', payload: { reason, orphaned: true } }],
        );
        const task = this.store.tasks.get(r.projectId, r.taskId);
        if (task?.status === 'IN_PROGRESS') this.store.tasks.setStatus(r.projectId, r.taskId, 'READY');
        return r;
      });
      return { run: updated, result: 'already-finished' };
    }

    handle.stopReason = reason;
    const updated = this.store.runs.transition(runId, 'STOPPING', { stopReason: storedStopReason(reason) }, [
      { type: 'STOP_REQUESTED', payload: { reason, graceMs: this.deps.config.stopGraceMs } },
    ]);
    this.log.info('stop requested', { runId, reason });
    if (handle.process && !handle.stopping) {
      handle.stopping = stopProcessTree(
        handle.process.pid,
        handle.process.exited,
        this.deps.killer,
        this.deps.config.stopGraceMs,
      ).then((outcome) => {
        this.appendEvent(handle, {
          type: 'CLAUDE_SYSTEM',
          payload: { subtype: 'process_stopped', ...outcome },
        });
        return outcome;
      });
    }
    return { run: updated, result: 'stopping' };
  }

  /** Stops every owned run (marked INTERRUPTED) and waits for them, bounded by `timeoutMs`. */
  async shutdown(timeoutMs = 30_000): Promise<void> {
    this.shuttingDown = true;
    const handles = [...this.active.values()];
    await Promise.all(handles.map((h) => this.requestStop(h.runId, 'SHUTDOWN').catch(() => undefined)));
    await Promise.race([
      Promise.all(handles.map((h) => h.done)),
      new Promise((r) => setTimeout(r, timeoutMs).unref()),
    ]);
  }

  // -------------------------------------------------------------------------
  // Crash recovery
  // -------------------------------------------------------------------------

  /**
   * Called once at daemon start. Any run still active in the DB lost its owner (the previous
   * daemon died). A still-running process is killed only when its PID **and** OS start time
   * match what this daemon recorded at spawn; a recycled or unverifiable PID is never killed
   * (it is reported as an incident instead). File changes are kept, the run becomes
   * INTERRUPTED, and nothing is restarted automatically.
   */
  async recoverInterruptedRuns(): Promise<Run[]> {
    const recovered: Run[] = [];
    for (const run of this.store.runs.listActive()) {
      if (this.active.has(run.id)) continue;
      const events: NewRunEvent[] = [];
      const proc = this.store.operations.process(run.id);
      const pid = proc?.pid ?? run.pid;
      if (pid) {
        const own = await verifyOwnership(pid, proc?.startedAtMs);
        const incident = (severity: 'INFO' | 'WARN' | 'BLOCK', detail: Record<string, unknown>) =>
          this.store.operations.recordIncident({ kind: 'ORPHAN_RUN_PROCESS', severity, subject: run.id, detail: { pid, ownership: own.state, ...detail }, dedupeKey: `orphan-process:${run.id}` });
        if (own.state === 'OWNED') {
          await this.deps.killer.kill(pid);
          events.push({ type: 'SYSTEM_WARNING', payload: { code: 'ORPHAN_KILLED', pid, ownership: 'verified (pid + start time)' } });
          incident('INFO', { action: 'killed the verified orphan process tree' });
        } else if (own.state === 'REUSED') {
          events.push({ type: 'SYSTEM_WARNING', payload: { code: 'ORPHAN_PID_REUSED', message: `pid ${pid} now belongs to another process (start time differs); not killed` } });
          incident('WARN', { action: 'not killed (PID reused)' });
        } else if (own.state === 'UNVERIFIABLE') {
          events.push({ type: 'SYSTEM_WARNING', payload: { code: 'ORPHAN_UNVERIFIED', message: `pid ${pid} is alive but cannot be proven to be this run's process (${own.reason}); not killed — check it manually` } });
          incident('BLOCK', { action: 'not killed (ownership unverifiable); check manually', reason: own.reason });
        }
      } // prettier-ignore
      let project: ProjectConfig | undefined;
      try {
        project = this.projectConfig(run.projectId);
      } catch {
        project = undefined;
      }
      if (project && run.workspacePath && run.baseCommit && fs.existsSync(run.workspacePath)) {
        const tmpHandle: ActiveRun = {
          runId: run.id,
          finalized: false,
          droppedEvents: 0,
          done: Promise.resolve(),
        };
        await this.collectWorkspaceChanges(tmpHandle, project, run.workspacePath, run.baseCommit, {});
      }
      try {
        const updated = this.store.transaction(() => {
          const r = this.store.runs.transition(
            run.id,
            'INTERRUPTED',
            {
              endedAt: isoNow(this.clock),
              errorCode: 'DAEMON_RESTART',
              errorMessage: `Daemon restarted while the run was ${run.status}`,
            },
            [
              ...events,
              { type: 'RUN_INTERRUPTED', payload: { reason: 'DAEMON_RESTART', previousStatus: run.status } },
            ],
          );
          const task = this.store.tasks.get(r.projectId, r.taskId);
          if (task?.status === 'IN_PROGRESS') this.store.tasks.setStatus(r.projectId, r.taskId, 'READY');
          return r;
        });
        recovered.push(updated);
        this.log.warn('recovered interrupted run', { runId: run.id, previousStatus: run.status });
      } catch (err) {
        this.log.error('failed to recover run', { runId: run.id, error: String(err) });
      }
    }
    return recovered;
  }
}

/** Splits a text stream into lines (handles CRLF and partial lines). */
class LineSplitter {
  private buf = '';
  push(text: string): string[] {
    this.buf += text;
    const parts = this.buf.split(/\r?\n/);
    this.buf = parts.pop() ?? '';
    return parts.filter((l) => l.trim() !== '');
  }
  end(): string {
    const rest = this.buf.trim();
    this.buf = '';
    return rest;
  }
}
