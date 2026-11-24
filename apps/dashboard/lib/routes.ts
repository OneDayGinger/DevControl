/**
 * The only daemon calls the dashboard may make. The browser never names a daemon URL:
 * it calls /api/dashboard/<path>, which must match one of these entries exactly.
 * Mutating entries force `actor: 'dashboard'` and are protected by session + CSRF + Origin.
 */
import type { z } from 'zod';
import * as C from '@core/api/contracts';

export type BffRoute = {
  method: 'GET' | 'POST';
  /** BFF path pattern below /api/dashboard (`:name` = one URL-safe segment). */
  pattern: string;
  /** Daemon path builder (below /api). Params are URL-encoded by the matcher. */
  daemon: (p: Record<string, string>) => string;
  /** Query parameters forwarded verbatim (others are dropped). */
  query?: string[];
  /** Response contract the daemon's 2xx body must satisfy. */
  schema?: z.ZodType;
  /** Body fields accepted from the browser. */
  body?: string[];
  /** Stamp `actor: 'dashboard'` server-side (the browser can never choose the actor). */
  actor?: boolean;
  stream?: boolean;
};

const SUBMIT = ['confirmExternalTransfer', 'manifestHash', 'idempotencyKey'];
const DELEGATION_SCOPE = ['allowedPaths', 'allowedExtensions', 'expiresInHours'];

export const BFF_ROUTES: BffRoute[] = [
  { method: 'GET', pattern: 'health', daemon: () => '/health', schema: C.HealthResponse },
  {
    method: 'GET',
    pattern: 'summary',
    daemon: () => '/ui/summary',
    query: ['project'],
    schema: C.SummaryResponse,
  },
  { method: 'GET', pattern: 'projects', daemon: () => '/projects', schema: C.ProjectsResponse },
  {
    method: 'GET',
    pattern: 'tasks',
    daemon: () => '/tasks',
    query: ['project', 'status'],
    schema: C.TasksResponse,
  },
  {
    method: 'GET',
    pattern: 'tasks/:id',
    daemon: (p) => `/tasks/${p.id}`,
    query: ['project'],
    schema: C.TaskDetailResponse,
  },
  {
    method: 'GET',
    pattern: 'runs',
    daemon: () => '/runs',
    query: ['project', 'task', 'active', 'limit'],
    schema: C.RunsResponse,
  },
  { method: 'GET', pattern: 'runs/:id', daemon: (p) => `/runs/${p.id}`, schema: C.RunDetailResponse },
  {
    method: 'GET',
    pattern: 'runs/:id/events',
    daemon: (p) => `/runs/${p.id}/events`,
    query: ['after', 'limit', 'type'],
    schema: C.EventsResponse,
  },
  {
    method: 'GET',
    pattern: 'runs/:id/stream',
    daemon: (p) => `/runs/${p.id}/events/stream`,
    query: ['after'],
    stream: true,
  },
  {
    method: 'GET',
    pattern: 'runs/:id/changes',
    daemon: (p) => `/runs/${p.id}/changes`,
    schema: C.ChangesResponse,
  },
  {
    method: 'GET',
    pattern: 'runs/:id/file-diff',
    daemon: (p) => `/runs/${p.id}/diff`,
    query: ['path', 'maxLines', 'maxBytes'],
    schema: C.FileDiffResponse,
  },
  {
    method: 'POST',
    pattern: 'runs',
    daemon: () => '/runs',
    body: ['task', 'project', 'timeoutSeconds', 'parallel'],
    schema: C.RunResponse,
  },
  {
    method: 'POST',
    pattern: 'runs/:id/stop',
    daemon: (p) => `/runs/${p.id}/stop`,
    body: [],
    schema: C.StopResponse,
  },
  {
    method: 'POST',
    pattern: 'runs/:id/resume',
    daemon: (p) => `/runs/${p.id}/resume`,
    body: ['confirm'],
    actor: true,
    schema: C.ResumeResponse,
  },
  {
    method: 'POST',
    pattern: 'runs/:id/verify-independent',
    daemon: (p) => `/runs/${p.id}/verify-independent`,
    body: ['confirm'],
    actor: true,
    schema: C.VerifyIndependentResponse,
  },
  {
    method: 'GET',
    pattern: 'runs/:id/verifications',
    daemon: (p) => `/runs/${p.id}/verifications`,
    schema: C.VerificationsResponse,
  },
  {
    method: 'POST',
    pattern: 'tasks/:id/approve',
    daemon: (p) => `/tasks/${p.id}/approve`,
    body: ['project', 'confirm'],
    actor: true,
    schema: C.DecisionResponse,
  },
  {
    method: 'POST',
    pattern: 'tasks/:id/reopen',
    daemon: (p) => `/tasks/${p.id}/reopen`,
    body: ['project', 'confirm', 'reason'],
    actor: true,
    schema: C.DecisionResponse,
  },
  {
    method: 'POST',
    pattern: 'tasks/:id/notes',
    daemon: (p) => `/tasks/${p.id}/notes`,
    body: ['project', 'runId', 'text'],
    actor: true,
    schema: C.ActionResponse,
  },
  {
    method: 'POST',
    pattern: 'tasks/:id/criteria',
    daemon: (p) => `/tasks/${p.id}/criteria`,
    body: ['project', 'runId', 'index', 'verdict'],
    actor: true,
    schema: C.ActionResponse,
  },

  // ---- Phase 3: GPT Supervisor ----
  {
    method: 'GET',
    pattern: 'supervisor/status',
    daemon: () => '/supervisor/status',
    query: ['project', 'task'],
    schema: C.SupervisorStatusResponse,
  },
  {
    method: 'POST',
    pattern: 'supervisor/disable',
    daemon: () => '/supervisor/disable',
    body: ['confirm', 'reason'],
    actor: true,
    schema: C.DisableResponse,
  },
  {
    method: 'GET',
    pattern: 'runs/:id/checks',
    daemon: (p) => `/runs/${p.id}/checks`,
    schema: C.ChecksResponse,
  },
  {
    method: 'POST',
    pattern: 'runs/:id/checks',
    daemon: (p) => `/runs/${p.id}/checks`,
    body: [],
    actor: true,
    schema: C.ChecksResponse,
  },
  {
    method: 'GET',
    pattern: 'runs/:id/reviews/preview',
    daemon: (p) => `/runs/${p.id}/reviews/preview`,
    schema: C.PreviewResponse,
  },
  {
    method: 'GET',
    pattern: 'runs/:id/reviews',
    daemon: (p) => `/runs/${p.id}/reviews`,
    schema: C.ReviewListResponse,
  },
  {
    method: 'POST',
    pattern: 'runs/:id/reviews',
    daemon: (p) => `/runs/${p.id}/reviews`,
    body: SUBMIT,
    actor: true,
    schema: C.SubmitReviewResponse,
  },
  {
    method: 'GET',
    pattern: 'reviews/:id',
    daemon: (p) => `/reviews/${p.id}`,
    schema: C.ReviewDetailResponse,
  },
  {
    method: 'GET',
    pattern: 'reviews/:id/evidence',
    daemon: (p) => `/reviews/${p.id}/evidence`,
    schema: C.EvidenceResponse,
  },
  {
    method: 'POST',
    pattern: 'reviews/:id/cancel',
    daemon: (p) => `/reviews/${p.id}/cancel`,
    body: [],
    schema: C.SubmitReviewResponse.pick({ review: true }),
  },
  {
    method: 'GET',
    pattern: 'tasks/:id/supervisor',
    daemon: (p) => `/tasks/${p.id}/supervisor`,
    query: ['project'],
    schema: C.TaskThreadResponse,
  },
  {
    method: 'POST',
    pattern: 'tasks/:id/supervisor/preview',
    daemon: (p) => `/tasks/${p.id}/supervisor/preview`,
    body: ['kind', 'project', 'runId', 'text'],
    schema: C.PreviewResponse,
  },
  {
    method: 'POST',
    pattern: 'tasks/:id/supervisor/questions',
    daemon: (p) => `/tasks/${p.id}/supervisor/questions`,
    body: ['project', 'runId', 'question', ...SUBMIT],
    actor: true,
    schema: C.SubmitTaskRequestResponse,
  },
  {
    method: 'POST',
    pattern: 'tasks/:id/supervisor/plan-drafts',
    daemon: (p) => `/tasks/${p.id}/supervisor/plan-drafts`,
    body: ['project', 'runId', 'request', ...SUBMIT],
    actor: true,
    schema: C.SubmitTaskRequestResponse,
  },
  // ---- DC-V2-06-CHAT: project-scoped GPT chat (Task optional; never fabricates an answer) ----
  {
    method: 'GET',
    pattern: 'projects/:id/chat',
    daemon: (p) => `/projects/${p.id}/chat`,
    schema: C.ProjectChatThreadResponse,
  },
  {
    method: 'POST',
    pattern: 'projects/:id/chat/preview',
    daemon: (p) => `/projects/${p.id}/chat/preview`,
    body: ['text', 'intent', 'contextFiles'],
    schema: C.PreviewResponse,
  },
  {
    method: 'POST',
    pattern: 'projects/:id/chat/messages',
    daemon: (p) => `/projects/${p.id}/chat/messages`,
    body: ['text', 'intent', 'contextFiles', ...SUBMIT],
    actor: true,
    schema: C.SubmitChatMessageResponse,
  },
  {
    method: 'POST',
    pattern: 'projects/:id/plans/:planId/approve',
    daemon: (p) => `/projects/${p.id}/plans/${p.planId}/approve`,
    body: ['hash', 'confirm'], actor: true,
    schema: C.ProjectPlanApprovalResponse,
  },
  {
    method:'POST', pattern:'projects/:id/plans/:planId/execute',
    daemon:(p) => `/projects/${p.id}/plans/${p.planId}/execute`,
    body:['hash','confirm','maxBudgetUsd'], actor:true, schema:C.ProjectPlanExecutionResponse,
  },
  {
    method:'POST', pattern:'projects/:id/plans/:planId/stop',
    daemon:(p) => `/projects/${p.id}/plans/${p.planId}/stop`,
    body:['confirm'], actor:true, schema:C.ProjectPlanExecutionResponse,
  },
  // ---- v4: supervised automation (every gate is a human action; the BFF stamps the actor) ----
  {
    method: 'GET',
    pattern: 'automation/plans',
    daemon: () => '/automation/plans',
    query: ['project', 'status'],
    schema: C.PlansResponse,
  },
  {
    method: 'POST',
    pattern: 'automation/plans',
    daemon: () => '/automation/plans',
    body: ['projectId', 'taskIds', 'mode', 'limits'],
    actor: true,
    schema: C.PlanResponse,
  },
  {
    method: 'GET',
    pattern: 'automation/plans/:id',
    daemon: (p) => `/automation/plans/${p.id}`,
    schema: C.PlanDetailResponse,
  },
  {
    method: 'GET',
    pattern: 'automation/plans/:id/preview',
    daemon: (p) => `/automation/plans/${p.id}/preview`,
    schema: C.PlanPreviewResponse,
  },
  ...(['activate', 'pause', 'stop-now', 'resume', 'cancel'] as const).map((cmd): BffRoute => ({
    method: 'POST',
    pattern: `automation/plans/:id/${cmd}`,
    daemon: (p) => `/automation/plans/${p.id}/${cmd}`,
    body: ['confirm', 'idempotencyKey', 'expectedVersion'],
    actor: true,
    schema: C.PlanResponse,
  })),
  {
    method: 'GET',
    pattern: 'automation/plans/:id/events',
    daemon: (p) => `/automation/plans/${p.id}/events`,
    query: ['after', 'limit'],
    schema: C.PlanEventsResponse,
  },
  {
    method: 'GET',
    pattern: 'automation/plans/:id/stream',
    daemon: (p) => `/automation/plans/${p.id}/events/stream`,
    query: ['after'],
    stream: true,
  },
  {
    method: 'GET',
    pattern: 'automation/plans/:id/candidates',
    daemon: (p) => `/automation/plans/${p.id}/candidates`,
    schema: C.PlanCandidatesResponse,
  },
  {
    method: 'POST',
    pattern: 'automation/plans/:id/promote',
    daemon: (p) => `/automation/plans/${p.id}/promote`,
    body: ['confirm', 'taskId', 'candidateCommit', 'idempotencyKey'],
    actor: true,
    schema: C.PlanResponse,
  },
  {
    method: 'POST',
    pattern: 'automation/plans/:id/delegations/preview',
    daemon: (p) => `/automation/plans/${p.id}/delegations/preview`,
    body: DELEGATION_SCOPE,
    schema: C.DelegationPreviewResponse,
  },
  {
    method: 'POST',
    pattern: 'automation/plans/:id/delegations',
    daemon: (p) => `/automation/plans/${p.id}/delegations`,
    body: [...DELEGATION_SCOPE, 'confirm', 'confirmationPhrase', 'idempotencyKey'],
    actor: true,
    schema: C.DelegationResponse,
  },
  {
    method: 'POST',
    pattern: 'automation/plans/:id/delegations/:consentId/revoke',
    daemon: (p) => `/automation/plans/${p.id}/delegations/${p.consentId}/revoke`,
    body: [],
    actor: true,
    schema: C.DelegationResponse,
  },
  // ---- v5: operations (read-only + human-approved backup; restore is CLI-only, never here) ----
  {
    method: 'GET',
    pattern: 'ops/doctor',
    daemon: () => '/ops/doctor',
    query: ['project', 'fresh'],
    schema: C.DoctorResponse,
  },
  { method: 'GET', pattern: 'ops/health', daemon: () => '/ops/health', schema: C.OpsHealthResponse },
  {
    method: 'GET',
    pattern: 'ops/integrity',
    daemon: () => '/ops/integrity',
    query: ['project'],
    schema: C.IntegrityResponse,
  },
  {
    method: 'GET',
    pattern: 'ops/incidents',
    daemon: () => '/ops/recovery/incidents',
    query: ['unresolved', 'limit'],
    schema: C.IncidentsResponse,
  },
  {
    method: 'GET',
    pattern: 'ops/worktrees',
    daemon: () => '/ops/worktrees',
    query: ['project'],
    schema: C.WorktreesResponse,
  },
  { method: 'GET', pattern: 'ops/backups', daemon: () => '/ops/backups', schema: C.BackupsResponse },
  {
    method: 'POST',
    pattern: 'ops/backups/preview',
    daemon: () => '/ops/backups/preview',
    body: [],
    schema: C.BackupPreviewResponse,
  },
  {
    method: 'POST',
    pattern: 'ops/backups',
    daemon: () => '/ops/backups',
    body: ['confirm', 'idempotencyKey'],
    actor: true,
    schema: C.BackupCreateResponse,
  },
];

const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

export type Matched = { route: BffRoute; daemonPath: string };

/** Resolves a BFF request to its daemon path, or undefined when it is not allow-listed. */
export function matchRoute(method: string, segments: string[], search: URLSearchParams): Matched | undefined {
  for (const route of BFF_ROUTES) {
    if (route.method !== method) continue;
    const parts = route.pattern.split('/');
    if (parts.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string;
      const seg = segments[i] as string;
      if (part.startsWith(':')) {
        if (!SEGMENT.test(seg)) {
          ok = false;
          break;
        }
        params[part.slice(1)] = encodeURIComponent(seg);
      } else if (part !== seg) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const q = new URLSearchParams();
    for (const name of route.query ?? []) for (const v of search.getAll(name)) q.append(name, v);
    const qs = q.toString();
    return { route, daemonPath: route.daemon(params) + (qs ? `?${qs}` : '') };
  }
  return undefined;
}

/** Keeps only allow-listed body fields and stamps the actor. */
export function filterBody(route: BffRoute, body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const k of route.body ?? []) {
      if (k in body) out[k] = (body as Record<string, unknown>)[k];
    }
  }
  if (route.actor) out.actor = 'dashboard';
  return out;
}
