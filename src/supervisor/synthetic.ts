import crypto from 'node:crypto';
import {
  EVIDENCE_VERSION,
  type EvidencePayload,
  type EvidenceSnapshot,
  hunksOf,
  type Manifest,
  stableStringify,
} from './evidence-collector.js';
import { jsonSchemaFor, type RefIndex } from './review-schema.js';
import { systemPrompt, userMessage } from './review-prompts.js';
import { countTokensUpperBound } from './token-counter.js';

/**
 * Synthetic review evidence for the opt-in live smoke test (DC-P3-SPEC-v3 P3-12).
 * Entirely made up — no real project source is ever sent by the smoke test.
 */
const SYNTHETIC_DIFF = `diff --git a/src/math.ts b/src/math.ts
--- a/src/math.ts
+++ b/src/math.ts
@@ -1,3 +1,7 @@
 export function add(a: number, b: number): number {
   return a + b;
 }
+
+export function clamp(v: number, lo: number, hi: number): number {
+  return Math.min(hi, Math.max(lo, v));
+}
diff --git a/test/math.test.ts b/test/math.test.ts
--- a/test/math.test.ts
+++ b/test/math.test.ts
@@ -1,2 +1,5 @@
 import { add } from '../src/math';
 test('add', () => expect(add(1, 2)).toBe(3));
+test('clamp', () => {
+  expect(clamp(5, 0, 3)).toBe(3);
+});
`;

export function syntheticEvidence(): EvidenceSnapshot {
  const sections = SYNTHETIC_DIFF.split(/^(?=diff --git )/m).filter(Boolean);
  const files = [
    { path: 'src/math.ts', section: sections[0] as string, additions: 4 },
    { path: 'test/math.test.ts', section: sections[1] as string, additions: 3 },
  ].map((f) => ({
    ref: `file:${f.path}`,
    path: f.path,
    changeType: 'MODIFIED',
    binary: false,
    additions: f.additions,
    deletions: 0,
    protectedPathViolation: false,
    diff: 'INCLUDED' as const,
    hunks: hunksOf(f.path, f.section),
  }));
  const payload: EvidencePayload = {
    version: EVIDENCE_VERSION,
    kind: 'REVIEW',
    task: {
      projectId: 'synthetic',
      id: 'SYN-1',
      title: 'Add a clamp() helper',
      specRef: 'spec',
      specHash: 'synthetic-spec-v1',
      objective: 'Add clamp(v, lo, hi) to src/math.ts and test it.',
      scope: ['src/math.ts', 'test/math.test.ts'],
      outOfScope: ['Any other module'],
      acceptanceCriteria: [
        { ref: 'criterion:0', index: 0, text: 'clamp returns lo when v < lo and hi when v > hi' },
        { ref: 'criterion:1', index: 1, text: 'A unit test covers clamp' },
      ],
      verification: ['npm test'],
    },
    run: { id: '00000000-0000-4000-8000-000000000000', status: 'SUCCEEDED', attempt: 1, exitCode: 0 },
    checks: [
      { ref: 'check:unit-tests', name: 'unit-tests', status: 'PASS', detail: 'exit code 0', exitCode: 0 },
    ],
    events: [],
    humanNotes: [],
    humanMarks: [],
    files,
    limitations: ['synthetic smoke-test evidence'],
  };
  const schema = jsonSchemaFor('REVIEW');
  const system = systemPrompt('REVIEW');
  const user = userMessage(JSON.stringify(payload));
  const inputTokens =
    countTokensUpperBound(system) +
    countTokensUpperBound(user) +
    countTokensUpperBound(JSON.stringify(schema));
  const evidenceHash = crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
  const refIndex: RefIndex = {
    exact: new Set(['spec', 'criterion:0', 'criterion:1', 'check:unit-tests', ...files.map((f) => f.ref)]),
    hunks: new Map(
      files.map((f) => [
        f.path,
        f.hunks.map((h) => {
          const m = /:L(\d+)-L(\d+)$/.exec(h.ref) as RegExpExecArray;
          return [Number(m[1]), Number(m[2])] as [number, number];
        }),
      ]),
    ),
  };
  const manifest: Manifest = {
    evidenceHash,
    kind: 'REVIEW',
    projectId: 'synthetic',
    taskId: 'SYN-1',
    included: {
      spec: true,
      checks: 1,
      events: 0,
      humanNotes: 0,
      selfReport: false,
      files: files.map((f) => ({ path: f.path, diff: f.diff, hunks: f.hunks.length })),
    },
    omitted: [],
    limitations: payload.limitations,
    evidenceIncomplete: false,
    inputTokens,
    maxInputTokens: 8000,
  };
  return {
    payload,
    evidenceHash,
    manifest,
    refIndex,
    inputTokens,
    evidenceIncomplete: false,
    specHash: payload.task.specHash,
    request: { system, user, schema },
  };
}
