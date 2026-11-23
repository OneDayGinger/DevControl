import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addWorktree,
  classifySuspectedArtifact,
  collectChanges,
  globToRegExp,
  isGitRepo,
  matchesAny,
  revParse,
} from '../../src/git/git.js';
import { gitIn, makeRepo, rmrf, tempDir } from '../helpers.js';

describe('protected path globs', () => {
  it.each([
    ['.env', '.env', true],
    ['.env', 'config/.env', true],
    ['.env', '.env.example', false],
    ['secrets/**', 'secrets/a/b.txt', true],
    ['secrets/', 'secrets/x', true],
    ['/build.gradle.kts', 'build.gradle.kts', true],
    ['/build.gradle.kts', 'app/build.gradle.kts', false],
    ['*.pem', 'keys/server.pem', true],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/deep/a.ts', false],
    ['.github/workflows/**', '.github/workflows/ci.yml', true],
  ])('%s matches %s -> %s', (pattern, file, expected) => {
    expect(globToRegExp(pattern).test(file)).toBe(expected);
  });

  it('normalizes backslashes', () => {
    expect(matchesAny('secrets\\x.txt', ['secrets/**'])).toBe(true);
  });
});

describe('collectChanges', () => {
  let base: string;
  let repo: string;
  let wt: string;
  let baseCommit: string;

  beforeEach(async () => {
    base = tempDir();
    repo = makeRepo(path.join(base, 'repo'));
    baseCommit = await revParse(repo, 'HEAD');
    wt = path.join(base, 'wt');
    await addWorktree(repo, wt, 'devcontrol/test', baseCommit);
  });
  afterEach(() => rmrf(base));

  it('detects added, modified, deleted, binary and untracked files without touching the index', async () => {
    fs.writeFileSync(path.join(wt, 'src', 'app.txt'), 'line 1\nline 2 changed\nline 3\n');
    fs.writeFileSync(path.join(wt, 'new.txt'), 'brand new\n'); // untracked
    fs.rmSync(path.join(wt, 'obsolete.txt'));
    fs.writeFileSync(path.join(wt, 'image.bin'), Buffer.from([0, 1, 2, 0, 255]));
    fs.writeFileSync(path.join(wt, '.env'), 'SECRET=1\n');

    const c = await collectChanges(wt, baseCommit, ['.env']);
    const byPath = Object.fromEntries(c.files.map((f) => [f.path, f]));
    expect(byPath['src/app.txt']).toMatchObject({
      changeType: 'MODIFIED',
      additions: 2,
      deletions: 1,
      binary: false,
    });
    expect(byPath['new.txt']).toMatchObject({ changeType: 'ADDED', additions: 1 });
    expect(byPath['obsolete.txt']).toMatchObject({ changeType: 'DELETED' });
    expect(byPath['image.bin']).toMatchObject({ changeType: 'ADDED', binary: true });
    expect(byPath['.env']).toMatchObject({ protectedPathViolation: true });
    expect(c.diff).toContain('+line 2 changed');
    // real index untouched: new.txt is still untracked
    expect(gitIn(wt, 'status', '--porcelain')).toContain('?? new.txt');
  });

  it('includes changes Claude committed itself, and detects renames', async () => {
    fs.renameSync(path.join(wt, 'README.md'), path.join(wt, 'README2.md'));
    gitIn(wt, 'add', '-A');
    gitIn(wt, 'commit', '-q', '-m', 'rename');
    const c = await collectChanges(wt, baseCommit, []);
    expect(c.files).toEqual([
      expect.objectContaining({ changeType: 'RENAMED', oldPath: 'README.md', path: 'README2.md' }),
    ]);
    expect(c.headCommit).not.toBe(baseCommit);
  });

  it('reports no changes for an untouched worktree', async () => {
    const c = await collectChanges(wt, baseCommit, []);
    expect(c.files).toEqual([]);
    expect(c.diff).toBe('');
  });

  it('leaves the original branch untouched', async () => {
    fs.writeFileSync(path.join(wt, 'new.txt'), 'x');
    gitIn(wt, 'add', '-A');
    gitIn(wt, 'commit', '-q', '-m', 'on run branch');
    expect(await revParse(repo, 'refs/heads/main')).toBe(baseCommit);
    expect(fs.existsSync(path.join(repo, 'new.txt'))).toBe(false);
  });

  it('fails clearly outside a git repository', async () => {
    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    expect(await isGitRepo(plain)).toBe(false);
    await expect(collectChanges(plain, baseCommit, [])).rejects.toThrow(/git/);
  });

  it('flags a newly added file that looks like a diagnostic artifact, without hiding it', async () => {
    fs.mkdirSync(path.join(wt, 'decompiled'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'decompiled', 'Foo.class'), 'not real bytecode');
    fs.mkdirSync(path.join(wt, 'api-dump'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'api-dump', 'spec.json'), '{}');
    const c = await collectChanges(wt, baseCommit, []);
    const byPath = Object.fromEntries(c.files.map((f) => [f.path, f]));
    expect(byPath['decompiled/Foo.class']?.suspectedArtifact).toBeTruthy();
    expect(byPath['decompiled/Foo.class']?.changeType).toBe('ADDED'); // shown, not hidden
  });

  it('never flags a genuine modified source file as a suspected artifact', async () => {
    fs.writeFileSync(path.join(wt, 'src', 'app.txt'), 'modified\n');
    const c = await collectChanges(wt, baseCommit, []);
    const byPath = Object.fromEntries(c.files.map((f) => [f.path, f]));
    expect(byPath['src/app.txt']?.suspectedArtifact).toBeUndefined();
  });
});

describe('classifySuspectedArtifact', () => {
  it.each([
    ['decompiled/Foo.class', true],
    ['build/extracted/App.jar', true],
    ['output.apk', true],
    ['investigation/notes.jar', true],
    ['api-dump/spec.json', true], // dir segment match even though the extension is ordinary
  ])('flags %s as a suspected artifact', (p, expected) => {
    expect(Boolean(classifySuspectedArtifact(p))).toBe(expected);
  });

  it.each([
    'src/app.ts',
    'README.md',
    'package.json',
    'src/dump-utils.ts', // "dump" as a filename substring, not a directory segment: not flagged
    'image.bin',
    'docs/architecture.md',
  ])('does not flag an ordinary source/document path: %s', (p) => {
    expect(classifySuspectedArtifact(p)).toBeUndefined();
  });

  it('normalizes Windows-style backslash paths the same way', () => {
    expect(classifySuspectedArtifact('decompiled\\Foo.class')).toBeTruthy();
  });
});
