import { z } from 'zod';

/**
 * Model output contracts (Structured Outputs, strict JSON Schema) and the post-validation
 * that ties every claim to evidence that actually exists in the snapshot.
 */

export const SCHEMA_VERSION = 'supervisor-output-v1';

export const VERDICTS = [
  'PASS_RECOMMENDATION',
  'CHANGES_RECOMMENDED',
  'NEEDS_HUMAN',
  'INCONCLUSIVE',
] as const;
export type Verdict = (typeof VERDICTS)[number];
export const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;

const refs = z.array(z.string().max(200)).max(12);

export const ReviewOutputSchema = z
  .object({
    verdict: z.enum(VERDICTS),
    summary: z.string().max(1200),
    criteria: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(99),
            assessment: z.enum(['MET', 'NOT_MET', 'UNCLEAR']),
            evidenceRefs: refs,
            note: z.string().max(600),
          })
          .strict(),
      )
      .max(30),
    findings: z
      .array(
        z
          .object({
            severity: z.enum(SEVERITIES),
            kind: z.enum(['BUG', 'SCOPE_DRIFT', 'MISSING_TEST', 'SECURITY', 'SPEC_GAP', 'OTHER']),
            title: z.string().max(200),
            detail: z.string().max(1200),
            evidenceRefs: refs,
          })
          .strict(),
      )
      .max(20),
    limitations: z.array(z.string().max(400)).max(10),
  })
  .strict();
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>;

export const AnswerOutputSchema = z
  .object({
    answer: z.string().max(3000),
    evidenceRefs: refs,
    limitations: z.array(z.string().max(400)).max(10),
  })
  .strict();
export type AnswerOutput = z.infer<typeof AnswerOutputSchema>;

export const PlanDraftOutputSchema = z
  .object({
    summary: z.string().max(1200),
    changes: z
      .array(
        z
          .object({
            section: z.enum([
              'objective',
              'scope',
              'outOfScope',
              'acceptanceCriteria',
              'verification',
              'other',
            ]),
            action: z.enum(['ADD', 'REMOVE', 'MODIFY']),
            text: z.string().max(1200),
            rationale: z.string().max(800),
          })
          .strict(),
      )
      .max(15),
    risks: z.array(z.string().max(400)).max(10),
    evidenceRefs: refs,
  })
  .strict();
export type PlanDraftOutput = z.infer<typeof PlanDraftOutputSchema>;

export type OutputKind = 'REVIEW' | 'ASK' | 'PROPOSE';
export const OUTPUT_SCHEMAS = {
  REVIEW: { name: 'devcontrol_review', zod: ReviewOutputSchema },
  ASK: { name: 'devcontrol_answer', zod: AnswerOutputSchema },
  PROPOSE: { name: 'devcontrol_plan_draft', zod: PlanDraftOutputSchema },
} as const;

/** Strict JSON Schema for Structured Outputs (all properties required, no extras). */
export function jsonSchemaFor(kind: OutputKind): Record<string, unknown> {
  const schema = z.toJSONSchema(OUTPUT_SCHEMAS[kind].zod, { target: 'draft-7' }) as Record<string, unknown>;
  delete schema.$schema;
  // Strict mode supports a keyword subset; string lengths are enforced by Zod after parsing.
  return stripKeys(schema, new Set(['maxLength', 'minLength'])) as Record<string, unknown>;
}

function stripKeys(v: unknown, keys: Set<string>): unknown {
  if (Array.isArray(v)) return v.map((x) => stripKeys(x, keys));
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k]) => !keys.has(k))
        .map(([k, x]) => [k, stripKeys(x, keys)]),
    );
  }
  return v;
}

// ---------------------------------------------------------------------------
// Evidence reference validation
// ---------------------------------------------------------------------------

export type RefIndex = {
  /** Exact refs present in the snapshot (event:…, note:…, check:…, file:…, criterion:…, spec, claim:…). */
  exact: Set<string>;
  /** Included diff hunk ranges per path: [start, end] on the new side (old side for deletions). */
  hunks: Map<string, [number, number][]>;
};

const DIFF_REF = /^diff:(.+?)(?::L(\d+)(?:-L?(\d+))?)?$/;

export function isValidRef(ref: string, index: RefIndex): boolean {
  if (index.exact.has(ref)) return true;
  const m = DIFF_REF.exec(ref);
  if (!m) return false;
  const ranges = index.hunks.get(m[1] as string);
  if (!ranges) return false;
  if (!m[2]) return true; // whole-file ref to an included diff
  const a = Number(m[2]);
  const b = m[3] ? Number(m[3]) : a;
  if (b < a) return false;
  return ranges.some(([s, e]) => a >= s && b <= e);
}

export type ValidationReport = {
  invalidRefs: string[];
  downgrades: string[];
  droppedFindings: number;
};

/**
 * Enforces "evidence or it didn't happen":
 *  - unknown refs are removed and reported;
 *  - HIGH/CRITICAL findings without a valid ref are dropped;
 *  - a MET criterion without a valid ref becomes UNCLEAR;
 *  - PASS_RECOMMENDATION survives only if every criterion is MET with evidence, no
 *    deterministic check failed, no ref was fabricated and the evidence was complete.
 */
export function validateReview(
  out: ReviewOutput,
  index: RefIndex,
  ctx: { criteriaCount: number; deterministicFailures: number; evidenceIncomplete: boolean },
): { output: ReviewOutput; report: ValidationReport } {
  const invalid = new Set<string>();
  const keep = (rs: string[]) =>
    rs.filter((r) => {
      const ok = isValidRef(r, index);
      if (!ok) invalid.add(r);
      return ok;
    });
  const downgrades: string[] = [];

  const byIndex = new Map<number, ReviewOutput['criteria'][number]>();
  for (const c of out.criteria) {
    if (c.index >= ctx.criteriaCount || byIndex.has(c.index)) continue;
    const valid = keep(c.evidenceRefs);
    // Claude's own claims ("claim:*") are not evidence for MET.
    const evidential = valid.filter((r) => !r.startsWith('claim:'));
    const unsupported = c.assessment === 'MET' && evidential.length === 0;
    byIndex.set(c.index, { ...c, evidenceRefs: valid, assessment: unsupported ? 'UNCLEAR' : c.assessment });
    if (unsupported) {
      downgrades.push(
        `criterion #${c.index + 1}: MET without verifiable evidence${valid.length ? ' (only Claude self-report)' : ''} -> UNCLEAR`,
      );
    }
  }
  const criteria = Array.from(
    { length: ctx.criteriaCount },
    (_, i) =>
      byIndex.get(i) ?? {
        index: i,
        assessment: 'UNCLEAR' as const,
        evidenceRefs: [],
        note: 'not assessed by the model',
      },
  );

  let dropped = 0;
  const findings = out.findings.flatMap((f) => {
    const valid = keep(f.evidenceRefs);
    if ((f.severity === 'HIGH' || f.severity === 'CRITICAL') && valid.length === 0) {
      dropped++;
      return [];
    }
    return [{ ...f, evidenceRefs: valid }];
  });
  if (dropped) downgrades.push(`${dropped} HIGH/CRITICAL finding(s) without valid evidence dropped`);

  let verdict = out.verdict;
  if (verdict === 'PASS_RECOMMENDATION') {
    const reasons: string[] = [];
    if (criteria.some((c) => c.assessment !== 'MET'))
      reasons.push('not every criterion is MET with evidence');
    if (invalid.size) reasons.push('fabricated evidence references');
    if (ctx.deterministicFailures > 0) reasons.push('a deterministic check FAILED');
    if (reasons.length) {
      verdict = 'NEEDS_HUMAN';
      downgrades.push(`PASS_RECOMMENDATION -> NEEDS_HUMAN: ${reasons.join('; ')}`);
    }
    if (verdict === 'PASS_RECOMMENDATION' && ctx.evidenceIncomplete) {
      verdict = 'INCONCLUSIVE';
      downgrades.push('PASS_RECOMMENDATION -> INCONCLUSIVE: evidence was incomplete (files omitted)');
    }
  }
  return {
    output: { ...out, verdict, criteria, findings },
    report: { invalidRefs: [...invalid], downgrades, droppedFindings: dropped },
  };
}

export function filterRefs(rs: string[], index: RefIndex): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const r of rs) (isValidRef(r, index) ? valid : invalid).push(r);
  return { valid, invalid };
}
