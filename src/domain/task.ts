import { createStateMachine } from './state-machine.js';

export const TASK_STATUSES = [
  'PENDING',
  'READY',
  'IN_PROGRESS',
  'AWAITING_REVIEW',
  'COMPLETED',
  'BLOCKED',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * Task status = progress of the *goal*, independent of any single Claude run.
 *
 *  PENDING          dependencies not completed yet
 *  READY            may be started
 *  IN_PROGRESS      a run is active
 *  AWAITING_REVIEW  last run SUCCEEDED; a human (Phase 3: GPT reviewer) must approve
 *  COMPLETED        approved by a human; never set automatically by a run
 *  BLOCKED          manually parked
 */
export const taskStateMachine = createStateMachine<TaskStatus>('Task', {
  PENDING: ['READY', 'BLOCKED'],
  READY: ['IN_PROGRESS', 'PENDING', 'BLOCKED'],
  IN_PROGRESS: ['AWAITING_REVIEW', 'READY', 'BLOCKED'],
  AWAITING_REVIEW: ['COMPLETED', 'READY', 'IN_PROGRESS', 'BLOCKED'],
  BLOCKED: ['READY', 'PENDING'],
  COMPLETED: ['READY'],
});

/** Statuses from which `run start` is allowed. */
export const STARTABLE_TASK_STATUSES: readonly TaskStatus[] = ['READY', 'AWAITING_REVIEW'];

export type TaskLimits = {
  timeoutSeconds?: number;
  maxTurns?: number;
  maxBudgetUsd?: number;
};

export type Task = {
  id: string;
  projectId: string;
  title: string;
  objective: string;
  scope: string[];
  outOfScope: string[];
  acceptanceCriteria: string[];
  verification: string[];
  dependencies: string[];
  limits: TaskLimits;
  /** Path relative to the DevControl home (e.g. tasks/inkgraph/M0-01.md). */
  specPath: string;
  /** sha256 of the imported Markdown. */
  specHash: string;
  /** Exact Markdown content that was imported (the approved spec). */
  specContent: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
};
