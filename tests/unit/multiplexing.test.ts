import { describe, expect, it } from 'vitest';
import { admitParallel, literalFilePath, type ParallelReservation } from '../../src/runner/multiplexing.js';

const reservation = (writes: string[], reads: string[] = [], maxBudgetUsd = 1): ParallelReservation => ({
  baseCommit: 'a'.repeat(40), writes, reads, maxBudgetUsd, maxReservedBudgetUsd: 2,
});

describe('parallel admission', () => {
  it('allows independent scopes and shared reads', () => {
    expect(() => admitParallel(reservation(['src/a.ts'], ['src/common.ts']), [reservation(['src/b.ts'], ['src/common.ts'])])).not.toThrow();
  });
  it('rejects write/write and read/write collisions regardless of case', () => {
    expect(() => admitParallel(reservation(['src/a.ts']), [reservation(['SRC/A.ts'])])).toThrow(/scope conflict/);
    expect(() => admitParallel(reservation(['src/a.ts']), [reservation(['src/b.ts'], ['src/a.ts'])])).toThrow(/scope conflict/);
  });
  it('rejects unknown, wildcard, device and traversal paths', () => {
    for (const p of ['src/**', '../x.ts', 'C:/x.ts', 'src/NUL.txt', 'src/x.ts.']) expect(literalFilePath(p)).toBe(false);
  });
  it('rejects different bases, oversubscribed budgets and third workers', () => {
    expect(() => admitParallel(reservation(['a.ts']), [{ ...reservation(['b.ts']), baseCommit: 'b'.repeat(40) }])).toThrow(/pinned base/);
    expect(() => admitParallel(reservation(['a.ts'], [], 1.5), [reservation(['b.ts'])])).toThrow(/budget/);
    expect(() => admitParallel(reservation(['a.ts']), [reservation(['b.ts']), reservation(['c.ts'])])).toThrow(/capacity/);
  });
});
