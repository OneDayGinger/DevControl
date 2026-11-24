import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Context, createProgram } from '../../src/cli/program.js';
import { API_VERSION } from '../../src/daemon/server.js';
import { buildCompatManifest, type CompatManifest } from '../../src/reliability/compat.js';
import { ROOT } from '../helpers.js';

/** INV-13: v1–v4 contracts never disappear; any change must update the committed manifest. */
describe('compatibility manifest (P5-01)', () => {
  const committed = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'docs', 'compatibility-manifest.json'), 'utf8'),
  ) as CompatManifest;
  const current = buildCompatManifest(
    ROOT,
    API_VERSION,
    createProgram(new Context({ stdout: () => {}, stderr: () => {}, env: {}, cwd: ROOT })),
  );

  it('matches the code (run `npm run compat:manifest` after a deliberate contract change)', () => {
    expect(current).toEqual(committed);
  });

  it('keeps every v1–v4 surface and the fixed GPT policy', () => {
    for (const r of ['GET /api/health', 'POST /api/runs', 'POST /api/runs/:id/stop', 'POST /api/tasks/:id/approve', 'POST /api/runs/:id/reviews', 'POST /api/supervisor/disable', 'POST /api/automation/plans/:id/promote']) {
      expect(current.daemonRoutes).toContain(r);
    }
    for (const c of ['task import', 'run start', 'run stop', 'supervisor disable', 'automation activate', 'doctor', 'backup restore', 'recovery report', 'project handoff']) expect(current.cliCommands).toContain(c);
    expect(current.daemonRoutes.some((r) => /restore|merge|prune|kill/i.test(r))).toBe(false);
    expect(current.migrations.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(current.gptPolicy.models).toEqual({ test: 'gpt-6-luna', operational: 'gpt-6.1-sol' });
    expect(current.gptPolicy).toMatchObject({ globalLifetimeUsd: 5.01, retries: 0, concurrency: 1 });
  }); // prettier-ignore
});
