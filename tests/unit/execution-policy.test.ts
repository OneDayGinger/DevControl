import { describe, expect, it } from 'vitest';
import { protectedScopeConflicts, RepeatedFailureMonitor, resolveExecutionLimits } from '../../src/runner/execution-policy.js';
import { buildPrompt } from '../../src/runner/prompt.js';

describe('DC-V2-08 execution policy', () => {
  it('uses the tightest configured ceilings, without inventing limits for legacy runs', () => {
    expect(resolveExecutionLimits({}, {})).toEqual({});
    expect(resolveExecutionLimits({ maxTurns: 40, maxBudgetUsd: 3 }, { maxTurns: 70, maxBudgetUsd: 5 }, { maxTurns: 30, maxBudgetUsd: 1 })).toEqual({ maxTurns: 30, maxBudgetUsd: 1 });
    expect(resolveExecutionLimits({ maxTurns: 40 }, { maxTurns: 70 })).toEqual({ maxTurns: 40 });
    expect(() => resolveExecutionLimits({ maxTurns: 1.5 })).toThrow();
    expect(() => resolveExecutionLimits({ maxBudgetUsd: NaN })).toThrow();
    expect(() => resolveExecutionLimits({ maxBudgetUsd: 0 })).toThrow();
  });

  it('blocks explicit protected paths but avoids false certainty on broad globs', () => {
    expect(protectedScopeConflicts(['apps/dashboard/page.tsx', 'apps/**', 'apps/dashboard/**', 'src/**', '**/*.ts'], ['apps/**'])).toEqual(['apps/dashboard/page.tsx', 'apps/**', 'apps/dashboard/**']);
    expect(protectedScopeConflicts(['src/main.ts'], ['apps/**'])).toEqual([]);
  });

  it('warns only on repeated identical completed failures, never on reading or an intervening success', () => {
    const monitor = new RepeatedFailureMonitor();
    let id = 0;
    function attempt(isError = true, command = 'npm run test') {
      const toolUseId = String(++id);
      expect(monitor.observe({ type: 'TOOL_STARTED', payload: { name: 'Bash', toolUseId, input: { command } } })).toBeUndefined();
      return monitor.observe({ type: 'TOOL_FINISHED', payload: { toolUseId, isError, content: 'same failure' } });
    }
    expect(attempt()).toBeUndefined();
    expect(attempt()).toBeUndefined();
    expect(attempt(false)).toBeUndefined();
    expect(attempt()).toBeUndefined();
    expect(attempt()).toBeUndefined();
    expect(attempt(true, 'npm run lint')).toBeUndefined();
    expect(attempt()).toBeUndefined();
    expect(attempt()).toBeUndefined();
    expect(attempt()).toMatchObject({ type: 'SYSTEM_WARNING', payload: { code: 'REPEATED_TOOL_FAILURE' } });
    expect(attempt()).toBeUndefined();
  });

  it('guides navigation and preserves focused self-verification', () => {
    const prompt = buildPrompt({ task: { id: 'T1', projectId: 'p', title: 'test' }, specContent: 'approved', specHash: 'hash', branchName: 'work', protectedPaths: [], contextFiles: ['src/main.ts'], scopePaths: ['src/main.ts'], executionLimits: { maxTurns: 20, maxBudgetUsd: 2 }, independentVerification: true });
    expect(prompt).toContain('src/main.ts');
    expect(prompt).toContain('do not treat navigation hints as read restrictions');
    expect(prompt).toContain('focused permitted checks');
    expect(prompt).toContain('emergency ceiling, not a target');
    expect(prompt).toContain('approved');
  });
});
