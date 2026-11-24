import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectConfig } from '../../src/config/schema.js';
import { parseTaskMarkdown } from '../../src/parser/markdown-task.js';
import { MIGRATIONS, schemaVersion } from '../../src/storage/database.js';
import { Store } from '../../src/storage/store.js';
import { ConflictError, InvalidTransitionError } from '../../src/util/errors.js';
import { ROOT, rmrf, taskMarkdown, tempDir } from '../helpers.js';

const PROJECT: ProjectConfig = {
  id: 'demo',
  name: 'Demo',
  repoPath: '/repo',
  configPath: '/home/projects/demo/project.yaml',
  protectedBranches: ['main'],
  protectedPaths: [],
  claude: { permissionMode: 'acceptEdits', allowedTools: [], disallowedTools: [], passEnv: [] },
  externalReview: { enabled: false },
  verification: { commands: [] },
};

const spec = (id: string, deps: string[] = []) =>
  parseTaskMarkdown(taskMarkdown(id, { dependencies: deps }), {
    specPath: `tasks/demo/${id}.md`,
    defaultProjectId: 'demo',
  });

describe('Store', () => {
  let dir: string;
  let dbPath: string;
  let store: Store;

  beforeEach(() => {
    dir = tempDir();
    dbPath = path.join(dir, 'data', 'devcontrol.db');
    store = Store.open(dbPath);
    store.projects.upsert(PROJECT);
  });
  afterEach(() => {
    store.close();
    rmrf(dir);
  });

  const newRun = (id: string, taskId = 'T-1') =>
    store.runs.create({
      id,
      projectId: 'demo',
      taskId,
      taskSpecHash: 'h',
      taskSpecContent: 'c',
      timeoutSeconds: 60,
    });

  it('applies migrations once and survives reopen with all data', () => {
    store.tasks.importSpec(spec('T-1'));
    const run = newRun('run-1');
    store.runs.transition(run.id, 'STARTING');
    store.events.append(run.id, { type: 'ASSISTANT_MESSAGE', payload: { text: 'hello' } });
    store.close();

    store = Store.open(dbPath);
    expect(schemaVersion(store.db)).toBe(MIGRATIONS.length);
    expect(store.tasks.get('demo', 'T-1')?.title).toBe('Task T-1');
    expect(store.runs.get('run-1')?.status).toBe('STARTING');
    expect(store.events.list('run-1').map((e) => e.type)).toEqual([
      'RUN_CREATED',
      'RUN_STATUS_CHANGED',
      'ASSISTANT_MESSAGE',
    ]);
  });

  it('assigns gap-free increasing sequences per run', () => {
    store.tasks.importSpec(spec('T-1'));
    store.tasks.importSpec(spec('T-2'));
    newRun('a', 'T-1');
    for (let i = 0; i < 20; i++) store.events.append('a', { type: 'STDERR', payload: { line: String(i) } });
    const seqs = store.events.list('a').map((e) => e.sequence);
    expect(seqs).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
    expect(store.events.list('a', { afterSequence: 18 }).map((e) => e.sequence)).toEqual([19, 20, 21]);
  });

  it('keeps events append-only at the database level', () => {
    store.tasks.importSpec(spec('T-1'));
    newRun('a');
    expect(() => store.db.prepare('UPDATE events SET type = ? ').run('X')).toThrow(/append-only/);
    expect(() => store.db.prepare('DELETE FROM events').run()).toThrow(/append-only/);
    expect(() =>
      store.db
        .prepare(
          "INSERT INTO events (run_id, sequence, timestamp, type, payload_json) VALUES ('a', 1, 'now', 'X', '{}')",
        )
        .run(),
    ).toThrow(/UNIQUE/);
  });

  it('allows only one active run per project, even when bypassing the repository', () => {
    store.tasks.importSpec(spec('T-1'));
    store.tasks.importSpec(spec('T-2'));
    newRun('first', 'T-1');
    expect(() => newRun('second', 'T-2')).toThrowError(ConflictError);
    expect(() =>
      store.db
        .prepare(
          `INSERT INTO runs (id, project_id, task_id, attempt, task_spec_hash, task_spec_content, status,
             timeout_seconds, created_at, updated_at) VALUES ('raw', 'demo', 'T-2', 1, 'h', 'c', 'RUNNING', 1, 'n', 'n')`,
        )
        .run(),
    ).toThrow(/UNIQUE/);
    // Once the first run is terminal a new one may start; attempts are numbered per task.
    store.runs.transition('first', 'FAILED');
    const again = newRun('third', 'T-1');
    expect(again.attempt).toBe(2);
  });

  it('reserves two independent parallel slots transactionally and releases terminal reservations', () => {
    for (const id of ['T-1', 'T-2', 'T-3']) store.tasks.importSpec(spec(id));
    const start = (id: string, taskId: string, file: string) => store.runs.create({
      id, projectId: 'demo', taskId, taskSpecHash: 'h', taskSpecContent: 'c', timeoutSeconds: 60,
      parallelReservation: { baseCommit: 'a'.repeat(40), writes: [file], reads: [], maxBudgetUsd: 1, maxReservedBudgetUsd: 2 },
    });
    start('a', 'T-1', 'a.ts');
    expect(() => start('conflict', 'T-2', 'A.ts')).toThrow(/scope conflict/);
    expect(() => newRun('serial', 'T-2')).toThrowError(ConflictError);
    start('b', 'T-2', 'b.ts');
    expect(() => start('c', 'T-3', 'c.ts')).toThrow(/capacity/);
    store.runs.transition('a', 'FAILED');
    start('c', 'T-3', 'c.ts');
    expect(store.runs.listActive('demo')).toHaveLength(2);
  });

  it('allows only one independent verification slot across runs', () => {
    store.tasks.importSpec(spec('T-1'));
    const first = newRun('first');
    store.runs.transition(first.id, 'FAILED');
    const second = newRun('second');
    store.runs.transition(second.id, 'FAILED');
    const start = (runId: string) => store.verifications.start({ id: `v-${runId}`, runId, fingerprint: 'fp', policyVersion: 'test', actor: 'test' });
    const report = start(first.id);
    expect(() => start(second.id)).toThrow(/slot busy/);
    store.verifications.finish(report.id, { status: 'INCONCLUSIVE', endedAt: new Date().toISOString(), durationMs: 0 });
    expect(start(second.id).status).toBe('RUNNING');
  });

  it('records a terminal status only once', () => {
    store.tasks.importSpec(spec('T-1'));
    newRun('a');
    store.runs.transition('a', 'STARTING');
    store.runs.transition('a', 'RUNNING');
    store.runs.transition('a', 'SUCCEEDED');
    expect(() => store.runs.transition('a', 'FAILED')).toThrowError(InvalidTransitionError);
    expect(store.events.count('a', 'RUN_STATUS_CHANGED')).toBe(3);
  });

  it('rolls back a transition atomically when the event write fails', () => {
    store.tasks.importSpec(spec('T-1'));
    newRun('a');
    store.db.exec(
      "CREATE TRIGGER fail_events BEFORE INSERT ON events WHEN NEW.type = 'RUN_STATUS_CHANGED' BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    );
    expect(() => store.runs.transition('a', 'STARTING')).toThrow(/boom/);
    expect(store.runs.get('a')?.status).toBe('CREATED');
  });

  it('handles concurrent writers from separate processes without sequence collisions', async () => {
    store.tasks.importSpec(spec('T-1'));
    newRun('shared');
    store.close();
    const script = path.join(dir, 'writer.mjs');
    fs.writeFileSync(
      script,
      `import { Store } from ${JSON.stringify(pathToImport(path.join(ROOT, 'src/storage/store.ts')))};
       const s = Store.open(process.argv[2]);
       for (let i = 0; i < 100; i++) s.events.append('shared', { type: 'STDERR', payload: { w: process.argv[3], i } });
       s.close();`,
    );
    const run = (w: string) =>
      new Promise<number>((resolve) => {
        const child = fork(script, [dbPath, w], {
          execArgv: ['--import', 'tsx'],
          cwd: ROOT,
          stdio: 'inherit',
        });
        child.on('exit', (code) => resolve(code ?? 1));
      });
    expect(await Promise.all([run('A'), run('B'), run('C')])).toEqual([0, 0, 0]);
    store = Store.open(dbPath);
    const events = store.events.list('shared', { limit: 10_000 });
    expect(events).toHaveLength(301);
    expect(events.map((e) => e.sequence)).toEqual(Array.from({ length: 301 }, (_, i) => i + 1));
    for (const w of ['A', 'B', 'C']) {
      const mine = events
        .filter((e) => (e.payload as { w?: string }).w === w)
        .map((e) => (e.payload as { i: number }).i);
      expect(mine).toEqual(Array.from({ length: 100 }, (_, i) => i)); // per-writer order preserved
    }
  }, 60_000);

  it('re-import updates the same file but rejects the same id from another file', () => {
    expect(store.tasks.importSpec(spec('T-1')).action).toBe('created');
    expect(store.tasks.importSpec(spec('T-1')).action).toBe('unchanged');
    const changed = { ...spec('T-1'), specHash: 'different', specContent: 'x' };
    expect(store.tasks.importSpec(changed).action).toBe('updated');
    expect(() => store.tasks.importSpec({ ...spec('T-1'), specPath: 'tasks/demo/other.md' })).toThrowError(
      /Duplicate task id/,
    );
  });

  it('derives PENDING/READY from dependencies', () => {
    store.tasks.importSpec(spec('B', ['A']));
    expect(store.tasks.get('demo', 'B')?.status).toBe('PENDING');
    store.tasks.importSpec(spec('A'));
    expect(store.tasks.get('demo', 'A')?.status).toBe('READY');
    store.tasks.setStatus('demo', 'A', 'IN_PROGRESS');
    store.tasks.setStatus('demo', 'A', 'AWAITING_REVIEW');
    store.tasks.setStatus('demo', 'A', 'COMPLETED');
    expect(store.tasks.get('demo', 'B')?.status).toBe('READY');
  });

  it('redacts secrets and caps payload size when storing events', () => {
    store.tasks.importSpec(spec('T-1'));
    newRun('a');
    const e = store.events.append('a', {
      type: 'TOOL_STARTED',
      payload: {
        input: { api_key: 'abc123456789', note: 'token sk-ant-api03-ABCDEFGHIJKLMNOP' },
        big: 'x'.repeat(400_000),
      },
    });
    const json = JSON.stringify(e.payload);
    expect(json).not.toContain('abc123456789');
    expect(json).not.toContain('sk-ant-api03-ABCDEFGHIJKLMNOP');
    expect((e.payload as { truncated?: boolean }).truncated).toBe(true);
  });
});

function pathToImport(p: string): string {
  return new URL(`file:///${p.replace(/\\/g, '/').replace(/^\//, '')}`).href;
}
