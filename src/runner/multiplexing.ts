import { ConflictError, ValidationError } from '../util/errors.js';

export type ParallelReservation = {
  baseCommit: string;
  writes: string[];
  reads: string[];
  maxBudgetUsd: number;
  maxReservedBudgetUsd: number;
};

/** Portable, literal file targets only. Never limit ordinary source reading by the agent. */
export function literalFilePath(p: string): boolean {
  return p.length <= 200 && p.split('/').every(part =>
    /^[A-Za-z0-9_.()-]+$/.test(part) && !/^\.{1,2}$|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
  ) && /\.[A-Za-z0-9]{1,12}$/.test(p);
}

export function pathsOverlap(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

export function validateReservation(r: ParallelReservation): void {
  if (!/^[a-f0-9]{40,64}$/.test(r.baseCommit) || !r.writes.length ||
      ![...r.writes, ...r.reads].every(literalFilePath) ||
      !Number.isFinite(r.maxBudgetUsd) || r.maxBudgetUsd <= 0 ||
      !Number.isFinite(r.maxReservedBudgetUsd) || r.maxReservedBudgetUsd <= 0 ||
      r.maxBudgetUsd > r.maxReservedBudgetUsd) {
    throw new ValidationError('Parallel runs require exact file scopes, a pinned commit and finite reserved budgets');
  }
}

/** Admission is called inside the same SQLite write transaction that creates the run. */
export function admitParallel(next: ParallelReservation, active: ParallelReservation[]): void {
  validateReservation(next);
  if (active.length >= 2) throw new ConflictError('Parallel worker capacity exhausted (2)');
  for (const prior of active) {
    validateReservation(prior);
    if (prior.baseCommit !== next.baseCommit) throw new ConflictError('Parallel runs must share the same pinned base');
    if (prior.writes.some(p => [...next.writes, ...next.reads].some(q => pathsOverlap(p, q))) ||
        next.writes.some(p => prior.reads.some(q => pathsOverlap(p, q)))) {
      throw new ConflictError('Parallel run file scope conflict');
    }
  }
  const total = next.maxBudgetUsd + active.reduce((sum, r) => sum + r.maxBudgetUsd, 0);
  if (total > Math.min(next.maxReservedBudgetUsd, ...active.map(r => r.maxReservedBudgetUsd))) {
    throw new ConflictError('Parallel reserved budget exhausted');
  }
}
