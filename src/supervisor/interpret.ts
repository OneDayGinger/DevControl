import type { EvidenceSnapshot } from './evidence-collector.js';
import {
  AnswerOutputSchema,
  filterRefs,
  type OutputKind,
  PlanDraftOutputSchema,
  ReviewOutputSchema,
  validateReview,
} from './review-schema.js';
import type { RawSupervisorResponse } from './supervisor-adapter.js';

export type Interpretation = {
  ok: boolean;
  verdict?: string;
  output: unknown;
  validation: Record<string, unknown>;
  answerText?: string;
};

/**
 * Uniform parsing for every provider. Refusals, incomplete output, invalid JSON and schema
 * violations become INCONCLUSIVE (reviews) or a recorded error — never a second request.
 */
export function interpretResponse(
  kind: OutputKind,
  raw: RawSupervisorResponse,
  snap: Pick<EvidenceSnapshot, 'payload' | 'refIndex' | 'evidenceIncomplete'>,
  model: string,
): Interpretation {
  const warnings: string[] = [];
  if (raw.model && !raw.model.startsWith(model)) warnings.push(`provider reported model ${raw.model}`);
  let failure: string | undefined;
  let parsed: unknown;
  if (raw.status === 'refused') failure = `model refused: ${raw.refusal ?? ''}`.trim();
  else if (raw.status === 'incomplete') failure = `incomplete output (${raw.incompleteReason ?? 'unknown'})`;
  else {
    try {
      parsed = JSON.parse(raw.outputText ?? '');
    } catch {
      failure = 'output is not valid JSON';
    }
  }
  const zod =
    kind === 'REVIEW' ? ReviewOutputSchema : kind === 'ASK' ? AnswerOutputSchema : PlanDraftOutputSchema;
  let value: unknown;
  if (!failure) {
    const r = zod.safeParse(parsed);
    if (r.success) value = r.data;
    else {
      failure = `schema violation: ${r.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`;
    }
  }

  if (kind === 'REVIEW') {
    const count = snap.payload.task.acceptanceCriteria.length;
    if (failure) {
      return {
        ok: false,
        verdict: 'INCONCLUSIVE',
        output: {
          verdict: 'INCONCLUSIVE',
          summary: `No usable review: ${failure}. Not retried.`,
          criteria: Array.from({ length: count }, (_, i) => ({
            index: i,
            assessment: 'UNCLEAR',
            evidenceRefs: [],
            note: '',
          })),
          findings: [],
          limitations: [failure],
        },
        validation: { failure, warnings },
      };
    }
    const failures = snap.payload.checks.filter((c) => c.status === 'FAIL').length;
    const { output, report } = validateReview(value as never, snap.refIndex, {
      criteriaCount: count,
      deterministicFailures: failures,
      evidenceIncomplete: snap.evidenceIncomplete,
    });
    return { ok: true, verdict: output.verdict, output, validation: { ...report, warnings } };
  }
  if (failure) return { ok: false, output: { error: failure }, validation: { failure, warnings } };
  const { valid, invalid } = filterRefs((value as { evidenceRefs: string[] }).evidenceRefs, snap.refIndex);
  return {
    ok: true,
    output: { ...(value as object), evidenceRefs: valid },
    validation: { invalidRefs: invalid, warnings },
    answerText: kind === 'ASK' ? (value as { answer: string }).answer : undefined,
  };
}
