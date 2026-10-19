import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config/schema.js';
import { BudgetLedger } from './budget-guard.js';
import type { SupervisorConfig } from './config.js';
import type { EvidenceSnapshot } from './evidence-collector.js';
import { readKillSwitch } from './gpt-kill-switch.js';
import { interpretResponse } from './interpret.js';
import { buildResponsesRequest, OpenAISupervisorAdapter } from './openai-adapter.js';
import { BlockedError, CEILINGS, MODE_MODEL, reservationUsd } from './policy.js';
import { OUTPUT_SCHEMAS } from './review-schema.js';
import { ProviderError } from './supervisor-adapter.js';
import { syntheticEvidence } from './synthetic.js';

/**
 * Test-mode live smoke test (DC-P3-SPEC-v3 §2.2, P3-12): ONE Responses API request with
 * gpt-6-luna on synthetic evidence, only with double opt-in
 * (DEVCONTROL_GPT_LIVE_TEST=YES and --confirm-live). Never retried. Counts against the
 * permanent 2-request test budget in the per-user ledger.
 */

export type LiveTestOptions = {
  config: AppConfig;
  supervisor: SupervisorConfig;
  dryRun: boolean;
  confirmLive: boolean;
  out: (line: string) => void;
  /** Tests: fake SDK transport. */
  fetch?: typeof fetch;
  /** Tests: replace the synthetic evidence (e.g. to exceed the input cap). */
  evidence?: EvidenceSnapshot;
};

export type LiveTestResult =
  | { status: 'DRY_RUN' }
  | { status: 'BLOCKED'; reason: string; detail: string }
  | { status: 'FAILED'; code: string; detail: string; reportPath: string }
  | { status: 'COMPLETED'; verdict?: string; reportPath: string; leakFree: boolean };

export async function runLiveTest(o: LiveTestOptions): Promise<LiveTestResult> {
  const model = MODE_MODEL.test;
  const ceil = CEILINGS.test;
  const snap = o.evidence ?? syntheticEvidence();
  const markerPath = path.join(o.config.dataDir, 'gpt-ledger.json');

  // ---- Manifest (printed before anything else) ----
  let remaining = `${ceil.lifetimeRequests} (ledger not created yet)`;
  try {
    const l = BudgetLedger.open(o.supervisor.ledgerPath, { create: false, markerPath });
    if (l) {
      const m = l.meters(o.supervisor.operationalLimits);
      remaining = `${Math.max(0, m.test.requestLimit - m.test.requests)} of ${m.test.requestLimit}`;
      l.close();
    }
  } catch (err) {
    remaining = `unknown (${(err as Error).message})`;
  }
  const worst = reservationUsd(model, snap.inputTokens, ceil.maxOutputTokens);
  o.out(`Model:              ${model} (test mode; Standard tier; store:false; retries 0)`);
  o.out(`Payload:            synthetic evidence ${snap.evidenceHash.slice(0, 16)}… (${snap.manifest.included.files.map((f) => f.path).join(', ')})`);
  o.out(`Input tokens (max): ${snap.inputTokens} / ${ceil.maxInputTokens}`);
  o.out(`max_output_tokens:  ${ceil.maxOutputTokens}`);
  o.out(`Max reservation:    $${worst.toFixed(4)} (per-request cap $${ceil.perRequestUsd}, test total $${ceil.lifetimeUsd})`);
  o.out(`Remaining tests:    ${remaining}`);
  if (o.dryRun) {
    o.out('Dry run: no API call was made.');
    return { status: 'DRY_RUN' };
  }

  const block = (reason: string, detail: string): LiveTestResult => {
    o.out(`BLOCKED (${reason}): ${detail}. No request was sent.`);
    return { status: 'BLOCKED', reason, detail };
  };
  // ---- Gates, all before any network I/O ----
  if (!o.supervisor.liveTestOptIn || !o.confirmLive) {
    return block('OPT_IN_MISSING', 'requires DEVCONTROL_GPT_LIVE_TEST=YES and --confirm-live together');
  }
  if (o.supervisor.disabledByEnv) return block('GPT_DISABLED', 'DEVCONTROL_GPT_DISABLED is true');
  if (readKillSwitch(o.config.dataDir).disabled) return block('GPT_DISABLED', 'kill switch engaged');
  if (o.supervisor.configErrors.length) return block('MODEL_NOT_ALLOWED', o.supervisor.configErrors.join('; '));
  if (!o.supervisor.key.present) return block('KEY_MISSING', 'OPENAI_API_KEY is not set');

  let ledger: BudgetLedger;
  let reservationId: string;
  try {
    ledger = BudgetLedger.open(o.supervisor.ledgerPath, { create: true, markerPath }) as BudgetLedger;
    reservationId = ledger.reserve(
      { mode: 'test', model, requestKind: 'LIVE_TEST', inputTokens: snap.inputTokens, maxOutputTokens: ceil.maxOutputTokens },
      o.supervisor.operationalLimits,
    ).id;
  } catch (err) {
    if (err instanceof BlockedError) return block(err.reason, err.detail);
    throw err;
  }

  const call = {
    kind: 'REVIEW' as const,
    mode: 'test' as const,
    model,
    system: snap.request.system,
    user: snap.request.user,
    schemaName: OUTPUT_SCHEMAS.REVIEW.name,
    schema: snap.request.schema,
    maxOutputTokens: ceil.maxOutputTokens,
    reservationId,
  };
  const requestShape = buildResponsesRequest(call);
  const adapter = new OpenAISupervisorAdapter({ key: o.supervisor.key, ledger, fetch: o.fetch });
  const reportDir = path.join(o.config.dataDir, 'supervisor-live-test');
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const requestOptions = {
    model: requestShape.model,
    store: requestShape.store,
    service_tier: requestShape.service_tier,
    max_output_tokens: requestShape.max_output_tokens,
    reasoning: requestShape.reasoning,
    background: requestShape.background,
    tools: 'none',
    maxRetries: 0,
  };

  try {
    const raw = await adapter.review(call);
    const settled = raw.usage
      ? ledger.settle(reservationId, { ...raw.usage, requestId: raw.providerRequestId })
      : ledger.consume(reservationId, raw.providerRequestId);
    const interpreted = interpretResponse('REVIEW', raw, snap, model);
    const report = {
      at: new Date().toISOString(),
      model,
      reportedModel: raw.model,
      requestOptions,
      evidenceHash: snap.evidenceHash,
      providerRequestId: raw.providerRequestId,
      responseStatus: raw.status,
      usage: raw.usage,
      reservedUsd: settled.reservedUsd,
      estimatedUsedUsd: settled.estimatedUsedUsd,
      ledgerStatus: settled.status,
      verdict: interpreted.verdict,
      validation: interpreted.validation,
      output: interpreted.output,
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    const leakFree = keyLeakCheck(o.supervisor.key.reveal() as string, [reportPath, o.supervisor.ledgerPath]);
    ledger.close();
    o.out(`Response:           ${raw.status}, verdict ${interpreted.verdict ?? '-'}, request ${raw.providerRequestId ?? '-'}`);
    o.out(`Usage:              ${raw.usage ? `${raw.usage.inputTokens} in / ${raw.usage.outputTokens} out` : 'unknown (full reservation kept)'}`);
    o.out(`Cost:               reserved $${settled.reservedUsd.toFixed(4)}, estimated used $${(settled.estimatedUsedUsd ?? settled.reservedUsd).toFixed(6)}`);
    o.out(`Key leak check:     ${leakFree ? 'clean' : 'KEY FOUND IN OUTPUT FILES — revoke the key!'}`);
    o.out(`Report:             ${reportPath}`);
    return { status: 'COMPLETED', verdict: interpreted.verdict, reportPath, leakFree };
  } catch (err) {
    const sent = err instanceof ProviderError ? err.sent : true;
    if (sent) ledger.consume(reservationId, err instanceof ProviderError ? err.providerRequestId : undefined);
    else ledger.release(reservationId);
    const code = err instanceof ProviderError ? err.code : err instanceof BlockedError ? err.reason : 'ERROR';
    fs.writeFileSync(reportPath, JSON.stringify({ at: new Date().toISOString(), model, requestOptions, failed: code, message: (err as Error).message, sent }, null, 2));
    ledger.close();
    o.out(`FAILED (${code}): ${(err as Error).message}. Not retried. ${sent ? 'The reservation is kept as spent.' : 'Nothing was sent.'}`);
    return { status: 'FAILED', code, detail: (err as Error).message, reportPath };
  }
} // prettier-ignore

/** True when the key does not appear in any of the files. */
export function keyLeakCheck(key: string, files: string[]): boolean {
  for (const f of files) {
    for (const p of [f, `${f}-wal`]) {
      try {
        if (fs.readFileSync(p).toString('latin1').includes(key)) return false;
      } catch {
        /* missing file: nothing to leak */
      }
    }
  }
  return true;
}
