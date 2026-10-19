import { describe, expect, it } from 'vitest';
import {
  commandEvidence,
  currentActivity,
  describeEvent,
  initialTimeline,
  timelineReducer,
  type UiEvent,
} from '../lib/events';
import { checkHost, checkSameOrigin } from '../lib/guard';
import { formatDuration, formatTime, RUN_LABEL, TASK_LABEL } from '../lib/labels';
import { BFF_ROUTES, filterBody, matchRoute } from '../lib/routes';
import { sanitizeEvent } from '../lib/sanitize';
import { newSession, signSession, verifySession } from '../lib/session';
import { serializeFrame, SseParser } from '../lib/sse-parser';

const SECRET = 'x'.repeat(43);
const ev = (
  sequence: number,
  type = 'ASSISTANT_MESSAGE',
  payload: unknown = { kind: 'text', text: `m${sequence}` },
): UiEvent => ({
  runId: 'r',
  sequence,
  type,
  timestamp: `2026-10-17T00:00:${String(sequence % 60).padStart(2, '0')}.000Z`,
  payload,
});

describe('session cookie', () => {
  it('round-trips and rejects tampering, other secrets and expiry', () => {
    const s = newSession(60, 1_000_000);
    const cookie = signSession(s, SECRET);
    expect(verifySession(cookie, SECRET, 1_000_000)).toEqual(s);
    expect(verifySession(cookie, 'y'.repeat(43), 1_000_000)).toBeUndefined(); // rotated key
    expect(verifySession(cookie, SECRET, 1_000_000 + 61_000)).toBeUndefined(); // expired
    const [body, mac] = cookie.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...s, exp: s.exp + 9999 })).toString('base64url');
    expect(verifySession(`${forged}.${mac}`, SECRET, 1_000_000)).toBeUndefined();
    expect(verifySession(`${body}.`, SECRET, 1_000_000)).toBeUndefined();
    expect(verifySession(undefined, SECRET)).toBeUndefined();
    expect(verifySession(cookie, undefined)).toBeUndefined(); // no key configured
  });
});

describe('request guard', () => {
  it('accepts loopback hosts only', () => {
    expect(checkHost('127.0.0.1:3000').ok).toBe(true);
    expect(checkHost('localhost:3000').ok).toBe(true);
    expect(checkHost('evil.example').ok).toBe(false);
    expect(checkHost('127.0.0.1.evil.example').ok).toBe(false);
    expect(checkHost(null).ok).toBe(false);
  });

  it('requires a same-origin Origin for mutations', () => {
    const base = { host: '127.0.0.1:3000', secFetchSite: 'same-origin', csrfHeader: 't' };
    expect(checkSameOrigin({ ...base, origin: 'http://127.0.0.1:3000' }).ok).toBe(true);
    expect(checkSameOrigin({ ...base, origin: null })).toMatchObject({ ok: false, status: 403 });
    expect(checkSameOrigin({ ...base, origin: 'http://localhost:3000' })).toMatchObject({ ok: false });
    expect(checkSameOrigin({ ...base, origin: 'http://evil.example' })).toMatchObject({ ok: false });
    expect(checkSameOrigin({ ...base, origin: 'null' })).toMatchObject({ ok: false });
    expect(
      checkSameOrigin({ ...base, origin: 'http://127.0.0.1:3000', secFetchSite: 'cross-site' }),
    ).toMatchObject({
      ok: false,
    });
  });
});

describe('BFF route allow-list', () => {
  it('maps known routes and forwards only allow-listed query parameters', () => {
    const m = matchRoute('GET', ['runs', 'abc', 'file-diff'], new URLSearchParams('path=a/b c.txt&evil=1'));
    expect(m?.daemonPath).toBe('/runs/abc/diff?path=a%2Fb+c.txt');
    expect(matchRoute('GET', ['runs', 'abc', 'stream'], new URLSearchParams('after=5'))?.daemonPath).toBe(
      '/runs/abc/events/stream?after=5',
    );
  });

  it('refuses unknown routes, path tricks and daemon-only endpoints', () => {
    const q = new URLSearchParams();
    expect(matchRoute('POST', ['shutdown'], q)).toBeUndefined();
    expect(matchRoute('GET', ['runs', '..', 'shutdown'], q)).toBeUndefined();
    expect(matchRoute('GET', ['runs', '%2e%2e'], q)).toBeUndefined();
    expect(matchRoute('DELETE', ['runs'], q)).toBeUndefined();
    expect(matchRoute('POST', ['runs', 'x', 'events'], q)).toBeUndefined();
  });

  it('strips unknown body fields and stamps the dashboard actor', () => {
    const approve = BFF_ROUTES.find((r) => r.pattern === 'tasks/:id/approve');
    expect(filterBody(approve!, { confirm: true, actor: 'cli', project: 'p', extra: 1 })).toEqual({
      confirm: true,
      project: 'p',
      actor: 'dashboard',
    });
    const start = BFF_ROUTES.find((r) => r.pattern === 'runs' && r.method === 'POST');
    expect(filterBody(start!, ['x'])).toEqual({});
  });
});

describe('sanitizeEvent', () => {
  it('never forwards thinking text or signatures', () => {
    const thinking = sanitizeEvent(
      ev(1, 'ASSISTANT_MESSAGE', {
        kind: 'thinking',
        text: 'private chain of thought',
        raw: { message: { content: [{ type: 'thinking', thinking: 'private', signature: 'sig' }] } },
      }),
    );
    expect(JSON.stringify(thinking)).not.toMatch(/private|sig/);
    expect(thinking.payload).toMatchObject({ kind: 'thinking', hidden: true, length: 24 });
    const text = sanitizeEvent(
      ev(2, 'ASSISTANT_MESSAGE', {
        kind: 'text',
        text: 'visible',
        raw: {
          message: {
            content: [
              { type: 'thinking', thinking: 'secret thought' },
              { type: 'text', text: 'visible' },
            ],
          },
        },
      }),
    );
    expect(JSON.stringify(text)).not.toContain('secret thought');
    expect(JSON.stringify(text)).toContain('visible');
  });
});

describe('timeline reducer', () => {
  it('drops duplicates, keeps order and counts gaps', () => {
    let s = timelineReducer(initialTimeline(), { type: 'events', events: [ev(1), ev(2), ev(3)] });
    s = timelineReducer(s, { type: 'events', events: [ev(2), ev(3), ev(4)] });
    expect(s.events.map((e) => e.sequence)).toEqual([1, 2, 3, 4]);
    expect(s.duplicates).toBe(2);
    s = timelineReducer(s, { type: 'events', events: [ev(7)] });
    expect(s.gaps).toBe(1);
    expect(s.lastSequence).toBe(7);
  });

  it('stays bounded for 10,000+ events', () => {
    let s = initialTimeline();
    for (let i = 0; i < 100; i++) {
      s = timelineReducer(s, {
        type: 'events',
        events: Array.from({ length: 105 }, (_, k) => ev(i * 105 + k + 1)),
      });
    }
    expect(s.received).toBe(10_500);
    expect(s.events.length).toBe(1000);
    expect(s.evicted).toBe(9_500);
    expect(s.events[0]?.sequence).toBe(9_501);
  });

  it('pairs tools without assuming success', () => {
    let s = timelineReducer(initialTimeline(), {
      type: 'events',
      events: [ev(1, 'TOOL_STARTED', { toolUseId: 't1', name: 'Bash', input: { command: 'npm test' } })],
    });
    expect(currentActivity(s.tools)).toMatchObject({
      kind: 'running-tool',
      tool: { name: 'Bash', summary: 'npm test' },
    });
    s = timelineReducer(s, {
      type: 'events',
      events: [ev(2, 'TOOL_FINISHED', { toolUseId: 't1', isError: true })],
    });
    expect(currentActivity(s.tools)).toMatchObject({
      kind: 'last-tool',
      tool: { finished: { isError: true } },
    });
    expect(currentActivity([])).toEqual({ kind: 'unknown' });
  });
});

describe('evidence and labels', () => {
  it('reports command outcomes only from tool results, never PASSED', () => {
    const events = [
      ev(1, 'TOOL_STARTED', { toolUseId: 'a', name: 'Bash', input: { command: 'npm test' } }),
      ev(2, 'TOOL_FINISHED', { toolUseId: 'a', isError: false }),
      ev(3, 'TOOL_STARTED', { toolUseId: 'b', name: 'Bash', input: { command: 'npm run lint' } }),
      ev(4, 'TOOL_FINISHED', { toolUseId: 'b', isError: true }),
      ev(5, 'TOOL_STARTED', { toolUseId: 'c', name: 'Bash', input: { command: 'gradlew build' } }),
      ev(6, 'TOOL_STARTED', { toolUseId: 'd', name: 'Read', input: { file_path: 'x' } }),
    ];
    expect(commandEvidence(events).map((c) => [c.command, c.outcome])).toEqual([
      ['npm test', 'OK'],
      ['npm run lint', 'ERROR'],
      ['gradlew build', 'UNKNOWN'],
    ]);
  });

  it('labels success, review and completion differently and handles unknown events', () => {
    expect(RUN_LABEL.SUCCEEDED.text).toBe('Claude 실행 성공');
    expect(TASK_LABEL.AWAITING_REVIEW.text).not.toBe(TASK_LABEL.COMPLETED.text);
    expect(TASK_LABEL.COMPLETED.hint).toMatch(/병합과는 별개/);
    expect(describeEvent(ev(1, 'SOMETHING_NEW', { originalType: 'x' }))).toMatchObject({
      group: 'other',
      title: 'SOMETHING_NEW',
    });
    expect(
      describeEvent(ev(2, 'ASSISTANT_MESSAGE', { kind: 'thinking', hidden: true, length: 10 })).detail,
    ).toMatch(/비공개/);
  });

  it('formats missing and invalid times safely', () => {
    expect(formatTime(undefined)).toBe('-');
    expect(formatTime('not a date')).toBe('-');
    expect(formatDuration(undefined)).toBe('-');
    expect(formatDuration('2026-01-01T00:00:00Z', '2026-01-01T01:02:03Z')).toBe('1시간 2분');
  });
});

describe('SSE frames', () => {
  it('parses split frames and re-serializes them', () => {
    const p = new SseParser();
    const raw =
      'retry: 2000\n\nid: 1\nevent: run-event\ndata: {"a":1}\n\n: heartbeat\n\nid: 2\nevent: stream-end\ndata: {}\n\n';
    const frames = [...p.push(raw.slice(0, 17)), ...p.push(raw.slice(17, 50)), ...p.push(raw.slice(50))];
    expect(frames.map((f) => f.event ?? f.comment ?? 'retry')).toEqual([
      'retry',
      'run-event',
      'heartbeat',
      'stream-end',
    ]);
    expect(serializeFrame(frames[1]!)).toBe('id: 1\nevent: run-event\ndata: {"a":1}\n\n');
    expect(serializeFrame(frames[2]!)).toBe(': heartbeat\n\n');
  });
});
