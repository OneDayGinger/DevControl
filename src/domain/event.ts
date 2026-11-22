export const RUN_EVENT_TYPES = [
  // Lifecycle
  'RUN_CREATED',
  'RUN_STATUS_CHANGED',
  'RUN_STARTED',
  'RUN_FINISHED',
  'RUN_FAILED',
  'RUN_CANCELLED',
  'RUN_TIMED_OUT',
  'RUN_INTERRUPTED',
  'STOP_REQUESTED',
  // Claude stream
  'SESSION_STARTED',
  'ASSISTANT_MESSAGE',
  'TOOL_STARTED',
  'TOOL_FINISHED',
  'CLAUDE_RESULT',
  'CLAUDE_SYSTEM',
  'UNKNOWN_EVENT',
  'STDERR',
  // Workspace
  'WORKSPACE_SNAPSHOT',
  'FILE_CHANGED',
  // Diagnostics
  'SYSTEM_WARNING',
  // DC-V2-02: a Bash command denied before execution by the scoped PreToolUse guard.
  'PERMISSION_DENIAL',
] as const;

export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

/** Terminal lifecycle events: exactly one is written per run. */
export const TERMINAL_EVENT_TYPES: readonly RunEventType[] = [
  'RUN_FINISHED',
  'RUN_FAILED',
  'RUN_CANCELLED',
  'RUN_TIMED_OUT',
  'RUN_INTERRUPTED',
];

/**
 * Append-only run event. `(runId, sequence)` is unique and `sequence` increases by 1
 * per run without gaps, so a client can resume with `after=<last sequence>`.
 */
export type RunEvent = {
  id: number;
  runId: string;
  sequence: number;
  timestamp: string;
  type: RunEventType;
  payload: unknown;
};

export type NewRunEvent = { type: RunEventType; payload?: unknown; timestamp?: string };
