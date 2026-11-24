import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { type AppConfig, loadConfig } from '../config/schema.js';
import { DaemonClient, findDaemon, spawnDetachedDaemon } from '../daemon/client.js';
import { readDaemonInfo } from '../daemon/info.js';
import { RUN_EVENT_TYPES, type RunEvent } from '../domain/event.js';
import { isTerminalRunStatus, type Run } from '../domain/run.js';
import { TASK_STATUSES, type TaskStatus } from '../domain/task.js';
import { importTasks, syncProjects } from '../services/project-service.js';
import { previewResume } from '../services/resume.js';
import { TaskService } from '../services/task-service.js';
import { Store } from '../storage/store.js';
import { ensureUiSecret } from '../ui/secret.js';
import { DevControlError, ExitCode, ValidationError } from '../util/errors.js';
import { registerAutomation } from './automation.js';
import { registerOperations } from './operations.js';
import { openInBrowser } from './browser.js';
import { loadProjectConfig } from '../services/project-service.js';
import { loadSupervisorConfig, supervisorEnv } from '../supervisor/config.js';
import { engageKillSwitch, readKillSwitch, releaseKillSwitch } from '../supervisor/gpt-kill-switch.js';
import { runLiveTest } from '../supervisor/live-test.js';
import { ReviewService } from '../supervisor/review-service.js';
import { silentLogger } from '../util/logger.js';
import { DEVCONTROL_VERSION } from '../util/version.js';
import { registerSecretsFromEnv } from '../util/redact.js';
import {
  formatChange,
  formatEvent,
  formatResumePreview,
  formatRun,
  formatTask,
  RUN_HEADERS,
  runRows,
  table,
  TASK_HEADERS,
  taskRows,
} from './format.js';

export type CliIO = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Aborts long-running commands such as `run logs --follow`. */
  signal?: AbortSignal;
  /** Poll interval for --follow (ms). */
  pollMs?: number;
};

export class Context {
  /** Non-error exit status set by a command (e.g. doctor BLOCK). */
  exitCode?: number;
  private _config?: AppConfig;
  private _store?: Store;
  constructor(readonly io: CliIO) {}
  get config(): AppConfig {
    this._config ??= loadConfig(this.io.env, this.io.cwd);
    return this._config;
  }
  get store(): Store {
    this._store ??= Store.open(this.config.dbPath);
    return this._store;
  }
  out(text: string) {
    this.io.stdout(text.endsWith('\n') ? text : text + '\n');
  }
  json(value: unknown) {
    this.io.stdout(JSON.stringify(value, null, 2) + '\n');
  }
  async daemon(autostart: boolean): Promise<DaemonClient> {
    const live = await findDaemon(this.config);
    if (live) return live;
    if (!autostart) return DaemonClient.connect(this.config); // throws DAEMON_UNAVAILABLE without daemon.json
    this.io.stderr('Starting DevControl daemon...\n');
    return spawnDetachedDaemon(this.config, this.io.env);
  }
  close() {
    this._store?.close();
  }
}

const positiveInt = (name: string) => (value: string) => {
  if (!/^\d+$/.test(value) || Number(value) <= 0)
    throw new InvalidArgumentError(`${name} must be a positive integer`);
  return Number(value);
};
const nonNegativeInt = (name: string) => (value: string) => {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError(`${name} must be a non-negative integer`);
  return Number(value);
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });

export function createProgram(ctx: Context): Command {
  const program = new Command('devcontrol')
    .description('Run Markdown-specified development tasks through Claude Code, with full event history.')
    .version(DEVCONTROL_VERSION)
    .showHelpAfterError('(run with --help for usage)')
    .exitOverride()
    .configureOutput({ writeOut: (s) => ctx.io.stdout(s), writeErr: (s) => ctx.io.stderr(s) });

  // ---------------------------------------------------------------- project
  const project = program.command('project').description('Projects defined in projects/<id>/project.yaml');
  project
    .command('list')
    .description('List projects')
    .option('--json', 'JSON output')
    .action((opts: { json?: boolean }) => {
      const { projects, errors } = syncProjects(ctx.store, ctx.config);
      if (opts.json) return ctx.json({ projects, errors });
      if (projects.length === 0) ctx.out(`No projects. Create ${ctx.config.projectsDir}/<id>/project.yaml`);
      else
        ctx.out(
          table(
            ['PROJECT', 'NAME', 'REPOSITORY'],
            projects.map((p) => [p.id, p.name, p.repoPath]),
          ),
        );
      for (const e of errors) ctx.io.stderr(`Warning: ${e.message}\n`);
    });

  // ---------------------------------------------------------------- task
  const task = program.command('task').description('Task specifications (Markdown)');
  task
    .command('import')
    .description('Validate and import task spec files or directories (all-or-nothing)')
    .argument('<paths...>', 'task .md files or directories under tasks/')
    .option('--json', 'JSON output')
    .action((paths: string[], opts: { json?: boolean }) => {
      const { outcomes } = importTasks(ctx.store, ctx.config, paths);
      if (opts.json) return ctx.json({ imported: outcomes });
      for (const o of outcomes) {
        const verb = { created: 'Imported', updated: 'Updated', unchanged: 'Unchanged' }[o.action];
        ctx.out(`${verb} task ${o.task.id} (${o.task.projectId}, ${o.task.status})`);
        for (const w of o.warnings) ctx.io.stderr(`  warning: ${w}\n`);
      }
    });
  task
    .command('list')
    .description('List tasks')
    .option('-p, --project <id>', 'filter by project')
    .addOption(
      new Option('-s, --status <status>', 'filter by status').choices(TASK_STATUSES as unknown as string[]),
    )
    .option('--json', 'JSON output')
    .action((opts: { project?: string; status?: TaskStatus; json?: boolean }) => {
      const tasks = ctx.store.tasks.list({ projectId: opts.project, status: opts.status });
      if (opts.json) return ctx.json({ tasks });
      ctx.out(tasks.length ? table(TASK_HEADERS, taskRows(tasks)) : 'No tasks.');
    });
  task
    .command('show')
    .description('Show a task and its runs')
    .argument('<task>', 'task id or <project>/<id>')
    .option('-p, --project <id>', 'project of the task')
    .option('--json', 'JSON output')
    .option('--spec', 'print the imported Markdown spec')
    .action((ref: string, opts: { project?: string; json?: boolean; spec?: boolean }) => {
      const t = ctx.store.tasks.resolve(ref, opts.project);
      const runs = ctx.store.runs.list({ projectId: t.projectId, taskId: t.id });
      const unmetDependencies = ctx.store.tasks.unmetDependencies(t);
      if (opts.json) return ctx.json({ task: t, unmetDependencies, runs });
      if (opts.spec) return ctx.out(t.specContent);
      ctx.out(formatTask(t, { unmetDependencies, runs }));
    });
  task
    .command('approve')
    .description('Human review: mark an AWAITING_REVIEW task COMPLETED')
    .argument('<task>', 'task id or <project>/<id>')
    .option('-p, --project <id>', 'project of the task')
    .option('--json', 'JSON output')
    .action((ref: string, opts: { project?: string; json?: boolean }) => {
      // Same service, transaction and audit record as the dashboard's approve.
      const { task: updated, action } = new TaskService(ctx.store).approve(
        { task: ref, projectId: opts.project },
        'cli',
      );
      if (opts.json) return ctx.json({ task: updated, action });
      ctx.out(`Task ${updated.id} approved: COMPLETED (status only; nothing was merged)`);
    });
  task
    .command('reopen')
    .description('Send a task back to READY (e.g. review rejected)')
    .argument('<task>', 'task id or <project>/<id>')
    .option('-p, --project <id>', 'project of the task')
    .option('--json', 'JSON output')
    .option('--reason <text>', 'why the task is reopened (kept in the audit log)')
    .action((ref: string, opts: { project?: string; json?: boolean; reason?: string }) => {
      const { task: updated, action } = new TaskService(ctx.store).reopen(
        { task: ref, projectId: opts.project },
        'cli',
        opts.reason,
      );
      if (opts.json) return ctx.json({ task: updated, action });
      ctx.out(`Task ${updated.id}: ${String(action.payload.fromStatus)} -> ${updated.status}`);
    });
  task
    .command('note')
    .description('Attach a note to a task (context for reviewers; never executed)')
    .argument('<task>', 'task id or <project>/<id>')
    .argument('<text>', 'note text')
    .option('-p, --project <id>', 'project of the task')
    .option('-r, --run <id>', 'link the note to a run')
    .option('--json', 'JSON output')
    .action((ref: string, text: string, opts: { project?: string; run?: string; json?: boolean }) => {
      const action = new TaskService(ctx.store).addNote(
        { task: ref, projectId: opts.project, runId: opts.run },
        'cli',
        text,
      );
      if (opts.json) return ctx.json({ action });
      ctx.out(`Note #${action.id} saved for ${action.projectId}/${action.taskId}`);
    });
  task
    .command('history')
    .description('Show human decisions and notes for a task')
    .argument('<task>', 'task id or <project>/<id>')
    .option('-p, --project <id>', 'project of the task')
    .option('--json', 'JSON output')
    .action((ref: string, opts: { project?: string; json?: boolean }) => {
      const t = ctx.store.tasks.resolve(ref, opts.project);
      const actions = ctx.store.actions.list(t.projectId, t.id);
      if (opts.json) return ctx.json({ actions });
      if (!actions.length) return ctx.out('No decisions recorded.');
      for (const a of actions) {
        const detail = a.kind === 'NOTE' ? String(a.payload.text) : JSON.stringify(a.payload);
        ctx.out(`${a.createdAt}  ${a.kind.padEnd(14)} ${a.actor.padEnd(9)} ${a.runId ?? '-'}  ${detail}`);
      }
    });

  // ---------------------------------------------------------------- run
  const run = program.command('run').description('Claude Code runs');
  run
    .command('start')
    .description('Start a Claude Code run for a task (executed by the daemon)')
    .argument('<task>', 'task id or <project>/<id>')
    .option('-p, --project <id>', 'project of the task')
    .option('--timeout <seconds>', 'maximum run time', positiveInt('--timeout'))
    .option('--parallel', 'explicitly request a bounded parallel worker (project opt-in required)')
    .option('--no-autostart', 'fail instead of starting the daemon when it is not running')
    .option('-f, --follow', 'stream events until the run ends')
    .option('--json', 'JSON output')
    .action(
      async (
        ref: string,
        opts: { project?: string; timeout?: number; autostart: boolean; follow?: boolean; json?: boolean; parallel?: boolean },
      ) => {
        const client = await ctx.daemon(opts.autostart);
        const { run: started } = await client.request<{ run: Run }>('POST', '/runs', {
          task: ref,
          project: opts.project,
          timeoutSeconds: opts.timeout,
          parallel: opts.parallel,
        });
        if (opts.json && !opts.follow) return ctx.json({ run: started });
        if (!opts.json) ctx.out(`Run started: ${started.id}`);
        if (opts.follow) await followLogs(ctx, started.id, { json: opts.json ?? false, after: 0 });
      },
    );
  run
    .command('list')
    .description('List runs (newest first)')
    .option('-p, --project <id>', 'filter by project')
    .option('-t, --task <id>', 'filter by task id')
    .option('--active', 'only active runs')
    .option('--finished', 'only finished runs')
    .option('-n, --limit <n>', 'maximum rows', positiveInt('--limit'), 50)
    .option('--json', 'JSON output')
    .action(
      (opts: {
        project?: string;
        task?: string;
        active?: boolean;
        finished?: boolean;
        limit: number;
        json?: boolean;
      }) => {
        if (opts.active && opts.finished)
          throw new ValidationError('--active and --finished are mutually exclusive');
        const runs = ctx.store.runs.list({
          projectId: opts.project,
          taskId: opts.task,
          active: opts.active ? true : opts.finished ? false : undefined,
          limit: opts.limit,
        });
        if (opts.json) return ctx.json({ runs });
        ctx.out(runs.length ? table(RUN_HEADERS, runRows(runs)) : 'No runs.');
      },
    );
  run
    .command('status')
    .description('Print the status of a run')
    .argument('<run>', 'run id (or unique prefix)')
    .option('--json', 'JSON output')
    .action((ref: string, opts: { json?: boolean }) => {
      const r = ctx.store.runs.resolve(ref);
      if (opts.json)
        return ctx.json({ id: r.id, status: r.status, exitCode: r.exitCode, errorCode: r.errorCode });
      ctx.out(r.status);
    });
  run
    .command('show')
    .description('Show run details, outcome and changed files')
    .argument('<run>', 'run id (or unique prefix)')
    .option('--json', 'JSON output')
    .action((ref: string, opts: { json?: boolean }) => {
      const r = ctx.store.runs.resolve(ref);
      const t = ctx.store.tasks.get(r.projectId, r.taskId);
      const changes = ctx.store.runs.getChanges(r.id);
      const eventCount = ctx.store.events.lastSequence(r.id);
      if (opts.json) return ctx.json({ run: r, task: t, changes: changes?.files ?? null, eventCount });
      ctx.out(formatRun(r, t, changes?.files) + `Events:       ${eventCount}`);
    });
  run
    .command('logs')
    .description('Print run events; --follow keeps streaming until the run ends')
    .argument('<run>', 'run id (or unique prefix)')
    .option('-f, --follow', 'keep streaming new events')
    .option('--after <sequence>', 'only events after this sequence number', nonNegativeInt('--after'), 0)
    .addOption(
      new Option('--type <types...>', 'only these event types').choices(
        RUN_EVENT_TYPES as unknown as string[],
      ),
    )
    .option('--json', 'one JSON event per line')
    .action(
      async (ref: string, opts: { follow?: boolean; after: number; json?: boolean; type?: string[] }) => {
        const r = ctx.store.runs.resolve(ref);
        if (opts.follow)
          return followLogs(ctx, r.id, { json: opts.json ?? false, after: opts.after, types: opts.type });
        const events = ctx.store.events.list(r.id, {
          afterSequence: opts.after,
          limit: 1_000_000,
          types: opts.type as RunEvent['type'][] | undefined,
        });
        for (const e of events) ctx.out(opts.json ? JSON.stringify(e) : formatEvent(e));
      },
    );
  run
    .command('stop')
    .description('Stop a run immediately (graceful, then forced after the grace period)')
    .argument('<run>', 'run id (or unique prefix)')
    .option('--json', 'JSON output')
    .action(async (ref: string, opts: { json?: boolean }) => {
      const r = ctx.store.runs.resolve(ref);
      if (isTerminalRunStatus(r.status)) {
        if (opts.json) return ctx.json({ run: r, result: 'already-finished' });
        return ctx.out(`Run ${r.id} already finished: ${r.status}`);
      }
      const client = await ctx.daemon(false);
      const res = await client.request<{ run: Run; result: string }>('POST', `/runs/${r.id}/stop`);
      if (opts.json) return ctx.json(res);
      const msg = {
        stopping: `Stopping run ${r.id}...`,
        'already-stopping': `Run ${r.id} is already stopping`,
        'already-finished': `Run ${r.id} already finished: ${res.run.status}`,
      }[res.result];
      ctx.out(msg ?? res.result);
    });
  run
    .command('resume')
    .description(
      'Resume a terminal run (FAILED/TIMED_OUT/INTERRUPTED) from an immutable checkpoint of its ' +
        'worktree: a new run and new worktree, original run/worktree/main untouched',
    )
    .argument('<run>', 'run id (or unique prefix) to resume')
    .option('--dry-run', 'preview only — no commits, refs, runs or worktrees are created (no daemon needed)')
    .option('--confirm', 'create the checkpoint and start a new run from it (requires the daemon)')
    .option('-f, --follow', 'with --confirm: stream events until the new run ends')
    .option('--no-autostart', 'fail instead of starting the daemon when it is not running')
    .option('--json', 'JSON output')
    .action(
      async (
        ref: string,
        opts: { dryRun?: boolean; confirm?: boolean; follow?: boolean; autostart: boolean; json?: boolean },
      ) => {
        if (Boolean(opts.dryRun) === Boolean(opts.confirm)) {
          throw new ValidationError('specify exactly one of --dry-run or --confirm');
        }
        const source = ctx.store.runs.resolve(ref);
        if (opts.dryRun) {
          const task = ctx.store.tasks.get(source.projectId, source.taskId);
          const project = loadProjectConfig(ctx.config, source.projectId);
          const preview = await previewResume(ctx.store, project, source, task);
          if (opts.json) return ctx.json({ preview });
          return ctx.out(formatResumePreview(preview));
        }
        const client = await ctx.daemon(opts.autostart);
        const { run: started } = await client.request<{ run: Run }>('POST', `/runs/${source.id}/resume`, {
          confirm: true,
        });
        if (opts.json && !opts.follow) return ctx.json({ run: started });
        if (!opts.json) ctx.out(`Run resumed: ${started.id} (from ${source.id})`);
        if (opts.follow) await followLogs(ctx, started.id, { json: opts.json ?? false, after: 0 });
      },
    );
  run
    .command('diff')
    .description('Show the file changes recorded for a run')
    .argument('<run>', 'run id (or unique prefix)')
    .option('--stat', 'only list changed files')
    .option('--json', 'JSON output')
    .action((ref: string, opts: { stat?: boolean; json?: boolean }) => {
      const r = ctx.store.runs.resolve(ref);
      const changes = ctx.store.runs.getChanges(r.id);
      if (opts.json) return ctx.json({ runId: r.id, changes: changes ?? null });
      if (!changes) {
        return ctx.out(
          isTerminalRunStatus(r.status)
            ? 'No changes were recorded for this run.'
            : `Run is ${r.status}; changes are collected when it ends.`,
        );
      }
      if (opts.stat || !changes.diff) {
        ctx.out(changes.files.length ? changes.files.map(formatChange).join('\n') : 'No file changes.');
        return;
      }
      ctx.out(changes.diff);
    });

  // ---------------------------------------------------------------- daemon
  const daemon = program.command('daemon').description('Background service that owns Claude processes');
  daemon
    .command('start')
    .description('Start the daemon in the background')
    .option('--foreground', 'run in this terminal (Ctrl+C stops it)')
    .action(async (opts: { foreground?: boolean }) => {
      const live = await findDaemon(ctx.config);
      if (live) return ctx.out(`Daemon already running (pid ${live.pid})`);
      if (opts.foreground) {
        await import('../daemon/main.js');
        await new Promise(() => {}); // runs until a signal ends the process
      }
      const client = await spawnDetachedDaemon(ctx.config, ctx.io.env);
      ctx.out(`Daemon started (pid ${client.pid}); log: ${ctx.config.daemonLogPath}`);
    });
  daemon
    .command('stop')
    .description('Stop the daemon (active runs are stopped and marked INTERRUPTED)')
    .action(async () => {
      const live = await findDaemon(ctx.config);
      if (!live) return ctx.out('Daemon is not running');
      await live.request('POST', '/shutdown');
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && readDaemonInfo(ctx.config)) await sleep(150);
      ctx.out('Daemon stopped');
    });
  daemon
    .command('status')
    .description('Show whether the daemon is running')
    .option('--json', 'JSON output')
    .action(async (opts: { json?: boolean }) => {
      const live = await findDaemon(ctx.config);
      const health = live ? await live.health() : undefined;
      if (opts.json) return ctx.json({ running: Boolean(live), ...health });
      ctx.out(
        live && health
          ? `Daemon running (pid ${health.pid}, since ${health.startedAt}, active runs: ${health.activeRuns.length})`
          : 'Daemon is not running',
      );
    });

  // ---------------------------------------------------------------- supervisor (Phase 3)
  const supervisorService = () =>
    new ReviewService({
      store: ctx.store,
      config: ctx.config,
      supervisor: loadSupervisorConfig(supervisorEnv(ctx.config.home, ctx.io.env)),
      loadProject: (id) => loadProjectConfig(ctx.config, id),
      logger: silentLogger,
    });
  run
    .command('verify')
    .description(
      'Run deterministic checks (protected paths/branches, scopePaths, approved commands) for a run',
    )
    .argument('<run>', 'run id (or unique prefix)')
    .option('--json', 'JSON output')
    .option(
      '--independent',
      'opt-in (DC-V2-05): execute project-approved verification.commands outside the Claude CLI ' +
        'process, pinned to an immutable checkpoint of the run, in its own append-only PASS/FAIL/' +
        'BLOCKED/INCONCLUSIVE report — never runs automatically, never calls Claude or GPT',
    )
    .option('--confirm', 'required with --independent: commands execute on this host (HOST_RESTRICTED is not a sandbox)')
    .action(async (ref: string, opts: { json?: boolean; independent?: boolean; confirm?: boolean }) => {
      if (opts.independent) {
        const report = await supervisorService().runIndependentVerification(ref, {
          actor: 'cli',
          confirmed: Boolean(opts.confirm),
        });
        // A non-PASS verification must fail the CLI process even in JSON mode.
        if (report.status !== 'PASS') ctx.exitCode = ExitCode.CONFLICT;
        if (opts.json) return ctx.json({ verification: report });
        ctx.out(`${report.status.padEnd(12)} run ${report.runId} (verification ${report.id})`);
        for (const c of report.checks ?? []) ctx.out(`  ${c.status.padEnd(12)} ${c.name.padEnd(20)} ${c.detail}`);
        if (report.blockDetail) ctx.out(`Reason: ${report.blockDetail}`);
        return;
      }
      const checks = await supervisorService().runChecks(ref, 'api');
      if (opts.json) return ctx.json({ checks });
      for (const c of checks) ctx.out(`${c.status.padEnd(8)} ${c.name.padEnd(20)} ${c.detail}`);
    });

  const sup = program
    .command('supervisor')
    .description('GPT Supervisor (advice only; cost-capped; off by default)');
  sup
    .command('status')
    .description('Mode, model, quotas and why calls are blocked (never calls a model)')
    .option('-p, --project <id>', 'include project-level limits')
    .option('--json', 'JSON output')
    .action((opts: { project?: string; json?: boolean }) => {
      const s = supervisorService().status({ projectId: opts.project });
      if (opts.json) return ctx.json(s);
      ctx.out(`Mode:        ${s.mode} (provider ${s.provider}, model ${s.model})`);
      ctx.out(`Callable:    ${s.callable ? 'yes' : `no — ${s.blockReason}: ${s.blockDetail}`}`);
      ctx.out(`Live GPT:    ${s.liveBlockReason ? `blocked (${s.liveBlockReason})` : 'allowed'}; API key ${s.keyConfigured ? 'configured' : 'missing'}`);
      if (s.configErrors.length) ctx.out(`Config:      ${s.configErrors.join('\n             ')}`);
      ctx.out(`Ledger:      ${s.ledger.state}${s.ledger.detail ? ` — ${s.ledger.detail}` : ''}`);
      const m = s.ledger.meters;
      if (m) {
        ctx.out(`Test:        ${m.test.requests}/${m.test.requestLimit} requests, $${m.test.usd.toFixed(4)}/$${m.test.usdLimit}`);
        ctx.out(`Operational: ${m.operational.last24h}/${m.operational.limit24h} (24h), ${m.operational.last30d}/${m.operational.limit30d} (30d), $${m.operational.usd30d.toFixed(4)}/$${m.operational.usd30dLimit} (30d), $${m.operational.usdLifetime.toFixed(4)}/$${m.operational.usdLifetimeLimit} lifetime`);
        ctx.out(`Global:      $${m.global.usd.toFixed(4)}/$${m.global.usdLimit}`);
      }
    }); // prettier-ignore
  sup
    .command('disable')
    .description('Immediately block every new GPT request (persists across restarts)')
    .option('--reason <text>', 'why')
    .action(async (opts: { reason?: string }) => {
      const live = await findDaemon(ctx.config);
      if (live) {
        await live.request('POST', '/supervisor/disable', {
          confirm: true,
          actor: 'api',
          reason: opts.reason,
        });
      } else {
        engageKillSwitch(ctx.config.dataDir, 'cli', opts.reason);
      }
      ctx.out('GPT Supervisor disabled. New requests are blocked; in-flight requests were aborted.');
    });
  sup
    .command('enable')
    .description('Release the kill switch (CLI only; env/config gates still apply)')
    .requiredOption('--confirm', 'confirm that a human re-enables the Supervisor')
    .action(() => {
      const before = readKillSwitch(ctx.config.dataDir);
      releaseKillSwitch(ctx.config.dataDir);
      ctx.out(before.disabled ? 'Kill switch released.' : 'Kill switch was not engaged.');
    });
  sup
    .command('live-test')
    .description('Test-mode smoke test: ONE gpt-6-luna request on synthetic data (double opt-in, max 2 ever)')
    .option('--dry-run', 'print the manifest and limits only; never calls the API')
    .option('--confirm-live', 'second opt-in (also requires DEVCONTROL_GPT_LIVE_TEST=YES)')
    .action(async (opts: { dryRun?: boolean; confirmLive?: boolean }) => {
      const result = await runLiveTest({
        config: ctx.config,
        supervisor: loadSupervisorConfig(supervisorEnv(ctx.config.home, ctx.io.env)),
        dryRun: opts.dryRun ?? false,
        confirmLive: opts.confirmLive ?? false,
        out: (l) => ctx.out(l),
      });
      if (result.status === 'BLOCKED') throw new ValidationError(`Live test blocked: ${result.reason}`);
      if (result.status === 'FAILED')
        throw new DevControlError('INTERNAL', `Live test failed: ${result.code}`);
    });

  // ---------------------------------------------------------------- ui
  const ui = program.command('ui').description('Local web dashboard (apps/dashboard)');
  ui.command('key')
    .description('Print the dashboard login key (creates it if missing)')
    .option('--rotate', 'issue a new key; signs out every dashboard session')
    .action((opts: { rotate?: boolean }) => {
      const { secret, created } = ensureUiSecret(ctx.config.uiSecretPath, opts.rotate ?? false);
      if (created) ctx.io.stderr(`${opts.rotate ? 'Rotated' : 'Created'} ${ctx.config.uiSecretPath}\n`);
      ctx.out(secret);
    });
  ui.command('open')
    .description('Open the dashboard login page and print the login key')
    .option('--url <url>', 'dashboard address', 'http://127.0.0.1:3000')
    .option('--no-browser', 'only print the address and key')
    .action(async (opts: { url: string; browser: boolean }) => {
      const url = new URL('/login', opts.url);
      if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
        throw new ValidationError('The dashboard is local-only; use a 127.0.0.1 or localhost address');
      }
      const { secret } = ensureUiSecret(ctx.config.uiSecretPath);
      // The key is printed, never put in the URL (it would end up in browser history).
      ctx.out(`Dashboard: ${url.href}\nLogin key: ${secret}`);
      if (opts.browser) await openInBrowser(url.href);
    });

  registerAutomation(program, ctx);
  registerOperations(program, ctx);
  return program;
}

/** Polls the event log by sequence number; resumable and gap-free across daemon restarts. */
async function followLogs(
  ctx: Context,
  runId: string,
  opts: { json: boolean; after: number; types?: string[] },
): Promise<void> {
  let after = opts.after;
  const pollMs = ctx.io.pollMs ?? 300;
  for (;;) {
    const run = ctx.store.runs.require(runId);
    const events = ctx.store.events.list(runId, { afterSequence: after, limit: 1000 });
    for (const e of events) {
      after = e.sequence;
      if (opts.types && !opts.types.includes(e.type)) continue;
      ctx.out(opts.json ? JSON.stringify(e) : formatEvent(e));
    }
    if (events.length === 1000) continue;
    // The terminal event is written in the same transaction as the terminal status.
    if (isTerminalRunStatus(run.status) && events.length === 0) {
      if (!opts.json) ctx.out(`Run ${run.status}`);
      return;
    }
    if (ctx.io.signal?.aborted) return;
    await sleep(pollMs, ctx.io.signal);
    if (ctx.io.signal?.aborted) return;
  }
}

/** Runs the CLI and returns the process exit code. Never calls process.exit itself. */
export async function main(argv: string[], io: CliIO): Promise<number> {
  registerSecretsFromEnv(io.env);
  const ctx = new Context(io);
  const wantsJson = argv.includes('--json');
  try {
    await createProgram(ctx).parseAsync(argv, { from: 'user' });
    return ctx.exitCode ?? ExitCode.OK;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version' || err.exitCode === 0) {
        return ExitCode.OK;
      }
      if (err.code === 'commander.help') return ExitCode.OK;
      return ExitCode.USAGE;
    }
    if (err instanceof DevControlError) {
      if (wantsJson) io.stdout(JSON.stringify({ error: err.toJSON() }, null, 2) + '\n');
      else io.stderr(`Error: ${err.message}\n`);
      return err.exitCode;
    }
    io.stderr(`Unexpected error: ${(err as Error)?.stack ?? String(err)}\n`);
    return ExitCode.ERROR;
  } finally {
    ctx.close();
  }
}
