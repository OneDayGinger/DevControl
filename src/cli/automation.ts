import crypto from 'node:crypto';
import { type Command, Option } from 'commander';
import {
  AUTOMATION_MODES,
  type AutomationPlan,
  PLAN_STATUSES,
  type PlanStatus,
} from '../automation/domain.js';
import type { AutomationEvent } from '../storage/automation-repository.js';
import { ValidationError } from '../util/errors.js';
import type { Context } from './program.js';
import { table } from './format.js';

const TERMINAL: readonly PlanStatus[] = ['COMPLETED', 'CANCELLED', 'FAILED'];

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });

function formatPlan(p: AutomationPlan, next?: string | null): string {
  return [
    `Plan:         ${p.id}`,
    `Project:      ${p.projectId}`,
    `Mode:         ${p.mode}`,
    `Status:       ${p.status}${p.waitReason ? ` (${p.waitReason})` : ''}`,
    ...(p.waitDetail ? [`Detail:       ${p.waitDetail}`] : []),
    `Tasks:        ${p.tasks.map((t) => t.taskId).join(' → ')}`,
    `Base:         ${p.initialBaseCommit.slice(0, 12)}`,
    `Delegation:   ${p.delegationId ?? 'none'}`,
    ...(next ? [`Next (human): ${next}`] : []),
    `Version:      ${p.version}`,
  ].join('\n');
}

function formatPlanEvent(e: AutomationEvent): string {
  const p = e.payload as Record<string, unknown>;
  const summary =
    e.type === 'PLAN_STATUS_CHANGED' || e.type === 'PLAN_WAIT_REASON'
      ? `${p.from} → ${p.to}${p.reason ? ` [${p.reason}]` : ''}${p.detail ? ` ${p.detail}` : ''}`
      : Object.entries(p)
          .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(' ');
  return `#${String(e.sequence).padStart(4)} ${e.createdAt} ${e.type.padEnd(20)} ${summary}`;
}

/** `devcontrol automation …` — plans never approve, merge or edit specs; every gate stays human. */
export function registerAutomation(program: Command, ctx: Context): void {
  const auto = program
    .command('automation')
    .description(
      'Supervised automation plans (Phase 4): run → checks → review → ≤1 rework → human approval → promotion',
    );
  const key = (k?: string) => k ?? crypto.randomUUID();
  const daemon = () => ctx.daemon(false);

  auto
    .command('create')
    .description('Draft a plan for an ordered list of tasks (does not run anything)')
    .requiredOption('-p, --project <id>', 'project id')
    .requiredOption('-t, --tasks <ids...>', 'task ids in execution order')
    .addOption(new Option('-m, --mode <mode>', 'automation mode').choices(AUTOMATION_MODES as unknown as string[]).default('OFF'))
    .option('--max-run-seconds <n>', 'per-run timeout ceiling', (v) => Number(v))
    .option('--json', 'JSON output')
    .action(async (opts: { project: string; tasks: string[]; mode: string; maxRunSeconds?: number; json?: boolean }) => {
      const res = await (await daemon()).request<{ plan: AutomationPlan }>('POST', '/automation/plans', {
        projectId: opts.project,
        taskIds: opts.tasks,
        mode: opts.mode,
        limits: opts.maxRunSeconds ? { maxRunSeconds: opts.maxRunSeconds } : undefined,
        actor: 'api',
      });
      if (opts.json) return ctx.json(res);
      ctx.out(formatPlan(res.plan));
      ctx.out(`\nNext: devcontrol automation preview ${res.plan.id}`);
    }); // prettier-ignore

  auto
    .command('list')
    .description('List plans')
    .option('-p, --project <id>', 'only this project')
    .addOption(new Option('--status <status>', 'only this status').choices(PLAN_STATUSES as unknown as string[]))
    .option('--json', 'JSON output')
    .action((opts: { project?: string; status?: PlanStatus; json?: boolean }) => {
      const plans = ctx.store.automation.listPlans({ projectId: opts.project, status: opts.status });
      if (opts.json) return ctx.json({ plans });
      if (!plans.length) return ctx.out('No automation plans.');
      ctx.out(table(['PLAN', 'PROJECT', 'MODE', 'STATUS', 'REASON', 'TASKS', 'UPDATED'], plans.map((p) => [p.id, p.projectId, p.mode, p.status, p.waitReason ?? '', p.tasks.map((t) => t.taskId).join(','), p.updatedAt])));
    }); // prettier-ignore

  auto
    .command('show')
    .description('Plan status, steps, candidates and the next human action')
    .argument('<plan>', 'plan id')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { json?: boolean }) => {
      const d = await (await daemon()).request<{ plan: AutomationPlan; nextHumanAction: string | null; steps: { stepType: string; taskId: string; runId?: string; reviewId?: string; createdAt: string }[]; candidates: { taskId: string; runId: string; candidateCommit: string }[]; promotions: { taskId: string; newApprovedTip: string }[] }>('GET', `/automation/plans/${id}`);
      if (opts.json) return ctx.json(d);
      ctx.out(formatPlan(d.plan, d.nextHumanAction));
      if (d.steps.length) {
        ctx.out('\nSteps:');
        ctx.out(table(['TYPE', 'TASK', 'RUN', 'REVIEW', 'AT'], d.steps.map((s) => [s.stepType, s.taskId, s.runId?.slice(0, 8) ?? '', s.reviewId?.slice(0, 8) ?? '', s.createdAt])));
      }
      if (d.candidates.length) {
        ctx.out('\nCandidates:');
        ctx.out(table(['TASK', 'RUN', 'COMMIT', 'PROMOTED'], d.candidates.map((c) => [c.taskId, c.runId.slice(0, 8), c.candidateCommit, d.promotions.some((p) => p.newApprovedTip === c.candidateCommit) ? 'yes' : ''])));
      }
    }); // prettier-ignore

  auto
    .command('preview')
    .description('What activation would do: tasks, gates, limits, maximum GPT/Claude usage (no calls)')
    .argument('<plan>', 'plan id')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { json?: boolean }) => {
      const pv = await (await daemon()).request<{ plan: AutomationPlan; automationEnabled: boolean; tasks: { taskId: string; status: string; specUnchanged: boolean; effectiveTimeoutSeconds: number; humanGates: string[] }[]; maxGptRequests: number; maxGptReservationUsd: number; maxClaudeRuns: number; supervisor: { mode: string; callable: boolean; blockReason?: string }; nextHumanAction: string | null }>('GET', `/automation/plans/${id}/preview`);
      if (opts.json) return ctx.json(pv);
      ctx.out(formatPlan(pv.plan, pv.nextHumanAction));
      ctx.out(`\nAutomation flag: ${pv.automationEnabled ? 'on' : 'off (DEVCONTROL_AUTOMATION=on is required to activate)'}`);
      ctx.out(`Max Claude runs: ${pv.maxClaudeRuns}`);
      ctx.out(`Max GPT reviews: ${pv.maxGptRequests} (reservation ≤ $${pv.maxGptReservationUsd.toFixed(2)}; Supervisor ${pv.supervisor.mode}${pv.supervisor.callable ? '' : `, blocked: ${pv.supervisor.blockReason}`})`);
      ctx.out(table(['TASK', 'STATUS', 'SPEC', 'TIMEOUT', 'HUMAN GATES'], pv.tasks.map((t) => [t.taskId, t.status, t.specUnchanged ? 'unchanged' : 'CHANGED', `${t.effectiveTimeoutSeconds}s`, t.humanGates.join('; ')])));
    }); // prettier-ignore

  const command = (name: string, description: string, path: string, needsConfirm: boolean) => {
    const c = auto.command(name).description(description).argument('<plan>', 'plan id');
    if (needsConfirm) c.option('--confirm', 'confirm the action');
    c.option('--idempotency-key <key>', 'repeat-safe key')
      .option('--json', 'JSON output')
      .action(async (id: string, opts: { confirm?: boolean; idempotencyKey?: string; json?: boolean }) => {
        if (needsConfirm && !opts.confirm)
          throw new ValidationError(`--confirm is required to ${name} a plan`);
        const res = await (
          await daemon()
        ).request<{ plan: AutomationPlan }>('POST', `/automation/plans/${id}/${path}`, {
          confirm: needsConfirm ? true : undefined,
          idempotencyKey: key(opts.idempotencyKey),
          actor: 'api',
        });
        if (opts.json) return ctx.json(res);
        ctx.out(
          `Plan ${res.plan.id}: ${res.plan.status}${res.plan.waitReason ? ` (${res.plan.waitReason})` : ''}`,
        );
      });
  };
  command('activate', 'Start a DRAFT plan (requires DEVCONTROL_AUTOMATION=on)', 'activate', true);
  command('pause', 'Stop starting new work; the current run/review finishes first', 'pause', false);
  command('stop-now', 'Immediately stop the plan’s Claude run and abort its GPT request', 'stop-now', false);
  command('resume', 'Resume a PAUSED/NEEDS_HUMAN plan', 'resume', true);
  command('cancel', 'Cancel the plan (stops its work; revokes its delegation)', 'cancel', true);

  auto
    .command('events')
    .description('Plan event history; --follow streams until the plan ends')
    .argument('<plan>', 'plan id')
    .option('-f, --follow', 'keep printing new events')
    .option('--after <sequence>', 'only events after this sequence', (v) => Number(v), 0)
    .option('--json', 'one JSON event per line')
    .action(async (id: string, opts: { follow?: boolean; after: number; json?: boolean }) => {
      ctx.store.automation.requirePlan(id);
      let after = opts.after;
      const pollMs = ctx.io.pollMs ?? 300;
      for (;;) {
        const events = ctx.store.automation.events(id, after, 1000);
        for (const e of events) {
          after = e.sequence;
          ctx.out(opts.json ? JSON.stringify(e) : formatPlanEvent(e));
        }
        if (!opts.follow) return;
        if (events.length === 1000) continue;
        const p = ctx.store.automation.requirePlan(id);
        if (TERMINAL.includes(p.status) && events.length === 0) {
          if (!opts.json) ctx.out(`Plan ${p.status}`);
          return;
        }
        if (ctx.io.signal?.aborted) return;
        await sleep(pollMs, ctx.io.signal);
        if (ctx.io.signal?.aborted) return;
      }
    });

  auto
    .command('candidates')
    .description('Candidate snapshots (internal refs) with checks, review and promotion state')
    .argument('<plan>', 'plan id')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { json?: boolean }) => {
      const res = await (await daemon()).request<{ candidates: { taskId: string; runId: string; candidateCommit: string; attempt?: number; review: { status: string; verdict: string | null } | null; promoted: boolean; checks: { name: string; status: string }[] }[] }>('GET', `/automation/plans/${id}/candidates`);
      if (opts.json) return ctx.json(res);
      if (!res.candidates.length) return ctx.out('No candidates yet.');
      ctx.out(table(['TASK', 'RUN', 'ATTEMPT', 'COMMIT', 'CHECKS', 'REVIEW', 'PROMOTED'], res.candidates.map((c) => [c.taskId, c.runId.slice(0, 8), String(c.attempt ?? ''), c.candidateCommit, c.checks.map((x) => `${x.name}:${x.status}`).join(' '), c.review ? `${c.review.status}${c.review.verdict ? `/${c.review.verdict}` : ''}` : '-', c.promoted ? 'yes' : ''])));
    }); // prettier-ignore

  auto
    .command('promote')
    .description('Move the internal approved tip to an approved task’s candidate (never touches main)')
    .argument('<plan>', 'plan id')
    .requiredOption('-t, --task <id>', 'approved task id')
    .requiredOption('-c, --candidate <commit>', 'candidate commit (from `automation candidates`)')
    .option('--confirm', 'confirm the promotion')
    .option('--idempotency-key <key>', 'repeat-safe key')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { task: string; candidate: string; confirm?: boolean; idempotencyKey?: string; json?: boolean }) => {
      if (!opts.confirm) throw new ValidationError('--confirm is required to promote a candidate');
      const res = await (await daemon()).request<{ plan: AutomationPlan }>('POST', `/automation/plans/${id}/promote`, { confirm: true, taskId: opts.task, candidateCommit: opts.candidate, idempotencyKey: key(opts.idempotencyKey), actor: 'api' });
      if (opts.json) return ctx.json(res);
      ctx.out(`Promoted ${opts.candidate.slice(0, 12)} for ${opts.task}. Plan ${res.plan.status}. main was not changed.`);
    }); // prettier-ignore

  const del = auto
    .command('delegation')
    .description('Bounded, revocable consent for automatic GPT review (DELEGATED plans)');
  del
    .command('preview')
    .description('Show the delegation scope, risks, prerequisites and the confirmation phrase')
    .argument('<plan>', 'plan id')
    .option('--paths <globs...>', 'allowed paths (default: all non-secret paths)')
    .option('--extensions <exts...>', 'allowed file extensions')
    .option('--hours <n>', 'expiry in hours (1–24)', (v) => Number(v), 24)
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { paths?: string[]; extensions?: string[]; hours: number; json?: boolean }) => {
      const pv = await (await daemon()).request<{ scope: Record<string, unknown>; risks: string[]; prerequisites: { ok: boolean; what: string }[]; ready: boolean; confirmationPhrase: string; expiresInHours: number; policyHash: string }>('POST', `/automation/plans/${id}/delegations/preview`, { allowedPaths: opts.paths, allowedExtensions: opts.extensions, expiresInHours: opts.hours });
      if (opts.json) return ctx.json(pv);
      ctx.out(`Scope:        ${JSON.stringify(pv.scope)}`);
      ctx.out(`Expires in:   ${pv.expiresInHours}h   policy ${pv.policyHash.slice(0, 16)}`);
      for (const r of pv.risks) ctx.out(`Risk:         ${r}`);
      for (const p of pv.prerequisites) ctx.out(`${p.ok ? '[ok]  ' : '[MISSING]'}     ${p.what}`);
      ctx.out(pv.ready ? `\nTo delegate, run: devcontrol automation delegation create ${id} --phrase "${pv.confirmationPhrase}"` : '\nNot ready: fix the missing prerequisites first.');
    }); // prettier-ignore
  del
    .command('create')
    .description('Create the delegation (requires typing the exact confirmation phrase)')
    .argument('<plan>', 'plan id')
    .requiredOption('--phrase <text>', 'the confirmation phrase shown by `delegation preview`')
    .option('--paths <globs...>', 'allowed paths')
    .option('--extensions <exts...>', 'allowed file extensions')
    .option('--hours <n>', 'expiry in hours (1–24)', (v) => Number(v), 24)
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { phrase: string; paths?: string[]; extensions?: string[]; hours: number; json?: boolean }) => {
      const res = await (await daemon()).request<{ delegation: { consentId: string; expiresAt: string } }>('POST', `/automation/plans/${id}/delegations`, { confirm: true, confirmationPhrase: opts.phrase, allowedPaths: opts.paths, allowedExtensions: opts.extensions, expiresInHours: opts.hours, idempotencyKey: key(), actor: 'api' });
      if (opts.json) return ctx.json(res);
      ctx.out(`Delegation ${res.delegation.consentId} active until ${res.delegation.expiresAt}. Revoke: devcontrol automation delegation revoke ${id} ${res.delegation.consentId}`);
    }); // prettier-ignore
  del
    .command('revoke')
    .description('Revoke a delegation immediately')
    .argument('<plan>', 'plan id')
    .argument('<consent>', 'consent id')
    .action(async (id: string, consent: string) => {
      await (
        await daemon()
      ).request('POST', `/automation/plans/${id}/delegations/${consent}/revoke`, { actor: 'api' });
      ctx.out(`Delegation ${consent} revoked.`);
    });
}
