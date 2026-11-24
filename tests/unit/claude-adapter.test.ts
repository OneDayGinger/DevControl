import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildChildEnv,
  buildClaudeArgs,
  ClaudeCliAdapter,
  protectedPathRules,
  resolveClaudeExecutable,
  resolveCmdShim,
  type ClaudeProcess,
} from '../../src/runner/claude-adapter.js';
import { DevControlError } from '../../src/util/errors.js';
import { FAKE_CLAUDE, rmrf, tempDir } from '../helpers.js';

const collect = (s: NodeJS.ReadableStream) => {
  let out = '';
  s.on('data', (c: Buffer) => (out += c.toString('utf8')));
  return () => out;
};

const baseOptions = (cwd: string, prompt: string) => ({
  cwd,
  prompt,
  permissionMode: 'acceptEdits' as const,
  allowedTools: [],
  disallowedTools: [],
  extraEnv: { DEVCONTROL_RUN_ID: 'r1' },
  passEnv: [],
});

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof DevControlError && e.code === code);
}

describe('argument and environment construction', () => {
  it('builds a stream-json print-mode command line', () => {
    expect(
      buildClaudeArgs({
        permissionMode: 'acceptEdits',
        model: 'sonnet',
        maxTurns: 10,
        allowedTools: ['Bash(npm test:*)'],
        disallowedTools: ['Edit(.env)'],
      }),
    ).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
      '--model',
      'sonnet',
      '--max-turns',
      '10',
      '--allowedTools',
      'Bash(npm test:*)',
      '--disallowedTools',
      'Edit(.env)',
    ]);
  });

  it('passes native budget and turn ceilings without restricting reading', () => {
    const args = buildClaudeArgs({ permissionMode: 'acceptEdits', allowedTools: [], disallowedTools: [], maxTurns: 20, maxBudgetUsd: 1.5 });
    expect(args).toContain('--max-budget-usd');
    expect(args[args.indexOf('--max-budget-usd') + 1]).toBe('1.5');
    expect(args[args.indexOf('--max-turns') + 1]).toBe('20');
    expect(() => buildClaudeArgs({ permissionMode: 'acceptEdits', allowedTools: [], disallowedTools: [], maxBudgetUsd: 0 })).toThrow(/Invalid execution limit/);
  });

  it('turns protected paths into deny rules', () => {
    expect(protectedPathRules(['.env'])).toEqual([
      'Edit(.env)',
      'Write(.env)',
      'MultiEdit(.env)',
      'NotebookEdit(.env)',
    ]);
  });

  it('passes only allow-listed variables to Claude', () => {
    const env = buildChildEnv(
      {
        PATH: '/bin',
        ANTHROPIC_API_KEY: 'k',
        GITHUB_TOKEN: 'gh',
        AWS_SECRET_ACCESS_KEY: 'aws',
        MY_FLAG: '1',
      },
      ['MY_FLAG'],
      { DEVCONTROL_RUN_ID: 'r' },
    );
    expect(env).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'k', MY_FLAG: '1', DEVCONTROL_RUN_ID: 'r' });
  });
});

describe('executable resolution', () => {
  let dir: string;
  beforeEach(() => (dir = tempDir()));
  afterEach(() => rmrf(dir));

  it('follows npm .cmd shims to the real binary', () => {
    const exe = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    const shim = path.join(dir, 'claude.cmd');
    fs.writeFileSync(
      shim,
      '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
    );
    expect(resolveCmdShim(shim)).toBe(exe);
  });

  it('runs .js/.mjs paths through node', () => {
    const exe = resolveClaudeExecutable(FAKE_CLAUDE, {});
    expect(exe.command).toBe(process.execPath);
    expect(exe.argsPrefix).toEqual([FAKE_CLAUDE]);
  });

  it('reports a missing CLI clearly', () => {
    expect(() => resolveClaudeExecutable(path.join(dir, 'nope.exe'), {})).toThrow(/not found/);
    try {
      resolveClaudeExecutable(undefined, { PATH: dir });
    } catch (e) {
      expect((e as DevControlError).code).toBe('CLAUDE_NOT_FOUND');
    }
  });
});

describe('ClaudeCliAdapter', () => {
  let dir: string;
  beforeEach(() => (dir = tempDir()));
  afterEach(() => rmrf(dir));

  it('preflight passes with an installed, authenticated CLI', async () => {
    const adapter = new ClaudeCliAdapter({
      claudePath: FAKE_CLAUDE,
      skipAuthCheck: false,
      env: { PATH: process.env.PATH },
    });
    await expect(adapter.preflight()).resolves.toEqual({ version: '9.9.9 (Fake Claude Code)', auth: 'ok' });
  });

  it('preflight fails when the CLI is not logged in', async () => {
    const script = path.join(dir, 'logged-out.mjs');
    fs.writeFileSync(
      script,
      `if (process.argv[2] === '--version') console.log('1.0.0');
       else { console.log(JSON.stringify({ loggedIn: false })); process.exit(1); }`,
    );
    const adapter = new ClaudeCliAdapter({
      claudePath: script,
      skipAuthCheck: false,
      env: { PATH: process.env.PATH },
    });
    await expectCode(adapter.preflight(), 'CLAUDE_AUTH_FAILED');
  });

  it('preflight fails when the CLI exists but cannot be executed', async () => {
    const bogus = path.join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
    fs.writeFileSync(bogus, 'not a program', { mode: 0o644 });
    const adapter = new ClaudeCliAdapter({
      claudePath: bogus,
      skipAuthCheck: true,
      env: { PATH: process.env.PATH },
    });
    await expectCode(adapter.preflight(), 'CLAUDE_NOT_EXECUTABLE');
  });

  it('preflight fails when the CLI is missing', async () => {
    const adapter = new ClaudeCliAdapter({ skipAuthCheck: true, env: { PATH: dir } });
    await expectCode(adapter.preflight(), 'CLAUDE_NOT_FOUND');
  });

  it('runs Claude in the given cwd with separate stdout/stderr and exit code', async () => {
    const adapter = new ClaudeCliAdapter({
      claudePath: FAKE_CLAUDE,
      skipAuthCheck: true,
      env: { PATH: process.env.PATH, SECRET_THING: 'zzz' },
    });
    const proc: ClaudeProcess = await adapter.start(
      baseOptions(dir, '<!-- fake: write out.txt hi -->\n<!-- fake: stderr warn-line -->\n'),
    );
    const out = collect(proc.stdout);
    const err = collect(proc.stderr);
    const exit = await proc.exited;
    expect(exit.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8')).toBe('hi\n');
    expect(out()).toContain('"type":"result"');
    expect(err()).toBe('warn-line\n');
    expect(proc.invocation.envNames).toContain('DEVCONTROL_RUN_ID');
    expect(proc.invocation.envNames).not.toContain('SECRET_THING');
    expect(JSON.stringify(proc.invocation)).not.toContain('zzz');
  });

  it('reports abnormal exit codes', async () => {
    const adapter = new ClaudeCliAdapter({
      claudePath: FAKE_CLAUDE,
      skipAuthCheck: true,
      env: { PATH: process.env.PATH },
    });
    const proc = await adapter.start(baseOptions(dir, '<!-- fake: exit 3 -->'));
    collect(proc.stdout);
    expect((await proc.exited).code).toBe(3);
  });

  it('rejects a missing working directory before spawning', async () => {
    const adapter = new ClaudeCliAdapter({ claudePath: FAKE_CLAUDE, skipAuthCheck: true });
    await expectCode(adapter.start(baseOptions(path.join(dir, 'missing'), 'x')), 'WORKSPACE_ERROR');
  });
});
