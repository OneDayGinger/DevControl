/**
 * Splits a unified `git diff` into per-file sections so the dashboard can load one file at a
 * time instead of a multi-megabyte patch.
 */

export type FileDiff = { path: string; oldPath?: string; text: string };

/** Undoes git's C-style quoting ("a/caf\303\251.txt" -> a/café.txt). */
export function unquoteGitPath(s: string): string {
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const body = s.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const next = body[++i] as string;
    if (/[0-7]/.test(next)) {
      const oct = body.slice(i, i + 3);
      bytes.push(parseInt(oct, 8));
      i += 2;
    } else {
      const map: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
      bytes.push(map[next] ?? next.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

const stripPrefix = (p: string, prefix: string) => {
  const unq = unquoteGitPath(p.trim());
  return unq.startsWith(prefix) ? unq.slice(prefix.length) : unq;
};

function pathsOf(section: string): { path: string; oldPath?: string } {
  const lines = section.split('\n');
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let plus: string | undefined;
  let minus: string | undefined;
  for (const line of lines.slice(1, 12)) {
    if (line.startsWith('rename from ')) renameFrom = unquoteGitPath(line.slice(12));
    else if (line.startsWith('rename to ')) renameTo = unquoteGitPath(line.slice(10));
    else if (line.startsWith('+++ ') && !line.startsWith('+++ /dev/null'))
      plus = stripPrefix(line.slice(4), 'b/');
    else if (line.startsWith('--- ') && !line.startsWith('--- /dev/null'))
      minus = stripPrefix(line.slice(4), 'a/');
    else if (line.startsWith('@@')) break;
  }
  if (renameTo) return { path: renameTo, oldPath: renameFrom };
  if (plus) return { path: plus };
  if (minus) return { path: minus };
  // Binary or mode-only change: "diff --git a/P b/P" (both sides identical).
  const header = (lines[0] ?? '').slice('diff --git '.length);
  if (header.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*"|.*)$/.exec(header);
    if (m) return { path: stripPrefix(m[2] as string, 'b/') };
  }
  const half = (header.length - 1) / 2;
  if (Number.isInteger(half) && header.slice(0, half).startsWith('a/'))
    return { path: header.slice(2, half) };
  return { path: header };
}

export function splitDiff(diff: string): FileDiff[] {
  if (!diff.trim()) return [];
  const sections = diff.split(/^(?=diff --git )/m).filter((s) => s.startsWith('diff --git '));
  return sections.map((text) => ({ ...pathsOf(text), text }));
}

export type LimitedText = { text: string; truncated: boolean; totalBytes: number; totalLines: number };

/** Caps text by bytes and lines, cutting at a line boundary. */
export function limitText(text: string, maxBytes: number, maxLines: number): LimitedText {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const lines = text.split('\n');
  const totalLines = lines.length;
  if (totalBytes <= maxBytes && totalLines <= maxLines)
    return { text, truncated: false, totalBytes, totalLines };
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines.slice(0, maxLines)) {
    const b = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + b > maxBytes) break;
    kept.push(line);
    bytes += b;
  }
  return { text: kept.join('\n'), truncated: true, totalBytes, totalLines };
}
