import { StringDecoder } from 'node:string_decoder';
import type { NewRunEvent } from '../domain/event.js';

// ---------------------------------------------------------------------------
// 1. Line framing: bytes -> complete JSON lines
// ---------------------------------------------------------------------------

export type DecodedRecord =
  | { kind: 'json'; value: unknown; bytes: number }
  | { kind: 'invalid'; preview: string; error: string; bytes: number }
  | { kind: 'oversized'; bytes: number };

export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;

/**
 * Newline-delimited JSON decoder that tolerates arbitrary chunk boundaries,
 * including boundaries inside a multi-byte UTF-8 character or inside a JSON object.
 * Lines longer than `maxLineBytes` are skipped (reported as `oversized`) without buffering them.
 */
export class JsonLineDecoder {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private bufferBytes = 0;
  private discarding = false;
  private discardedBytes = 0;

  constructor(private readonly maxLineBytes = DEFAULT_MAX_LINE_BYTES) {}

  push(chunk: Buffer | string): DecodedRecord[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    return this.consume(text);
  }

  /** Flushes the trailing partial line (stream ended without a final newline). */
  end(): DecodedRecord[] {
    const out = this.consume(this.decoder.end());
    if (this.discarding) {
      out.push({ kind: 'oversized', bytes: this.discardedBytes });
      this.discarding = false;
    } else if (this.buffer.trim() !== '') {
      out.push(this.parseLine(this.buffer));
    }
    this.buffer = '';
    this.bufferBytes = 0;
    return out;
  }

  private consume(text: string): DecodedRecord[] {
    const out: DecodedRecord[] = [];
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      const piece = nl === -1 ? text.slice(start) : text.slice(start, nl);
      const pieceBytes = Buffer.byteLength(piece, 'utf8');
      if (this.discarding) {
        this.discardedBytes += pieceBytes;
      } else if (this.bufferBytes + pieceBytes > this.maxLineBytes) {
        this.discarding = true;
        this.discardedBytes = this.bufferBytes + pieceBytes;
        this.buffer = '';
        this.bufferBytes = 0;
      } else {
        this.buffer += piece;
        this.bufferBytes += pieceBytes;
      }
      if (nl === -1) break;
      // A complete line.
      if (this.discarding) {
        out.push({ kind: 'oversized', bytes: this.discardedBytes });
        this.discarding = false;
        this.discardedBytes = 0;
      } else if (this.buffer.trim() !== '') {
        out.push(this.parseLine(this.buffer));
      }
      this.buffer = '';
      this.bufferBytes = 0;
      start = nl + 1;
    }
    return out;
  }

  private parseLine(line: string): DecodedRecord {
    const trimmed = line.replace(/\r$/, '');
    const bytes = Buffer.byteLength(trimmed, 'utf8');
    try {
      return { kind: 'json', value: JSON.parse(trimmed) as unknown, bytes };
    } catch (err) {
      return { kind: 'invalid', preview: trimmed.slice(0, 500), error: (err as Error).message, bytes };
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Translation: Claude stream-json messages -> internal events
// ---------------------------------------------------------------------------

export const MAX_TEXT_FIELD = 16 * 1024;

/** Recursively shortens long strings so one huge tool result cannot bloat the event log. */
export function truncateStrings(value: unknown, max = MAX_TEXT_FIELD, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > max ? `${value.slice(0, max)}…[truncated ${value.length - max} chars]` : value;
  }
  if (depth > 32) return '[TRUNCATED: too deep]';
  if (Array.isArray(value)) return value.map((v) => truncateStrings(v, max, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      out[k] = truncateStrings(v, max, depth + 1);
    return out;
  }
  return value;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export type ClaudeResultSummary = {
  subtype?: string;
  isError: boolean;
  result?: string;
  numTurns?: number;
  durationMs?: number;
  totalCostUsd?: number;
  sessionId?: string;
};

/**
 * Stateful translator for one run. Knows the documented message kinds
 * (system/init, assistant, user tool results, result) and keeps everything else as
 * UNKNOWN_EVENT / CLAUDE_SYSTEM with the original type, so nothing is silently dropped.
 * The only aggregated (not individually stored) messages are `system/thinking_tokens`
 * progress ticks, which Claude emits per token batch.
 */
export class ClaudeStreamTranslator {
  sessionId?: string;
  result?: ClaudeResultSummary;
  readonly stats = { lines: 0, invalidLines: 0, oversizedLines: 0, duplicates: 0, thinkingTokenTicks: 0 };

  private readonly seenUuids = new Set<string>();
  private readonly toolNames = new Map<string, string>();

  translate(record: DecodedRecord): NewRunEvent[] {
    this.stats.lines++;
    if (record.kind === 'oversized') {
      this.stats.oversizedLines++;
      return [
        {
          type: 'SYSTEM_WARNING',
          payload: {
            code: 'OUTPUT_LINE_TOO_LARGE',
            message: 'Skipped oversized stream line',
            bytes: record.bytes,
          },
        },
      ];
    }
    if (record.kind === 'invalid') {
      this.stats.invalidLines++;
      return [
        {
          type: 'SYSTEM_WARNING',
          payload: { code: 'INVALID_STREAM_JSON', message: record.error, preview: record.preview },
        },
      ];
    }
    return this.translateMessage(record.value);
  }

  translateMessage(msg: unknown): NewRunEvent[] {
    if (!isObj(msg)) {
      return [{ type: 'UNKNOWN_EVENT', payload: { originalType: typeof msg, raw: truncateStrings(msg) } }];
    }
    const uuid = str(msg.uuid);
    if (uuid) {
      if (this.seenUuids.has(uuid)) {
        this.stats.duplicates++;
        return [];
      }
      this.seenUuids.add(uuid);
    }
    const type = str(msg.type) ?? '(missing)';
    const raw = truncateStrings(msg);
    const events = this.dispatch(type, msg);
    // Attach the original message once (to the first derived event) to preserve the source data.
    if (events[0] && isObj(events[0].payload)) events[0].payload = { ...events[0].payload, raw };
    return events;
  }

  private dispatch(type: string, msg: Obj): NewRunEvent[] {
    switch (type) {
      case 'system':
        return this.onSystem(msg);
      case 'assistant':
        return this.onAssistant(msg);
      case 'user':
        return this.onUser(msg);
      case 'result':
        return this.onResult(msg);
      case 'rate_limit_event':
        return [{ type: 'CLAUDE_SYSTEM', payload: { subtype: 'rate_limit', info: msg.rate_limit_info } }];
      default:
        return [{ type: 'UNKNOWN_EVENT', payload: { originalType: type } }];
    }
  }

  private onSystem(msg: Obj): NewRunEvent[] {
    const subtype = str(msg.subtype) ?? '(none)';
    if (subtype === 'init') {
      const sessionId = str(msg.session_id);
      const events: NewRunEvent[] = [];
      if (sessionId && this.sessionId && sessionId !== this.sessionId) {
        events.push({
          type: 'SYSTEM_WARNING',
          payload: {
            code: 'SESSION_CHANGED',
            message: 'Claude reported a new session id',
            from: this.sessionId,
          },
        });
      }
      this.sessionId = sessionId ?? this.sessionId;
      events.unshift({
        type: 'SESSION_STARTED',
        payload: {
          sessionId,
          model: msg.model,
          cwd: msg.cwd,
          permissionMode: msg.permissionMode,
          claudeCodeVersion: msg.claude_code_version,
          tools: Array.isArray(msg.tools) ? msg.tools.length : undefined,
        },
      });
      return events;
    }
    if (subtype === 'thinking_tokens') {
      this.stats.thinkingTokenTicks++;
      return [];
    }
    return [{ type: 'CLAUDE_SYSTEM', payload: { subtype } }];
  }

  private onAssistant(msg: Obj): NewRunEvent[] {
    const message = isObj(msg.message) ? msg.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    const messageId = str(message.id);
    const events: NewRunEvent[] = [];
    for (const block of content) {
      if (!isObj(block)) continue;
      const blockType = str(block.type);
      if (blockType === 'text') {
        events.push({ type: 'ASSISTANT_MESSAGE', payload: { kind: 'text', text: block.text, messageId } });
      } else if (blockType === 'thinking') {
        events.push({
          type: 'ASSISTANT_MESSAGE',
          payload: { kind: 'thinking', text: block.thinking, messageId },
        });
      } else if (blockType === 'tool_use') {
        const id = str(block.id);
        const name = str(block.name) ?? '(unknown)';
        if (id) this.toolNames.set(id, name);
        events.push({
          type: 'TOOL_STARTED',
          payload: { toolUseId: id, name, input: truncateStrings(block.input) },
        });
      } else {
        events.push({
          type: 'UNKNOWN_EVENT',
          payload: { originalType: `assistant.${blockType ?? '(none)'}` },
        });
      }
    }
    if (events.length === 0)
      events.push({ type: 'UNKNOWN_EVENT', payload: { originalType: 'assistant.empty' } });
    return events;
  }

  private onUser(msg: Obj): NewRunEvent[] {
    const message = isObj(msg.message) ? msg.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    const events: NewRunEvent[] = [];
    for (const block of content) {
      if (!isObj(block)) continue;
      if (block.type === 'tool_result') {
        const toolUseId = str(block.tool_use_id);
        events.push({
          type: 'TOOL_FINISHED',
          payload: {
            toolUseId,
            name: toolUseId ? this.toolNames.get(toolUseId) : undefined,
            isError: block.is_error === true,
            content: truncateStrings(block.content, 8 * 1024),
          },
        });
      } else {
        events.push({
          type: 'UNKNOWN_EVENT',
          payload: { originalType: `user.${str(block.type) ?? '(none)'}` },
        });
      }
    }
    if (events.length === 0) events.push({ type: 'UNKNOWN_EVENT', payload: { originalType: 'user' } });
    return events;
  }

  private onResult(msg: Obj): NewRunEvent[] {
    const summary: ClaudeResultSummary = {
      subtype: str(msg.subtype),
      isError: msg.is_error === true || (str(msg.subtype) ?? 'success') !== 'success',
      result: str(msg.result),
      numTurns: typeof msg.num_turns === 'number' ? msg.num_turns : undefined,
      durationMs: typeof msg.duration_ms === 'number' ? msg.duration_ms : undefined,
      totalCostUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : undefined,
      sessionId: str(msg.session_id),
    };
    if (this.result) {
      return [
        {
          type: 'SYSTEM_WARNING',
          payload: {
            code: 'DUPLICATE_RESULT',
            message: 'Claude emitted more than one result message',
            summary,
          },
        },
      ];
    }
    this.result = summary;
    if (summary.sessionId && !this.sessionId) this.sessionId = summary.sessionId;
    return [{ type: 'CLAUDE_RESULT', payload: { ...summary, usage: msg.usage } }];
  }
}
