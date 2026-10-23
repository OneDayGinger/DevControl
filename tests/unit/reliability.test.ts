import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, RESOURCE_DEFAULTS } from '../../src/config/schema.js';
import { blockedPathReason, exportBase, importChanges } from '../../src/isolation/staging.js';
import { FAILPOINTS } from '../../src/reliability/failpoints.js';
import { ResourceGuard } from '../../src/reliability/resource-guard.js';
import { anchorPathFor, BudgetLedger } from '../../src/supervisor/budget-guard.js';
import { gitIn, makeRepo, rmrf, tempDir } from '../helpers.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(rmrf));
const tmp = () => {
  const d = tempDir();
  dirs.push(d);
  return d;
};

describe('P5-E2E-34 path rules at the isolation boundary', () => {
  it.each([
    ['../x', 'UNSAFE_PATH'],
    ['a/../../x', 'UNSAFE_PATH'],
    ['C:/Windows/x', 'UNSAFE_PATH'],
    ['/etc/passwd', 'UNSAFE_PATH'],
    ['a\\b', 'UNSAFE_PATH'],
    ['.git/config', 'GIT_METADATA'],
    ['sub/.GIT/hooks/pre-commit', 'GIT_METADATA'],
    ['.gitmodules', 'GIT_METADATA'],
    ['.env', 'SECRET_PATH'],
    ['.ENV', 'SECRET_PATH'], // case-folding file systems
    ['config/Secrets.PEM', 'SECRET_PATH'],
    ['docs/locked.md', 'PROTECTED_PATH'],
    ['DOCS/LOCKED.MD', 'PROTECTED_PATH'],
  ])('%s → %s', (p, reason) => {
    expect(blockedPathReason(p, ['docs/locked.md'])).toBe(reason);
  });
  it('allows ordinary source paths', () => {
    expect(blockedPathReason('src/index.ts', ['docs/locked.md'])).toBeUndefined();
  });

  it('export omits secrets/links; import never writes through a link inside the target worktree', async () => {
    const base = tmp();
    const repo = makeRepo(path.join(base, 'repo'));
    fs.writeFileSync(path.join(repo, '.env'), 'S=1\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'a\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'x');
    const head = gitIn(repo, 'rev-parse', 'HEAD');
    const staging = path.join(base, 'stage', 'ws');
    const m = await exportBase(repo, head, staging, []);
    expect(fs.existsSync(path.join(staging, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(staging, '.git'))).toBe(false);
    expect(m.excluded).toContainEqual({ path: '.env', reason: 'SECRET_PATH' });

    // Target worktree whose `src` is a junction to somewhere else: nothing may be written through it.
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    const target = path.join(base, 'target');
    fs.mkdirSync(target);
    fs.symlinkSync(outside, path.join(target, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(path.join(staging, 'src', 'a.ts'), 'changed\n');
    const r = importChanges(staging, m, target, [], 1e9);
    expect(r.imported).toEqual([]);
    expect(r.rejected).toContainEqual({ path: 'src/a.ts', reason: 'LINK_IN_TARGET_PATH' });
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe('resource limits can only be tightened', () => {
  it('rejects looser values and accepts stricter ones', () => {
    expect(() =>
      loadConfig({ DEVCONTROL_MAX_EVENTS_PER_RUN: String(RESOURCE_DEFAULTS.maxEventsPerRun + 1) }, tmp()),
    ).toThrow(/MAX_EVENTS/);
    expect(() => loadConfig({ DEVCONTROL_MIN_FREE_DISK_MB: '10' }, tmp())).toThrow(/MIN_FREE_DISK/);
    expect(
      loadConfig({ DEVCONTROL_MAX_EVENTS_PER_RUN: '100', DEVCONTROL_MIN_FREE_DISK_MB: '5000' }, tmp())
        .resources,
    ).toMatchObject({ maxEventsPerRun: 100, minFreeDiskMb: 5000 });
  });
  it('Phase 5 settings are read from <home>/.env; the real environment wins', () => {
    const d = tmp();
    fs.writeFileSync(
      path.join(d, '.env'),
      [
        'DEVCONTROL_ISOLATION=docker',
        'DEVCONTROL_MAX_EVENTS_PER_RUN="77"',
        'OPENAI_API_KEY=ignored-here',
      ].join(String.fromCharCode(10)),
    );
    expect(loadConfig({ DEVCONTROL_HOME: d }, d)).toMatchObject({
      isolation: { profile: 'docker' },
      resources: { maxEventsPerRun: 77 },
    });
    expect(loadConfig({ DEVCONTROL_HOME: d, DEVCONTROL_ISOLATION: 'host' }, d).isolation.profile).toBe(
      'host',
    );
  });
  it('the home is canonicalised to a long path (Windows 8.3 short names break Claude permissions)', () => {
    const d = tmp();
    const home = loadConfig({ DEVCONTROL_HOME: d }, d).home;
    expect(home).toBe(fs.realpathSync.native(d));
    expect(home).not.toMatch(/~\d/);
  });
  it('an unknown free-disk value fails closed', () => {
    const g = new ResourceGuard(loadConfig({}, tmp()), () => undefined);
    expect(g.preflight().violations[0]?.code).toBe('DISK_LOW');
  });
  it('failpoints are a fixed, test-only list', () => {
    expect(FAILPOINTS).toContain('snapshot.after-ref');
    expect(fs.readFileSync(path.resolve('src/reliability/failpoints.ts'), 'utf8')).not.toMatch(
      /process\.env/,
    );
  });
});

describe('budget ledger rollback detection (P5-E2E-25 unit)', () => {
  it('a ledger smaller than its recorded high-water mark is refused', () => {
    const d = tmp();
    const ledgerPath = path.join(d, 'l.sqlite');
    const markerPath = path.join(d, 'marker.json');
    const l = BudgetLedger.open(ledgerPath, { create: true, markerPath }) as BudgetLedger;
    const snap = path.join(d, 'snap.sqlite');
    l.close();
    fs.copyFileSync(ledgerPath, snap);
    const l2 = BudgetLedger.open(ledgerPath, { create: false, markerPath }) as BudgetLedger;
    l2.reserve({ mode: 'test', model: 'gpt-6-luna', requestKind: 'ASK', inputTokens: 100, maxOutputTokens: 100 }, { rolling24hRequests: 3, rolling30dRequests: 30, rolling30dUsd: 2 });
    expect(JSON.parse(fs.readFileSync(anchorPathFor(ledgerPath), 'utf8')).highWater.rows).toBe(1);
    l2.close();
    for (const f of [`${ledgerPath}-wal`, `${ledgerPath}-shm`]) fs.rmSync(f, { force: true });
    fs.copyFileSync(snap, ledgerPath);
    expect(() => BudgetLedger.open(ledgerPath, { create: false, markerPath })).toThrow(/rolled back/);
  });
}); // prettier-ignore
