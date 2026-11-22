/** Process exit codes used by the CLI. Documented in docs/architecture.md. */
export const ExitCode = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  CONFLICT: 4,
  DAEMON_UNAVAILABLE: 5,
  CONFIG: 6,
} as const;

export type ErrorCode =
  | 'CONFIG_ERROR'
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_TRANSITION'
  | 'DAEMON_UNAVAILABLE'
  | 'CLAUDE_NOT_FOUND'
  | 'CLAUDE_NOT_EXECUTABLE'
  | 'CLAUDE_AUTH_FAILED'
  | 'WORKSPACE_ERROR'
  | 'GIT_ERROR'
  | 'PREFLIGHT_BLOCKED'
  | 'INTERNAL';

const exitCodeFor: Record<ErrorCode, number> = {
  CONFIG_ERROR: ExitCode.CONFIG,
  VALIDATION_ERROR: ExitCode.USAGE,
  NOT_FOUND: ExitCode.NOT_FOUND,
  CONFLICT: ExitCode.CONFLICT,
  INVALID_TRANSITION: ExitCode.CONFLICT,
  DAEMON_UNAVAILABLE: ExitCode.DAEMON_UNAVAILABLE,
  CLAUDE_NOT_FOUND: ExitCode.ERROR,
  CLAUDE_NOT_EXECUTABLE: ExitCode.ERROR,
  CLAUDE_AUTH_FAILED: ExitCode.ERROR,
  WORKSPACE_ERROR: ExitCode.ERROR,
  GIT_ERROR: ExitCode.ERROR,
  PREFLIGHT_BLOCKED: ExitCode.ERROR,
  INTERNAL: ExitCode.ERROR,
};

export class DevControlError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
  get exitCode(): number {
    return exitCodeFor[this.code];
  }
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export class ConfigError extends DevControlError {
  constructor(message: string, details?: unknown) {
    super('CONFIG_ERROR', message, details);
  }
}
export class ValidationError extends DevControlError {
  constructor(message: string, details?: unknown) {
    super('VALIDATION_ERROR', message, details);
  }
}
export class NotFoundError extends DevControlError {
  constructor(message: string, details?: unknown) {
    super('NOT_FOUND', message, details);
  }
}
export class ConflictError extends DevControlError {
  constructor(message: string, details?: unknown) {
    super('CONFLICT', message, details);
  }
}
export class InvalidTransitionError extends DevControlError {
  constructor(message: string, details?: unknown) {
    super('INVALID_TRANSITION', message, details);
  }
}

/** Rebuilds a DevControlError from its JSON form (e.g. an HTTP error body). */
export function errorFromJSON(body: unknown, fallbackMessage: string): DevControlError {
  if (body && typeof body === 'object' && 'code' in body && 'message' in body) {
    const b = body as { code: string; message: string; details?: unknown };
    if (b.code in exitCodeFor) return new DevControlError(b.code as ErrorCode, b.message, b.details);
  }
  return new DevControlError('INTERNAL', fallbackMessage);
}
