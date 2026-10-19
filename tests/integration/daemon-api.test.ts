/**
 * P2-01 (API contract, task detail, human decisions) and P2-02 (SSE) against a real daemon,
 * real SQLite and the Fake Claude CLI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import * as C from '../../src/api/contracts.js';
import { Daemon } from '../../src/daemon/server.js';
import type { Run } from '../../src/domain/run.js';
import { silentLogger } from '../../src/util/logger.js';
import { cli, gitIn, makeHome, type TestHome, waitFor } from '../helpers.js';
import { eventFrames, openStream, sequences } from '../sse-client.js';

let h: TestHome;
let daemon: Daemon | undefined;
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  h?.cleanup();
});

async function setup(sse: Parameters<typeof Daemon.start>[0]['sse'] = {}) {
  h = makeHome();
  daemon = await Daemon.start({ config: h.config, logger: silentLogger, port: 0, env: h.env, sse });
  return daemon;
}

async function api(method: string, p: string, body?: unknown, token = daemon?.token) {
  const res = await fetch(`http://127.0.0.1:${daemon?.port}/api${p}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

function expectShape<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`contract violation: ${JSON.stringify(parsed.error.issues, null, 2)}`);
  return parsed.data;
}

async function runTask(id: string, opts: Parameters<TestHome['writeTask']>[1] = {}): Promise<Run> {
  const file = h.writeTask(id, opts);
  expect((await cli(h, ['task', 'import', file])).code).toBe(0);
  const res = await api('POST', '/runs', { task: id });
  expect(res.status).toBe(201);
  return (res.body as { run: Run }).run;
}
const finished = (id: string) => (daemon as Daemon).service.waitForRun(id);

describe('P2-01 API contract', () => {
  it('all endpoints match the published response contracts', async () => {
    await setup();
    const run = await runTask('C1', {
      directives: [
        'write 디렉터리/파일.txt hi',
        'append src/app.txt more',
        'delete obsolete.txt',
        'binary b.bin',
      ],
    });
    expect((await finished(run.id)).status).toBe('SUCCEEDED');

    expectShape(C.HealthResponse, (await api('GET', '/health')).body);
    expect(expectShape(C.HealthResponse, (await api('GET', '/health')).body).apiVersion).toBe(5);
    expectShape(C.ProjectsResponse, (await api('GET', '/projects')).body);
    expectShape(C.TasksResponse, (await api('GET', '/tasks')).body);
    expectShape(C.RunsResponse, (await api('GET', '/runs')).body);
    const detail = expectShape(C.RunDetailResponse, (await api('GET', `/runs/${run.id}`)).body);
    expect(detail.lastSequence).toBeGreaterThan(5);
    expect(detail.issues?.warnings).toBe(0);
    expectShape(C.EventsResponse, (await api('GET', `/runs/${run.id}/events?after=2&limit=3`)).body);
    const changes = expectShape(C.ChangesResponse, (await api('GET', `/runs/${run.id}/changes`)).body);
    expect(changes.changes?.files.length).toBe(4);
    const task = expectShape(C.TaskDetailResponse, (await api('GET', '/tasks/C1?project=demo')).body);
    expect(task.specFile.changedSinceImport).toBe(false);
    expect(task.runs).toHaveLength(1);
    const summary = expectShape(C.SummaryResponse, (await api('GET', '/ui/summary?project=demo')).body);
    expect(summary.progress).toEqual({ completed: 0, total: 1 });
    expect(summary.tasks.byStatus.AWAITING_REVIEW).toBe(1);
    expect(summary.recentRuns[0]?.id).toBe(run.id);
  });

  it('keeps v1 routes and error codes unchanged', async () => {
    await setup();
    expect((await api('GET', '/runs/does-not-exist')).status).toBe(404);
    expect((await api('GET', '/tasks?status=NOPE')).status).toBe(400);
    expect((await api('POST', '/runs', { task: 'X', extra: 1 })).status).toBe(400);
    expect((await api('GET', '/nope')).status).toBe(404);
    expect((await api('GET', '/runs?limit=abc')).status).toBe(400);
  });

  it('requires the bearer token on every new endpoint', async () => {
    await setup();
    for (const [m, p] of [
      ['GET', '/tasks/X'],
      ['POST', '/tasks/X/approve'],
      ['POST', '/tasks/X/notes'],
      ['GET', '/ui/summary'],
      ['GET', '/runs/X/changes'],
      ['GET', '/runs/X/events/stream'],
    ] as const) {
      expect((await api(m, p, m === 'POST' ? {} : undefined, 'wrong')).status, `${m} ${p}`).toBe(401);
    }
  });

  it('reports spec drift and unmet dependencies in task detail', async () => {
    await setup();
    const file = h.writeTask('D1');
    h.writeTask('D2', { dependencies: ['D1'] });
    await cli(h, ['task', 'import', 'tasks/demo']);
    fs.appendFileSync(path.join(h.home, file), '\nedited\n');
    const d1 = expectShape(C.TaskDetailResponse, (await api('GET', '/tasks/D1')).body);
    expect(d1.specFile.changedSinceImport).toBe(true);
    const d2 = expectShape(C.TaskDetailResponse, (await api('GET', '/tasks/D2')).body);
    expect(d2.unmetDependencies).toEqual(['D1']);
    expect((await api('GET', '/tasks/NOPE')).status).toBe(404);
  });
});

describe('P2-01 human decisions', () => {
  it('approves only AWAITING_REVIEW, records an audit action and never touches git', async () => {
    await setup();
    const mainBefore = gitIn(h.repo, 'rev-parse', 'refs/heads/main');
    h.writeTask('A1');
    await cli(h, ['task', 'import', 'tasks/demo/A1.md']);

    const tooEarly = await api('POST', '/tasks/A1/approve', { confirm: true, actor: 'dashboard' });
    expect(tooEarly.status).toBe(409);
    expect((tooEarly.body as { code: string }).code).toBe('INVALID_TRANSITION');
    expect(daemon?.store.actions.list('demo', 'A1')).toHaveLength(0); // DB unchanged on failure

    const run = (await api('POST', '/runs', { task: 'A1' })).body as { run: Run };
    await finished(run.run.id);
    expect((await api('POST', '/tasks/A1/approve', { actor: 'dashboard' })).status).toBe(400); // no confirm

    const ok = expectShape(
      C.DecisionResponse,
      (await api('POST', '/tasks/A1/approve', { confirm: true, actor: 'dashboard', project: 'demo' })).body,
    );
    expect(ok.task.status).toBe('COMPLETED');
    expect(ok.action).toMatchObject({ kind: 'APPROVE', actor: 'dashboard', runId: run.run.id });
    expect(ok.action.payload).toMatchObject({ gitMerge: false, fromStatus: 'AWAITING_REVIEW' });
    expect((await api('POST', '/tasks/A1/approve', { confirm: true })).status).toBe(409); // duplicate
    expect(gitIn(h.repo, 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
    expect(gitIn(h.repo, 'status', '--porcelain')).toBe('');
  });

  it('concurrent approvals: exactly one succeeds', async () => {
    await setup();
    const run = await runTask('A2');
    await finished(run.id);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => api('POST', '/tasks/A2/approve', { confirm: true, actor: 'dashboard' })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(daemon?.store.actions.list('demo', 'A2').filter((a) => a.kind === 'APPROVE')).toHaveLength(1);
  });

  it('CLI and HTTP approval share the same service and audit log', async () => {
    await setup();
    const run = await runTask('A3');
    await finished(run.id);
    const res = await cli(h, ['task', 'approve', 'A3', '--json']);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout).action).toMatchObject({ kind: 'APPROVE', actor: 'cli' });
    expect((await api('POST', '/tasks/A3/approve', { confirm: true })).status).toBe(409);
    expect((await cli(h, ['task', 'approve', 'A3'])).code).toBe(4);
    expect((await cli(h, ['task', 'history', 'A3'])).stdout).toMatch(/APPROVE\s+cli/);
  });

  it('stores notes and criterion marks; rejects invalid ones; reopen refuses active tasks', async () => {
    await setup();
    const run = await runTask('N1', { directives: ['hang'] });
    await waitFor(() => daemon?.store.runs.require(run.id).status === 'RUNNING');
    expect((await api('POST', '/tasks/N1/reopen', { confirm: true })).status).toBe(409);

    const note = await api('POST', '/tasks/N1/notes', {
      text: 'Looks off-scope <script>x</script>',
      runId: run.id,
      actor: 'dashboard',
    });
    expect(note.status).toBe(201);
    expect((await api('POST', '/tasks/N1/notes', { text: '' })).status).toBe(400);
    expect((await api('POST', '/tasks/N1/notes', { text: 'x'.repeat(4001) })).status).toBe(400);
    expect((await api('POST', '/tasks/N1/notes', { text: 'x', runId: 'other-run' })).status).toBe(404);
    const mark = await api('POST', '/tasks/N1/criteria', { runId: run.id, index: 0, verdict: 'FAIL' });
    expect(mark.status).toBe(201);
    expect(
      (await api('POST', '/tasks/N1/criteria', { runId: run.id, index: 9, verdict: 'PASS' })).status,
    ).toBe(400);
    expect(
      (await api('POST', '/tasks/N1/criteria', { runId: run.id, index: 0, verdict: 'MAYBE' })).status,
    ).toBe(400);
    const detail = expectShape(C.TaskDetailResponse, (await api('GET', '/tasks/N1')).body);
    expect(detail.actions.map((a) => a.kind)).toEqual(['NOTE', 'CRITERION_MARK']);
    // notes are append-only
    expect(() => daemon?.store.db.prepare('DELETE FROM operator_actions').run()).toThrow(/append-only/);
    await api('POST', `/runs/${run.id}/stop`);
    await finished(run.id);
  });
});

describe('P2-06 per-file diff', () => {
  it('serves one file at a time, with limits and clear truncation flags', async () => {
    await setup();
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`).join(' ');
    const run = await runTask('F1', {
      directives: [`write big.txt ${lines}`, 'write 한글.txt 안녕', 'delete obsolete.txt', 'binary img.bin'],
    });
    await finished(run.id);
    const get = async (p: string, extra = '') =>
      expectShape(
        C.FileDiffResponse,
        (await api('GET', `/runs/${run.id}/diff?path=${encodeURIComponent(p)}${extra}`)).body,
      );
    expect((await get('한글.txt')).diff).toContain('+안녕');
    expect((await get('obsolete.txt')).diff).toContain('-remove me');
    const bin = await get('img.bin');
    expect(bin.found).toBe(true);
    expect(bin.diff).toMatch(/Binary files/);
    const cut = await get('big.txt', '&maxLines=3');
    expect(cut.truncated).toBe(true);
    expect(cut.diff.split('\n')).toHaveLength(3);
    expect((await api('GET', `/runs/${run.id}/diff?path=../../etc/passwd`)).status).toBe(404);
    // v1 behaviour without ?path is unchanged
    expect(
      ((await api('GET', `/runs/${run.id}/diff`)).body as { changes: { diff: string } }).changes.diff,
    ).toContain('diff --git');
  });
});

describe('P2-02 SSE', () => {
  it('replays a finished run in order, then ends the stream', async () => {
    const d = await setup();
    const run = await runTask('S1', { directives: ['say a', 'say b'] });
    await finished(run.id);
    const total = d.store.events.lastSequence(run.id);
    const s = openStream(d.port, d.token, run.id);
    expect(await s.status).toBe(200);
    await s.closed;
    expect(sequences(s.frames)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    expect(s.frames.at(-1)).toMatchObject({ event: 'stream-end' });
    expect(JSON.parse(s.frames.at(-1)?.data as string)).toMatchObject({
      status: 'SUCCEEDED',
      lastSequence: total,
    });
    expect(s.frames[0]?.retry).toBe('2000');
    expect(eventFrames(s.frames)[0]?.id).toBe('1');
  });

  it('resumes from ?after and from Last-Event-ID without duplicates', async () => {
    const d = await setup();
    const run = await runTask('S2', { directives: ['say a', 'say b', 'say c'] });
    await finished(run.id);
    const total = d.store.events.lastSequence(run.id);
    const a = openStream(d.port, d.token, run.id, { after: 5 });
    await a.closed;
    expect(sequences(a.frames)[0]).toBe(6);
    expect(sequences(a.frames).at(-1)).toBe(total);
    const b = openStream(d.port, d.token, run.id, { lastEventId: total - 2, after: 1 });
    await b.closed;
    expect(sequences(b.frames)).toEqual([total - 1, total]);
  });

  it('tails a live run, sends heartbeats, and closes when the run is stopped', async () => {
    const d = await setup({ heartbeatMs: 150, pollMs: 50 });
    const run = await runTask('S3', { directives: ['say started', 'hang'] });
    const s = openStream(d.port, d.token, run.id);
    await s.waitFor((f) => eventFrames(f).some((e) => (e.data ?? '').includes('"started"')));
    await s.waitFor((f) => f.some((x) => x.comment === 'heartbeat'));
    await api('POST', `/runs/${run.id}/stop`);
    await s.closed;
    const types = eventFrames(s.frames).map((f) => (JSON.parse(f.data as string) as { type: string }).type);
    expect(types).toContain('STOP_REQUESTED');
    expect(types.at(-1)).toBe('RUN_CANCELLED');
    expect(JSON.parse(s.frames.at(-1)?.data as string).status).toBe('CANCELLED');
    const seqs = sequences(s.frames);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  });

  it('delivers an event burst completely and in order with bounded batches', async () => {
    const d = await setup();
    const run = await runTask('S4', { directives: ['flood 3000'] });
    const s = openStream(d.port, d.token, run.id);
    await s.closed;
    await finished(run.id);
    const seqs = sequences(s.frames);
    expect(seqs.length).toBe(d.store.events.lastSequence(run.id));
    expect(seqs.length).toBeGreaterThan(3000);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  }, 60_000);

  it('releases resources when the client aborts, and drops a client that stops reading', async () => {
    const d = await setup({ slowClientTimeoutMs: 300 });
    const run = await runTask('S5', { directives: ['flood 4000', 'hang'] });
    const fast = openStream(d.port, d.token, run.id);
    await fast.waitFor((f) => eventFrames(f).length > 10);
    expect(d.activeSseClients).toBe(1);
    fast.abort();
    await waitFor(() => d.activeSseClients === 0, 5000);

    const slow = openStream(d.port, d.token, run.id, { pause: true });
    expect(await slow.status).toBe(200);
    await waitFor(() => d.store.events.lastSequence(run.id) > 4000, 20_000);
    await waitFor(() => d.activeSseClients === 0, 10_000); // daemon gave up on the stalled client
    expect(d.activeSseClients).toBe(0);
    await api('POST', `/runs/${run.id}/stop`);
    await finished(run.id);
  }, 60_000);

  it('returns 404 for unknown runs and survives a daemon restart via Last-Event-ID', async () => {
    const d = await setup();
    expect(await openStream(d.port, d.token, 'nope').status).toBe(404);
    const run = await runTask('S6', { directives: ['say one', 'hang'] });
    const s = openStream(d.port, d.token, run.id);
    await s.waitFor((f) => eventFrames(f).some((e) => (e.data ?? '').includes('"one"')));
    await d.stop(); // stream is cut; run becomes INTERRUPTED
    await s.closed;
    const last = sequences(s.frames).at(-1) as number; // what the client actually received
    daemon = await Daemon.start({ config: h.config, logger: silentLogger, port: 0, env: h.env });
    const resumed = openStream(daemon.port, daemon.token, run.id, { lastEventId: last });
    await resumed.closed;
    const all = [...sequences(s.frames), ...sequences(resumed.frames)];
    expect(all).toEqual(all.map((_, i) => i + 1));
    expect(JSON.parse(resumed.frames.at(-1)?.data as string).status).toBe('INTERRUPTED');
  }, 30_000);
});
