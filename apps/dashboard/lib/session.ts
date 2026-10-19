import crypto from 'node:crypto';

/**
 * Stateless dashboard session: `base64url(json).base64url(hmac)` in an HttpOnly,
 * SameSite=Strict cookie. The HMAC key is derived from the local UI secret, so rotating the
 * secret (`devcontrol ui key --rotate`) invalidates every session at once.
 */

export const SESSION_COOKIE = 'dc_session';
export const DEFAULT_SESSION_TTL_SECONDS = 12 * 3600;

export type SessionPayload = { sid: string; csrf: string; iat: number; exp: number };

const keyFor = (secret: string) =>
  crypto.createHmac('sha256', secret).update('devcontrol-ui-session-v1').digest();

export function signSession(payload: SessionPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', keyFor(secret)).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function newSession(ttlSeconds: number, now = Date.now()): SessionPayload {
  const iat = Math.floor(now / 1000);
  return {
    sid: crypto.randomBytes(16).toString('base64url'),
    csrf: crypto.randomBytes(24).toString('base64url'),
    iat,
    exp: iat + ttlSeconds,
  };
}

export function verifySession(
  cookie: string | undefined,
  secret: string | undefined,
  now = Date.now(),
): SessionPayload | undefined {
  if (!cookie || !secret) return undefined;
  const dot = cookie.indexOf('.');
  if (dot <= 0) return undefined;
  const body = cookie.slice(0, dot);
  const mac = cookie.slice(dot + 1);
  const expected = crypto.createHmac('sha256', keyFor(secret)).update(body).digest('base64url');
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) {
    return undefined;
  }
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionPayload;
    if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return undefined;
    if (typeof payload.csrf !== 'string' || payload.csrf.length < 16) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

/** Constant-time comparison for the login key and CSRF tokens. */
export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
