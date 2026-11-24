import crypto from 'node:crypto';
import type { NewRunEvent } from '../domain/event.js';
import { matchesAny } from '../git/git.js';
import { ValidationError } from '../util/errors.js';

export type ExecutionLimits = { maxTurns?: number; maxBudgetUsd?: number };

/** A request or task can only reduce a project ceiling, never replace it. No hidden defaults. */
export function resolveExecutionLimits(...sources: ExecutionLimits[]): ExecutionLimits {
  const effective: ExecutionLimits = {};
  for (const source of sources) {
    for (const key of ['maxTurns', 'maxBudgetUsd'] as const) {
      const value = source[key];
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value <= 0 || (key === 'maxTurns' && !Number.isSafeInteger(value))) {
        throw new ValidationError(`Invalid execution limit: ${key} must be positive and finite${key === 'maxTurns' ? ' (integer)' : ''}`);
      }
      effective[key] = Math.min(effective[key] ?? value, value);
    }
  }
  return effective;
}

/** Block only clear contradictions. Partial glob intersections are not proof of a conflict. */
export function protectedScopeConflicts(scope: string[], protectedPaths: string[]): string[] {
  return scope.filter((entry) => {
    const normalized = entry.replace(/\\/g, '/').replace(/^\.\//, '');
    const patterns = protectedPaths.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, ''));
    if (patterns.includes(normalized)) return true;
    // A literal protected directory tree also covers any declared glob wholly inside it.
    if (patterns.some((pattern) => {
      if (!pattern.endsWith('/**')) return false;
      const directory = pattern.slice(0, -3).replace(/^\//, '');
      return !/[*?[\]]/.test(directory) && normalized.replace(/^\//, '').startsWith(`${directory}/`);
    })) return true;
    // Partial wildcard intersections are left to existing enforcement.
    return !/[*?[\]]/.test(normalized) && matchesAny(normalized, patterns);
  });
}

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Observe only completed, identical failed Bash attempts. Never stop a run on this heuristic. */
export class RepeatedFailureMonitor {
  private readonly pending = new Map<string, string>();
  private last?: string;
  private count = 0;
  private warned = false;

  observe(event: NewRunEvent): NewRunEvent | undefined {
    if (this.warned) return undefined;
    const p = object(event.payload);
    if (event.type === 'TOOL_STARTED' && p.name === 'Bash' && typeof p.toolUseId === 'string') {
      const command = object(p.input).command;
      if (typeof command === 'string' && command.length <= 1000) {
        if (this.pending.size >= 128) {
          const oldest = this.pending.keys().next().value;
          if (oldest !== undefined) this.pending.delete(oldest);
        }
        this.pending.set(p.toolUseId, crypto.createHash('sha256').update(command).digest('hex'));
      }
    }
    if (event.type !== 'TOOL_FINISHED') return undefined;
    const id = typeof p.toolUseId === 'string' ? p.toolUseId : '';
    const commandHash = this.pending.get(id);
    this.pending.delete(id);
    const content = JSON.stringify(p.content);
    if (!commandHash || p.isError !== true || !content || content.length > 2000) {
      this.last = undefined;
      this.count = 0;
      return undefined;
    }
    const fingerprint = crypto.createHash('sha256').update(commandHash).update(content).digest('hex');
    this.count = this.last === fingerprint ? this.count + 1 : 1;
    this.last = fingerprint;
    if (this.count < 3) return undefined;
    this.warned = true;
    this.pending.clear();
    return { type: 'SYSTEM_WARNING', payload: { code: 'REPEATED_TOOL_FAILURE', message: 'Three consecutive identical Bash failures observed. Advisory only: inspect the run before considering a manual stop or a scoped follow-up.' } };
  }
}
