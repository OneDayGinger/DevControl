import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExitCode } from '../../src/util/errors.js';
import { cli, makeHome, ROOT, type TestHome, tsxNodeArgs } from '../helpers.js';

let h: TestHome;
beforeEach(() => {
  h = makeHome();
});
afterEach(() => h.cleanup());

describe('dashboard key commands', () => {
  it('ui key creates a stable key, rotates on request, and ui open never puts it in the URL', async () => {
    const first = await cli(h, ['ui', 'key']);
    expect(first.code).toBe(0);
    const key = first.stdout.trim();
    expect(key.length).toBeGreaterThanOrEqual(40);
    expect((await cli(h, ['ui', 'key'])).stdout.trim()).toBe(key);
    const rotated = (await cli(h, ['ui', 'key', '--rotate'])).stdout.trim();
    expect(rotated).not.toBe(key);
    const open = await cli(h, ['ui', 'open', '--no-browser']);
    expect(open.stdout).toContain('Dashboard: http://127.0.0.1:3000/login\n');
    expect(open.stdout).toContain(`Login key: ${rotated}`);
    expect((await cli(h, ['ui', 'open', '--no-browser', '--url', 'http://example.com'])).code).toBe(
      ExitCode.USAGE,
    );
  });
});

describe('CLI without a daemon', () => {
  it('project list shows projects (text and JSON)', async () => {
    const text = await cli(h, ['project', 'list']);
    expect(text.code).toBe(0);
    expect(text.stdout).toMatch(/^PROJECT\s+NAME\s+REPOSITORY/m);
    expect(text.stdout).toMatch(/^demo\s+Demo Project/m);
    const json = JSON.parse((await cli(h, ['project', 'list', '--json'])).stdout);
    expect(json.projects[0]).toMatchObject({ id: 'demo', name: 'Demo Project' });
  });

  it('project list warns about invalid project files but still lists valid ones', async () => {
    fs.mkdirSync(path.join(h.config.projectsDir, 'broken'));
    fs.writeFileSync(path.join(h.config.projectsDir, 'broken', 'project.yaml'), 'id: broken\n');
    const r = await cli(h, ['project', 'list']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/demo/);
    expect(r.stderr).toMatch(/Warning: Invalid project config .*broken/);
  });

  it('task import / list / show', async () => {
    h.writeTask('A-1');
    h.writeTask('A-2', { dependencies: ['A-1'] });
    const imp = await cli(h, ['task', 'import', 'tasks/demo']);
    expect(imp.code).toBe(0);
    expect(imp.stdout).toBe('Imported task A-1 (demo, READY)\nImported task A-2 (demo, PENDING)\n');
    expect((await cli(h, ['task', 'import', 'tasks/demo/A-1.md'])).stdout).toMatch(/Unchanged task A-1/);

    const list = await cli(h, ['task', 'list']);
    expect(list.stdout).toMatch(/demo\/A-1\s+READY\s+Task A-1/);
    expect(list.stdout).toMatch(/demo\/A-2\s+PENDING\s+Task A-2\s+A-1/);
    const filtered = JSON.parse((await cli(h, ['task', 'list', '--status', 'PENDING', '--json'])).stdout);
    expect(filtered.tasks.map((t: { id: string }) => t.id)).toEqual(['A-2']);

    const show = await cli(h, ['task', 'show', 'A-2']);
    expect(show.stdout).toMatch(/Status:\s+PENDING/);
    expect(show.stdout).toMatch(/\[unmet: A-1\]/);
    expect(show.stdout).toMatch(/Acceptance criteria:\n {2}- The fake run finishes/);
    expect((await cli(h, ['task', 'show', 'demo/A-1', '--spec'])).stdout).toContain('## Objective');
    expect(JSON.parse((await cli(h, ['task', 'show', 'A-1', '--json'])).stdout).task.specHash).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it('task import is all-or-nothing and reports validation errors', async () => {
    h.writeTask('GOOD');
    fs.writeFileSync(
      path.join(h.config.tasksDir, 'demo', 'BAD.md'),
      '---\nid: BAD\n---\n# Missing everything\n',
    );
    const r = await cli(h, ['task', 'import', 'tasks/demo']);
    expect(r.code).toBe(ExitCode.USAGE);
    expect(r.stderr).toMatch(/Invalid task spec tasks\/demo\/BAD\.md/);
    expect(r.stderr).toMatch(/objective/);
    expect((await cli(h, ['task', 'list'])).stdout).toBe('No tasks.\n');
  });

  it('task import refuses files outside tasks/ and unknown projects', async () => {
    fs.writeFileSync(path.join(h.home, 'loose.md'), '---\nid: X\n---\n');
    expect((await cli(h, ['task', 'import', 'loose.md'])).code).toBe(ExitCode.USAGE);
    fs.mkdirSync(path.join(h.config.tasksDir, 'ghost'));
    fs.copyFileSync(path.join(h.home, h.writeTask('G-1')), path.join(h.config.tasksDir, 'ghost', 'G-1.md'));
    const ghost = await cli(h, ['task', 'import', 'tasks/ghost/G-1.md']);
    expect(ghost.code).toBe(ExitCode.NOT_FOUND);
    expect(ghost.stderr).toMatch(/Project not found: ghost/);
  });

  it('returns NOT_FOUND for unknown tasks and runs, with JSON errors when asked', async () => {
    const t = await cli(h, ['task', 'show', 'NOPE']);
    expect(t.code).toBe(ExitCode.NOT_FOUND);
    expect(t.stderr).toBe('Error: Task not found: NOPE\n');
    const r = await cli(h, ['run', 'show', 'ffffffff-0000', '--json']);
    expect(r.code).toBe(ExitCode.NOT_FOUND);
    expect(JSON.parse(r.stdout).error).toMatchObject({ code: 'NOT_FOUND' });
    expect((await cli(h, ['run', 'logs', 'missing-run'])).code).toBe(ExitCode.NOT_FOUND);
  });

  it('returns USAGE for bad options and arguments', async () => {
    expect((await cli(h, ['task', 'list', '--status', 'DONE'])).code).toBe(ExitCode.USAGE);
    expect((await cli(h, ['run', 'list', '--limit', 'abc'])).code).toBe(ExitCode.USAGE);
    expect((await cli(h, ['run', 'list', '--active', '--finished'])).code).toBe(ExitCode.USAGE);
    expect((await cli(h, ['task', 'show'])).code).toBe(ExitCode.USAGE);
    expect((await cli(h, ['frobnicate'])).code).toBe(ExitCode.USAGE);
    const help = await cli(h, ['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/Usage: devcontrol/);
  });

  it('reports a missing daemon for control commands', async () => {
    h.writeTask('D-1');
    await cli(h, ['task', 'import', 'tasks/demo/D-1.md']);
    const r = await cli(h, ['run', 'start', 'D-1', '--no-autostart']);
    expect(r.code).toBe(ExitCode.DAEMON_UNAVAILABLE);
    expect(r.stderr).toMatch(/daemon is not running/);
    expect((await cli(h, ['daemon', 'status'])).stdout).toBe('Daemon is not running\n');
  });

  it('only approves tasks awaiting review', async () => {
    h.writeTask('R-1');
    await cli(h, ['task', 'import', 'tasks/demo/R-1.md']);
    const r = await cli(h, ['task', 'approve', 'R-1']);
    expect(r.code).toBe(ExitCode.CONFLICT);
    expect(r.stderr).toMatch(/only AWAITING_REVIEW/);
  });

  it('reports configuration errors with their own exit code', async () => {
    h.env.DEVCONTROL_PORT = 'not-a-port';
    const r = await cli(h, ['project', 'list']);
    expect(r.code).toBe(ExitCode.CONFIG);
    expect(r.stderr).toMatch(/DEVCONTROL_PORT/);
  });
});

describe('CLI binary', () => {
  it('runs as a separate process and sets the exit code', () => {
    const r = spawnSync(process.execPath, [...tsxNodeArgs('src/cli/index.ts'), 'task', 'show', 'NOPE'], {
      cwd: ROOT,
      env: h.env,
      encoding: 'utf8',
    });
    expect(r.status).toBe(ExitCode.NOT_FOUND);
    expect(r.stderr).toContain('Task not found: NOPE');
  });
});
