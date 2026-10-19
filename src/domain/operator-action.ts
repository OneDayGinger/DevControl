/**
 * A human decision recorded against a task (and optionally a run). Append-only.
 * Notes are context for reviewers (and, in Phase 3, the GPT Supervisor) — they are never
 * executed as instructions.
 */
export const OPERATOR_ACTION_KINDS = ['APPROVE', 'REOPEN', 'NOTE', 'CRITERION_MARK'] as const;
export type OperatorActionKind = (typeof OPERATOR_ACTION_KINDS)[number];

export const OPERATOR_ACTORS = ['cli', 'dashboard', 'api'] as const;
export type OperatorActor = (typeof OPERATOR_ACTORS)[number];

/** Manual verdict on one acceptance criterion. UNKNOWN is the default; nothing is inferred. */
export const CRITERION_VERDICTS = ['UNKNOWN', 'PASS', 'FAIL'] as const;
export type CriterionVerdict = (typeof CRITERION_VERDICTS)[number];

export type OperatorAction = {
  id: number;
  projectId: string;
  taskId: string;
  runId?: string;
  kind: OperatorActionKind;
  actor: OperatorActor;
  payload: Record<string, unknown>;
  createdAt: string;
};
