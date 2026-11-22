export type DeniedIntent = 'test' | 'typecheck' | 'network' | 'unsafe-git';

export type GuardPolicy = {
  allowedTools: string[];
  disallowedTools: string[];
  /** npm script names confirmed present in the run workspace's package.json. */
  npmScripts: Record<string, boolean>;
};

export type GuardDecision =
  | { action: 'pass' }
  | {
      action: 'deny';
      intent: DeniedIntent;
      reason: string;
      alternative: string;
      fingerprint: string;
    };

export function splitShellSegments(command: string): string[];
export function tokenize(segment: string): string[];
export function programBase(token: string): string;
export function isAllowedByPattern(patterns: string[], command: string): boolean;
export function isDeniedByPattern(patterns: string[], command: string): boolean;
export function classifyCommand(rawCommand: string, policy: GuardPolicy): GuardDecision;
