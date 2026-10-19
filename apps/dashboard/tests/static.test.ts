import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.next', 'tests'].includes(entry.name)) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(p));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(p);
  }
  return out;
}

describe('dashboard secret hygiene (static)', () => {
  const files = sources(APP).map((f) => ({ f: path.relative(APP, f), text: fs.readFileSync(f, 'utf8') }));

  it('has no NEXT_PUBLIC_ variables, HTML injection or browser token storage', () => {
    for (const { f, text } of files) {
      expect(text, f).not.toContain('NEXT_PUBLIC_');
      expect(text, f).not.toMatch(/dangerouslySetInnerHTML\s*[=:]/);
      expect(text, f).not.toMatch(/(localStorage|sessionStorage)\s*[.[]/);
    }
  });

  it('client components never import server-only modules', () => {
    for (const { f, text } of files) {
      if (!text.startsWith("'use client'")) continue;
      expect(text, f).not.toMatch(/from ['"]@\/lib\/server|from ['"]node:|from ['"]fs['"]/);
    }
  });

  it('server modules that read secrets are marked server-only', () => {
    for (const { f, text } of files) {
      if (f.startsWith(path.join('lib', 'server'))) expect(text, f).toMatch(/^import 'server-only';/);
    }
  });

  it('the built browser bundle does not reference secret files or the bearer header', () => {
    const staticDir = path.join(APP, '.next', 'static');
    if (!fs.existsSync(staticDir)) return; // not built in this checkout
    const walk = (d: string): string[] =>
      fs
        .readdirSync(d, { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const file of walk(staticDir).filter((f) => f.endsWith('.js'))) {
      const js = fs.readFileSync(file, 'utf8');
      expect(js, file).not.toContain('daemon.json');
      expect(js, file).not.toContain('ui-secret');
      expect(js, file).not.toMatch(/Bearer \$\{/);
    }
  });
});
