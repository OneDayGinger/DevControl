import type { NextRequest } from 'next/server';
import { ErrorBodySchema } from '@core/api/contracts';
import { filterBody, matchRoute, type Matched } from '@/lib/routes';
import { sanitizeEvent, type UiEvent } from '@/lib/sanitize';
import { serializeFrame, SseParser } from '@/lib/sse-parser';
import { dashboardConfig } from '@/lib/server/config';
import { daemonFetch, DaemonUnavailable } from '@/lib/server/daemon';
import { authorize, errorJson, json, NO_STORE } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ path: string[] }> };

const offline = () => errorJson(503, 'DAEMON_UNAVAILABLE', 'DevControl 데몬에 연결할 수 없습니다');

async function handle(req: NextRequest, ctx: Ctx): Promise<Response> {
  const mutating = req.method !== 'GET';
  const auth = authorize(req, { mutating });
  if ('error' in auth) return auth.error;

  const { path } = await ctx.params;
  const matched = matchRoute(req.method, path, req.nextUrl.searchParams);
  if (!matched) return errorJson(404, 'NOT_FOUND', 'Unknown dashboard API route');

  try {
    if (matched.route.stream) return await proxyStream(req, matched);
    const body = mutating ? filterBody(matched.route, await req.json().catch(() => ({}))) : undefined;
    const upstream = await daemonFetch(matched.daemonPath, {
      method: req.method,
      body,
      signal: req.signal,
      timeoutMs: dashboardConfig().daemonTimeoutMs,
    });
    const data = (await upstream.json().catch(() => undefined)) as unknown;
    if (!upstream.ok) {
      const err = ErrorBodySchema.safeParse(data);
      return err.success
        ? json(upstream.status, err.data)
        : errorJson(502, 'BAD_DAEMON_RESPONSE', `Daemon returned HTTP ${upstream.status}`);
    }
    const parsed = matched.route.schema ? matched.route.schema.safeParse(data) : { success: true, data };
    if (!parsed.success)
      return errorJson(502, 'CONTRACT_VIOLATION', 'Daemon response does not match the API contract');
    return json(upstream.status, sanitizeResponse(parsed.data));
  } catch (err) {
    if (err instanceof DaemonUnavailable) return offline();
    if (req.signal.aborted) return new Response(null, { status: 499 });
    if ((err as Error).name === 'TimeoutError')
      return errorJson(504, 'DAEMON_TIMEOUT', '데몬 응답 시간 초과');
    return errorJson(500, 'BFF_ERROR', 'Dashboard server error');
  }
}

function sanitizeResponse(data: unknown): unknown {
  const d = data as { events?: UiEvent[] };
  if (d && Array.isArray(d.events)) return { ...d, events: d.events.map(sanitizeEvent) };
  return data;
}

/** Same-origin SSE relay: injects the bearer server-side and strips private fields per frame. */
async function proxyStream(req: NextRequest, matched: Matched): Promise<Response> {
  const lastEventId = req.headers.get('last-event-id');
  const upstream = await daemonFetch(matched.daemonPath, {
    signal: req.signal,
    headers: lastEventId && /^\d+$/.test(lastEventId) ? { 'last-event-id': lastEventId } : {},
  });
  if (!upstream.ok || !upstream.body) {
    const data = (await upstream.json().catch(() => undefined)) as unknown;
    const err = ErrorBodySchema.safeParse(data);
    return err.success
      ? json(upstream.status, err.data)
      : errorJson(502, 'BAD_DAEMON_RESPONSE', 'stream failed');
  }
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const parser = new SseParser();
  const stream = new ReadableStream<Uint8Array>(
    {
      // Pull-based: we only read from the daemon when the browser is ready for more.
      async pull(controller) {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch {
            controller.close();
            return;
          }
          if (chunk.done) {
            controller.close();
            return;
          }
          const frames = parser.push(decoder.decode(chunk.value, { stream: true }));
          if (frames.length === 0) continue;
          let out = '';
          for (const f of frames) {
            if (f.event === 'run-event' && f.data) {
              try {
                f.data = JSON.stringify(sanitizeEvent(JSON.parse(f.data) as UiEvent));
              } catch {
                continue; // drop malformed frames rather than forwarding them
              }
            }
            out += serializeFrame(f);
          }
          controller.enqueue(encoder.encode(out));
          return;
        }
      },
      cancel() {
        void reader.cancel().catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      ...NO_STORE,
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}

export const GET = handle;
export const POST = handle;
