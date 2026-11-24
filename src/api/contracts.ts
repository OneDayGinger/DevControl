/**
 * Daemon HTTP API v2 response contracts. The daemon's tests assert its responses against
 * these schemas, and the dashboard BFF validates every daemon response with them, so a
 * breaking change fails loudly on both sides.
 *
 * Only depends on `zod` so it can be imported by the Next.js dashboard as well.
 */
import { z } from 'zod';

// ---- DC-V2-07: shared project-plan schemas (Node and dashboard) ----
const text = (max: number) => z.string().min(1).max(max);
const file = text(240);
export const PlannedTaskSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/),
  title: text(120), objective: text(500),
  dependencies: z.array(text(32)).max(3),
  contextFiles: z.array(file).max(8),
  allowedPaths: z.array(file).min(1).max(8),
  acceptanceCriteria: z.array(text(250)).min(1).max(5),
  outOfScope: z.array(text(250)).min(1).max(5),
  worker: z.strictObject({
    preferred: z.enum(['sonnet', 'qwen', 'native', 'auto']),
    complexity: z.enum(['low', 'medium', 'high']),
    maxTurns: z.number().int().min(1).max(30),
    maxBudgetUsd: z.number().min(0).max(3),
  }),
});
export const ProjectPlanOutputSchema = z.strictObject({
  summary: text(600),
  tasks: z.array(PlannedTaskSchema).max(3),
});
export const ProjectPlanSchema = z.strictObject({
  id: z.string(), projectId: z.string(), baseCommit: z.string(), policyHash: z.string(),
  hash: z.string(), provider: z.string(), createdAt: z.string(),
  status: z.enum(['DRAFT', 'APPROVED']), approvedAt: z.string().nullable(), approvedBy: z.string().nullable(),
  output: ProjectPlanOutputSchema, layers: z.array(z.array(z.string())),
});
export type ProjectPlanOutput = z.infer<typeof ProjectPlanOutputSchema>;
export type ProjectPlan = z.infer<typeof ProjectPlanSchema>;
export const ProjectPlanExecutionSchema = z.strictObject({
  planId: z.string(), projectId: z.string(), baseCommit: z.string(),
  status: z.enum(['RUNNING','AWAITING_REVIEW','NEEDS_HUMAN','INTERRUPTED']),
  maxBudgetUsd: z.number(), reservedUsd: z.number(), actor: z.string(),
  approvedAt: z.string(), updatedAt: z.string(), candidateCommit: z.string().optional(), detail: z.string().optional(),
  steps: z.array(z.strictObject({ taskId: z.string(), plannedId: z.string(), specHash: z.string(),
    status: z.enum(['PENDING','RUNNING','VERIFYING','VERIFIED','BLOCKED']), runId: z.string().optional(),
    verificationId: z.string().optional(), checkpointCommit: z.string().optional(), detail: z.string().optional(), })),
  integrationChecks: z.array(z.strictObject({ commit:z.string(), name:z.string(), status:z.enum(['PASS','FAIL']), detail:z.string() })),
});
export type ProjectPlanExecution = z.infer<typeof ProjectPlanExecutionSchema>;
export const ProjectPlanExecutionResponse = z.object({ execution: ProjectPlanExecutionSchema });


export const TaskStatusSchema = z.enum([
  'PENDING',
  'READY',
  'IN_PROGRESS',
  'AWAITING_REVIEW',
  'COMPLETED',
  'BLOCKED',
]);
export const RunStatusSchema = z.enum([
  'CREATED',
  'STARTING',
  'RUNNING',
  'STOPPING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'INTERRUPTED',
]);
export type TaskStatusT = z.infer<typeof TaskStatusSchema>;
export type RunStatusT = z.infer<typeof RunStatusSchema>;

export const ACTIVE_RUN_STATUSES_C: readonly RunStatusT[] = ['CREATED', 'STARTING', 'RUNNING', 'STOPPING'];

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  repoPath: z.string(),
  configPath: z.string(),
  config: z.unknown(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const TaskSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  objective: z.string(),
  scope: z.array(z.string()),
  outOfScope: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()),
  verification: z.array(z.string()),
  dependencies: z.array(z.string()),
  limits: z.object({ timeoutSeconds: z.number().optional(), maxTurns: z.number().optional(), maxBudgetUsd: z.number().optional() }),
  specPath: z.string(),
  specHash: z.string(),
  specContent: z.string(),
  status: TaskStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const RunSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  taskSpecHash: z.string(),
  taskSpecContent: z.string(),
  claudeSessionId: z.string().optional(),
  status: RunStatusSchema,
  attempt: z.number(),
  stopReason: z.enum(['USER', 'TIMEOUT', 'SHUTDOWN']).optional(),
  workspacePath: z.string().optional(),
  branchName: z.string().optional(),
  baseCommit: z.string().optional(),
  pid: z.number().optional(),
  timeoutSeconds: z.number(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  updatedAt: z.string(),
  exitCode: z.number().optional(),
  signal: z.string().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
});

export const RunIssuesSchema = z.object({
  warnings: z.number(),
  warningCodes: z.record(z.string(), z.number()),
  stderrLines: z.number(),
  toolErrors: z.number(),
  protectionViolations: z.number(),
  droppedEvents: z.number(),
});
export const RunWithIssuesSchema = RunSchema.extend({ issues: RunIssuesSchema, lastSequence: z.number() });

export const RunEventSchema = z.object({
  id: z.number().optional(),
  runId: z.string(),
  sequence: z.number().int().positive(),
  timestamp: z.string(),
  type: z.string(),
  payload: z.unknown(),
});

export const FileChangeSchema = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  changeType: z.enum(['ADDED', 'MODIFIED', 'DELETED', 'RENAMED', 'COPIED', 'TYPE_CHANGED']),
  binary: z.boolean(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  protectedPathViolation: z.boolean(),
});

export const OperatorActionSchema = z.object({
  id: z.number(),
  projectId: z.string(),
  taskId: z.string(),
  runId: z.string().optional(),
  kind: z.enum(['APPROVE', 'REOPEN', 'NOTE', 'CRITERION_MARK']),
  actor: z.enum(['cli', 'dashboard', 'api']),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});

export const ErrorBodySchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});

// ---- endpoint responses ----

export const HealthResponse = z.object({
  ok: z.literal(true),
  apiVersion: z.number(),
  pid: z.number(),
  instanceId: z.string(),
  startedAt: z.string(),
  activeRuns: z.array(z.string()),
});
export const ProjectsResponse = z.object({ projects: z.array(ProjectSchema) });
export const TasksResponse = z.object({ tasks: z.array(TaskSchema) });
export const RunsResponse = z.object({ runs: z.array(RunSchema) });
export const RunResponse = z.object({ run: RunSchema });
export const RunDetailResponse = z.object({
  run: RunSchema,
  task: TaskSchema.optional(),
  changes: z.array(FileChangeSchema).nullable(),
  issues: RunIssuesSchema.optional(),
  lastSequence: z.number().optional(),
});
export const EventsResponse = z.object({
  runId: z.string(),
  status: RunStatusSchema,
  events: z.array(RunEventSchema),
});
export const ChangesResponse = z.object({
  runId: z.string(),
  changes: z
    .object({
      baseCommit: z.string(),
      headCommit: z.string().nullable(),
      files: z.array(FileChangeSchema),
      diffBytes: z.number(),
      diffTruncated: z.boolean(),
      collectedAt: z.string(),
    })
    .nullable(),
});
export const FileDiffResponse = z.object({
  runId: z.string(),
  path: z.string(),
  found: z.boolean(),
  diff: z.string(),
  truncated: z.boolean(),
  totalBytes: z.number(),
  totalLines: z.number(),
  sourceTruncated: z.boolean(),
});
export const StopResponse = z.object({
  run: RunSchema,
  result: z.enum(['stopping', 'already-stopping', 'already-finished']),
});
export const TaskDetailResponse = z.object({
  task: TaskSchema,
  unmetDependencies: z.array(z.string()),
  specFile: z.object({
    path: z.string(),
    importedHash: z.string(),
    onDiskHash: z.string().nullable(),
    missing: z.boolean(),
    changedSinceImport: z.boolean(),
  }),
  runs: z.array(RunSchema),
  actions: z.array(OperatorActionSchema),
});
export const DecisionResponse = z.object({ task: TaskSchema, action: OperatorActionSchema });
export const ActionResponse = z.object({ action: OperatorActionSchema });
export const SummaryResponse = z.object({
  projectId: z.string().nullable(),
  projects: z.array(ProjectSchema),
  tasks: z.object({ total: z.number(), byStatus: z.record(TaskStatusSchema, z.number()) }),
  progress: z.object({ completed: z.number(), total: z.number() }),
  activeRuns: z.array(RunWithIssuesSchema),
  recentRuns: z.array(RunWithIssuesSchema),
  lastEventAt: z.string().nullable(),
  issues: z.object({
    runsWithFailure: z.number(),
    warningEvents: z.number(),
    protectionViolations: z.number(),
    droppedEvents: z.number(),
    scope: z.string(),
  }),
});

export type ProjectDTO = z.infer<typeof ProjectSchema>;
export type TaskDTO = z.infer<typeof TaskSchema>;
export type RunDTO = z.infer<typeof RunSchema>;
export type RunWithIssuesDTO = z.infer<typeof RunWithIssuesSchema>;
export type RunEventDTO = z.infer<typeof RunEventSchema>;
export type FileChangeDTO = z.infer<typeof FileChangeSchema>;
export type OperatorActionDTO = z.infer<typeof OperatorActionSchema>;
export type SummaryDTO = z.infer<typeof SummaryResponse>;
export type TaskDetailDTO = z.infer<typeof TaskDetailResponse>;
export type RunDetailDTO = z.infer<typeof RunDetailResponse>;
export type ChangesDTO = z.infer<typeof ChangesResponse>;
export type FileDiffDTO = z.infer<typeof FileDiffResponse>;

// ---- Phase 3: Supervisor (advice only) ----

export const SupervisorStatusResponse = z.looseObject({
  mode: z.enum(['DISABLED', 'FAKE', 'TEST-LUNA', 'OPERATIONAL-SOL']),
  provider: z.enum(['fake', 'openai']),
  model: z.string(),
  callable: z.boolean(),
  blockReason: z.string().nullable(),
  blockDetail: z.string().nullable(),
  liveBlockReason: z.string().nullable(),
  /** Only a boolean — the key itself is never part of any response. */
  keyConfigured: z.boolean(),
  disabledByEnv: z.boolean(),
  killSwitch: z.looseObject({ disabled: z.boolean() }),
  configErrors: z.array(z.string()),
  externalReviewEnabled: z.boolean().nullable(),
  operational: z.looseObject({
    model: z.string(),
    price: z.object({ inputPerMillion: z.number(), outputPerMillion: z.number() }),
    maxReservationUsd: z.number(),
    perRequestUsd: z.number(),
  }),
  ledger: z.looseObject({ state: z.enum(['NOT_CREATED', 'OK', 'UNAVAILABLE']) }),
});
export const ManifestSchema = z.looseObject({
  evidenceHash: z.string(),
  included: z.looseObject({
    files: z.array(z.object({ path: z.string(), diff: z.string(), hunks: z.number() })),
  }),
  omitted: z.array(z.object({ item: z.string(), reason: z.string() })),
  limitations: z.array(z.string()),
  evidenceIncomplete: z.boolean(),
  inputTokens: z.number(),
  maxInputTokens: z.number(),
});
export const PreviewResponse = z.looseObject({
  manifest: ManifestSchema,
  manifestHash: z.string(),
  provider: z.string(),
  model: z.string(),
  maxReservationUsd: z.number(),
  inputTokensUpperBound: z.number(),
  wouldBlock: z.object({ reason: z.string(), detail: z.string() }).nullable(),
  plannerPayload: z.string().optional(),
});
export const ReviewRequestSchema = z.looseObject({
  id: z.string(),
  kind: z.enum(['REVIEW', 'ASK', 'PROPOSE']),
  status: z.enum(['QUEUED', 'PREPARING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'STALE', 'BLOCKED']),
  blockReason: z.string().optional(),
  blockDetail: z.string().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  model: z.string().optional(),
  createdAt: z.string(),
});
export const ReviewResultSchema = z.looseObject({
  verdict: z.string().optional(),
  output: z.unknown(),
  validation: z.unknown(),
  reservedUsd: z.number().optional(),
  estimatedUsedUsd: z.number().optional(),
});
export const ReviewListResponse = z.object({
  reviews: z.array(ReviewRequestSchema.extend({ result: ReviewResultSchema.nullable() })),
});
export const ReviewDetailResponse = z.looseObject({
  request: ReviewRequestSchema,
  result: ReviewResultSchema.nullable(),
  manifest: z.unknown(),
  evidenceHash: z.string().nullable(),
});
export const SubmitReviewResponse = z.object({ review: ReviewRequestSchema, created: z.boolean() });
export const SubmitTaskRequestResponse = z.object({ request: ReviewRequestSchema, created: z.boolean() });
export const ChecksResponse = z.looseObject({
  checks: z.array(
    z.looseObject({
      name: z.string(),
      kind: z.string(),
      status: z.enum(['PASS', 'FAIL', 'NOT_RUN', 'UNKNOWN']),
      detail: z.string(),
    }),
  ),
});
export const TaskThreadResponse = z.looseObject({
  messages: z.array(
    z.looseObject({ role: z.enum(['human', 'supervisor']), content: z.string(), createdAt: z.string() }),
  ),
  drafts: z.array(z.looseObject({ draft: z.unknown(), stale: z.boolean(), createdAt: z.string() })),
  requests: z.array(ReviewRequestSchema),
});
export const DisableResponse = z.looseObject({ killSwitch: z.looseObject({ disabled: z.boolean() }) });
export const EvidenceResponse = z.looseObject({
  evidenceHash: z.string(),
  manifest: z.unknown(),
  payload: z.unknown(),
});

// ---- DC-V2-06-CHAT: project-scoped GPT chat (Task optional; never fabricates an answer) ----
export const CHAT_STATUSES = ['QUEUED', 'PREPARING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'BLOCKED'] as const;
export const ChatRequestSchema = z.looseObject({
  id: z.string(),
  projectId: z.string(),
  status: z.enum(CHAT_STATUSES),
  blockReason: z.string().optional(),
  blockDetail: z.string().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  model: z.string().optional(),
  reservedUsd: z.number().optional(),
  estimatedUsedUsd: z.number().optional(),
  createdAt: z.string(),
});
export const ChatMessageSchema = z.looseObject({
  role: z.enum(['human', 'assistant']),
  content: z.string(),
  createdAt: z.string(),
});
export const ProjectChatThreadResponse = z.looseObject({
  projectId: z.string(),
  messages: z.array(ChatMessageSchema),
  requests: z.array(ChatRequestSchema),
  plans: z.array(ProjectPlanSchema).optional(),
  executions: z.array(ProjectPlanExecutionSchema).optional(),
});
export const ProjectPlanApprovalResponse = z.object({ plan: ProjectPlanSchema });
export const SubmitChatMessageResponse = z.object({ request: ChatRequestSchema, created: z.boolean() });

export type ChatRequestDTO = z.infer<typeof ChatRequestSchema>;
export type ChatMessageDTO = z.infer<typeof ChatMessageSchema>;
export type ProjectChatThreadDTO = z.infer<typeof ProjectChatThreadResponse>;

// ---- DC-V2-06-UI: resume + independent verification, reachable from the dashboard ----

/** POST /runs/:id/resume returns the same shape as starting a run (new run, or the existing resume if already done). */
export const ResumeResponse = RunResponse;

export const IndependentCheckResultSchema = z.looseObject({
  name: z.string(),
  command: z.array(z.string()),
  status: z.enum(['PASS', 'FAIL', 'BLOCKED', 'INCONCLUSIVE']),
  detail: z.string(),
  exitCode: z.number().optional(),
  durationMs: z.number().optional(),
  outputTail: z.string().optional(),
});
export const IndependentVerificationSchema = z.looseObject({
  id: z.string(),
  runId: z.string(),
  status: z.enum(['RUNNING', 'PASS', 'FAIL', 'BLOCKED', 'INCONCLUSIVE']),
  fingerprint: z.string(),
  checkpointCommit: z.string().optional(),
  policyVersion: z.string(),
  checks: z.array(IndependentCheckResultSchema).optional(),
  blockReason: z.string().optional(),
  blockDetail: z.string().optional(),
  actor: z.string(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  durationMs: z.number().optional(),
});
export const VerifyIndependentResponse = z.object({ verification: IndependentVerificationSchema });
export const VerificationsResponse = z.object({
  runId: z.string(),
  verifications: z.array(IndependentVerificationSchema),
});

export type IndependentVerificationDTO = z.infer<typeof IndependentVerificationSchema>;
export type VerificationsDTO = z.infer<typeof VerificationsResponse>;

export type SupervisorStatusDTO = z.infer<typeof SupervisorStatusResponse>;
export type PreviewDTO = z.infer<typeof PreviewResponse>;
export type ReviewListDTO = z.infer<typeof ReviewListResponse>;
export type TaskThreadDTO = z.infer<typeof TaskThreadResponse>;
export type ChecksDTO = z.infer<typeof ChecksResponse>;

// ---- v4: supervised automation ----
const PLAN_STATUS = z.enum([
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
]);
export const PlanSchema = z.looseObject({
  id: z.string(),
  projectId: z.string(),
  mode: z.enum(['OFF', 'GUIDED', 'DELEGATED']),
  status: PLAN_STATUS,
  version: z.number(),
  waitReason: z.string().nullable().optional(),
  waitDetail: z.string().nullable().optional(),
  initialBaseCommit: z.string(),
  delegationId: z.string().nullable().optional(),
  limits: z.looseObject({
    maxClaudeRunsPerTask: z.number(),
    maxAutoReviewsPerPlan: z.number(),
    maxTotalClaudeRuns: z.number(),
  }),
  tasks: z.array(z.looseObject({ taskId: z.string(), ordinal: z.number(), specHash: z.string() })),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const PlansResponse = z.object({ plans: z.array(PlanSchema), enabled: z.boolean() });
export const PlanResponse = z.object({ plan: PlanSchema });
const StepSchema = z.looseObject({
  stepType: z.enum(['RUN', 'CHECKS', 'SNAPSHOT', 'REVIEW', 'FIX', 'PROMOTION']),
  taskId: z.string(),
  runId: z.string().nullable().optional(),
  reviewId: z.string().nullable().optional(),
  createdAt: z.string(),
});
const CandidateSchema = z.looseObject({
  planId: z.string(),
  taskId: z.string(),
  runId: z.string(),
  candidateCommit: z.string(),
  treeHash: z.string(),
  refName: z.string(),
  createdAt: z.string(),
});
export const PlanDetailResponse = z.looseObject({
  plan: PlanSchema,
  currentTaskId: z.string().nullable(),
  steps: z.array(StepSchema),
  candidates: z.array(CandidateSchema),
  promotions: z.array(
    z.looseObject({
      taskId: z.string(),
      candidateCommit: z.string(),
      newApprovedTip: z.string(),
      actor: z.string(),
    }),
  ),
  fixes: z.array(
    z.looseObject({ targetRunId: z.string(), instructionHash: z.string(), content: z.string() }),
  ),
  transitions: z.array(
    z.looseObject({ from: z.string().nullable(), to: z.string(), actor: z.string(), createdAt: z.string() }),
  ),
  delegation: z
    .looseObject({
      consentId: z.string(),
      expiresAt: z.string(),
      revokedAt: z.string().nullable().optional(),
    })
    .nullable(),
  nextHumanAction: z.string().nullable(),
  counts: z.object({ claudeRuns: z.number(), reviews: z.number() }),
});
export const PlanPreviewResponse = z.looseObject({
  plan: PlanSchema,
  automationEnabled: z.boolean(),
  tasks: z.array(
    z.looseObject({
      taskId: z.string(),
      status: z.string(),
      specUnchanged: z.boolean(),
      effectiveTimeoutSeconds: z.number(),
      humanGates: z.array(z.string()),
    }),
  ),
  maxGptRequests: z.number(),
  maxGptReservationUsd: z.number(),
  maxClaudeRuns: z.number(),
  supervisor: z.looseObject({ mode: z.string(), callable: z.boolean() }),
  nextHumanAction: z.string().nullable(),
});
export const PlanEventSchema = z.object({
  planId: z.string(),
  sequence: z.number(),
  type: z.string(),
  payload: z.unknown(),
  createdAt: z.string(),
});
export const PlanEventsResponse = z.object({ events: z.array(PlanEventSchema) });
export const PlanCandidatesResponse = z.object({
  candidates: z.array(
    CandidateSchema.extend({
      runStatus: z.string().optional(),
      attempt: z.number().optional(),
      checks: z.array(z.object({ name: z.string(), status: z.string() })),
      review: z.object({ id: z.string(), status: z.string(), verdict: z.string().nullable() }).nullable(),
      promoted: z.boolean(),
    }),
  ),
});
export const DelegationPreviewResponse = z.looseObject({
  scope: z.looseObject({ allowedPaths: z.array(z.string()), maxAutoReviewsPerPlan: z.number() }),
  policyHash: z.string(),
  expiresInHours: z.number(),
  prerequisites: z.array(z.object({ ok: z.boolean(), what: z.string() })),
  ready: z.boolean(),
  confirmationPhrase: z.string(),
  risks: z.array(z.string()),
});
export const DelegationResponse = z.object({
  delegation: z.looseObject({
    consentId: z.string(),
    planId: z.string(),
    expiresAt: z.string(),
    revokedAt: z.string().nullable().optional(),
  }),
});

export type PlanDTO = z.infer<typeof PlanSchema>;
export type PlanDetailDTO = z.infer<typeof PlanDetailResponse>;
export type PlanPreviewDTO = z.infer<typeof PlanPreviewResponse>;
export type PlanCandidatesDTO = z.infer<typeof PlanCandidatesResponse>;
export type PlanEventDTO = z.infer<typeof PlanEventSchema>;
export type DelegationPreviewDTO = z.infer<typeof DelegationPreviewResponse>;

// ---- v5: operations ----
const CheckSchema = z.looseObject({
  id: z.string(),
  status: z.enum(['PASS', 'WARN', 'BLOCK']),
  code: z.string(),
  detail: z.string(),
  remedy: z.string().optional(),
});
const IsolationSchema = z.looseObject({
  profile: z.enum(['HOST_RESTRICTED', 'ISOLATED']),
  adapter: z.string(),
  available: z.boolean(),
  verified: z.boolean(),
  guarantees: z.array(z.string()),
  notGuaranteed: z.array(z.string()),
  network: z.string(),
  reason: z.string().optional(),
});
export const DoctorResponse = z.looseObject({
  status: z.enum(['PASS', 'WARN', 'BLOCK']),
  generatedAt: z.string(),
  checks: z.array(CheckSchema),
  gpt: z.looseObject({ callable: z.boolean(), mode: z.string(), blockReason: z.string().nullable() }),
  isolation: IsolationSchema.nullable(),
});
export const OpsHealthResponse = z.looseObject({
  daemon: z.looseObject({
    pid: z.number(),
    port: z.number(),
    apiVersion: z.number(),
    version: z.string(),
    maintenance: z.string().nullable(),
  }),
  resources: z.looseObject({
    ok: z.boolean(),
    violations: z.array(z.looseObject({ code: z.string(), detail: z.string() })),
  }),
  activeWork: z.array(z.string()),
  plans: z.array(
    z.looseObject({
      id: z.string(),
      projectId: z.string(),
      mode: z.string(),
      status: z.string(),
      waitReason: z.string().nullable(),
    }),
  ),
  incidents: z.object({ unresolved: z.number(), block: z.number() }),
  isolation: IsolationSchema.nullable(),
  gpt: z.looseObject({ callable: z.boolean(), mode: z.string(), blockReason: z.string().nullable() }),
  lastBackup: z.looseObject({ id: z.string(), status: z.string(), createdAt: z.string() }).nullable(),
});
export const IntegrityResponse = z.looseObject({
  db: z.object({ ok: z.boolean(), detail: z.string() }),
  projects: z.array(
    z.object({
      projectId: z.string(),
      findings: z.array(z.looseObject({ severity: z.string(), code: z.string(), detail: z.string() })),
    }),
  ),
});
export const IncidentSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  severity: z.enum(['INFO', 'WARN', 'BLOCK']),
  subject: z.string().optional(),
  detail: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  resolution: z.looseObject({ resolution: z.string(), actor: z.string() }).optional(),
});
export const IncidentsResponse = z.object({ incidents: z.array(IncidentSchema) });
export const WorktreesResponse = z.object({
  projectId: z.string(),
  worktrees: z.array(
    z.looseObject({
      runId: z.string().nullable(),
      path: z.string(),
      deletable: z.boolean(),
      reasons: z.array(z.string()),
    }),
  ),
});
const BackupSchema = z.looseObject({
  id: z.string(),
  status: z.enum(['CREATING', 'CREATED', 'VERIFIED', 'FAILED']),
  path: z.string(),
  actor: z.string(),
  createdAt: z.string(),
});
export const BackupsResponse = z.object({ backups: z.array(BackupSchema) });
export const BackupPreviewResponse = z.looseObject({
  projects: z.array(z.looseObject({ projectId: z.string(), refs: z.number() })),
  sourceFiles: z.number(),
  excluded: z.array(z.string()),
  blockers: z.array(z.string()),
});
export const BackupCreateResponse = z.looseObject({
  backup: BackupSchema,
  verify: z.looseObject({ ok: z.boolean(), problems: z.array(z.string()) }),
});

export type DoctorDTO = z.infer<typeof DoctorResponse>;
export type OpsHealthDTO = z.infer<typeof OpsHealthResponse>;
export type IntegrityDTO = z.infer<typeof IntegrityResponse>;
export type IncidentDTO = z.infer<typeof IncidentSchema>;
export type BackupDTO = z.infer<typeof BackupSchema>;
export type BackupPreviewDTO = z.infer<typeof BackupPreviewResponse>;
