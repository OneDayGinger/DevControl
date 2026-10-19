import http from 'node:http';

export type SseFrame = { id?: string; event?: string; data?: string; retry?: string; comment?: string };

/** Incremental text/event-stream parser (spec-conformant enough for tests and the dashboard). */
export class SseParser {
  private buf = '';
  push(text: string): SseFrame[] {
    this.buf += text.replace(/\r\n?/g, '\n');
    const out: SseFrame[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf('\n\n')) !== -1) {
      const block = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      const frame: SseFrame = {};
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) {
          frame.comment = line.slice(1).trim();
          continue;
        }
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') frame.data = frame.data === undefined ? value : `${frame.data}\n${value}`;
        else if (field === 'id' || field === 'event' || field === 'retry') frame[field] = value;
      }
      out.push(frame);
    }
    return out;
  }
}

export type StreamHandle = {
  frames: SseFrame[];
  status: Promise<number>;
  closed: Promise<void>;
  response: Promise<http.IncomingMessage>;
  abort(): void;
  waitFor(pred: (frames: SseFrame[]) => boolean, timeoutMs?: number): Promise<void>;
};

export function openStream(
  port: number,
  token: string,
  runId: string,
  opts: {
    after?: number;
    lastEventId?: number;
    pause?: boolean;
    /** Stream path (default: the run's). */ path?: string;
  } = {},
): StreamHandle {
  const frames: SseFrame[] = [];
  const parser = new SseParser();
  let resolveStatus!: (n: number) => void;
  let resolveClosed!: () => void;
  let resolveRes!: (r: http.IncomingMessage) => void;
  const status = new Promise<number>((r) => (resolveStatus = r));
  const closed = new Promise<void>((r) => (resolveClosed = r));
  const response = new Promise<http.IncomingMessage>((r) => (resolveRes = r));
  const qs = opts.after !== undefined ? `?after=${opts.after}` : '';
  const req = http.get(
    {
      host: '127.0.0.1',
      port,
      path: `${opts.path ?? `/api/runs/${runId}/events/stream`}${qs}`,
      headers: {
        authorization: `Bearer ${token}`,
        ...(opts.lastEventId !== undefined ? { 'last-event-id': String(opts.lastEventId) } : {}),
      },
    },
    (res) => {
      resolveStatus(res.statusCode ?? 0);
      resolveRes(res);
      res.setEncoding('utf8');
      if (opts.pause) res.pause();
      res.on('data', (t: string) => frames.push(...parser.push(t)));
      res.on('close', () => resolveClosed());
      res.on('error', () => resolveClosed());
    },
  );
  req.on('error', () => {
    resolveStatus(0);
    resolveClosed();
  });
  return {
    frames,
    status,
    closed,
    response,
    abort: () => req.destroy(),
    async waitFor(pred, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      while (!pred(frames)) {
        if (Date.now() > deadline) throw new Error(`stream waitFor timed out (${frames.length} frames)`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

export const eventFrames = (frames: SseFrame[]) => frames.filter((f) => f.event === 'run-event');
export const sequences = (frames: SseFrame[]) =>
  eventFrames(frames).map((f) => (JSON.parse(f.data as string) as { sequence: number }).sequence);
