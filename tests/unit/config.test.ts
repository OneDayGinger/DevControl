import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PORT, loadConfig, loadProjectConfigs, readProjectFile } from '../../src/config/schema.js';
import { ConfigError } from '../../src/util/errors.js';
import { assertCleanWorkspaceParents, workspaceRoot } from '../../src/git/workspace-layout.js';
import { rmrf, tempDir } from '../helpers.js';

describe('loadConfig', () => {
  it('builds defaults without any API key or env vars', () => {
    const cfg = loadConfig({}, '/work/dc');
    expect(cfg.home).toBe(path.resolve('/work/dc'));
    expect(cfg.dbPath).toBe(path.join(cfg.home, 'data', 'devcontrol.db'));
    expect(cfg.worktreesDir).toBe(path.join(path.dirname(cfg.home), 'dc-workspaces', 'worktrees'));
    expect(cfg.port).toBe(DEFAULT_PORT);
    expect(cfg.defaultTimeoutSeconds).toBe(3600);
    expect(cfg.skipAuthCheck).toBe(false);
  });

  it('rejects inherited Node package scopes before creating an external worktree', () => {
    const base = tempDir();
    try {
      const target = path.join(workspaceRoot(path.join(base, 'home')), 'verify-worktrees', 'example');
      expect(() => assertCleanWorkspaceParents(target)).not.toThrow();
      fs.writeFileSync(path.join(base, 'package.json'), '{"type":"module"}');
      expect(() => assertCleanWorkspaceParents(target)).toThrow(/inherited Node package/);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      rmrf(base);
    }
  });

  it('parses valid overrides and ignores empty strings', () => {
    const cfg = loadConfig(
      {
        DEVCONTROL_PORT: '0',
        DEVCONTROL_SKIP_AUTH_CHECK: 'true',
        DEVCONTROL_STOP_GRACE_MS: '',
        DEVCONTROL_LOG_LEVEL: 'debug',
      },
      '/x',
    );
    expect(cfg.port).toBe(0);
    expect(cfg.skipAuthCheck).toBe(true);
    expect(cfg.stopGraceMs).toBe(5000);
    expect(cfg.logLevel).toBe('debug');
  });

  it('rejects invalid values with a message naming every bad variable', () => {
    expect(() =>
      loadConfig({
        DEVCONTROL_PORT: 'eighty',
        DEVCONTROL_SKIP_AUTH_CHECK: 'maybe',
        DEVCONTROL_LOG_LEVEL: 'loud',
      }),
    ).toThrowError(ConfigError);
    try {
      loadConfig({ DEVCONTROL_PORT: '70000', DEVCONTROL_SKIP_AUTH_CHECK: 'maybe' });
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('DEVCONTROL_PORT');
      expect(msg).toContain('DEVCONTROL_SKIP_AUTH_CHECK');
    }
  });
});

describe('project.yaml', () => {
  let dir: string;
  afterEach(() => rmrf(dir));

  const write = (id: string, body: string) => {
    fs.mkdirSync(path.join(dir, id), { recursive: true });
    const file = path.join(dir, id, 'project.yaml');
    fs.writeFileSync(file, body);
    return file;
  };

  it('reads a valid project and resolves repoPath relative to the file', () => {
    dir = tempDir();
    const file = write('inkgraph', 'id: inkgraph\nrepoPath: ../../repo\nclaude:\n  model: sonnet\n');
    const p = readProjectFile(file);
    expect(p.repoPath).toBe(path.resolve(dir, '..', 'repo'));
    expect(p.claude.permissionMode).toBe('acceptEdits');
    expect(p.protectedBranches).toEqual(['main', 'master']);
    expect(p.name).toBe('inkgraph');
  });

  it('reports invalid files without hiding valid ones', () => {
    dir = tempDir();
    write('good', 'id: good\nrepoPath: .\n');
    write('bad', 'id: bad\n'); // missing repoPath
    write('mismatch', 'id: other\nrepoPath: .\n');
    write('typo', 'id: typo\nrepoPath: .\nrepoPaht: x\n');
    const r = loadProjectConfigs(dir);
    expect(r.projects.map((p) => p.id)).toEqual(['good']);
    expect(r.errors).toHaveLength(3);
    expect(r.errors.map((e) => e.message).join('\n')).toMatch(/repoPath/);
    expect(r.errors.map((e) => e.message).join('\n')).toMatch(/must match its directory name/);
  });
});
