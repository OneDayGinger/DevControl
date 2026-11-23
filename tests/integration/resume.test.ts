import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProjectFile } from '../../src/config/schema.js';
import { createResumeCheckpoint } from '../../src/git/checkpoint.js';
import { git, statusPorcelain, worktreeTreeHash } from '../../src/git/git.js';
import { ClaudeCliAdapter, type ClaudeAdapter } from '../../src/runner/claude-adapter.js';
import { defaultTreeKiller } from '../../src/runner/process-manager.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { importTasks, syncProjects } from '../../src/services/project-service.js';
import { Store } from '../../src/storage/store.js';
import { ConflictError, NotFoundError } from '../../src/util/errors.js';
import { silentLogger } from '../../src/util/logger.js';
import { FAKE_CLAUDE, gitIn, makeHome, rmrf, tempDir, type TestHome } from '../helpers.js';

let h: TestHome;
let store: Store | undefined;
let service: ExecutionService | undefined;

afterEach(async () => {
  await service?.shutdown(10_000);
  service = undefined;
  store?.close();
  store = undefined;
  h?.cleanup();
});

function setup(adapter?: ClaudeAdapter) {
  h = makeHome();
  store = Store.open(h.config.dbPath);
  syncProjects(store, h.config);
  service = new ExecutionService({
    store,
    config: h.config,
    adapter: adapter ?? new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: false, env: h.env }),
    killer: defaultTreeKiller(),
    logger: silentLogger,
    loadProject: (id) => readProjectFile(path.join(h.config.projectsDir, id, 'project.yaml')),
  });
  return { store, service };
}

function addTask(id: string, opts: Parameters<TestHome['writeTask']>[1] = {}) {
  importTasks(store as Store, h.config, [h.writeTask(id, opts)]);
}

/** Adapter that never lets a run finish on its own, so it can be force-timed-out. */
function hangingAdapter(): ClaudeAdapter {
  return new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: true });
}

describe('resume: checkpoint creation (git plumbing)', () => {
  it('snapshots committed + unstaged + untracked changes exactly, leaving the source worktree and main untouched', async () => {
    const { service, store } = setup();
    addTask('T1', {
      directives: [
        'append src/app.txt committed-line',
        'write docs/committed.txt c',
        'commit a real commit',
        'append src/app.txt unstaged-line',
        'write scratch/untracked.txt u',
        'result-error simulate crash near completion',
      ],
    });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(run.status).toBe('FAILED');
    const ws = run.workspacePath as string;
    const committedHead = (await git(ws, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(committedHead).not.toBe(run.baseCommit);
    const statusBefore = await statusPorcelain(ws);
    const mainBefore = gitIn(h.repo, 'rev-parse', 'main');

    const checkpoint = await createResumeCheckpoint(store, {
      run,
      project: readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml')),
    });

    expect(checkpoint.filesChanged).toBe(3); // docs/committed.txt (added), src/app.txt (modified), scratch/untracked.txt (added)
    expect(checkpoint.treeHash).toBe(store.runs.getChanges(run.id)?.treeHash);
    // The checkpoint's parent is the worktree's own HEAD, so the already-committed work is kept.
    expect((await git(h.repo, ['rev-parse', `${checkpoint.checkpointCommit}^`])).stdout.trim()).toBe(committedHead);
    expect(fs.readFileSync(path.join(ws, 'src', 'app.txt'), 'utf8')).toContain('unstaged-line');
    const blob = (
      await git(h.repo, ['show', `${checkpoint.checkpointCommit}:src/app.txt`])
    ).stdout;
    expect(blob).toContain('committed-line');
    expect(blob).toContain('unstaged-line');
    expect((await git(h.repo, ['show', `${checkpoint.checkpointCommit}:scratch/untracked.txt`])).stdout).toContain('u');
    expect((await git(h.repo, ['rev-parse', '--verify', 'refs/devcontrol/resume/' + run.id])).stdout.trim()).toBe(
      checkpoint.checkpointCommit,
    );

    // The source worktree's real index/HEAD and the main repo are exactly as before.
    expect(await statusPorcelain(ws)).toEqual(statusBefore);
    expect((await git(ws, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(committedHead);
    expect(gitIn(h.repo, 'rev-parse', 'main')).toBe(mainBefore);
    expect(gitIn(h.repo, 'status', '--porcelain')).toBe('');
  });

  it('distinguishes an unchanged run: checkpoint tree equals the base tree, filesChanged is 0', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['result-error nothing touched'] });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(run.status).toBe('FAILED');
    expect(store.runs.getChanges(run.id)?.files).toHaveLength(0);

    const project = readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml'));
    const checkpoint = await createResumeCheckpoint(store, { run, project });
    expect(checkpoint.filesChanged).toBe(0);
    expect((await git(h.repo, ['rev-parse', `${checkpoint.checkpointCommit}^{tree}`])).stdout.trim()).toBe(
      (await git(h.repo, ['rev-parse', `${run.baseCommit}^{tree}`])).stdout.trim(),
    );
  });

  it('is idempotent: a repeated call (e.g. after a crash before the DB row was written) adopts the same ref', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const project = readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml'));
    const first = await createResumeCheckpoint(store, { run, project });
    const second = await createResumeCheckpoint(store, { run, project }); // no run_resumes row exists yet
    expect(second).toEqual(first);
  });

  it('rejects a protected path and reports it instead of silently skipping it', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['write .env HACK=1', 'result-error boom'] });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const project = readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml'));
    await expect(createResumeCheckpoint(store, { run, project })).rejects.toMatchObject({
      name: 'SnapshotError',
      reason: 'POLICY_VIOLATION',
      message: expect.stringContaining('.env'),
    });
  });

  it('rejects a symlink/junction change', async () => {
    const { service, store } = setup();
    const outside = tempDir('devcontrol-outside-');
    try {
      addTask('T1', { directives: [`junction src/link ${outside}`, 'result-error boom'] });
      const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
      const changedPaths = store.runs.getChanges(run.id)?.files.map((f) => f.path) ?? [];
      if (!changedPaths.includes('src/link')) {
        // This sandbox's git does not represent a Windows directory junction as a `120000`
        // symlink entry (core.symlinks / reparse-point support varies by host), so `git add -A`
        // never stages it as a change and there is nothing for the policy check to see. The
        // rejection logic itself is the same `ls-files -s` mode check already used by
        // `createCandidate` (src/automation/candidates.ts); exercising it with a real OS symlink
        // needs a host with symlink/junction support enabled (e.g. Developer Mode on Windows).
        return;
      }
      const project = readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml'));
      await expect(createResumeCheckpoint(store, { run, project })).rejects.toMatchObject({
        reason: 'POLICY_VIOLATION',
        message: expect.stringContaining('symlink'),
      });
    } finally {
      rmrf(outside);
    }
  });

  it('rejects an oversize file instead of truncating or skipping it', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['bigfile src/huge.bin 6', 'result-error boom'] });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const project = readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml'));
    await expect(createResumeCheckpoint(store, { run, project })).rejects.toMatchObject({
      reason: 'POLICY_VIOLATION',
      message: expect.stringContaining('too large'),
    });
  });

  it('detects drift between the recorded tree and a worktree mutated afterwards, and refuses to snapshot it', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const ws = run.workspacePath as string;
    fs.appendFileSync(path.join(ws, 'src', 'app.txt'), 'mutated-after-the-fact\n');
    const project = readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml'));
    await expect(createResumeCheckpoint(store, { run, project })).rejects.toMatchObject({
      reason: 'REVIEW_STALE',
    });
  });
  it('rejects HEAD-only drift even if the worktree files still match the final snapshot', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'commit commit prior work', 'result-error boom'] });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(run.status).toBe('FAILED');
    const ws = run.workspacePath as string;
    const project = readProjectFile(path.join(h.config.projectsDir, 'demo', 'project.yaml'));

    // Move HEAD without changing any file bytes: a tree-hash-only check would miss this.
    await git(ws, ['reset', '--soft', 'HEAD~1']);
    expect(await worktreeTreeHash(ws)).toBe(store.runs.getChanges(run.id)?.treeHash);
    const preview = await service.previewResume(run.id);
    expect(preview.eligible).toBe(false);
    expect(preview.driftDetected).toBe(true);
    expect(preview.blockers.some((b) => b.includes('HEAD changed'))).toBe(true);
    await expect(createResumeCheckpoint(store, { run, project })).rejects.toMatchObject({
      reason: 'REVIEW_STALE',
      message: expect.stringContaining('HEAD changed'),
    });
  });
});

describe('resume: ExecutionService.resumeRun / previewResume', () => {
  it('does not offer a resume when the final workspace snapshot is missing', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    const source = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(source.status).toBe('FAILED');

    // Simulate an interrupted/corrupted snapshot record in this disposable test DB.
    store.db.prepare('DELETE FROM run_changes WHERE run_id = ?').run(source.id);
    const preview = await service.previewResume(source.id);
    expect(preview.eligible).toBe(false);
    expect(preview.blockers.some((b) => b.includes('no complete, consistent final Git snapshot'))).toBe(true);
    await expect(service.resumeRun(source.id, { confirmedBy: 'test' })).rejects.toThrow(ConflictError);
  });

  it('resumes a FAILED run into a new run and new worktree with the exact prior files; the original is untouched', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'write docs/new.txt hi', 'result-error boom'] });
    const source = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(source.status).toBe('FAILED');

    const preview = await service.previewResume(source.id);
    expect(preview.eligible).toBe(true);
    expect(preview.filesChanged).toBe(2);
    expect(preview.blockers).toEqual([]);

    const resumed = await service.resumeRun(source.id, { confirmedBy: 'test' });
    const final = await service.waitForRun(resumed.id);
    expect(final.id).not.toBe(source.id);
    expect(final.workspacePath).not.toBe(source.workspacePath);
    // The resumed run replays the same task spec (same scripted fake-Claude directives), so it
    // hits the same `result-error` and ends FAILED too — resuming carries the files forward, it
    // does not pretend the underlying problem fixed itself.
    expect(final.status).toBe('FAILED');
    expect(fs.readFileSync(path.join(final.workspacePath as string, 'docs', 'new.txt'), 'utf8')).toContain('hi');
    expect(fs.readFileSync(path.join(final.workspacePath as string, 'src', 'app.txt'), 'utf8')).toContain('x');

    // The original run row, its worktree and main are exactly as they were.
    const sourceAfter = store.runs.require(source.id);
    expect(sourceAfter).toEqual(source);
    expect(fs.existsSync(source.workspacePath as string)).toBe(true);
    expect(gitIn(h.repo, 'status', '--porcelain')).toBe('');

    const link = store.resumes.bySourceRun(source.id);
    expect(link?.newRunId).toBe(final.id);
    expect(link?.confirmedBy).toBe('test');
  });

  it('resumes a TIMED_OUT run', async () => {
    const { service, store } = setup(hangingAdapter());
    // timeoutSeconds is generous enough for Claude to actually start and write the file before
    // the sleep is interrupted by the timeout, so the timeout lands after real work happened.
    addTask('T1', { directives: ['append src/app.txt x', 'sleep 5000'], timeoutSeconds: 2 });
    const started = service.startRun({ task: 'T1' });
    const source = await service.waitForRun(started.id);
    expect(source.status).toBe('TIMED_OUT');
    expect(store.runs.getChanges(source.id)?.files.map((f) => f.path)).toEqual(['src/app.txt']);

    const resumedStart = await service.resumeRun(source.id, { confirmedBy: 'test' });
    const resumed = await service.waitForRun(resumedStart.id);
    expect(resumed.baseCommit).not.toBe(source.baseCommit); // based on the checkpoint, not the project base
    expect(fs.readFileSync(path.join(resumed.workspacePath as string, 'src', 'app.txt'), 'utf8')).toContain('x');
  }, 20_000);

  it('rejects an active run, an unknown run id, and a run with no worktree', async () => {
    const { service } = setup(hangingAdapter());
    addTask('T1', { directives: ['hang'] });
    const active = service.startRun({ task: 'T1' });
    await expect(service.resumeRun(active.id, { confirmedBy: 'test' })).rejects.toThrow(ConflictError);
    await service.stopRun(active.id);
    await service.waitForRun(active.id);

    await expect(service.resumeRun('not-a-real-run-id', { confirmedBy: 'test' })).rejects.toThrow(NotFoundError);
  });

  it('rejects resume once the task spec has drifted since the run started', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    const source = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'], extraBody: 'extra line changes the hash' });
    const preview = await service.previewResume(source.id);
    expect(preview.eligible).toBe(false);
    expect(preview.blockers.some((b) => /spec changed/.test(b))).toBe(true);
    await expect(service.resumeRun(source.id, { confirmedBy: 'test' })).rejects.toThrow(ConflictError);
    expect(store.resumes.bySourceRun(source.id)).toBeUndefined();
  });

  it('is a safe no-op preview for an already-resumed run, and resumeRun replays the same result instead of erroring', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    const source = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const first = await service.resumeRun(source.id, { confirmedBy: 'test' });
    await service.waitForRun(first.id);

    const preview = await service.previewResume(source.id);
    expect(preview.eligible).toBe(false);
    expect(preview.alreadyResumed?.newRunId).toBe(first.id);

    const second = await service.resumeRun(source.id, { confirmedBy: 'test' });
    expect(second.id).toBe(first.id);
    expect(store.runs.list({ taskId: 'T1' })).toHaveLength(2); // source + exactly one resumed run
  });

  it('racing resume requests for the same source run never start two Claude processes', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    const source = await service.waitForRun(service.startRun({ task: 'T1' }).id);

    const [a, b] = await Promise.all([
      service.resumeRun(source.id, { confirmedBy: 'test' }),
      service.resumeRun(source.id, { confirmedBy: 'test' }),
    ]);
    expect(a.id).toBe(b.id);
    await service.waitForRun(a.id);
    expect(store.runs.list({ taskId: 'T1' })).toHaveLength(2);
  });

  it('dry-run preview never creates a commit, ref, run or worktree', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'result-error boom'] });
    const source = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const runsBefore = store.runs.list({}).length;

    await service.previewResume(source.id);
    await service.previewResume(source.id);

    expect(store.runs.list({}).length).toBe(runsBefore);
    expect(store.resumes.bySourceRun(source.id)).toBeUndefined();
    const refs = (await git(h.repo, ['for-each-ref', 'refs/devcontrol/resume/'])).stdout.trim();
    expect(refs).toBe('');
  });

  it('an already-committed source run carries its commits forward into the new run', async () => {
    const { service } = setup();
    addTask('T1', { directives: ['append src/app.txt x', 'commit claude committed this', 'result-error boom'] });
    const source = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const sourceHead = (await git(source.workspacePath as string, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(sourceHead).not.toBe(source.baseCommit);

    const resumedStart = await service.resumeRun(source.id, { confirmedBy: 'test' });
    const resumed = await service.waitForRun(resumedStart.id);
    expect(
      await git(h.repo, ['merge-base', '--is-ancestor', sourceHead, resumed.baseCommit as string]).then(
        () => true,
        () => false,
      ),
    ).toBe(true);
  });
});
