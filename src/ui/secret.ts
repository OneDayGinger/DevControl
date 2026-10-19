import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Local dashboard login key. Deliberately separate from the daemon bearer token: the
 * browser user proves possession of this key once, then holds only an HttpOnly session
 * cookie. Rotating the key invalidates every existing dashboard session.
 */
export function readUiSecret(secretPath: string): string | undefined {
  try {
    const value = fs.readFileSync(secretPath, 'utf8').trim();
    return value.length >= 32 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function ensureUiSecret(secretPath: string, rotate = false): { secret: string; created: boolean } {
  const existing = rotate ? undefined : readUiSecret(secretPath);
  if (existing) return { secret: existing, created: false };
  const secret = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(path.dirname(secretPath), { recursive: true });
  const tmp = `${secretPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, secret + '\n', { mode: 0o600 });
  fs.renameSync(tmp, secretPath);
  return { secret, created: true };
}
