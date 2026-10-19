/**
 * Presentation-layer filtering applied in the BFF before anything reaches the browser.
 * Claude's private reasoning (`thinking` blocks and their signatures) is never forwarded;
 * the UI only learns that thinking happened and how long it was.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function scrubThinkingBlocks(value: unknown, depth = 0): unknown {
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((v) => scrubThinkingBlocks(v, depth + 1));
  if (!isObj(value)) return value;
  if (value.type === 'thinking' || value.type === 'redacted_thinking') {
    const text = typeof value.thinking === 'string' ? value.thinking : '';
    return { type: value.type, hidden: true, length: text.length };
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'signature') continue;
    out[k] = scrubThinkingBlocks(v, depth + 1);
  }
  return out;
}

export type UiEvent = { runId: string; sequence: number; type: string; timestamp: string; payload: unknown };

export function sanitizeEvent<T extends UiEvent>(event: T): T {
  let payload = event.payload;
  if (isObj(payload)) {
    if (event.type === 'ASSISTANT_MESSAGE' && payload.kind === 'thinking') {
      const text = typeof payload.text === 'string' ? payload.text : '';
      payload = { kind: 'thinking', hidden: true, length: text.length, messageId: payload.messageId };
    } else {
      payload = scrubThinkingBlocks(payload);
    }
  }
  return { ...event, payload };
}
