/**
 * OPT-IN: drives the real, installed Claude Code CLI (costs a few cents).
 *   npm run test:live
 * Uses a tiny throw-away repository and a cheap model; verifies that real stream-json is
 * captured as events and that the file Claude writes shows up in the run's git diff.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Daemon } from '../../src/daemon/server.js';
import { cli, gitIn, makeHome, startDaemon, type TestHome } from '../helpers.js';

const model = process.env.DEVCONTROL_LIVE_MODEL ?? 'haiku';
let h: TestHome | undefined;
let daemon: Daemon | undefined;

afterAll(async () => {
  await daemon?.stop();
  h?.cleanup();
});

describe('real Claude Code CLI', () => {
  it('runs a minimal task end to end', async () => {
    h = makeHome();
    // Use the real CLI from PATH instead of the fake.
    delete h.env.DEVCONTROL_CLAUDE_PATH;
    h.config.claudePath = undefined;
    const projectFile = path.join(h.config.projectsDir, 'demo', 'project.yaml');
    fs.appendFileSync(
      projectFile,
      `\nclaude:\n  model: ${model}\n  permissionMode: acceptEdits\n  maxTurns: 6\n`,
    );
    fs.writeFileSync(
      path.join(h.config.tasksDir, 'demo', 'LIVE-1.md'),
      [
        '---',
        'id: LIVE-1',
        'limits:',
        '  timeoutSeconds: 300',
        '---',
        '# Write a greeting file',
        '## Objective',
        'Create a file named `greeting.txt` in the repository root containing exactly the line `hello from claude`.',
        '## Scope',
        '- Create `greeting.txt` using the Write tool',
        '## Out of Scope',
        '- Any other file; do not run shell commands',
        '## Acceptance Criteria',
        '- `greeting.txt` exists with the exact content',
      ].join('\n'),
    );

    daemon = await startDaemon(h);
    expect((await cli(h, ['task', 'import', 'tasks/demo/LIVE-1.md'])).code).toBe(0);
    const started = await cli(h, ['run', 'start', 'LIVE-1', '--json']);
    expect(started.code, started.stderr).toBe(0);
    const runId = JSON.parse(started.stdout).run.id as string;
    const run = await daemon.service.waitForRun(runId);

    const logs = (await cli(h, ['run', 'logs', runId])).stdout;
    console.log(logs);
    expect(run.status, `${run.errorCode}: ${run.errorMessage}`).toBe('SUCCEEDED');
    expect(run.claudeSessionId).toBeTruthy();
    const types = daemon.store.events.list(runId).map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining(['SESSION_STARTED', 'TOOL_STARTED', 'TOOL_FINISHED', 'CLAUDE_RESULT']),
    );
    const changes = daemon.store.runs.getChanges(runId);
    expect(changes?.files.map((f) => f.path)).toContain('greeting.txt');
    expect(fs.readFileSync(path.join(run.workspacePath as string, 'greeting.txt'), 'utf8').trim()).toBe(
      'hello from claude',
    );
    // The original checkout is untouched.
    expect(gitIn(h.repo, 'status', '--porcelain')).toBe('');
    expect(daemon.store.tasks.get('demo', 'LIVE-1')?.status).toBe('AWAITING_REVIEW');
  });
});
