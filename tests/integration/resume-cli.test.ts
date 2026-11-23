import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Daemon } from '../../src/daemon/server.js';
import type { Run } from '../../src/domain/run.js';
import { Store } from '../../src/storage/store.js';
import { ExitCode } from '../../src/util/errors.js';
import { cli, makeHome, startDaemon, type TestHome, waitFor } from '../helpers.js';

let h: TestHome;
let daemon: Daemon | undefined;

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  h?.cleanup();
});

async function importAndStart(id: string, opts: Parameters<TestHome['writeTask']>[1] = {}): Promise<Run> {
  const file = h.writeTask(id, opts);
  const imp = await cli(h, ['task', 'import', file]);
  expect(imp.code, imp.stderr).toBe(0);
  const res = await cli(h, ['run', 'start', id, '--json']);
  expect(res.code, res.stderr + res.stdout).toBe(0);
  return (JSON.parse(res.stdout) as { run: Run }).run;
}

describe('CLI: run resume', () => {
  it('documents resume and the dry-run/confirm contract in --help, distinct from `run start`', async () => {
    h = makeHome();
    const help = await cli(h, ['run', 'resume', '--help']);
    expect(help.code).toBe(ExitCode.OK);
    expect(help.stdout).toMatch(/--dry-run/);
    expect(help.stdout).toMatch(/--confirm/);
    expect(help.stdout).toMatch(/new run and new worktree/);
  });

  it('rejects specifying both --dry-run and --confirm, and specifying neither', async () => {
    h = makeHome();
    daemon = await startDaemon(h);
    const run = await importAndStart('T1', { directives: ['result-error boom'] });
    await waitFor(() => (daemon as Daemon).store.runs.require(run.id).status === 'FAILED');

    const both = await cli(h, ['run', 'resume', run.id, '--dry-run', '--confirm']);
    expect(both.code).not.toBe(ExitCode.OK);
    const neither = await cli(h, ['run', 'resume', run.id]);
    expect(neither.code).not.toBe(ExitCode.OK);
  });

  it('--dry-run is side-effect free and needs no daemon at all', async () => {
    h = makeHome();
    // No startDaemon() call here — DEVCONTROL_HOME has no daemon.json, proving --dry-run never tries to reach one.
    const file = h.writeTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    expect((await cli(h, ['task', 'import', file])).code).toBe(0);

    daemon = await startDaemon(h); // started only to produce a FAILED run to preview; stopped right after
    const res = await cli(h, ['run', 'start', 'T1', '--json']);
    const started = (JSON.parse(res.stdout) as { run: Run }).run;
    await waitFor(() => daemon?.store.runs.require(started.id).status === 'FAILED');
    await daemon.stop();
    daemon = undefined;
    expect(fs.existsSync(path.join(h.config.dataDir, 'daemon.json'))).toBe(false);

    const dry = await cli(h, ['run', 'resume', started.id, '--dry-run', '--json']);
    expect(dry.code, dry.stderr).toBe(ExitCode.OK);
    const { preview } = JSON.parse(dry.stdout) as { preview: { eligible: boolean; filesChanged: number } };
    expect(preview.eligible).toBe(true);
    expect(preview.filesChanged).toBe(1);

    // No run, ref or checkpoint was created by the preview alone.
    const store = Store.open(h.config.dbPath);
    try {
      expect(store.runs.list({}).length).toBe(1);
      expect(store.resumes.bySourceRun(started.id)).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('--confirm starts a distinct new run through the real daemon HTTP API', async () => {
    h = makeHome();
    daemon = await startDaemon(h);
    const source = await importAndStart('T1', {
      directives: ['append src/app.txt x', 'write docs/new.txt hi', 'result-error boom'],
    });
    await waitFor(() => (daemon as Daemon).store.runs.require(source.id).status === 'FAILED');

    const res = await cli(h, ['run', 'resume', source.id, '--confirm', '--json']);
    expect(res.code, res.stderr + res.stdout).toBe(ExitCode.OK);
    const { run: resumed } = JSON.parse(res.stdout) as { run: Run };
    expect(resumed.id).not.toBe(source.id);

    await waitFor(() => (daemon as Daemon).store.runs.require(resumed.id).workspacePath);
    const final = (daemon as Daemon).store.runs.require(resumed.id);
    expect(fs.readFileSync(path.join(final.workspacePath as string, 'docs', 'new.txt'), 'utf8')).toContain('hi');

    // Resuming again is refused/replayed, never a second new run.
    const again = await cli(h, ['run', 'resume', source.id, '--confirm', '--json']);
    expect(JSON.parse(again.stdout).run.id).toBe(resumed.id);
    expect((daemon as Daemon).store.runs.list({ taskId: 'T1' })).toHaveLength(2);
  }, 30_000);

  it('rejects resuming an unknown run id', async () => {
    h = makeHome();
    const res = await cli(h, ['run', 'resume', 'not-a-real-run', '--dry-run']);
    expect(res.code).toBe(ExitCode.NOT_FOUND);
  });
});
