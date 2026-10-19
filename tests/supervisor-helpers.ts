/**
 * Fake OpenAI transport: plugged into the REAL OpenAI SDK via its `fetch` option, so request
 * construction, retry behaviour and error mapping are exercised without any network.
 */
export type TransportMode =
  | 'ok'
  | 'refusal'
  | 'incomplete'
  | 'bad-json'
  | 'schema-error'
  | 'http-401'
  | 'http-429'
  | 'http-503'
  | 'hang';

export type RecordedCall = { url: string; body: Record<string, unknown>; headers: Record<string, string> };

type Options = {
  mode?: TransportMode | ((n: number) => TransportMode);
  /** Builds the model's JSON output from the request body. */
  output?: (body: Record<string, unknown>) => unknown;
  /** Delay before answering (ms). */
  delayMs?: number;
};

function defaultOutput(body: Record<string, unknown>): unknown {
  const fmt = (body.text as { format: { name: string } }).format.name;
  if (fmt === 'devcontrol_answer')
    return { answer: 'Fake SDK answer', evidenceRefs: ['spec'], limitations: [] };
  if (fmt === 'devcontrol_plan_draft') {
    return { summary: 'draft', changes: [], risks: [], evidenceRefs: ['spec'] };
  }
  return {
    verdict: 'NEEDS_HUMAN',
    summary: 'fake sdk review',
    criteria: [],
    findings: [],
    limitations: ['fake transport'],
  };
}

export function fakeOpenAI(opts: Options = {}) {
  const calls: RecordedCall[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url, body, headers });
    const mode = typeof opts.mode === 'function' ? opts.mode(calls.length) : (opts.mode ?? 'ok');
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));

    if (mode === 'hang') {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      });
    }
    const httpStatus = /^http-(\d+)$/.exec(mode)?.[1];
    if (httpStatus) {
      return new Response(
        JSON.stringify({ error: { message: `fake ${httpStatus}`, type: 'fake', code: null } }),
        {
          status: Number(httpStatus),
          headers: { 'content-type': 'application/json', 'x-request-id': `req_err_${calls.length}` },
        },
      );
    }
    const text =
      mode === 'bad-json'
        ? '{"verdict": "PASS_RECOMMENDATION", '
        : mode === 'schema-error'
          ? JSON.stringify({ verdict: 'MAYBE', summary: 3 })
          : JSON.stringify((opts.output ?? defaultOutput)(body));
    const content =
      mode === 'refusal'
        ? [{ type: 'refusal', refusal: 'I cannot help with that.' }]
        : [{ type: 'output_text', text, annotations: [] }];
    return new Response(
      JSON.stringify({
        id: `resp_${calls.length}`,
        object: 'response',
        created_at: 1,
        status: mode === 'incomplete' ? 'incomplete' : 'completed',
        incomplete_details: mode === 'incomplete' ? { reason: 'max_output_tokens' } : null,
        model: `${String(body.model)}-2026-10-01`,
        output: [{ type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content }],
        usage: {
          input_tokens: 1000,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 300,
          output_tokens_details: { reasoning_tokens: 100 },
          total_tokens: 1300,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': `req_${calls.length}` } },
    );
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fake-transport model output: a schema-valid review citing the first real hunk. */
export function solReview(verdict: 'PASS_RECOMMENDATION' | 'CHANGES_RECOMMENDED' | 'NEEDS_HUMAN') {
  return (body: Record<string, unknown>) => {
    const user = String((body.input as { content: string }[])[1]?.content);
    const ev = JSON.parse(/<evidence>\n([\s\S]*)\n<\/evidence>/.exec(user)?.[1] ?? '{}');
    const hunk = ev.files?.[0]?.hunks?.[0]?.ref ?? 'spec';
    const criteria = (ev.task?.acceptanceCriteria ?? []).map((c: { index: number }) => ({ index: c.index, assessment: verdict === 'PASS_RECOMMENDATION' ? 'MET' : 'NOT_MET', evidenceRefs: [hunk], note: 'n' }));
    const findings = verdict === 'CHANGES_RECOMMENDED' ? [{ severity: 'MEDIUM', kind: 'BUG', title: 'Missing edge case', detail: 'Handle the empty input.', evidenceRefs: [hunk] }] : [];
    return { verdict, summary: 'sdk review', criteria, findings, limitations: [] };
  };
} // prettier-ignore
