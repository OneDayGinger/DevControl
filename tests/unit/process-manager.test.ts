import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  defaultTreeKiller,
  isProcessAlive,
  processImageName,
  stopProcessTree,
} from '../../src/runner/process-manager.js';
import { rmrf, tempDir, waitFor } from '../helpers.js';

describe('stopProcessTree', () => {
  let dir: string;
  beforeEach(() => (dir = tempDir()));
  afterEach(() => rmrf(dir));

  function spawnTree() {
    const pidFile = path.join(dir, 'grandchild.pid');
    const script = path.join(dir, 'parent.mjs');
    fs.writeFileSync(
      script,
      `import { spawn } from 'node:child_process';
       import fs from 'node:fs';
       process.on('SIGTERM', () => {});
       const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
       fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
       setInterval(() => {}, 1e9);`,
    );
    const child = spawn(process.execPath, [script], {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const exited = new Promise((r) => child.once('exit', r));
    return { child, exited, pidFile };
  }

  it('kills the whole tree after the grace period, including grandchildren', async () => {
    const { child, exited, pidFile } = spawnTree();
    const grandchild = Number(
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')),
    );
    expect(isProcessAlive(grandchild)).toBe(true);
    expect(await processImageName(child.pid as number)).toBe('node');

    const started = Date.now();
    const outcome = await stopProcessTree(child.pid as number, exited, defaultTreeKiller(), 300);
    expect(outcome.exited).toBe(true);
    expect(outcome.forced).toBe(true); // the parent ignores graceful termination
    expect(Date.now() - started).toBeLessThan(10_000);
    await waitFor(() => !isProcessAlive(grandchild), 5000);
  });

  it('returns quickly when the process is already gone', async () => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    const exited = new Promise((r) => child.once('exit', r));
    await exited;
    const outcome = await stopProcessTree(child.pid as number, exited, defaultTreeKiller(), 5000);
    expect(outcome.exited).toBe(true);
  });
});
