import { z } from 'zod';
import { createStateMachine } from '../domain/state-machine.js';

/**
 * Phase 4 automation plan (DC-P4-SPEC-v1). A plan is a human-approved, ordered list of
 * imported tasks the daemon may drive through run -> checks -> review -> (one) rework.
 * It never approves tasks, merges, or edits specs.
 */

export const AUTOMATION_POLICY_VERSION = 'automation-v1';
export const DELEGATION_POLICY_VERSION = 'delegation-v1';

export const AUTOMATION_MODES = ['OFF', 'GUIDED', 'DELEGATED'] as const;
export type AutomationMode = (typeof AUTOMATION_MODES)[number];

export const PLAN_STATUSES = [
  'DRAFT',
  'READY',
  'RUNNING',
  'WAITING_REVIEW',
  'WAITING_CONSENT',
  'WAITING_APPROVAL',
  'WAITING_PROMOTION',
  'WAITING_BUDGET',
  'NEEDS_HUMAN',
  'PAUSING',
  'PAUSED',
  'COMPLETED',
  'CANCELLED',
  'FAILED',
] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** Statuses that own the project (one per project; manual runs are refused meanwhile). */
export const ACTIVE_PLAN_STATUSES: readonly PlanStatus[] = PLAN_STATUSES.filter(
  (s) => !['DRAFT', 'COMPLETED', 'CANCELLED', 'FAILED'].includes(s),
);
/** Statuses in which the coordinator may take the next automatic step. */
export const DRIVABLE_STATUSES: readonly PlanStatus[] = [
  'READY',
  'RUNNING',
  'WAITING_REVIEW',
  'WAITING_CONSENT',
  'WAITING_APPROVAL',
  'WAITING_PROMOTION',
  'WAITING_BUDGET',
  'PAUSING',
];

const ANY_WAIT: PlanStatus[] = [
  'RUNNING',
  'WAITING_REVIEW',
  'WAITING_CONSENT',
  'WAITING_APPROVAL',
  'WAITING_PROMOTION',
  'WAITING_BUDGET',
];
const STOPS: PlanStatus[] = ['NEEDS_HUMAN', 'PAUSING', 'PAUSED', 'CANCELLED'];

export const planStateMachine = createStateMachine<PlanStatus>('AutomationPlan', {
  DRAFT: ['READY', 'CANCELLED'],
  // READY = "re-evaluate" (after activate/resume/promotion); the reconciler may land anywhere.
  READY: [...ANY_WAIT, ...STOPS, 'COMPLETED', 'FAILED'],
  RUNNING: ['WAITING_REVIEW', 'WAITING_CONSENT', 'WAITING_APPROVAL', 'WAITING_BUDGET', ...STOPS, 'FAILED'],
  WAITING_REVIEW: ['RUNNING', 'WAITING_CONSENT', 'WAITING_APPROVAL', 'WAITING_PROMOTION', 'WAITING_BUDGET', ...STOPS],
  WAITING_CONSENT: ['RUNNING', 'WAITING_REVIEW', 'WAITING_APPROVAL', 'WAITING_PROMOTION', 'WAITING_BUDGET', ...STOPS],
  WAITING_APPROVAL: ['WAITING_PROMOTION', ...STOPS],
  WAITING_PROMOTION: ['READY', 'RUNNING', 'COMPLETED', ...STOPS],
  WAITING_BUDGET: ['RUNNING', 'WAITING_CONSENT', 'WAITING_REVIEW', 'WAITING_APPROVAL', 'WAITING_PROMOTION', ...STOPS],
  NEEDS_HUMAN: ['READY', 'PAUSED', 'CANCELLED'],
  PAUSING: ['PAUSED', 'NEEDS_HUMAN', 'CANCELLED'],
  PAUSED: ['READY', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
  FAILED: [],
}); // prettier-ignore

/** Why a plan waits or stopped. Shown verbatim in the UI. */
export const WAIT_REASONS = [
  'CONSENT_REQUIRED',
  'REVIEW_IN_PROGRESS',
  'APPROVAL_REQUIRED',
  'PROMOTION_REQUIRED',
  'BUDGET_EXHAUSTED',
  'REVIEW_STALE',
  'REVIEW_INCONCLUSIVE',
  'REVIEW_NEEDS_HUMAN',
  'REVIEW_FAILED',
  'POLICY_VIOLATION',
  'HIGH_RISK',
  'FIX_REJECTED',
  'RETRY_LIMIT',
  'RUN_LIMIT',
  'CLAUDE_RUN_FAILED',
  'SNAPSHOT_FAILED',
  'SPEC_CHANGED',
  'DEPENDENCY_BLOCKED',
  'START_REFUSED',
  'BASE_DRIFT',
  'GPT_DISABLED',
  'DELEGATION_OUT_OF_SCOPE',
  'USER_PAUSE',
  'USER_STOP',
  'DAEMON_RESTART',
  'TASK_REOPENED',
  // Phase 5
  'ISOLATION_UNAVAILABLE',
  'RESOURCE_LIMIT',
  'RESTORED',
  'INTEGRITY_FAILED',
] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

export const PlanLimitsSchema = z
  .object({
    maxClaudeRunsPerTask: z.number().int().min(1).max(2).default(2),
    maxAutoReviewsPerTask: z.number().int().min(1).max(2).default(2),
    maxAutoReviewsPerPlan: z.number().int().min(1).max(30).optional(),
    maxTotalClaudeRuns: z.number().int().min(1).max(40).optional(),
    maxRunSeconds: z.number().int().min(30).max(86_400).default(3600),
    maxTurns: z.number().int().min(1).max(500).optional(),
    stopOnAnyHighRisk: z.boolean().default(true),
  })
  .strict();
export type PlanLimits = Required<Omit<z.infer<typeof PlanLimitsSchema>, 'maxTurns'>> & { maxTurns?: number };

export type AutomationPlan = {
  id: string;
  projectId: string;
  mode: AutomationMode;
  status: PlanStatus;
  version: number;
  policyVersion: string;
  initialBaseCommit: string;
  limits: PlanLimits;
  waitReason?: WaitReason;
  waitDetail?: string;
  delegationId?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  tasks: { taskId: string; ordinal: number; specHash: string }[];
};

export const STEP_TYPES = ['RUN', 'CHECKS', 'SNAPSHOT', 'REVIEW', 'FIX', 'PROMOTION'] as const;
export type StepType = (typeof STEP_TYPES)[number];

export type AutomationStep = {
  id: string;
  planId: string;
  taskId: string;
  stepType: StepType;
  runId?: string;
  reviewId?: string;
  sourceCandidate?: string;
  detail: Record<string, unknown>;
  createdAt: string;
};

export type CandidateSnapshot = {
  runId: string;
  planId: string;
  taskId: string;
  baseCommit: string;
  candidateCommit: string;
  treeHash: string;
  refName: string;
  parentCandidate?: string;
  files: { path: string; changeType: string }[];
  createdAt: string;
};

export type Delegation = {
  consentId: string;
  planId: string;
  projectId: string;
  policyVersion: string;
  policyHash: string;
  scope: DelegationScope;
  expiresAt: string;
  revokedAt?: string;
  revokedBy?: string;
  confirmedBy: string;
  createdAt: string;
};

export type DelegationScope = {
  projectId: string;
  planId: string;
  taskIds: string[];
  specHashes: Record<string, string>;
  baseRef: string;
  recipient: 'openai-supervisor';
  allowedPaths: string[];
  allowedExtensions: string[];
  maxInputBytes: number;
  dataKinds: string[];
  maxAutoReviewsPerPlan: number;
  maxAutoReviewsPerTask: number;
  maxClaudeRunsPerTask: number;
  maxDollarReservation: number;
};
