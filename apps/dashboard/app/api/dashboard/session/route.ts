import type { NextRequest } from 'next/server';
import { checkSameOrigin } from '@/lib/guard';
import { dashboardConfig } from '@/lib/server/config';
import { currentSession, errorJson, json, readUiSecret } from '@/lib/server/http';
import { newSession, safeEqual, SESSION_COOKIE, signSession } from '@/lib/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Naive in-memory brute-force brake for the login key (single local user).
const attempts: number[] = [];
const MAX_FAILED_ATTEMPTS_PER_MINUTE = 10;

function cookieHeader(value: string, maxAge: number): string {
  const cfg = dashboardConfig();
  return [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
    ...(cfg.secureCookie ? ['Secure'] : []),
  ].join('; ');
}

/** Session status. Never returns secrets; the CSRF token is bound to the session cookie. */
export function GET(req: NextRequest) {
  const session = currentSession(req);
  return json(200, {
    authenticated: Boolean(session),
    keyConfigured: Boolean(readUiSecret()),
    ...(session ? { csrfToken: session.csrf, expiresAt: new Date(session.exp * 1000).toISOString() } : {}),
  });
}

/** Login with the local UI key (`devcontrol ui key`). */
export async function POST(req: NextRequest) {
  const origin = checkSameOrigin({
    host: req.headers.get('host'),
    origin: req.headers.get('origin'),
    secFetchSite: req.headers.get('sec-fetch-site'),
    csrfHeader: null,
  });
  if (!origin.ok) return errorJson(origin.status, origin.code, origin.message);

  // Only failed attempts count toward the limit.
  const now = Date.now();
  while (attempts.length && (attempts[0] as number) < now - 60_000) attempts.shift();
  if (attempts.length >= MAX_FAILED_ATTEMPTS_PER_MINUTE) {
    return errorJson(429, 'TOO_MANY_ATTEMPTS', '잠시 후 다시 시도하세요');
  }

  const secret = readUiSecret();
  if (!secret) {
    return errorJson(503, 'NO_KEY', '로그인 키가 없습니다. 터미널에서 `devcontrol ui key`를 실행하세요.');
  }
  const body = (await req.json().catch(() => ({}))) as { key?: unknown };
  if (typeof body.key !== 'string' || !safeEqual(body.key.trim(), secret)) {
    attempts.push(now);
    return errorJson(401, 'BAD_KEY', '로그인 키가 올바르지 않습니다');
  }
  const ttl = dashboardConfig().sessionTtlSeconds;
  const session = newSession(ttl);
  return json(
    200,
    { authenticated: true },
    { 'set-cookie': cookieHeader(signSession(session, secret), ttl) },
  );
}

export function DELETE(req: NextRequest) {
  const origin = checkSameOrigin({
    host: req.headers.get('host'),
    origin: req.headers.get('origin'),
    secFetchSite: req.headers.get('sec-fetch-site'),
    csrfHeader: null,
  });
  if (!origin.ok) return errorJson(origin.status, origin.code, origin.message);
  return json(200, { authenticated: false }, { 'set-cookie': cookieHeader('', 0) });
}
