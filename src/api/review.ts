/**
 * Phase 3 extension point — interfaces ONLY.
 *
 * The Phase 2 review screen renders human evidence (recorded events, git changes, manual
 * criterion marks). A future GPT Supervisor will produce objects of these shapes so the
 * same screen can show its findings next to the human's. Nothing in Phase 2 creates,
 * stores or acts on a ReviewDecision automatically.
 */

export type EvidenceSource = 'run-event' | 'git-change' | 'operator' | 'supervisor';

/** A verifiable fact pointing at its origin (event sequence, file path, operator action id). */
export type ReviewEvidence = {
  source: EvidenceSource;
  /** e.g. { runId, sequence } for events, { runId, path } for files, { actionId } for operator marks. */
  ref: Record<string, string | number>;
  summary: string;
  /** Only set when backed by a concrete signal (exit code, tool error flag). Never inferred from text. */
  outcome?: 'OK' | 'ERROR' | 'UNKNOWN';
};

export type CriterionAssessment = {
  index: number;
  criterion: string;
  verdict: 'UNKNOWN' | 'PASS' | 'FAIL';
  evidence: ReviewEvidence[];
  assessedBy: 'human' | 'supervisor';
};

export type ReviewDecision = {
  runId: string;
  taskId: string;
  projectId: string;
  criteria: CriterionAssessment[];
  recommendation: 'APPROVE' | 'REQUEST_CHANGES' | 'NEEDS_HUMAN';
  rationale: string;
  decidedBy: 'human' | 'supervisor';
  createdAt: string;
};

// ---------------------------------------------------------------------------
// Phase 3 additions (backward compatible: the Phase 2 types above are unchanged).
// ---------------------------------------------------------------------------

/** GPT Supervisor output. A recommendation only — never a test result, approval or merge. */
export type ReviewVerdict = 'PASS_RECOMMENDATION' | 'CHANGES_RECOMMENDED' | 'NEEDS_HUMAN' | 'INCONCLUSIVE';

export type ReviewStatus =
  'QUEUED' | 'PREPARING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'STALE' | 'BLOCKED';

export type BlockReason =
  | 'GPT_DISABLED'
  | 'FAKE_ONLY'
  | 'KEY_MISSING'
  | 'MODEL_NOT_ALLOWED'
  | 'EXTERNAL_TRANSFER_DENIED'
  | 'INPUT_LIMIT'
  | 'OUTPUT_LIMIT'
  | 'BUDGET_EXHAUSTED'
  | 'QUOTA_EXHAUSTED'
  | 'LEDGER_UNAVAILABLE'
  | 'PRICE_UNKNOWN';

export type ReviewFinding = {
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
  kind: 'BUG' | 'SCOPE_DRIFT' | 'MISSING_TEST' | 'SECURITY' | 'SPEC_GAP' | 'OTHER';
  title: string;
  detail: string;
  /** Validated against the evidence snapshot; unknown refs are removed before storage. */
  evidenceRefs: string[];
};

/** Stored supervisor decision: GPT output, mechanical checks and human marks stay separate. */
export type SupervisorReviewDecision = {
  requestId: string;
  runId: string;
  verdict: ReviewVerdict;
  summary: string;
  criteria: {
    index: number;
    assessment: 'MET' | 'NOT_MET' | 'UNCLEAR';
    evidenceRefs: string[];
    note: string;
  }[];
  findings: ReviewFinding[];
  limitations: string[];
  evidenceHash: string;
  decidedBy: 'supervisor';
};
