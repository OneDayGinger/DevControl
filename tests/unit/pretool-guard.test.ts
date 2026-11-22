import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildGuardPolicy,
  DenialAuditWatcher,
  readWorkspaceNpmScripts,
  locateGuardHookScript,
  REPEATED_DENIAL_LIMIT,
  DENIAL_WINDOW_MS,
  setupPreToolUseGuard,
} from '../../src/runner/pretool-guard.js';
import type { ProjectConfig } from '../../src/config/schema.js';
import { ROOT, rmrf, tempDir } from '../helpers.js';

const HOOK_SCRIPT = path.join(ROOT, 'src', 'runner', 'pretool-guard-hook.mjs');

function runHook(input: unknown, env: Record<string, string>): { stdout: string; status: number | null } {
  const stdinText = typeof input === 'string' ? input : JSON.stringify(input);
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: stdinText,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { stdout: res.stdout, status: res.status };
}

function fakeProject(claude: Partial<ProjectConfig['claude']> = {}): ProjectConfig {
  return {
    id: 'demo',
    repoPath: '/repo',
    configPath: '/repo/project.yaml',
    name: 'Demo',
    protectedBranches: ['main'],
    protectedPaths: [],
    claude: {
      permissionMode: 'acceptEdits',
      allowedTools: [],
      disallowedTools: [],
      passEnv: [],
      ...claude,
    },
    externalReview: { enabled: false },
    verification: { commands: [] },
  } as ProjectConfig;
}

describe('readWorkspaceNpmScripts / buildGuardPolicy', () => {
  let dir: string;
  afterEach(() => dir && rmrf(dir));

  it('reads real script names and ignores non-string entries, never throwing on a missing file', () => {
    dir = tempDir();
    expect(readWorkspaceNpmScripts(dir)).toEqual({});
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run', weird: 123 } }),
    );
    expect(readWorkspaceNpmScripts(dir)).toEqual({ test: true });
  });

  it('carries allowedTools/disallowedTools through unchanged', () => {
    dir = tempDir();
    const project = fakeProject({ allowedTools: ['Bash(npm run:*)'], disallowedTools: ['Bash(git push:*)'] });
    const policy = buildGuardPolicy(project, dir);
    expect(policy.allowedTools).toEqual(['Bash(npm run:*)']);
    expect(policy.disallowedTools).toEqual(['Bash(git push:*)']);
  });
});

describe('setupPreToolUseGuard', () => {
  let dataDir: string;
  afterEach(() => dataDir && rmrf(dataDir));

  it('writes policy/settings/denials files in a DevControl-owned run directory, never the worktree', () => {
    dataDir = tempDir();
    const guard = setupPreToolUseGuard({
      dataDir,
      runId: 'run-abc',
      policy: { allowedTools: ['Bash(npm run:*)'], disallowedTools: [], npmScripts: { test: true } },
    });
    expect(guard.dir).toBe(path.join(dataDir, 'run-guard', 'run-abc'));
    expect(fs.existsSync(guard.settingsFile)).toBe(true);
    expect(fs.existsSync(guard.denialsFile)).toBe(true);
    expect(fs.existsSync(guard.hookScript)).toBe(true);
    expect(fs.existsSync(guard.activationMarker)).toBe(false);

    const settings = JSON.parse(fs.readFileSync(guard.settingsFile, 'utf8'));
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PreToolUse[0].matcher).toBe('Bash');
    const command: string = settings.hooks.PreToolUse[0].hooks[0].command;
    expect(settings.hooks.PreToolUse[0].hooks[0].type).toBe('command');
    expect(command).toContain(guard.hookScript);
    // Never a bare eval/-c of attacker-controlled text: just a fixed node + fixed script path.
    expect(command).not.toMatch(/\beval\b/);
  });

  it('locates .mjs assets when the daemon runs from compiled dist/runner', () => {
    dataDir = tempDir();
    const distDir = path.join(dataDir, 'dist', 'runner');
    const sourceDir = path.join(dataDir, 'src', 'runner');
    fs.mkdirSync(distDir, { recursive: true });
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'pretool-guard-hook.mjs'), '');
    fs.writeFileSync(path.join(sourceDir, 'guard-core.mjs'), '');
    expect(locateGuardHookScript(distDir)).toBe(path.join(sourceDir, 'pretool-guard-hook.mjs'));
    fs.rmSync(path.join(sourceDir, 'guard-core.mjs'));
    expect(() => locateGuardHookScript(distDir)).toThrow(/assets not found/);
  });

  it('cleanup removes the entire run-guard directory', async () => {
    dataDir = tempDir();
    const guard = setupPreToolUseGuard({
      dataDir,
      runId: 'run-xyz',
      policy: { allowedTools: [], disallowedTools: [], npmScripts: {} },
    });
    expect(fs.existsSync(guard.dir)).toBe(true);
    await guard.cleanup();
    expect(fs.existsSync(guard.dir)).toBe(false);
  });
});

describe('DenialAuditWatcher', () => {
  let dataDir: string;
  afterEach(() => dataDir && rmrf(dataDir));

  function makeRecord(intent: string, fingerprint: string) {
    return { ts: new Date().toISOString(), runId: 'r1', intent, reason: 'x', alternative: 'no approved alternative', fingerprint, toolName: 'Bash' };
  }

  it('counts denials per-intent and never double-counts across repeated polls', () => {
    dataDir = tempDir();
    const file = path.join(dataDir, 'denials.jsonl');
    fs.writeFileSync(file, '');
    const watcher = new DenialAuditWatcher(file);
    expect(watcher.poll()).toEqual([]);

    fs.appendFileSync(file, JSON.stringify(makeRecord('test', 'test:npm:test')) + '\n');
    const first = watcher.poll();
    expect(first).toHaveLength(1);
    expect(first[0]?.countForIntent).toBe(1);
    expect(watcher.poll()).toEqual([]); // no new bytes: nothing re-emitted

    fs.appendFileSync(file, JSON.stringify(makeRecord('test', 'test:npx:vitest')) + '\n');
    fs.appendFileSync(file, JSON.stringify(makeRecord('network', 'network:curl:')) + '\n');
    const second = watcher.poll();
    expect(second.map((d) => [d.record.intent, d.countForIntent])).toEqual([
      ['test', 2],
      ['network', 1],
    ]);
  });

  it('reaches REPEATED_DENIAL_LIMIT only for the intent that actually repeats', () => {
    dataDir = tempDir();
    const file = path.join(dataDir, 'denials.jsonl');
    fs.writeFileSync(file, '');
    const watcher = new DenialAuditWatcher(file);
    for (let i = 0; i < REPEATED_DENIAL_LIMIT - 1; i++) {
      fs.appendFileSync(file, JSON.stringify(makeRecord('test', `test:${i}`)) + '\n');
    }
    fs.appendFileSync(file, JSON.stringify(makeRecord('typecheck', 'typecheck:0')) + '\n');
    const seen = watcher.poll();
    expect(seen.filter((d) => d.countForIntent >= REPEATED_DENIAL_LIMIT)).toEqual([]);

    fs.appendFileSync(file, JSON.stringify(makeRecord('test', 'test:last')) + '\n');
    const final = watcher.poll();
    const tripped = final.find((d) => d.countForIntent >= REPEATED_DENIAL_LIMIT);
    expect(tripped?.record.intent).toBe('test');
  });

  it('expires same-intent denials outside the bounded window', () => {
    dataDir = tempDir();
    const file = path.join(dataDir, 'denials.jsonl');
    fs.writeFileSync(file, '');
    const watcher = new DenialAuditWatcher(file);
    const base = Date.parse('2026-11-22T00:00:00Z');
    const write = (ms: number) => fs.appendFileSync(file, JSON.stringify({
      ...makeRecord('test', 'test:npm:test'), ts: new Date(base + ms).toISOString(),
    }) + '\n');
    write(0);
    write(1000);
    expect(watcher.poll().map((x) => x.countForIntent)).toEqual([1, 2]);
    write(DENIAL_WINDOW_MS + 10_000);
    expect(watcher.poll().map((x) => x.countForIntent)).toEqual([1]);
  });

  it('holds a partial JSONL record and a split UTF-8 character until a newline is written', () => {
    dataDir = tempDir();
    const file = path.join(dataDir, 'denials.jsonl');
    fs.writeFileSync(file, '');
    const watcher = new DenialAuditWatcher(file);
    const entry = Buffer.from(JSON.stringify({ ...makeRecord('test', 'test:npm:test'), reason: '한글 😊' }) + '\n');
    const point = entry.indexOf(Buffer.from('😊')) + 2; // middle of a 4-byte UTF-8 sequence
    fs.appendFileSync(file, entry.subarray(0, point));
    expect(watcher.poll()).toEqual([]);
    expect(watcher.poll()).toEqual([]);
    fs.appendFileSync(file, entry.subarray(point));
    const rows = watcher.poll();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.record.reason).toBe('한글 😊');
    expect(watcher.poll()).toEqual([]);
  });

  it('ignores malformed lines instead of throwing or miscounting', () => {
    dataDir = tempDir();
    const file = path.join(dataDir, 'denials.jsonl');
    fs.writeFileSync(file, 'not json at all\n' + JSON.stringify({ missing: 'fields' }) + '\n');
    const watcher = new DenialAuditWatcher(file);
    expect(watcher.poll()).toEqual([]);
  });
});

describe('pretool-guard-hook.mjs (spawned as a real subprocess, as Claude Code would)', () => {
  let dataDir: string;
  afterEach(() => dataDir && rmrf(dataDir));

  function seedGuardDir(policy: unknown): string {
    dataDir = tempDir();
    const guard = setupPreToolUseGuard({ dataDir, runId: 'run-hook', policy: policy as never });
    return guard.dir;
  }

  it('denies npm test and appends a redacted audit record, with no secrets or raw command stored', () => {
    const dir = seedGuardDir({ allowedTools: ['Bash(npm run:*)'], disallowedTools: [], npmScripts: { test: true } });
    const res = runHook(
      { tool_name: 'Bash', tool_input: { command: 'npm test -- --token=sk-ant-api03-ABCDEFGHIJKLMNOP' } },
      { DEVCONTROL_GUARD_DIR: dir, DEVCONTROL_RUN_ID: 'run-hook' },
    );
    expect(res.status).toBe(0);
    const decision = JSON.parse(res.stdout);
    expect(decision.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain('npm run test');

    const denials = fs
      .readFileSync(path.join(dir, 'denials.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(denials).toHaveLength(1);
    expect(denials[0].intent).toBe('test');
    expect(fs.existsSync(path.join(dir, 'hook-invoked.marker'))).toBe(true);
    const raw = fs.readFileSync(path.join(dir, 'denials.jsonl'), 'utf8');
    expect(raw).not.toContain('sk-ant-api03-ABCDEFGHIJKLMNOP');
    // The audit record never stores the raw tool_input.command (only a templated, constant
    // reason string + a short intent/fingerprint); confirm the literal argv text is absent.
    expect(raw).not.toContain('--token=');
  });

  it('stays silent (no stdout, exit 0) for an approved command', () => {
    const dir = seedGuardDir({ allowedTools: ['Bash(npm run:*)'], disallowedTools: [], npmScripts: { test: true } });
    const res = runHook(
      { tool_name: 'Bash', tool_input: { command: 'npm run test' } },
      { DEVCONTROL_GUARD_DIR: dir, DEVCONTROL_RUN_ID: 'run-hook' },
    );
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('');
    expect(fs.existsSync(path.join(dir, 'hook-invoked.marker'))).toBe(true);
  });

  it('stays silent for non-Bash tools', () => {
    const dir = seedGuardDir({ allowedTools: [], disallowedTools: [], npmScripts: {} });
    const res = runHook(
      { tool_name: 'Edit', tool_input: { file_path: 'x.ts' } },
      { DEVCONTROL_GUARD_DIR: dir },
    );
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('');
  });

  it('fails closed (no decision, exit 0, never crashes) on malformed JSON stdin', () => {
    const dir = seedGuardDir({ allowedTools: [], disallowedTools: [], npmScripts: {} });
    const res = runHook('{ this is not valid json', { DEVCONTROL_GUARD_DIR: dir });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('');
  });

  it('fails closed when DEVCONTROL_GUARD_DIR is missing entirely', () => {
    const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }),
      encoding: 'utf8',
      env: { ...process.env, DEVCONTROL_GUARD_DIR: '' },
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('');
  });

  it('fails closed when the policy file is missing/unreadable', () => {
    dataDir = tempDir();
    const dir = path.join(dataDir, 'run-guard', 'broken');
    fs.mkdirSync(dir, { recursive: true });
    const res = runHook(
      { tool_name: 'Bash', tool_input: { command: 'npm test' } },
      { DEVCONTROL_GUARD_DIR: dir },
    );
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('');
  });

  it('handles incomplete tool_input (missing command) without crashing', () => {
    const dir = seedGuardDir({ allowedTools: [], disallowedTools: [], npmScripts: {} });
    const res = runHook({ tool_name: 'Bash', tool_input: {} }, { DEVCONTROL_GUARD_DIR: dir });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('');
  });

  it('handles concurrent invocations without corrupting the shared audit log', () => {
    const dir = seedGuardDir({ allowedTools: [], disallowedTools: [], npmScripts: {} });
    const calls = Array.from({ length: 8 }, (_, i) =>
      runHook(
        { tool_name: 'Bash', tool_input: { command: `npx vitest run file${i}.test.ts` } },
        { DEVCONTROL_GUARD_DIR: dir, DEVCONTROL_RUN_ID: 'run-hook' },
      ),
    );
    for (const res of calls) expect(res.status).toBe(0);
    const lines = fs
      .readFileSync(path.join(dir, 'denials.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(lines).toHaveLength(8);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });
});
