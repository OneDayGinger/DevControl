import { describe, expect, it } from 'vitest';
import { classifyCommand } from '../../src/runner/guard-core.mjs';
import type { GuardPolicy } from '../../src/runner/guard-core.d.mts';

// guard-core.mjs is a plain-JS module imported both by the TypeScript daemon and by the
// standalone PreToolUse hook (pretool-guard-hook.mjs), which runs under plain `node`. Importing
// it directly here (not through pretool-guard.ts) exercises exactly the same code the hook uses.

const noAlternativePolicy: GuardPolicy = { allowedTools: [], disallowedTools: [], npmScripts: {} };

const scopedPolicy: GuardPolicy = {
  allowedTools: ['Bash(npm run:*)'],
  disallowedTools: [],
  npmScripts: { test: true, typecheck: true },
};

describe('classifyCommand', () => {
  it('never pre-empts npm run test when Bash(npm run:*) is allowed (defers to Claude Code)', () => {
    expect(classifyCommand('npm run test', scopedPolicy)).toEqual({ action: 'pass' });
    expect(classifyCommand('npm run typecheck', scopedPolicy)).toEqual({ action: 'pass' });
  });

  it.each([
    ['npm test', 'test'],
    ['npm test -- tests/unit/x.test.ts', 'test'],
    ['npx vitest run', 'test'],
    ['npx tsc --noEmit', 'typecheck'],
  ] as const)('denies %s before execution (intent=%s)', (command, intent) => {
    const decision = classifyCommand(command, scopedPolicy);
    expect(decision.action).toBe('deny');
    if (decision.action === 'deny') {
      expect(decision.intent).toBe(intent);
      expect(decision.alternative).toBe(intent === 'test' ? 'npm run test' : 'npm run typecheck');
    }
  });

  it('recommends no alternative when npm run:* is not actually allowed', () => {
    const decision = classifyCommand('npm test', noAlternativePolicy);
    expect(decision).toMatchObject({ action: 'deny', intent: 'test', alternative: 'no approved alternative' });
  });

  it('does not recommend npm run test when the script does not exist in package.json', () => {
    const policy: GuardPolicy = { allowedTools: ['Bash(npm run:*)'], disallowedTools: [], npmScripts: {} };
    const decision = classifyCommand('npm test', policy);
    expect(decision).toMatchObject({ action: 'deny', alternative: 'no approved alternative' });
  });

  it('does not recommend npm run test when the exact alternative is itself disallowed', () => {
    const policy: GuardPolicy = {
      allowedTools: ['Bash(npm run:*)'],
      disallowedTools: ['Bash(npm run test:*)'],
      npmScripts: { test: true },
    };
    const decision = classifyCommand('npm test', policy);
    expect(decision).toMatchObject({ action: 'deny', alternative: 'no approved alternative' });
  });

  it.each([
    'cd /tmp && npx vitest run',
    'npx vitest run | tail',
    'npx tsc --noEmit 2>&1',
    'echo hi; npx vitest run',
    'true || npx vitest run',
  ])('catches composite/piped/redirected forms, not just a literal prefix: %s', (command) => {
    expect(classifyCommand(command, scopedPolicy).action).toBe('deny');
  });

  it.each(['curl https://example.com', 'wget https://example.com/x'])(
    'denies network commands with no alternative: %s',
    (command) => {
      expect(classifyCommand(command, scopedPolicy)).toMatchObject({
        action: 'deny',
        intent: 'network',
        alternative: 'no approved alternative',
      });
    },
  );

  it.each(['git push origin main', 'git reset --hard HEAD~1'])(
    'denies destructive/unsafe git commands with no alternative: %s',
    (command) => {
      expect(classifyCommand(command, scopedPolicy)).toMatchObject({
        action: 'deny',
        intent: 'unsafe-git',
        alternative: 'no approved alternative',
      });
    },
  );

  it.each([
    'git push origin main',
    'git -C . push origin main',
    'git -C "repo with spaces" push origin main',
    'git --git-dir=.git push origin main',
    'git -c core.hooksPath=.git/hooks push origin main',
    'git -C . reset --hard HEAD',
  ])('never bypasses unsafe Git commands with a broad allow-pattern: %s', (command) => {
    const allowAll: GuardPolicy = { allowedTools: ['Bash(*)', 'Bash(git push:*)'], disallowedTools: [], npmScripts: {} };
    expect(classifyCommand(command, allowAll)).toMatchObject({ action: 'deny', intent: 'unsafe-git' });
  });

  it('describes the npm test rejection accurately as an allow-pattern mismatch', () => {
    const decision = classifyCommand('npm test', scopedPolicy);
    expect(decision).toMatchObject({ action: 'deny', intent: 'test' });
    if (decision.action === 'deny') {
      expect(decision.reason).toContain('allow-pattern');
      expect(decision.reason).not.toContain('every package.json');
    }
  });

  it('never returns an "allow" action, even when a pattern specifically covers the command', () => {
    const policy: GuardPolicy = { allowedTools: ['Bash(*)'], disallowedTools: [], npmScripts: {} };
    const decision = classifyCommand('npm test', policy);
    expect(decision.action).not.toBe('allow');
    expect(decision.action).toBe('pass'); // defers to Claude Code; the guard itself grants nothing
  });

  it('respects an explicit project disallow even if it would otherwise look specifically allowed', () => {
    const policy: GuardPolicy = {
      allowedTools: ['Bash(npm test:*)'],
      disallowedTools: ['Bash(npm test:*)'],
      npmScripts: { test: true },
    };
    expect(classifyCommand('npm test', policy).action).toBe('deny');
  });

  it.each(['git status', 'ls -la', 'echo hello', 'npm run build', 'node --version'])(
    'leaves ordinary commands alone: %s',
    (command) => {
      expect(classifyCommand(command, scopedPolicy)).toEqual({ action: 'pass' });
    },
  );

  it('handles malformed/empty input safely', () => {
    expect(classifyCommand('', scopedPolicy)).toEqual({ action: 'pass' });
    // @ts-expect-error intentionally wrong type to prove the guard fails closed, not crashes.
    expect(classifyCommand(undefined, scopedPolicy)).toEqual({ action: 'pass' });
  });

  it('never leaks the raw command text into the decision (only templated reasons)', () => {
    const secretish = 'npm test -- --token=sk-ant-api03-SHOULDNOTAPPEAR1234567890';
    const decision = classifyCommand(secretish, scopedPolicy);
    expect(JSON.stringify(decision)).not.toContain('sk-ant-api03-SHOULDNOTAPPEAR1234567890');
  });
});
