import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import type { AppConfig } from '../config/schema.js';
import { RUN_EVENT_TYPES } from '../domain/event.js';
import { CRITERION_VERDICTS } from '../domain/operator-action.js';
import { TASK_STATUSES } from '../domain/task.js';
import { limitText, splitDiff } from '../git/diff-split.js';
import { ClaudeCliAdapter, type ClaudeAdapter } from '../runner/claude-adapter.js';
import { defaultTreeKiller, type ProcessTreeKiller } from '../runner/process-manager.js';
import { ExecutionService } from '../services/execution-service.js';
import { ProjectPlanExecutor } from '../services/project-plan-executor.js';
import { loadProjectConfig, syncProjects } from '../services/project-service.js';
import { QueryService } from '../services/query-service.js';
import { MAX_NOTE_LENGTH, TaskService } from '../services/task-service.js';
import { Store } from '../storage/store.js';
import { ConflictError, DevControlError, NotFoundError, ValidationError } from '../util/errors.js';
import { createLogger, type Logger } from '../util/logger.js';
import { registerSecretsFromEnv } from '../util/redact.js';
import { formatZodIssues } from '../util/zod.js';
import { acquireDaemonLock, type DaemonInfo, removeDaemonInfo, writeDaemonInfo } from './info.js';
import {
  DEFAULT_SSE_OPTIONS,
  resumeCursor,
  type SseOptions,
  streamPlanEvents,
  streamRunEvents,
} from './sse.js';
import { AutomationCoordinator } from '../automation/coordinator.js';
import { createBoundary, type ExecutionBoundary, type IsolationStatus } from '../isolation/boundary.js';
import type { Failpoints } from '../reliability/failpoints.js';
import { OperationsService } from '../reliability/operations.js';
import { reconcileOnStartup } from '../reliability/recovery.js';
import { type DiskProbe, ResourceGuard } from '../reliability/resource-guard.js';
import { DEVCONTROL_VERSION } from '../util/version.js';
import { AUTOMATION_MODES, PLAN_STATUSES } from '../automation/domain.js';
import { loadSupervisorConfig, supervisorEnv, type SupervisorConfig } from '../supervisor/config.js';
import type { FakeSupervisorAdapter } from '../supervisor/fake-adapter.js';
import { ProjectChatService } from '../supervisor/project-chat-service.js';
import { ReviewService } from '../supervisor/review-service.js';

/** v2 = v1 + task detail/decisions, SSE, changes, per-file diff, UI summary. v1 routes are unchanged. */
/** v2 Phase 2 · v3 Supervisor · v4 automation. Older routes are unchanged. */
export const API_VERSION = 5;

export const MAX_SSE_CLIENTS = 64;
export const FILE_DIFF_MAX_BYTES = 512 * 1024;
export const FILE_DIFF_MAX_LINES = 5000;

export type DaemonOptions = {
  config: AppConfig;
  adapter?: ClaudeAdapter;
  killer?: ProcessTreeKiller;
  logger?: Logger;
  /** Overrides config.port (0 = ephemeral). */
  port?: number;
  /** Environment for Claude processes (default: process.env). Secret-looking values are registered for redaction. */
  env?: NodeJS.ProcessEnv;
  /** SSE tuning (tests use short heartbeats). */
  sse?: Partial<SseOptions>;
  /** Phase 3 Supervisor settings (default: from env + `<home>/.env`). */
  supervisor?: SupervisorConfig;
  /** Tests: fake SDK transport for the real OpenAI adapter (no network). */
  openaiFetch?: typeof fetch;
  openaiTimeoutMs?: number;
  fakeSupervisor?: FakeSupervisorAdapter;
  /** Phase 4: overrides config.automationEnabled (tests). */
  automationEnabled?: boolean;
  /** Phase 4: reconcile timer (ms); 0 = event-driven only. */
  automationTickMs?: number;
  /** Phase 4: clock for delegation expiry (tests). */
  now?: () => number;
  /** Called after an HTTP shutdown request finished stopping the daemon. */
  onShutdown?: () => void;
  /** Phase 5: execution boundary (default from DEVCONTROL_ISOLATION). Tests inject one. */
  isolation?: ExecutionBoundary;
  /** Phase 5: test-only fault injection (no runtime/config switch exists). */
  failpoints?: Failpoints;
  /** Phase 5: free-disk probe (tests simulate a full disk). */
  diskProbe?: DiskProbe;
};

const ActorSchema = z.enum(['dashboard', 'api']).default('api');

const StartRunBody = z
  .object({
    task: z.string().min(1),
    project: z.string().min(1).optional(),
    parallel: z.boolean().optional(),
    timeoutSeconds: z
      .number()
      .int()
      .positive()
      .max(7 * 24 * 3600)
      .optional(),
  })
  .strict();

const DecisionBody = z
  .object({
    project: z.string().min(1).optional(),
    /** Explicit human confirmation; the UI sends it only after a confirmation dialog. */
    confirm: z.literal(true, { error: 'confirm: true is required (explicit human confirmation)' }),
    actor: ActorSchema,
    reason: z.string().max(MAX_NOTE_LENGTH).optional(),
  })
  .strict();

const NoteBody = z
  .object({
    project: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    text: z.string().min(1).max(MAX_NOTE_LENGTH),
    actor: ActorSchema,
  })
  .strict();

const CriterionBody = z
  .object({
    project: z.string().min(1).optional(),
    runId: z.string().min(1),
    index: z.number().int().min(0),
    verdict: z.enum(CRITERION_VERDICTS),
    actor: ActorSchema,
  })
  .strict();

const ActorOnly = { actor: z.enum(['dashboard', 'api']).default('api') };
const CommandBody = z
  .object({
    confirm: z.boolean().optional(),
    idempotencyKey: z.string().min(8).max(100).optional(),
    expectedVersion: z.number().int().positive().optional(),
    ...ActorOnly,
  })
  .strict();
const CreatePlanBody = z
  .object({
    projectId: z.string().min(1),
    taskIds: z.array(z.string().min(1)).min(1).max(20),
    mode: z.enum(AUTOMATION_MODES).default('OFF'),
    limits: z.record(z.string(), z.unknown()).optional(),
    ...ActorOnly,
  })
  .strict();
const PromoteBody = CommandBody.extend({
  taskId: z.string().min(1),
  candidateCommit: z.string().regex(/^[0-9a-f]{40}$/),
}).strict();
const DelegationScopeBody = {
  allowedPaths: z.array(z.string().min(1).max(200)).max(50).optional(),
  allowedExtensions: z.array(z.string().min(1).max(20)).max(50).optional(),
  maxInputBytes: z.number().int().positive().optional(),
  dataKinds: z.array(z.enum(['spec', 'diff', 'check', 'event', 'note', 'claim'])).optional(),
  maxAutoReviewsPerPlan: z.number().int().min(1).max(2).optional(),
  maxAutoReviewsPerTask: z.number().int().min(1).max(2).optional(),
  maxClaudeRunsPerTask: z.number().int().min(1).max(2).optional(),
  maxDollarReservation: z.number().positive().optional(),
  expiresInHours: z.number().positive().max(24).optional(),
};
const DelegationPreviewBody = z.object(DelegationScopeBody).strict();
const DelegationCreateBody = CommandBody.extend({
  ...DelegationScopeBody,
  confirmationPhrase: z.string().max(200),
}).strict();

const BackupCreateBody = z
  .object({
    confirm: z.boolean().optional(),
    idempotencyKey: z.string().min(8).max(100).optional(),
    actor: z.enum(['dashboard', 'api']).default('api'),
  })
  .strict();

const SubmitBody = z
  .object({
    /** The human saw the manifest and agreed to (external) transfer. */
    confirmExternalTransfer: z.boolean(),
    /** Hash of the manifest the human saw; must match the current evidence. */
    manifestHash: z.string().regex(/^[0-9a-f]{64}$/),
    idempotencyKey: z.string().min(8).max(100),
    actor: z.enum(['dashboard', 'api']).default('api'),
  })
  .strict();
const DisableBody = z
  .object({
    confirm: z.literal(true, { error: 'confirm: true is required' }),
    actor: z.enum(['dashboard', 'api']).default('api'),
    reason: z.string().max(400).optional(),
  })
  .strict();
const ChecksBody = z.object({ actor: z.enum(['dashboard', 'api']).default('api') }).strict();
const VerifyIndependentBody = z
  .object({
    /** Explicit human acknowledgement that commands execute on this host (HOST_RESTRICTED is not a sandbox). */
    confirm: z.literal(true, { error: 'confirm: true is required (HOST_RESTRICTED is not a sandbox)' }),
    actor: ActorSchema,
  })
  .strict();
const ResumeBody = z
  .object({
    /** Explicit human confirmation; a dry-run preview never reaches this route. */
    confirm: z.literal(true, { error: 'confirm: true is required (explicit human confirmation)' }),
    actor: ActorSchema,
  })
  .strict();
const TaskPreviewBody = z
  .object({
    kind: z.enum(['ASK', 'PROPOSE']),
    project: z.string().optional(),
    runId: z.string().optional(),
    text: z.string().min(1).max(1000),
  })
  .strict();
const ChatFields = { text: z.string().min(1).max(1000), intent: z.enum(['CHAT', 'PLAN']).optional(), contextFiles: z.array(z.string().min(1).max(240)).max(3).optional() };
const ChatPreviewBody = z.object(ChatFields).strict();
const ChatSendBody = SubmitBody.extend(ChatFields).strict();
const ProjectPlanApproveBody = z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.boolean(), actor: z.enum(['dashboard','api','cli']) });

const statusFor = (err: DevControlError): number =>
  ({ NOT_FOUND: 404, VALIDATION_ERROR: 400, CONFLICT: 409, INVALID_TRANSITION: 409 })[err.code as string] ??
  500;

type Ctx = {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: Record<string, string>;
  q: URLSearchParams;
  send: (status: number, body: unknown) => void;
};
type Route = { method: string; pattern: RegExp; keys: string[]; handler: (ctx: Ctx) => Promise<void> | void };

function route(method: string, path: string, handler: Route['handler']): Route {
  const keys: string[] = [];
  const pattern = new RegExp(
    '^' +
      path.replace(/:([a-zA-Z]+)/g, (_, k: string) => {
        keys.push(k);
        return '([^/]+)';
      }) +
      '$',
  );
  return { method, pattern, keys, handler };
}

function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ValidationError(`Invalid request:\n${formatZodIssues(parsed.error)}`);
  return parsed.data;
}

const intParam = (q: URLSearchParams, name: string, fallback: number, max: number): number => {
  const raw = q.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) throw new ValidationError(`${name} must be a non-negative integer`);
  return Math.min(Number(raw), max);
};

/**
 * The long-lived owner of all Claude processes. Exposes a small JSON API on 127.0.0.1 only,
 * protected by a random per-boot bearer token stored in data/daemon.json (mode 0600).
 */
export class Daemon {
  readonly instanceId = crypto.randomUUID();
  readonly token = crypto.randomBytes(24).toString('hex');
  readonly startedAt = new Date().toISOString();
  readonly store: Store;
  readonly service: ExecutionService;
  readonly tasks: TaskService;
  readonly queries: QueryService;
  readonly reviews: ReviewService;
  readonly projectChat: ProjectChatService;
  readonly planExecutor: ProjectPlanExecutor;
  readonly automation: AutomationCoordinator;
  readonly ops: OperationsService;
  readonly boundary: ExecutionBoundary;
  private isolationStatus?: IsolationStatus;
  private server?: http.Server;
  private lock?: { release(): void };
  private stopping?: Promise<void>;
  private sseClients = 0;
  private readonly sseOptions: SseOptions;
  private readonly log: Logger;
  private readonly routes: Route[];

  private constructor(private readonly opts: DaemonOptions) {
    this.log = opts.logger ?? createLogger(opts.config.logLevel);
    this.store = Store.open(opts.config.dbPath);
    this.boundary = opts.isolation ?? createBoundary(opts.config.isolation, opts.env ?? process.env);
    const resources = new ResourceGuard(opts.config, opts.diskProbe);
    const supervisor =
      opts.supervisor ?? loadSupervisorConfig(supervisorEnv(opts.config.home, opts.env ?? process.env));
    this.service = new ExecutionService({
      boundary: this.boundary,
      isolation: () => this.isolationStatus,
      resources,
      failpoints: opts.failpoints,
      store: this.store,
      config: opts.config,
      adapter:
        opts.adapter ??
        new ClaudeCliAdapter({
          claudePath: opts.config.claudePath,
          skipAuthCheck: opts.config.skipAuthCheck,
          env: opts.env,
        }),
      killer: opts.killer ?? defaultTreeKiller(),
      logger: this.log,
    });
    this.tasks = new TaskService(this.store);
    this.queries = new QueryService(this.store);
    this.reviews = new ReviewService({
      failpoints: opts.failpoints,
      store: this.store,
      config: opts.config,
      supervisor,
      loadProject: (id) => loadProjectConfig(opts.config, id),
      logger: this.log,
      openaiFetch: opts.openaiFetch,
      openaiTimeoutMs: opts.openaiTimeoutMs,
      fake: opts.fakeSupervisor,
    });
    this.projectChat = new ProjectChatService({
      failpoints: opts.failpoints,
      store: this.store,
      config: opts.config,
      supervisor,
      loadProject: (id) => loadProjectConfig(opts.config, id),
      logger: this.log,
      openaiFetch: opts.openaiFetch,
      openaiTimeoutMs: opts.openaiTimeoutMs,
      fake: this.reviews.fake,
    });
    this.automation = new AutomationCoordinator({
      store: this.store,
      config: opts.config,
      execution: this.service,
      reviews: this.reviews,
      loadProject: (id) => loadProjectConfig(opts.config, id),
      logger: this.log,
      // DEVCONTROL_AUTOMATION from the real environment, else from <home>/.env (env wins).
      enabled:
        opts.automationEnabled ??
        supervisorEnv(opts.config.home, opts.env ?? process.env).DEVCONTROL_AUTOMATION === 'on',
      tickMs: opts.automationTickMs,
      now: opts.now,
      isolation: () => this.isolationStatus,
      failpoints: opts.failpoints,
      maintenance: () => Boolean(this.ops?.maintenance),
    });
    this.planExecutor = new ProjectPlanExecutor({ store:this.store, config:opts.config, execution:this.service,
      loadProject:(id) => loadProjectConfig(opts.config,id), enabled:this.automation.enabled,
      maintenance:() => Boolean(this.ops?.maintenance) });
    this.ops = new OperationsService({
      store: this.store,
      config: opts.config,
      env: opts.env ?? process.env,
      logger: this.log,
      projects: () => this.store.projects.list().map((p) => loadProjectConfig(opts.config, p.id)),
      isolation: () => this.isolationStatus,
      resources,
      supervisorStatus: () => this.reviews.status(),
      ledgerPath: supervisor.ledgerPath,
      activeWork: () => [
        ...this.store.runs.listActive().map((r) => `run ${r.id}`),
        ...(this.planExecutor.active() ? ['project plan execution'] : []),
        ...this.store.reviews.list({ active: true }).map((r) => `GPT request ${r.id}`),
      ],
      daemon: () => ({
        pid: process.pid,
        port: this.port,
        apiVersion: API_VERSION,
        startedAt: this.startedAt,
      }),
      version: DEVCONTROL_VERSION,
      failpoints: opts.failpoints,
      diskProbe: opts.diskProbe,
    });
    this.service.setStartGuard((task, req) => {
      this.ops.assertNotMaintenance('starting runs');
      this.automation.startGuard(task, req);
      this.planExecutor.startGuard(task,req);
    });
    this.sseOptions = {
      ...DEFAULT_SSE_OPTIONS,
      heartbeatMs: opts.config.sseHeartbeatMs,
      ...opts.sse,
    };
    this.routes = this.buildRoutes();
  }

  static async start(opts: DaemonOptions): Promise<Daemon> {
    registerSecretsFromEnv(opts.env ?? process.env);
    const lock = acquireDaemonLock(opts.config);
    if ('heldBy' in lock) {
      throw new ConflictError(`A DevControl daemon is already running (pid ${lock.heldBy})`, {
        pid: lock.heldBy,
      });
    }
    let daemon: Daemon | undefined;
    try {
      daemon = new Daemon(opts);
      daemon.lock = lock;
      const sync = syncProjects(daemon.store, opts.config);
      for (const e of sync.errors) daemon.log.warn('invalid project config', e);
      daemon.isolationStatus = await daemon.boundary.status();
      if (daemon.isolationStatus.profile === 'HOST_RESTRICTED')
        daemon.log.warn('execution boundary: HOST_RESTRICTED (not a sandbox)', {});
      else if (!daemon.isolationStatus.verified)
        daemon.log.error('isolated profile NOT verified; runs are refused', {
          reason: daemon.isolationStatus.reason,
        });
      const recovered = await daemon.service.recoverInterruptedRuns();
      const failedReviews = daemon.reviews.recover();
      const failedChats = daemon.projectChat.recover();
      daemon.planExecutor.recover();
      const pausedPlans = daemon.automation.recover();
      await reconcileOnStartup({
        store: daemon.store,
        config: opts.config,
        projects: () => daemon!.store.projects.list().map((p) => loadProjectConfig(opts.config, p.id)),
        recoveredRuns: recovered,
        pausedPlans,
        logger: daemon.log,
      });
      if (pausedPlans.length)
        daemon.log.warn('paused automation plans after restart', { count: pausedPlans.length });
      if (failedReviews) daemon.log.warn('marked interrupted supervisor requests', { count: failedReviews });
      if (failedChats) daemon.log.warn('marked interrupted project chat requests', { count: failedChats });
      if (recovered.length) daemon.log.warn('marked interrupted runs', { runs: recovered.map((r) => r.id) });
      await daemon.listen(opts.port ?? opts.config.port);
      writeDaemonInfo(opts.config, daemon.info());
      daemon.log.info('daemon started', {
        pid: process.pid,
        port: daemon.port,
        instanceId: daemon.instanceId,
      });
      return daemon;
    } catch (err) {
      daemon?.server?.close();
      daemon?.store.close();
      lock.release();
      throw err;
    }
  }

  get port(): number {
    return (this.server?.address() as AddressInfo | null)?.port ?? 0;
  }

  get activeSseClients(): number {
    return this.sseClients;
  }

  info(): DaemonInfo {
    return {
      pid: process.pid,
      port: this.port,
      token: this.token,
      instanceId: this.instanceId,
      startedAt: this.startedAt,
      home: this.opts.config.home,
    };
  }

  private listen(port: number): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    return new Promise((resolve, reject) => {
      this.server?.once('error', (err: NodeJS.ErrnoException) =>
        reject(
          err.code === 'EADDRINUSE'
            ? new ConflictError(`Port ${port} is already in use; set DEVCONTROL_PORT to another port (or 0)`)
            : err,
        ),
      );
      this.server?.listen(port, '127.0.0.1', () => resolve());
    });
  }

  /** Graceful stop: running Claude processes are stopped and marked INTERRUPTED. */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      this.log.info('daemon stopping');
      this.automation.close(); // first: interrupted runs must not advance plans during shutdown
      const planStopping = this.planExecutor.close();
      await this.service.shutdown();
      await planStopping;
      this.reviews.close();
      this.projectChat.close();
      await new Promise<void>((resolve) => {
        if (!this.server) return resolve();
        this.server.close(() => resolve());
        this.server.closeAllConnections(); // also ends open SSE streams
      });
      removeDaemonInfo(this.opts.config, this.instanceId);
      this.store.close();
      this.lock?.release();
      this.log.info('daemon stopped');
    })();
    return this.stopping;
  }

  // -------------------------------------------------------------------------
  // Routes
  // -------------------------------------------------------------------------

  private buildRoutes(): Route[] {
    const s = this.store;
    return [
      // ---- v1 (unchanged) ----
      route('GET', '/health', ({ send }) =>
        send(200, {
          ok: true,
          apiVersion: API_VERSION,
          pid: process.pid,
          instanceId: this.instanceId,
          startedAt: this.startedAt,
          activeRuns: this.service.activeRunIds(),
        }),
      ),
      route('GET', '/projects', ({ send }) => send(200, { projects: s.projects.list() })),
      route('GET', '/tasks', ({ send, q }) => {
        const status = q.get('status') ?? undefined;
        if (status && !(TASK_STATUSES as readonly string[]).includes(status)) {
          throw new ValidationError(`Unknown task status ${status}`);
        }
        send(200, {
          tasks: s.tasks.list({
            projectId: q.get('project') ?? undefined,
            status: status as (typeof TASK_STATUSES)[number] | undefined,
          }),
        });
      }),
      route('GET', '/runs', ({ send, q }) => {
        const active = q.get('active');
        send(200, {
          runs: s.runs.list({
            projectId: q.get('project') ?? undefined,
            taskId: q.get('task') ?? undefined,
            active: active === null ? undefined : active === 'true',
            limit: intParam(q, 'limit', 1000, 1000),
          }),
        });
      }),
      route('POST', '/runs', async ({ send, req }) => {
        const body = parseBody(StartRunBody, await readJson(req));
        const run = this.service.startRun({
          task: body.task,
          projectId: body.project,
          timeoutSeconds: body.timeoutSeconds,
          parallel: body.parallel,
        });
        send(201, { run });
      }),
      route('GET', '/runs/:id', ({ send, params }) => {
        const run = s.runs.resolve(params.id as string);
        const [withIssues] = this.queries.withIssues([run]);
        send(200, {
          run,
          task: s.tasks.get(run.projectId, run.taskId),
          changes: s.runs.getChanges(run.id)?.files ?? null,
          // v2 additions
          issues: withIssues?.issues,
          lastSequence: withIssues?.lastSequence ?? 0,
        });
      }),
      route('GET', '/runs/:id/events', ({ send, params, q }) => {
        const run = s.runs.resolve(params.id as string);
        const types = q.getAll('type');
        for (const t of types) {
          if (!(RUN_EVENT_TYPES as readonly string[]).includes(t))
            throw new ValidationError(`Unknown event type ${t}`);
        }
        send(200, {
          runId: run.id,
          status: run.status,
          events: s.events.list(run.id, {
            afterSequence: intParam(q, 'after', 0, Number.MAX_SAFE_INTEGER),
            limit: intParam(q, 'limit', 1000, 10_000),
            types: types as (typeof RUN_EVENT_TYPES)[number][],
          }),
        });
      }),
      route('GET', '/runs/:id/diff', ({ send, params, q }) => {
        const run = s.runs.resolve(params.id as string);
        const changes = s.runs.getChanges(run.id);
        const file = q.get('path');
        if (file === null) return send(200, { runId: run.id, changes: changes ?? null });
        // v2: one file's section of the diff, size-limited.
        if (!changes) throw new NotFoundError(`No changes recorded for run ${run.id}`);
        if (!changes.files.some((f) => f.path === file)) {
          throw new NotFoundError(`File not changed in run ${run.id}: ${file}`);
        }
        const section = splitDiff(changes.diff).find((d) => d.path === file);
        const limited = limitText(
          section?.text ?? '',
          intParam(q, 'maxBytes', FILE_DIFF_MAX_BYTES, FILE_DIFF_MAX_BYTES),
          intParam(q, 'maxLines', FILE_DIFF_MAX_LINES, FILE_DIFF_MAX_LINES),
        );
        send(200, {
          runId: run.id,
          path: file,
          found: section !== undefined,
          diff: limited.text,
          truncated: limited.truncated,
          totalBytes: limited.totalBytes,
          totalLines: limited.totalLines,
          // The whole-run diff itself may have been cut at collection time.
          sourceTruncated: changes.diffTruncated,
        });
      }),
      route('POST', '/runs/:id/stop', async ({ send, params }) => {
        send(202, await this.service.stopRun(params.id as string));
      }),
      // DC-V2-04: explicit checkpoint-based resume. Preview (--dry-run) stays entirely local to
      // the CLI (store + git reads only, no daemon required); only the confirmed resume needs
      // the daemon, since it creates a worktree and spawns Claude like `run start` does.
      route('POST', '/runs/:id/resume', async ({ send, params, req }) => {
        const body = parseBody(ResumeBody, await readJson(req));
        const run = await this.service.resumeRun(params.id as string, { confirmedBy: body.actor });
        send(201, { run });
      }),
      route('POST', '/shutdown', ({ send }) => {
        send(202, { ok: true });
        setImmediate(() => {
          void this.stop().then(() => this.opts.onShutdown?.());
        });
      }),

      // ---- v2 ----
      route('GET', '/runs/:id/changes', ({ send, params }) => {
        const run = s.runs.resolve(params.id as string);
        const changes = s.runs.getChanges(run.id);
        send(200, {
          runId: run.id,
          changes: changes
            ? {
                baseCommit: changes.baseCommit,
                headCommit: changes.headCommit ?? null,
                files: changes.files,
                diffBytes: Buffer.byteLength(changes.diff, 'utf8'),
                diffTruncated: changes.diffTruncated,
                collectedAt: changes.collectedAt,
              }
            : null,
        });
      }),
      route('GET', '/runs/:id/events/stream', async ({ req, res, params, q }) => {
        const run = s.runs.resolve(params.id as string);
        if (this.sseClients >= MAX_SSE_CLIENTS) {
          throw new DevControlError('CONFLICT', `Too many event streams (max ${MAX_SSE_CLIENTS})`);
        }
        this.sseClients++;
        try {
          const cursor = resumeCursor(req.headers['last-event-id'], q.get('after'));
          await streamRunEvents(req, res, s, run.id, cursor, this.sseOptions);
        } finally {
          this.sseClients--;
        }
      }),
      route('GET', '/tasks/:id', ({ send, params, q }) => {
        send(
          200,
          this.tasks.detail(
            { task: params.id as string, projectId: q.get('project') ?? undefined },
            this.opts.config,
          ),
        );
      }),
      route('POST', '/tasks/:id/approve', async ({ send, params, req }) => {
        const body = parseBody(DecisionBody, await readJson(req));
        send(200, this.tasks.approve({ task: params.id as string, projectId: body.project }, body.actor));
      }),
      route('POST', '/tasks/:id/reopen', async ({ send, params, req }) => {
        const body = parseBody(DecisionBody, await readJson(req));
        send(
          200,
          this.tasks.reopen({ task: params.id as string, projectId: body.project }, body.actor, body.reason),
        );
      }),
      route('POST', '/tasks/:id/notes', async ({ send, params, req }) => {
        const body = parseBody(NoteBody, await readJson(req));
        const action = this.tasks.addNote(
          { task: params.id as string, projectId: body.project, runId: body.runId },
          body.actor,
          body.text,
        );
        send(201, { action });
      }),
      route('POST', '/tasks/:id/criteria', async ({ send, params, req }) => {
        const body = parseBody(CriterionBody, await readJson(req));
        const action = this.tasks.markCriterion(
          { task: params.id as string, projectId: body.project, runId: body.runId },
          body.actor,
          body.index,
          body.verdict,
        );
        send(201, { action });
      }),
      route('GET', '/ui/summary', ({ send, q }) => {
        send(200, this.queries.summary(q.get('project') ?? undefined, intParam(q, 'recent', 20, 100)));
      }),

      // ---- v3: GPT Supervisor (advice only; never starts/stops/approves anything) ----
      route('GET', '/supervisor/status', ({ send, q }) => {
        send(200, this.reviews.status({ projectId: q.get('project') ?? undefined, taskId: q.get('task') ?? undefined }));
      }),
      route('POST', '/supervisor/disable', async ({ send, req }) => {
        const body = parseBody(DisableBody, await readJson(req));
        send(200, this.reviews.disable(body.actor, body.reason));
      }),
      route('GET', '/runs/:id/checks', ({ send, params }) => {
        const run = s.runs.resolve(params.id as string);
        send(200, { runId: run.id, checks: s.reviews.latestChecks(run.id) });
      }),
      route('POST', '/runs/:id/checks', async ({ send, params, req }) => {
        const body = parseBody(ChecksBody, await readJson(req));
        send(200, { checks: await this.reviews.runChecks(params.id as string, body.actor) });
      }),
      // DC-V2-06: deterministic gateway for the existing DC-V2-05 independent-verification
      // service method. Previously only reachable from the CLI (`run verify --independent`); a
      // typed chat proposal binds to a run id and must route through the daemon like `run start`
      // and `run resume` already do, never a child_process CLI wrapper. One DB-level unique
      // index (`independent_verifications_one_active_per_run`) rejects a concurrent duplicate
      // for the same run instead of starting a second verification.
      route('POST', '/runs/:id/verify-independent', async ({ send, params, req }) => {
        const body = parseBody(VerifyIndependentBody, await readJson(req));
        const verification = await this.reviews.runIndependentVerification(params.id as string, {
          actor: body.actor,
          confirmed: body.confirm,
        });
        send(200, { verification });
      }),
      route('GET', '/runs/:id/verifications', ({ send, params }) => {
        const run = s.runs.resolve(params.id as string);
        send(200, { runId: run.id, verifications: this.reviews.listIndependentVerifications(run.id) });
      }),
      route('GET', '/runs/:id/reviews/preview', async ({ send, params }) => {
        send(200, await this.reviews.previewReview(params.id as string));
      }),
      route('GET', '/runs/:id/reviews', async ({ send, params }) => {
        send(200, { reviews: await this.reviews.listForRun(params.id as string) });
      }),
      route('POST', '/runs/:id/reviews', async ({ send, params, req }) => {
        const body = parseBody(SubmitBody, await readJson(req));
        this.ops.assertNotMaintenance('GPT requests');
        const { request, created } = await this.reviews.requestReview(params.id as string, body);
        send(created ? 202 : 200, { review: request, created });
      }),
      route('GET', '/reviews/:id', async ({ send, params }) => {
        send(200, await this.reviews.get(params.id as string));
      }),
      route('GET', '/reviews/:id/evidence', ({ send, params }) => {
        send(200, this.reviews.evidence(params.id as string));
      }),
      route('POST', '/reviews/:id/cancel', ({ send, params }) => {
        send(200, { review: this.reviews.cancel(params.id as string) });
      }),
      // ---- v4: supervised automation (plans never approve, merge or edit specs) ----
      route('GET', '/automation/plans', ({ send, q }) => {
        const status = q.get('status');
        if (status && !(PLAN_STATUSES as readonly string[]).includes(status)) throw new ValidationError(`Unknown status ${status}`);
        send(200, { plans: s.automation.listPlans({ projectId: q.get('project') ?? undefined, status: (status ?? undefined) as never }), enabled: this.automation.enabled });
      }),
      route('POST', '/automation/plans', async ({ send, req }) => {
        const body = parseBody(CreatePlanBody, await readJson(req));
        send(201, { plan: await this.automation.createPlan(body, body.actor) });
      }),
      route('GET', '/automation/plans/:id', ({ send, params }) => send(200, this.automation.detail(params.id as string))),
      route('GET', '/automation/plans/:id/preview', ({ send, params }) => send(200, this.automation.preview(params.id as string))),
      route('POST', '/automation/plans/:id/activate', async ({ send, params, req }) => {
        const body = parseBody(CommandBody, await readJson(req));
        this.ops.assertNotMaintenance('plan activation');
        if (this.planExecutor.active()) throw new ConflictError('Project plan execution is active');
        send(200, { plan: this.automation.activate(params.id as string, body, body.actor) });
      }),
      route('POST', '/automation/plans/:id/pause', async ({ send, params, req }) => {
        const body = parseBody(CommandBody, await readJson(req));
        send(200, { plan: this.automation.pause(params.id as string, body, body.actor) });
      }),
      route('POST', '/automation/plans/:id/stop-now', async ({ send, params, req }) => {
        const body = parseBody(CommandBody, await readJson(req));
        send(200, { plan: await this.automation.stopNow(params.id as string, body, body.actor) });
      }),
      route('POST', '/automation/plans/:id/resume', async ({ send, params, req }) => {
        const body = parseBody(CommandBody, await readJson(req));
        this.ops.assertNotMaintenance('resuming plans');
        if (this.planExecutor.active()) throw new ConflictError('Project plan execution is active');
        send(200, { plan: this.automation.resume(params.id as string, body, body.actor) });
      }),
      route('POST', '/automation/plans/:id/cancel', async ({ send, params, req }) => {
        const body = parseBody(CommandBody, await readJson(req));
        send(200, { plan: await this.automation.cancel(params.id as string, body, body.actor) });
      }),
      route('GET', '/automation/plans/:id/events', ({ send, params, q }) => {
        s.automation.requirePlan(params.id as string);
        send(200, { events: s.automation.events(params.id as string, intParam(q, 'after', 0, Number.MAX_SAFE_INTEGER), intParam(q, 'limit', 500, 1000)) });
      }),
      route('GET', '/automation/plans/:id/events/stream', async ({ req, res, params, q }) => {
        s.automation.requirePlan(params.id as string);
        if (this.sseClients >= MAX_SSE_CLIENTS) throw new DevControlError('CONFLICT', `Too many event streams (max ${MAX_SSE_CLIENTS})`);
        this.sseClients++;
        try {
          await streamPlanEvents(req, res, s, params.id as string, resumeCursor(req.headers['last-event-id'], q.get('after')), this.sseOptions);
        } finally {
          this.sseClients--;
        }
      }),
      route('POST', '/automation/plans/:id/delegations/preview', async ({ send, params, req }) => {
        const body = parseBody(DelegationPreviewBody, await readJson(req));
        send(200, this.automation.delegationPreview(params.id as string, body));
      }),
      route('POST', '/automation/plans/:id/delegations', async ({ send, params, req }) => {
        const body = parseBody(DelegationCreateBody, await readJson(req));
        send(201, { delegation: this.automation.createDelegation(params.id as string, body, body.actor) });
      }),
      route('POST', '/automation/plans/:id/delegations/:consentId/revoke', async ({ send, params, req }) => {
        const body = parseBody(CommandBody, await readJson(req));
        send(200, { delegation: this.automation.revokeDelegation(params.id as string, params.consentId as string, body.actor) });
      }),
      route('GET', '/automation/plans/:id/candidates', ({ send, params }) => send(200, { candidates: this.automation.candidates(params.id as string) })),
      route('POST', '/automation/plans/:id/promote', async ({ send, params, req }) => {
        const body = parseBody(PromoteBody, await readJson(req));
        this.ops.assertNotMaintenance('promotion');
        send(200, { plan: await this.automation.promote(params.id as string, body, body.actor) });
      }),

      // ---- v5: operations (read-only diagnostics + human-approved backups; no restore/kill/prune/merge) ----
      route('GET', '/ops/doctor', async ({ send, q }) => send(200, await this.ops.doctor(q.get('project') ?? undefined, q.get('fresh') === '1'))),
      route('GET', '/ops/health', ({ send }) => send(200, this.ops.health())),
      route('GET', '/ops/integrity', async ({ send, q }) => send(200, await this.ops.integrity(q.get('project') ?? undefined))),
      route('GET', '/ops/recovery/incidents', ({ send, q }) => send(200, { incidents: s.operations.incidents({ unresolved: q.get('unresolved') === '1', limit: intParam(q, 'limit', 200, 1000) }) })),
      route('GET', '/ops/worktrees', async ({ send, q }) => {
        const project = q.get('project');
        if (!project) throw new ValidationError('project is required');
        send(200, await this.ops.worktrees(project));
      }),
      route('GET', '/ops/backups', ({ send }) => send(200, this.ops.backups())),
      route('POST', '/ops/backups/preview', async ({ send, req }) => {
        await readJson(req);
        send(200, await this.ops.backupPreview());
      }),
      route('POST', '/ops/backups', async ({ send, req }) => {
        const body = parseBody(BackupCreateBody, await readJson(req));
        send(201, await this.ops.createBackup(body, body.actor));
      }),

      route('GET', '/tasks/:id/supervisor', ({ send, params, q }) => {
        send(200, this.reviews.taskThread(params.id as string, q.get('project') ?? undefined));
      }),
      route('POST', '/tasks/:id/supervisor/preview', async ({ send, params, req }) => {
        const body = parseBody(TaskPreviewBody, await readJson(req));
        send(200, await this.reviews.previewTask(body.kind, params.id as string, body.project, body.runId, body.text));
      }),
      route('POST', '/tasks/:id/supervisor/questions', async ({ send, params, req }) => {
        const body = parseBody(SubmitBody.extend({ project: z.string().optional(), runId: z.string().optional(), question: z.string().min(1).max(1000) }), await readJson(req));
        const { request, created } = await this.reviews.ask(params.id as string, body.project, body.runId, body.question, body);
        send(created ? 202 : 200, { request, created });
      }),
      route('POST', '/tasks/:id/supervisor/plan-drafts', async ({ send, params, req }) => {
        const body = parseBody(SubmitBody.extend({ project: z.string().optional(), runId: z.string().optional(), request: z.string().min(1).max(1000) }), await readJson(req));
        const { request, created } = await this.reviews.propose(params.id as string, body.project, body.runId, body.request, body);
        send(created ? 202 : 200, { request, created });
      }),

      // ---- DC-V2-06: project-scoped GPT chat (Task optional; never fabricates an answer) ----
      route('GET', '/projects/:id/chat', ({ send, params, q }) => {
        loadProjectConfig(this.opts.config, params.id as string); // throws NotFoundError (404) if the project does not exist
        send(200, { ...this.projectChat.thread(params.id as string, intParam(q, 'limit', 200, 500)), executions:this.planExecutor.list(params.id as string) });
      }),
      route('POST', '/projects/:id/chat/preview', async ({ send, params, req }) => {
        const body = parseBody(ChatPreviewBody, await readJson(req));
        send(200, await this.projectChat.preview(params.id as string, body.text, body));
      }),
      route('POST', '/projects/:id/plans/:planId/approve', async ({ send, params, req }) => {
        this.ops.assertNotMaintenance('project plan approval');
        const body = parseBody(ProjectPlanApproveBody, await readJson(req));
        send(200, { plan: this.projectChat.approvePlan(params.id as string, params.planId as string, body.hash, body.confirm, body.actor) });
      }),
      route('POST', '/projects/:id/plans/:planId/execute', async ({ send, params, req }) => {
        this.ops.assertNotMaintenance('project plan execution');
        const body = parseBody(ProjectPlanApproveBody.extend({ maxBudgetUsd:z.number().positive().max(9) }), await readJson(req));
        send(202, { execution:this.planExecutor.start(params.id as string,params.planId as string,body) });
      }),
      route('POST', '/projects/:id/plans/:planId/stop', async ({ send, params, req }) => {
        const body = parseBody(z.strictObject({ confirm:z.literal(true), actor:z.enum(['dashboard','api','cli']) }), await readJson(req));
        if (body.confirm) send(200, { execution:await this.planExecutor.stop(params.id as string,params.planId as string) });
      }),
      route('POST', '/projects/:id/chat/messages', async ({ send, params, req }) => {
        const body = parseBody(ChatSendBody, await readJson(req));
        this.ops.assertNotMaintenance('GPT requests');
        const { request, created } = await this.projectChat.send(params.id as string, body.text, body);
        send(created ? 202 : 200, { request, created });
      }),
    ];
  } // prettier-ignore

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body: unknown) => {
      if (res.headersSent) return;
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(body));
    };
    try {
      // DNS-rebinding guard + token auth. The API is for local tools only.
      const host = (req.headers.host ?? '').toLowerCase();
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host))
        return send(403, { code: 'FORBIDDEN', message: 'bad host' });
      const auth = req.headers.authorization ?? '';
      const expected = `Bearer ${this.token}`;
      if (
        auth.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(auth), Buffer.from(expected))
      ) {
        return send(401, { code: 'UNAUTHORIZED', message: 'missing or invalid token' });
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith('/api/')) throw new NotFoundError(`No route ${url.pathname}`);
      const path = url.pathname.slice(4);
      const method = req.method ?? 'GET';
      for (const r of this.routes) {
        if (r.method !== method) continue;
        const m = r.pattern.exec(path);
        if (!m) continue;
        const params: Record<string, string> = {};
        r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1] as string)));
        await r.handler({ req, res, params, q: url.searchParams, send });
        return;
      }
      throw new NotFoundError(`No route ${method} ${url.pathname}`);
    } catch (err) {
      if (err instanceof DevControlError) return send(statusFor(err), err.toJSON());
      this.log.error('request failed', { url: req.url, error: String(err) });
      return send(500, { code: 'INTERNAL', message: (err as Error).message ?? String(err) });
    }
  }
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1024 * 1024) throw new ValidationError('Request body too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ValidationError('Request body is not valid JSON');
  }
}
