import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  artifactWriteAvailability,
  buildArtifactGuidance,
  collectArtifactManifest,
  prepareArtifactRoot,
} from '../../src/isolation/run-artifacts.js';
import { rmrf, tempDir } from '../helpers.js';

let base: string;
afterEach(() => {
  if (base) rmrf(base);
});

describe('prepareArtifactRoot', () => {
  it('creates <dataDir>/run-artifacts/<runId> and is idempotent', () => {
    base = tempDir();
    const r1 = prepareArtifactRoot(base, 'run-abc123');
    expect(r1.created).toBe(true);
    expect(r1.root).toBe(path.join(base, 'run-artifacts', 'run-abc123'));
    expect(fs.statSync(r1.root).isDirectory()).toBe(true);
    const r2 = prepareArtifactRoot(base, 'run-abc123'); // same run, called again: still fine
    expect(r2.created).toBe(true);
    expect(r2.root).toBe(r1.root);
  });

  it('fully isolates concurrent runs by runId', () => {
    base = tempDir();
    const a = prepareArtifactRoot(base, 'run-aaaa');
    const b = prepareArtifactRoot(base, 'run-bbbb');
    expect(a.root).not.toBe(b.root);
    fs.writeFileSync(path.join(a.root, 'a.txt'), 'a');
    expect(fs.existsSync(path.join(b.root, 'a.txt'))).toBe(false);
    expect(fs.readdirSync(b.root)).toEqual([]);
  });

  it.each([
    ['../escape', 'INVALID_RUN_ID'],
    ['..', 'INVALID_RUN_ID'],
    ['a/b', 'INVALID_RUN_ID'],
    ['a\\b', 'INVALID_RUN_ID'],
    ['', 'INVALID_RUN_ID'],
    ['a\nb', 'INVALID_RUN_ID'],
    ['a b', 'INVALID_RUN_ID'],
  ])('rejects a traversal/unsafe runId %s', (runId, expectedReason) => {
    base = tempDir();
    const r = prepareArtifactRoot(base, runId);
    expect(r.created).toBe(false);
    expect(r.reason).toBe(expectedReason);
  });

  it('never resolves outside <dataDir>/run-artifacts even for a crafted dataDir', () => {
    base = tempDir();
    const r = prepareArtifactRoot(base, 'run-ok');
    const resolved = path.resolve(r.root);
    const parent = path.resolve(path.join(base, 'run-artifacts'));
    expect(resolved.startsWith(parent + path.sep)).toBe(true);
  });

  it('refuses a symlink/junction planted at the run root instead of writing through it', () => {
    base = tempDir();
    const parent = path.join(base, 'run-artifacts');
    fs.mkdirSync(parent, { recursive: true });
    const elsewhere = path.join(base, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    const root = path.join(parent, 'run-link');
    fs.symlinkSync(elsewhere, root, process.platform === 'win32' ? 'junction' : 'dir');
    const r = prepareArtifactRoot(base, 'run-link');
    expect(r.created).toBe(false);
    expect(r.reason).toBe('SYMLINK_AT_ROOT');
  });

  it('refuses a symlink/junction at the artifact parent without creating a run directory through it', () => {
    base = tempDir();
    const outside = path.join(base, 'elsewhere');
    fs.mkdirSync(outside);
    const parent = path.join(base, 'run-artifacts');
    fs.symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
    const r = prepareArtifactRoot(base, 'run-parent-link');
    expect(r.created).toBe(false);
    expect(r.reason).toBe('SYMLINK_AT_PARENT');
    expect(fs.existsSync(path.join(outside, 'run-parent-link'))).toBe(false);
  });

  it('refuses a plain file sitting where the run root should be', () => {
    base = tempDir();
    const parent = path.join(base, 'run-artifacts');
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(path.join(parent, 'run-file'), 'not a directory');
    const r = prepareArtifactRoot(base, 'run-file');
    expect(r.created).toBe(false);
    expect(r.reason).toBe('NOT_A_DIRECTORY');
  });
});

describe('collectArtifactManifest', () => {
  it('reports an empty manifest when nothing was ever created', () => {
    base = tempDir();
    const manifest = collectArtifactManifest(path.join(base, 'run-artifacts', 'never-created'));
    expect(manifest).toMatchObject({ fileCount: 0, totalBytes: 0, truncated: false, withinLimits: true, rejectedEntries: [] });
  });

  it('counts files and bytes recursively, including Windows paths with spaces', () => {
    base = tempDir();
    const root = prepareArtifactRoot(base, 'run-count').root;
    fs.mkdirSync(path.join(root, 'nested dir with spaces'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(root, 'nested dir with spaces', 'b.txt'), 'world!!');
    const manifest = collectArtifactManifest(root);
    expect(manifest.fileCount).toBe(2);
    expect(manifest.totalBytes).toBe('hello'.length + 'world!!'.length);
    expect(manifest.withinLimits).toBe(true);
    expect(manifest.truncated).toBe(false);
  });

  it('never follows a symlink/junction found inside the root, and rejects it', () => {
    base = tempDir();
    const root = prepareArtifactRoot(base, 'run-symlink').root;
    const outside = path.join(base, 'outside-secret');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
    const link = path.join(root, 'escape');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    const manifest = collectArtifactManifest(root);
    expect(manifest.fileCount).toBe(0);
    expect(manifest.rejectedEntries).toEqual([{ path: 'escape', reason: 'SYMLINK' }]);
  });

  it('is bounded by maxFiles/maxBytes instead of scanning without limit', () => {
    base = tempDir();
    const root = prepareArtifactRoot(base, 'run-bounded').root;
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), 'x');
    const manifest = collectArtifactManifest(root, { maxFiles: 3, maxBytes: 1024 });
    expect(manifest.truncated).toBe(true);
    expect(manifest.withinLimits).toBe(false);
    expect(manifest.fileCount).toBeLessThanOrEqual(3);
  });

  it('bounds traversal even for a directory-only tree with no regular files', () => {
    base = tempDir();
    const root = prepareArtifactRoot(base, 'run-many-dirs').root;
    for (let i = 0; i < 80; i++) fs.mkdirSync(path.join(root, `dir-${i}`));
    const manifest = collectArtifactManifest(root, { maxFiles: 2, maxBytes: 1024 });
    expect(manifest.fileCount).toBe(0);
    expect(manifest.truncated).toBe(true);
    expect(manifest.withinLimits).toBe(false);
  });

  it('flags totalBytes over the byte bound even when the file count is small', () => {
    base = tempDir();
    const root = prepareArtifactRoot(base, 'run-big').root;
    fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(2048, 1));
    const manifest = collectArtifactManifest(root, { maxFiles: 1000, maxBytes: 100 });
    expect(manifest.withinLimits).toBe(false);
  });
});

describe('artifactWriteAvailability / buildArtifactGuidance', () => {
  it('always reports NOT_AVAILABLE: no tool bridges Claude Code to the artifact root', () => {
    expect(artifactWriteAvailability().status).toBe('NOT_AVAILABLE');
  });

  it('never claims write access, whether or not the root was created', () => {
    const created = buildArtifactGuidance({ runId: 'r1', root: '/tmp/x', created: true });
    expect(created).toContain('NOT_AVAILABLE');
    expect(created).not.toMatch(/you can write|claude can write/i);
    const failed = buildArtifactGuidance({ runId: 'r1', root: '/tmp/x', created: false, reason: 'WRITE_FAILED: boom' });
    expect(failed).toContain('NOT_AVAILABLE');
    expect(failed).toContain('WRITE_FAILED: boom');
  });
});
