import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NewRunEvent } from '../../src/domain/event.js';
import { ClaudeStreamTranslator, JsonLineDecoder } from '../../src/runner/stream-parser.js';
import { ROOT } from '../helpers.js';

const translateAll = (chunks: (Buffer | string)[], maxLineBytes?: number) => {
  const decoder = new JsonLineDecoder(maxLineBytes);
  const t = new ClaudeStreamTranslator();
  const events: NewRunEvent[] = [];
  for (const c of chunks) events.push(...decoder.push(c).flatMap((r) => t.translate(r)));
  events.push(...decoder.end().flatMap((r) => t.translate(r)));
  return { events, t };
};
const types = (events: NewRunEvent[]) => events.map((e) => e.type);
const assistant = (text: string, uuid = Math.random().toString(36)) =>
  JSON.stringify({ type: 'assistant', uuid, message: { content: [{ type: 'text', text }] } }) + '\n';

describe('JsonLineDecoder', () => {
  it('reassembles a JSON object split across chunks', () => {
    const line = assistant('hello');
    const { events } = translateAll([line.slice(0, 10), line.slice(10, 25), line.slice(25)]);
    expect(events).toHaveLength(1);
    expect((events[0]?.payload as { text: string }).text).toBe('hello');
  });

  it('handles many lines arriving in one chunk, preserving order', () => {
    const chunk = [1, 2, 3, 4, 5].map((i) => assistant(`m${i}`)).join('');
    const { events } = translateAll([chunk]);
    expect(events.map((e) => (e.payload as { text: string }).text)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
  });

  it('decodes multi-byte UTF-8 split in the middle of a character', () => {
    const buf = Buffer.from(assistant('한글 🚀 텍스트'), 'utf8');
    const chunks: Buffer[] = [];
    for (let i = 0; i < buf.length; i += 1) chunks.push(buf.subarray(i, i + 1)); // byte by byte
    const { events } = translateAll(chunks);
    expect((events[0]?.payload as { text: string }).text).toBe('한글 🚀 텍스트');
  });

  it('produces nothing for empty output and blank lines', () => {
    expect(translateAll([]).events).toEqual([]);
    expect(translateAll(['\n\n  \n']).events).toEqual([]);
  });

  it('parses a final line without trailing newline, and reports a truncated one', () => {
    const complete = assistant('last').trimEnd();
    expect(types(translateAll([complete]).events)).toEqual(['ASSISTANT_MESSAGE']);
    const { events, t } = translateAll(['{"type":"assistant","mess']);
    expect(types(events)).toEqual(['SYSTEM_WARNING']);
    expect((events[0]?.payload as { code: string }).code).toBe('INVALID_STREAM_JSON');
    expect(t.stats.invalidLines).toBe(1);
  });

  it('skips oversized lines without buffering them and continues', () => {
    const huge = JSON.stringify({ type: 'assistant', blob: 'x'.repeat(5000) }) + '\n';
    const { events } = translateAll([huge.slice(0, 2000), huge.slice(2000), assistant('after')], 1024);
    expect(types(events)).toEqual(['SYSTEM_WARNING', 'ASSISTANT_MESSAGE']);
    expect((events[0]?.payload as { code: string; bytes: number }).code).toBe('OUTPUT_LINE_TOO_LARGE');
  });

  it('accepts CRLF line endings', () => {
    const { events } = translateAll([assistant('a').replace('\n', '\r\n')]);
    expect(types(events)).toEqual(['ASSISTANT_MESSAGE']);
  });
});

describe('ClaudeStreamTranslator', () => {
  it('maps a real Claude Code stream-json transcript', () => {
    const sample = fs.readFileSync(path.join(ROOT, 'tests/fixtures/claude-stream-sample.jsonl'));
    const { events, t } = translateAll([sample]);
    expect(types(events)).toEqual([
      'SESSION_STARTED',
      'CLAUDE_SYSTEM', // rate_limit_event
      'ASSISTANT_MESSAGE', // thinking
      'TOOL_STARTED',
      'TOOL_FINISHED',
      'ASSISTANT_MESSAGE', // thinking
      'ASSISTANT_MESSAGE', // text
      'CLAUDE_RESULT',
    ]);
    expect(t.sessionId).toBe('0d80a3ea-a863-4144-a000-f841cc4143b6');
    expect(t.stats.thinkingTokenTicks).toBe(3);
    const tool = events[3]?.payload as { name: string; toolUseId: string };
    expect(tool.name).toBe('Read');
    const finished = events[4]?.payload as { name: string; toolUseId: string; isError: boolean };
    expect(finished).toMatchObject({ name: 'Read', toolUseId: tool.toolUseId, isError: false });
    expect(t.result).toMatchObject({ isError: false, subtype: 'success', numTurns: 2 });
    // the original message is preserved on the first derived event
    expect((events[0]?.payload as { raw: { type: string } }).raw.type).toBe('system');
  });

  it('keeps unknown message types with their original type', () => {
    const { events } = translateAll([JSON.stringify({ type: 'brand_new_thing', x: 1 }) + '\n', '[1,2]\n']);
    expect(events.map((e) => (e.payload as { originalType: string }).originalType)).toEqual([
      'brand_new_thing',
      'object',
    ]);
    expect((events[0]?.payload as { raw: { x: number } }).raw.x).toBe(1);
  });

  it('drops duplicate messages (same uuid) and flags a second result', () => {
    const line = assistant('once', 'uuid-1');
    const result = (uuid: string) =>
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, uuid, session_id: 's' }) + '\n';
    const { events, t } = translateAll([line, line, result('r1'), result('r2')]);
    expect(types(events)).toEqual(['ASSISTANT_MESSAGE', 'CLAUDE_RESULT', 'SYSTEM_WARNING']);
    expect(t.stats.duplicates).toBe(1);
  });

  it('treats error results as errors', () => {
    const { t } = translateAll([
      JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: false }) + '\n',
    ]);
    expect(t.result?.isError).toBe(true);
  });

  it('truncates very large tool results', () => {
    const big = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'y'.repeat(100_000) }] },
    });
    const { events } = translateAll([big + '\n']);
    expect(JSON.stringify(events[0]?.payload).length).toBeLessThan(40_000);
  });
});
