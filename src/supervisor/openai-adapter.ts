/**
 * THE ONLY place in DevControl that imports the OpenAI SDK or calls responses.create().
 * A static test enforces this. The SDK is loaded lazily, so provider=fake never even loads it.
 *
 * Every call must present an open BudgetGuard reservation for the exact model; the request is
 * built with fixed, cost-safe options (Standard tier, store:false, no tools, no retries).
 */
import type { BudgetLedger } from './budget-guard.js';
import type { ApiKeyHolder } from './config.js';
import { assertModelForMode, BlockedError, REASONING_EFFORT, REQUEST_TIMEOUT_MS } from './policy.js';
import type { RawSupervisorResponse, SupervisorAdapter, SupervisorCall } from './supervisor-adapter.js';
import { ProviderError } from './supervisor-adapter.js';

export type OpenAIAdapterOptions = {
  key: ApiKeyHolder;
  ledger: BudgetLedger;
  /** Injected transport (tests: fake SDK transport; production: global fetch). */
  fetch?: typeof fetch;
  timeoutMs?: number;
};

/** The exact request body (exported so tests can assert it without a network). */
export function buildResponsesRequest(c: SupervisorCall) {
  return {
    model: c.model,
    input: [
      { role: 'system' as const, content: c.system },
      { role: 'user' as const, content: c.user },
    ],
    text: { format: { type: 'json_schema' as const, name: c.schemaName, schema: c.schema, strict: true } },
    max_output_tokens: c.maxOutputTokens,
    reasoning: { effort: REASONING_EFFORT },
    store: false,
    service_tier: 'default' as const,
    background: false,
  };
}

export class OpenAISupervisorAdapter implements SupervisorAdapter {
  readonly provider = 'openai' as const;
  constructor(private readonly opts: OpenAIAdapterOptions) {}

  review(c: Omit<SupervisorCall, 'kind'>) {
    return this.call({ ...c, kind: 'REVIEW' });
  }
  answer(c: Omit<SupervisorCall, 'kind'>) {
    return this.call({ ...c, kind: 'ASK' });
  }
  propose(c: Omit<SupervisorCall, 'kind'>) {
    return this.call({ ...c, kind: 'PROPOSE' });
  }

  private async call(c: SupervisorCall): Promise<RawSupervisorResponse> {
    if (c.mode === 'fake') throw new BlockedError('MODEL_NOT_ALLOWED', 'fake mode cannot use the OpenAI adapter');
    assertModelForMode(c.mode, c.model);
    if (!c.reservationId) throw new BlockedError('LEDGER_UNAVAILABLE', 'no budget reservation');
    this.opts.ledger.assertReserved(c.reservationId, c.model);
    const apiKey = this.opts.key.reveal();
    if (!apiKey) throw new BlockedError('KEY_MISSING', 'OPENAI_API_KEY is not set');

    let sent = false;
    const transport = this.opts.fetch ?? globalThis.fetch;
    const trackedFetch: typeof fetch = (input, init) => {
      sent = true;
      return transport(input, init);
    };
    const timeout = this.opts.timeoutMs ?? REQUEST_TIMEOUT_MS;

    const { default: OpenAI } = await import('openai');
    const client = new OpenAI({ apiKey, maxRetries: 0, timeout, fetch: trackedFetch });
    try {
      const res = await client.responses.create(buildResponsesRequest(c), { signal: c.signal, maxRetries: 0, timeout });
      const parts: unknown[] = [];
      for (const o of res.output) if ('content' in o && Array.isArray(o.content)) parts.push(...(o.content as unknown[]));
      const refusal = parts.find((p) => (p as { type?: string }).type === 'refusal') as { refusal?: string } | undefined;
      const usage = res.usage ? { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens } : undefined;
      const common = {
        usage,
        providerRequestId: (res as { _request_id?: string | null })._request_id ?? res.id,
        model: res.model,
      };
      if (refusal) return { ...common, status: 'refused', refusal: refusal.refusal };
      if (res.status !== 'completed') {
        return { ...common, status: 'incomplete', incompleteReason: res.incomplete_details?.reason ?? res.status ?? 'unknown', outputText: res.output_text };
      }
      return { ...common, status: 'completed', outputText: res.output_text };
    } catch (err) {
      const e = err as { name?: string; status?: number; requestID?: string | null; message?: string };
      if (e.name === 'AbortError' || c.signal?.aborted) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError', sent });
      }
      const timedOut = /timed? ?out/i.test(e.message ?? '') || e.name === 'APIConnectionTimeoutError';
      throw new ProviderError(
        (e.message ?? 'OpenAI request failed').slice(0, 300),
        e.status ? `HTTP_${e.status}` : timedOut ? 'TIMEOUT' : 'NETWORK',
        sent,
        e.status,
        e.requestID ?? undefined,
      );
    }
  } // prettier-ignore
}
