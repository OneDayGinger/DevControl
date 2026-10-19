import { describe, expect, it } from 'vitest';
import { RUN_STATUSES, runStateMachine, TERMINAL_RUN_STATUSES } from '../../src/domain/run.js';
import { taskStateMachine } from '../../src/domain/task.js';
import { InvalidTransitionError } from '../../src/util/errors.js';

describe('run state machine', () => {
  it.each([
    ['CREATED', 'STARTING'],
    ['STARTING', 'RUNNING'],
    ['RUNNING', 'SUCCEEDED'],
    ['RUNNING', 'FAILED'],
    ['RUNNING', 'STOPPING'],
    ['STOPPING', 'CANCELLED'],
    ['STOPPING', 'TIMED_OUT'],
    ['RUNNING', 'INTERRUPTED'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(runStateMachine.canTransition(from, to)).toBe(true);
    expect(() => runStateMachine.assertTransition(from, to)).not.toThrow();
  });

  it.each([
    ['CREATED', 'SUCCEEDED'],
    ['CREATED', 'RUNNING'],
    ['STOPPING', 'RUNNING'],
    ['STOPPING', 'SUCCEEDED'],
    ['RUNNING', 'CREATED'],
  ] as const)('rejects %s -> %s', (from, to) => {
    expect(() => runStateMachine.assertTransition(from, to)).toThrowError(InvalidTransitionError);
  });

  it('treats every terminal status as final (no duplicate terminal processing)', () => {
    for (const terminal of TERMINAL_RUN_STATUSES) {
      expect(runStateMachine.isTerminal(terminal)).toBe(true);
      for (const to of RUN_STATUSES) {
        expect(runStateMachine.canTransition(terminal, to)).toBe(false);
      }
    }
    expect(() => runStateMachine.assertTransition('SUCCEEDED', 'SUCCEEDED')).toThrow(/terminal/);
  });
});

describe('task state machine', () => {
  it('never lets a run outcome complete a task directly', () => {
    expect(taskStateMachine.canTransition('IN_PROGRESS', 'COMPLETED')).toBe(false);
    expect(taskStateMachine.canTransition('IN_PROGRESS', 'AWAITING_REVIEW')).toBe(true);
    expect(taskStateMachine.canTransition('AWAITING_REVIEW', 'COMPLETED')).toBe(true);
  });

  it('rejects starting a pending task and allows reopening a completed one', () => {
    expect(taskStateMachine.canTransition('PENDING', 'IN_PROGRESS')).toBe(false);
    expect(taskStateMachine.canTransition('COMPLETED', 'READY')).toBe(true);
    expect(taskStateMachine.canTransition('COMPLETED', 'IN_PROGRESS')).toBe(false);
  });
});
