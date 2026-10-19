import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { AutomationPlan, PlanStatus } from '../src/automation/domain.js';
import { Daemon } from '../src/daemon/server.js';
import type { ExecutionBoundary } from '../src/isolation/boundary.js';
import type { Failpoints } from '../src/reliability/failpoints.js';
import { loadSupervisorConfig, supervisorEnv } from '../src/supervisor/config.js';
import { FakeSupervisorAdapter } from '../src/supervisor/fake-adapter.js';
import { silentLogger } from '../src/util/logger.js';
import { cli, makeHome, type TestHome, waitFor } from './helpers.js';
import { fakeOpenAI, type TransportMode } from './supervisor-helpers.js';

export type Ctx = {
  h: TestHome;
  d: Daemon;
  fake: FakeSupervisorAdapter;
  transport: ReturnType<typeof fakeOpenAI>;
  api: (method: string, p: string, body?: unknown) => Promise<{ status: number; body: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
};

export const TEST_KEY = 'sk-proj-AUTOTEST-0123456789abcdefghijklmnopqrstu';

export async function startAutomation(o: {
  live?: boolean;
  /** undefined with flagFromEnv: let the daemon read DEVCONTROL_AUTOMATION itself. */
  enabled?: boolean;
  flagFromEnv?: boolean;
  projectYaml?: string[];
  transport?: TransportMode | ((n: number) => TransportMode);
  output?: (body: Record<string, unknown>) => unknown;
  openaiTimeoutMs?: number;
  env?: Record<string, string>;
  now?: () => number;
  home?: TestHome;
  isolation?: ExecutionBoundary;
  failpoints?: Failpoints;
  diskProbe?: (dir: string) => number | undefined;
} = {}): Promise<Ctx> {
  const h =
    o.home ??
    makeHome({
      projectYaml: [
        'externalReview: { enabled: true }',
        'verification:',
        '  commands:',
        `    - { name: unit-tests, run: ${JSON.stringify([process.execPath, '-e', 'process.exit(0)'])}, timeoutSeconds: 30 }`,
        ...(o.projectYaml ?? []),
      ],
      env: {
        ...(o.live ? { DEVCONTROL_SUPERVISOR_PROVIDER: 'openai', OPENAI_API_KEY: TEST_KEY } : {}),
        ...o.env,
      },
    });
  const fake = new FakeSupervisorAdapter({ slowMs: 2000 });
  const transport = fakeOpenAI({ mode: o.transport, output: o.output });
  const d = await Daemon.start({
    config: h.config,
    logger: silentLogger,
    port: 0,
    env: h.env,
    supervisor: loadSupervisorConfig(supervisorEnv(h.home, h.env)),
    openaiFetch: transport.fetch,
    openaiTimeoutMs: o.openaiTimeoutMs,
    fakeSupervisor: fake,
    automationEnabled: o.flagFromEnv ? undefined : (o.enabled ?? true),
    automationTickMs: 150,
    now: o.now,
    isolation: o.isolation,
    failpoints: o.failpoints,
    diskProbe: o.diskProbe,
  });
  const api = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${d.port}/api${p}`, {
      method,
      headers: { authorization: `Bearer ${d.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { h, d, fake, transport, api };
} // prettier-ignore

/** Writes and imports a task whose objective carries a Fake GPT marker. */
export async function importMarked(
  h: TestHome,
  id: string,
  o: { marker?: string; directives?: string[]; dependencies?: string[]; scopePaths?: string[] } = {},
) {
  const file = path.join(h.home, 'tasks', 'demo', `${id}.md`);
  fs.writeFileSync(
    file,
    [
      '---',
      `id: ${id}`,
      ...(o.dependencies?.length ? [`dependencies: [${o.dependencies.join(', ')}]`] : []),
      ...(o.scopePaths ? [`scopePaths: ${JSON.stringify(o.scopePaths)}`] : []),
      '---',
      `# ${id}`,
      '## Objective',
      `Implement ${id}. [fake-gpt:${o.marker ?? 'pass'}]`,
      '## Scope',
      '- src/',
      '## Out of Scope',
      '- docs',
      '## Acceptance Criteria',
      '- the feature exists',
      '## Verification',
      '- unit tests',
      ...(o.directives ?? [`append src/${id}.ts line`]).map((d) => `<!-- fake: ${d} -->`),
    ].join('\n'),
  );
  const r = await cli(h, ['task', 'import', `tasks/demo/${id}.md`]);
  expect(r.code, r.stderr).toBe(0);
}

export const key = () => crypto.randomUUID();

export async function waitPlan(
  c: Ctx,
  planId: string,
  statuses: PlanStatus[],
  timeoutMs = 30_000,
): Promise<AutomationPlan> {
  return waitFor(() => {
    const p = c.d.store.automation.getPlan(planId);
    return p && statuses.includes(p.status) ? p : undefined;
  }, timeoutMs);
}

/** Human GUIDED consent: preview the manifest and request the review of a run (Phase 3 API). */
export async function humanReview(c: Ctx, runId: string, confirm = true) {
  const pv = await c.api('GET', `/runs/${runId}/reviews/preview`);
  expect(pv.status).toBe(200);
  const res = await c.api('POST', `/runs/${runId}/reviews`, {
    confirmExternalTransfer: confirm,
    manifestHash: pv.body.manifestHash,
    idempotencyKey: key(),
    actor: 'dashboard',
  });
  expect([200, 202]).toContain(res.status);
  return res.body.review.id as string;
}

export function currentRunId(c: Ctx, planId: string): string {
  return c.d.automation.currentWork(c.d.store.automation.requirePlan(planId)).run?.id as string;
}

export async function createActive(
  c: Ctx,
  taskIds: string[],
  mode = 'GUIDED',
  limits?: Record<string, unknown>,
) {
  const created = await c.api('POST', '/automation/plans', { projectId: 'demo', taskIds, mode, limits });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.plan.id as string;
  const act = await c.api('POST', `/automation/plans/${id}/activate`, {
    confirm: true,
    idempotencyKey: key(),
  });
  expect(act.status, JSON.stringify(act.body)).toBe(200);
  return id;
}

export { solReview } from './supervisor-helpers.js';

/** A clock the test can move forward. */
export function movableClock() {
  let offset = 0;
  return { now: () => Date.now() + offset, advance: (ms: number) => (offset += ms) };
}
