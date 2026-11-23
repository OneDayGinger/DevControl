import { createStateMachine } from './state-machine.js';

export const RUN_STATUSES = [
  'CREATED',
  'STARTING',
  'RUNNING',
  'STOPPING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'INTERRUPTED',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ['CREATED', 'STARTING', 'RUNNING', 'STOPPING'];
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'INTERRUPTED',
];

/**
 * Run status = outcome of exactly one Claude process.
 * SUCCEEDED only means the process exited cleanly with a successful result;
 * it says nothing about code quality (the task goes to AWAITING_REVIEW, not COMPLETED).
 */
export const runStateMachine = createStateMachine<RunStatus>('Run', {
  CREATED: ['STARTING', 'STOPPING', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  STARTING: ['RUNNING', 'STOPPING', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'INTERRUPTED'],
  RUNNING: ['STOPPING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'INTERRUPTED'],
  STOPPING: ['CANCELLED', 'TIMED_OUT', 'INTERRUPTED', 'FAILED'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
  TIMED_OUT: [],
  INTERRUPTED: [],
});

export const isActiveRunStatus = (s: RunStatus) => ACTIVE_RUN_STATUSES.includes(s);
export const isTerminalRunStatus = (s: RunStatus) => runStateMachine.isTerminal(s);

/** Why a run is being stopped. Determines its terminal status. */
export type StopReason = 'USER' | 'TIMEOUT' | 'SHUTDOWN' | 'RESOURCE' | 'POLICY';
export const terminalStatusForStop: Record<StopReason, RunStatus> = {
  USER: 'CANCELLED',
  TIMEOUT: 'TIMED_OUT',
  SHUTDOWN: 'INTERRUPTED',
  // Phase 5: a resource limit ends the run as FAILED (errorCode RESOURCE_LIMIT); the DB
  // stop_reason column keeps its Phase 1 values, so RESOURCE is stored as NULL there.
  RESOURCE: 'FAILED',
  // DC-V2-02: repeated same-intent denied commands (see runner/pretool-guard.ts); same column
  // treatment as RESOURCE — FAILED with a dedicated errorCode, no v1 stop_reason column value.
  POLICY: 'FAILED',
};
/** stop_reason as stored (v1 schema): RESOURCE/POLICY have no column value. */
export const storedStopReason = (r: StopReason): 'USER' | 'TIMEOUT' | 'SHUTDOWN' | undefined =>
  r === 'RESOURCE' || r === 'POLICY' ? undefined : r;

export type Run = {
  id: string;
  projectId: string;
  taskId: string;
  taskSpecHash: string;
  /** Snapshot of the Markdown spec that Claude received. */
  taskSpecContent: string;
  claudeSessionId?: string;

  status: RunStatus;
  attempt: number;
  stopReason?: StopReason;

  workspacePath?: string;
  branchName?: string;
  baseCommit?: string;
  pid?: number;
  timeoutSeconds: number;

  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  updatedAt: string;

  exitCode?: number;
  signal?: string;
  errorCode?: string;
  errorMessage?: string;
};

export type FileChangeType = 'ADDED' | 'MODIFIED' | 'DELETED' | 'RENAMED' | 'COPIED' | 'TYPE_CHANGED';

export type FileChange = {
  path: string;
  oldPath?: string;
  changeType: FileChangeType;
  binary: boolean;
  additions?: number;
  deletions?: number;
  protectedPathViolation: boolean;
  /** DC-V2-03: conservative heuristic only (new files, never modified source); never auto-acted on. */
  suspectedArtifact?: { reason: string };
};

export type RunChanges = {
  runId: string;
  baseCommit: string;
  headCommit?: string;
  /** Worktree content fingerprint at collection time (Phase 3; absent for older runs). */
  treeHash?: string;
  files: FileChange[];
  diff: string;
  diffTruncated: boolean;
  collectedAt: string;
};
