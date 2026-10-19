import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildChildEnv } from '../../src/runner/claude-adapter.js';
import { buildResponsesRequest } from '../../src/supervisor/openai-adapter.js';
import { MODE_MODEL } from '../../src/supervisor/policy.js';
import { isValidRef, type RefIndex, validateReview } from '../../src/supervisor/review-schema.js';
import { syntheticEvidence } from '../../src/supervisor/synthetic.js';
import { ROOT } from '../helpers.js';

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return ['node_modules', '.next'].includes(e.name) ? [] : sourceFiles(p);
    return /\.(ts|tsx|mjs|js)$/.test(e.name) ? [p] : [];
  });
}

describe('single OpenAI call site (static)', () => {
  const files = [
    ...sourceFiles(path.join(ROOT, 'src')),
    ...sourceFiles(path.join(ROOT, 'apps', 'dashboard')),
  ];

  it('only src/supervisor/openai-adapter.ts imports the SDK or calls responses.create', () => {
    const offenders = files.filter((f) => {
      const t = fs.readFileSync(f, 'utf8');
      return /from ['"]openai['"]|import\(['"]openai['"]\)|require\(['"]openai['"]\)|new OpenAI\(|responses\.create\(/.test(
        t,
      );
    });
    expect(offenders.map((f) => path.relative(ROOT, f).replace(/\\/g, '/'))).toEqual([
      'src/supervisor/openai-adapter.ts',
    ]);
  });

  it('the dashboard never references the OpenAI key', () => {
    for (const f of sourceFiles(path.join(ROOT, 'apps', 'dashboard'))) {
      if (f.includes(`${path.sep}tests${path.sep}`)) continue;
      expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(/OPENAI_API_KEY/);
    }
  });
});

describe('API key isolation', () => {
  it('never passes OpenAI credentials or GPT settings to child processes, even via passEnv', () => {
    const env = buildChildEnv(
      { PATH: '/bin', OPENAI_API_KEY: 'sk-x', DEVCONTROL_GPT_DISABLED: 'false', OPENAI_ORG_ID: 'o' },
      ['OPENAI_API_KEY', 'OPENAI_ORG_ID', 'DEVCONTROL_GPT_DISABLED'],
      { OPENAI_API_KEY: 'sk-y' },
    );
    expect(env).toEqual({ PATH: '/bin' });
  });
});

describe('request shape', () => {
  it('uses fixed cost-safe options: Standard tier, store:false, no tools, low effort, strict schema', () => {
    const snap = syntheticEvidence();
    const body = buildResponsesRequest({
      kind: 'REVIEW',
      mode: 'operational',
      model: MODE_MODEL.operational,
      system: snap.request.system,
      user: snap.request.user,
      schemaName: 'devcontrol_review',
      schema: snap.request.schema,
      maxOutputTokens: 1600,
    });
    expect(body).toMatchObject({
      model: 'gpt-6.1-sol',
      store: false,
      service_tier: 'default',
      background: false,
      max_output_tokens: 1600,
      reasoning: { effort: 'low' },
      text: { format: { type: 'json_schema', strict: true } },
    });
    expect(body).not.toHaveProperty('tools');
    expect(JSON.stringify(body.text.format.schema)).not.toContain('maxLength');
  });
});

describe('evidence reference validation', () => {
  const index: RefIndex = {
    exact: new Set(['spec', 'criterion:0', 'criterion:1', 'check:unit', 'claim:result', 'event:abcd1234:12']),
    hunks: new Map([['src/a.ts', [[10, 20] as [number, number]]]]),
  };

  it('accepts only refs that exist, including sub-ranges of included hunks', () => {
    expect(isValidRef('diff:src/a.ts:L12-L14', index)).toBe(true);
    expect(isValidRef('diff:src/a.ts', index)).toBe(true);
    expect(isValidRef('diff:src/a.ts:L5-L12', index)).toBe(false);
    expect(isValidRef('diff:src/b.ts:L12', index)).toBe(false);
    expect(isValidRef('event:abcd1234:13', index)).toBe(false);
    expect(isValidRef('event:abcd1234:12', index)).toBe(true);
  });

  it('SUP-E2E-04/05: fabricated refs and claim-only evidence cannot produce a PASS', () => {
    const base = { summary: 's', findings: [], limitations: [] };
    const fake = validateReview(
      {
        ...base,
        verdict: 'PASS_RECOMMENDATION',
        criteria: [
          { index: 0, assessment: 'MET', evidenceRefs: ['diff:ghost.ts:L1-L2'], note: '' },
          { index: 1, assessment: 'MET', evidenceRefs: ['claim:result'], note: '' },
        ],
        findings: [{ severity: 'CRITICAL', kind: 'BUG', title: 't', detail: 'd', evidenceRefs: ['event:nope:1'] }],
      },
      index,
      { criteriaCount: 2, deterministicFailures: 0, evidenceIncomplete: false },
    );
    expect(fake.output.verdict).toBe('NEEDS_HUMAN');
    expect(fake.output.criteria.map((c) => c.assessment)).toEqual(['UNCLEAR', 'UNCLEAR']);
    expect(fake.output.findings).toHaveLength(0);
    expect(fake.report.invalidRefs).toEqual(expect.arrayContaining(['diff:ghost.ts:L1-L2', 'event:nope:1']));
  });

  it('a deterministic FAIL or incomplete evidence prevents PASS', () => {
    const out = {
      verdict: 'PASS_RECOMMENDATION' as const,
      summary: 's',
      criteria: [{ index: 0, assessment: 'MET' as const, evidenceRefs: ['diff:src/a.ts:L10'], note: '' }],
      findings: [],
      limitations: [],
    };
    expect(validateReview(out, index, { criteriaCount: 1, deterministicFailures: 1, evidenceIncomplete: false }).output.verdict).toBe('NEEDS_HUMAN');
    expect(validateReview(out, index, { criteriaCount: 1, deterministicFailures: 0, evidenceIncomplete: true }).output.verdict).toBe('INCONCLUSIVE');
    expect(validateReview(out, index, { criteriaCount: 1, deterministicFailures: 0, evidenceIncomplete: false }).output.verdict).toBe('PASS_RECOMMENDATION');
  });

  it('the synthetic live-test payload stays far below the test input cap', () => {
    expect(syntheticEvidence().inputTokens).toBeLessThan(8000);
  });
}); // prettier-ignore
