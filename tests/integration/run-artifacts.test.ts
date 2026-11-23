import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProjectFile } from '../../src/config/schema.js';
import { ClaudeCliAdapter } from '../../src/runner/claude-adapter.js';
import { defaultTreeKiller } from '../../src/runner/process-manager.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { importTasks, syncProjects } from '../../src/services/project-service.js';
import { Store } from '../../src/storage/store.js';
import { silentLogger } from '../../src/util/logger.js';
import { FAKE_CLAUDE, gitIn, makeHome, type TestHome } from '../helpers.js';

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

function setup() {
  h = makeHome();
  store = Store.open(h.config.dbPath);
  syncProjects(store, h.config);
  service = new ExecutionService({
    store,
    config: h.config,
    adapter: new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: false, env: h.env }),
    killer: defaultTreeKiller(),
    logger: silentLogger,
    loadProject: (id) => readProjectFile(path.join(h.config.projectsDir, id, 'project.yaml')),
  });
  return { store, service };
}

function addTask(id: string, opts: Parameters<TestHome['writeTask']>[1] = {}) {
  importTasks(store as Store, h.config, [h.writeTask(id, opts)]);
}

function artifactEvents(runId: string) {
  return (store as Store).events.list(runId).filter((e) => e.type === 'CLAUDE_SYSTEM');
}

describe('run artifact isolation (DC-V2-03)', () => {
  it('reserves a per-run artifact root outside the worktree/.git and reports write access honestly', async () => {
    const { service } = setup();
    addTask('T1');
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(run.status).toBe('SUCCEEDED');

    const created = artifactEvents(run.id).find(
      (e) => (e.payload as { subtype?: string }).subtype === 'run_artifacts',
    );
    const payload = created?.payload as { root: string; created: boolean; writeAvailability: string };
    expect(payload.created).toBe(true);
    expect(payload.writeAvailability).toBe('NOT_AVAILABLE');
    expect(fs.statSync(payload.root).isDirectory()).toBe(true);

    // Strictly outside the run worktree and outside .git — never a place Git change
    // collection or the protected-path/scope checks would ever look.
    expect(payload.root.startsWith(run.workspacePath as string)).toBe(false);
    expect(payload.root).toBe(path.join(h.config.dataDir, 'run-artifacts', run.id));

    const summary = artifactEvents(run.id).find(
      (e) => (e.payload as { subtype?: string }).subtype === 'run_artifacts_summary',
    );
    expect(summary?.payload).toMatchObject({ fileCount: 0, totalBytes: 0, withinLimits: true });
  });

  it('fully isolates two runs by run id (one project allows only one active run at a time)', async () => {
    const { service } = setup();
    addTask('T1');
    addTask('T2');
    const r1 = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    const r2 = await service.waitForRun(service.startRun({ task: 'T2' }).id);
    expect(r1.id).not.toBe(r2.id);
    const rootOf = (run: typeof r1) =>
      (artifactEvents(run.id).find((e) => (e.payload as { subtype?: string }).subtype === 'run_artifacts')
        ?.payload as { root: string }).root;
    const root1 = rootOf(r1);
    const root2 = rootOf(r2);
    expect(root1).not.toBe(root2);
    fs.writeFileSync(path.join(root1, 'marker.txt'), 'only for run 1');
    expect(fs.existsSync(path.join(root2, 'marker.txt'))).toBe(false);
  });

  it('flags a diagnostic-looking new file as SUSPECTED_ARTIFACT without hiding it or failing the run', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['write decompiled/Foo.class fake-bytecode-not-real'] });
    const before = gitIn(h.repo, 'rev-parse', 'main');
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(run.status).toBe('SUCCEEDED'); // a suspected artifact alone never fails the run

    const changes = store.runs.getChanges(run.id);
    const flagged = changes?.files.find((f) => f.path === 'decompiled/Foo.class');
    expect(flagged).toBeTruthy(); // shown, never silently dropped from the recorded changes
    expect(flagged?.changeType).toBe('ADDED');
    expect(flagged?.suspectedArtifact?.reason).toBeTruthy();

    const warning = store.events
      .list(run.id)
      .find((e) => e.type === 'SYSTEM_WARNING' && (e.payload as { code?: string }).code === 'SUSPECTED_ARTIFACT');
    expect(warning).toBeTruthy();
    expect((warning?.payload as { message: string }).message).toContain('decompiled/Foo.class');

    // Protected branch (main) untouched by any of this.
    expect(gitIn(h.repo, 'rev-parse', 'main')).toBe(before);
  });

  it('never flags an ordinary file Claude legitimately adds', async () => {
    const { service, store } = setup();
    addTask('T1', { directives: ['write src/feature.ts export const x = 1;'] });
    const run = await service.waitForRun(service.startRun({ task: 'T1' }).id);
    expect(run.status).toBe('SUCCEEDED');
    const changes = store.runs.getChanges(run.id);
    const added = changes?.files.find((f) => f.path === 'src/feature.ts');
    expect(added?.suspectedArtifact).toBeUndefined();
    expect(
      store.events.list(run.id).some((e) => e.type === 'SYSTEM_WARNING' && (e.payload as { code?: string }).code === 'SUSPECTED_ARTIFACT'),
    ).toBe(false);
  });
});
