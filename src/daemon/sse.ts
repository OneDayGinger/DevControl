import type http from 'node:http';
import type { RunEvent } from '../domain/event.js';
import { isTerminalRunStatus } from '../domain/run.js';
import type { Store } from '../storage/store.js';

export type SseOptions = {
  /** Events per DB read; the stream never loads a run's whole history at once. */
  batchSize: number;
  heartbeatMs: number;
  /** Fallback poll interval (events written by other processes do not trigger the notifier). */
  pollMs: number;
  /** A client that does not drain its socket for this long is disconnected. */
  slowClientTimeoutMs: number;
  /** Client reconnection delay hint sent as `retry:`. */
  retryMs: number;
};

export const DEFAULT_SSE_OPTIONS: SseOptions = {
  batchSize: 200,
  heartbeatMs: 15_000,
  pollMs: 1000,
  slowClientTimeoutMs: 30_000,
  retryMs: 2000,
};

export function formatEventFrame(e: RunEvent): string {
  // JSON.stringify never emits raw newlines, so `data:` stays one line.
  const data = JSON.stringify({
    runId: e.runId,
    sequence: e.sequence,
    type: e.type,
    timestamp: e.timestamp,
    payload: e.payload,
  });
  return `id: ${e.sequence}\nevent: run-event\ndata: ${data}\n\n`;
}

/** Cursor from `Last-Event-ID` (EventSource reconnect) or `?after=`; the larger wins. */
export function resumeCursor(lastEventId: string | string[] | undefined, after: string | null): number {
  const parse = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : 0);
  return Math.max(parse(Array.isArray(lastEventId) ? lastEventId[0] : lastEventId), parse(after));
}
/** A sequenced, append-only source (run events, plan events) the stream can page through. */
export type SequencedSource<E> = {
  list(after: number, limit: number): E[];
  sequenceOf(e: E): number;
  frame(e: E): string;
  /** Registers a wake-up callback for new items; returns the unsubscribe function. */
  subscribe(wake: () => void): () => void;
  /** When the source is finished, the stream-end payload; undefined while it can still grow. */
  finished(cursor: number): Record<string, unknown> | undefined;
  /** False when the source vanished (stream ends without stream-end). */
  exists(): boolean;
};

/**
 * Generic Server-Sent Events loop: stored items after `cursor` first (bounded batches), then
 * new ones as they are appended; heartbeat, backpressure with a slow-client timeout, and a final
 * `stream-end` once the source is finished and fully sent. Resolves when the stream is closed.
 */
export async function streamSequenced<E>(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  source: SequencedSource<E>,
  cursor: number,
  opts: SseOptions,
): Promise<{ sent: number; reason: string }> {
  let closed = false;
  let sent = 0;
  let wake: (() => void) | undefined;
  const wakeUp = () => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  const unsubscribe = source.subscribe(wakeUp);
  const onClose = () => {
    closed = true;
    wakeUp();
  };
  req.on('close', onClose);
  res.on('close', onClose);

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  let lastWrite = Date.now();

  const write = async (chunk: string): Promise<boolean> => {
    if (closed) return false;
    lastWrite = Date.now();
    if (res.write(chunk)) return true;
    // Backpressure: wait for the client to drain, but not forever.
    const drained = await new Promise<boolean>((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        res.off('drain', onDrain);
        res.off('close', onGone);
        resolve(ok);
      };
      const onDrain = () => finish(true);
      const onGone = () => finish(false);
      const timer = setTimeout(onGone, opts.slowClientTimeoutMs);
      timer.unref();
      res.on('drain', onDrain);
      res.on('close', onGone);
    });
    if (!drained && !closed) {
      closed = true;
      res.destroy();
    }
    return drained;
  };

  let reason = 'client-closed';
  try {
    await write(`retry: ${opts.retryMs}\n\n`);
    while (!closed) {
      const items = source.list(cursor, opts.batchSize);
      for (const e of items) {
        if (!(await write(source.frame(e)))) break;
        cursor = source.sequenceOf(e);
        sent++;
      }
      if (closed) break;
      if (items.length === opts.batchSize) continue; // more history to catch up on
      if (!source.exists()) {
        reason = 'source-missing';
        break;
      }
      const end = source.finished(cursor);
      if (end) {
        // Terminal state and its last item are committed together: one more read suffices.
        if (source.list(cursor, 1).length > 0) continue;
        await write(`event: stream-end\ndata: ${JSON.stringify({ ...end, lastSequence: cursor })}\n\n`);
        reason = 'finished';
        break;
      }
      const waitMs = Math.max(0, Math.min(opts.pollMs, opts.heartbeatMs - (Date.now() - lastWrite)));
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(wakeUp, waitMs).unref();
      });
      if (!closed && Date.now() - lastWrite >= opts.heartbeatMs) await write(': heartbeat\n\n');
    }
  } finally {
    unsubscribe();
    req.off('close', onClose);
    res.off('close', onClose);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
  return { sent, reason };
}

/** Run events (Phase 2 contract: `run-event` frames, stream-end when the run is terminal). */
export function streamRunEvents(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: Store,
  runId: string,
  cursor: number,
  opts: SseOptions,
) {
  return streamSequenced(
    req,
    res,
    {
      list: (after, limit) => store.events.list(runId, { afterSequence: after, limit }),
      sequenceOf: (e) => e.sequence,
      frame: formatEventFrame,
      subscribe: (wake) => store.events.onAppend((id) => id === runId && wake()),
      exists: () => store.runs.get(runId) !== undefined,
      finished: () => {
        const run = store.runs.get(runId);
        return run && isTerminalRunStatus(run.status) ? { runId, status: run.status } : undefined;
      },
    },
    cursor,
    opts,
  );
}

const TERMINAL_PLAN = new Set(['COMPLETED', 'CANCELLED', 'FAILED']);

/** Automation plan events (`plan-event` frames, stream-end when the plan is terminal). */
export function streamPlanEvents(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: Store,
  planId: string,
  cursor: number,
  opts: SseOptions,
) {
  return streamSequenced(
    req,
    res,
    {
      list: (after, limit) => store.automation.events(planId, after, limit),
      sequenceOf: (e) => e.sequence,
      frame: (e) => `id: ${e.sequence}\nevent: plan-event\ndata: ${JSON.stringify(e)}\n\n`,
      subscribe: (wake) => store.automation.onEvent((id) => id === planId && wake()),
      exists: () => store.automation.getPlan(planId) !== undefined,
      finished: () => {
        const p = store.automation.getPlan(planId);
        return p && TERMINAL_PLAN.has(p.status) ? { planId, status: p.status } : undefined;
      },
    },
    cursor,
    opts,
  );
}
