import type { IndependentVerificationDTO, RunDTO } from '@core/api/contracts';

/**
 * Terminal run statuses a resume could apply to. Mirrors RESUMABLE_RUN_STATUSES in
 * src/services/resume.ts (duplicated, not imported, to keep this a pure client-safe module —
 * see lib/labels.ts for the same pattern with TERMINAL_RUN/ACTIVE_RUN). The daemon is the sole
 * source of truth: POST /runs/:id/resume re-validates eligibility from scratch and rejects or
 * dedupes anything this guess gets wrong.
 */
export const RESUMABLE_RUN_STATUSES = ['FAILED', 'TIMED_OUT', 'INTERRUPTED'] as const;
export const TERMINAL_RUN_STATUSES = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'INTERRUPTED'] as const;

export type RunProposal =
  | { kind: 'RESUME'; runId: string }
  | { kind: 'VERIFY'; runId: string; latest?: IndependentVerificationDTO };

/**
 * Actionable, typed proposals for a run's current state. These are computed locally from data
 * DevControl already returned (run status, prior verification records) — GPT never authors or
 * stores a proposal, so no schema migration is needed. Confirming either proposal calls the same
 * guarded daemon route the CLI uses (`run resume`, `run verify --independent`); that route alone
 * decides eligibility, idempotency and concurrency. An active (non-terminal) run yields no
 * proposals: resuming or verifying only make sense once the run has actually ended.
 */
export function deriveRunProposals(
  run: Pick<RunDTO, 'id' | 'status'>,
  verifications: IndependentVerificationDTO[],
): RunProposal[] {
  const proposals: RunProposal[] = [];
  if ((RESUMABLE_RUN_STATUSES as readonly string[]).includes(run.status)) {
    proposals.push({ kind: 'RESUME', runId: run.id });
  }
  if ((TERMINAL_RUN_STATUSES as readonly string[]).includes(run.status)) {
    proposals.push({ kind: 'VERIFY', runId: run.id, latest: verifications[0] });
  }
  return proposals;
}

/**
 * True only when the most recent independent verification for this run is itself PASS.
 * Never derived from Run.status: a SUCCEEDED Claude process and an independent PASS are
 * distinct, and only this function's answer speaks for the latter.
 */
export function latestVerificationPassed(verifications: IndependentVerificationDTO[]): boolean {
  return verifications[0]?.status === 'PASS';
}
