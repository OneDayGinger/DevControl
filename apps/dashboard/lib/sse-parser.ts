export type SseFrame = { id?: string; event?: string; data?: string; retry?: string; comment?: string };

/** Incremental text/event-stream parser. */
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

export function serializeFrame(f: SseFrame): string {
  if (f.comment !== undefined && f.data === undefined && f.event === undefined) return `: ${f.comment}\n\n`;
  let out = '';
  if (f.retry !== undefined) out += `retry: ${f.retry}\n`;
  if (f.id !== undefined) out += `id: ${f.id}\n`;
  if (f.event !== undefined) out += `event: ${f.event}\n`;
  if (f.data !== undefined) for (const line of f.data.split('\n')) out += `data: ${line}\n`;
  return out + '\n';
}
