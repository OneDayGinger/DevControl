import 'server-only';
import fs from 'node:fs';
import type { NextRequest } from 'next/server';
import { checkHost, checkSameOrigin, type GuardResult } from '../guard';
import { SESSION_COOKIE, safeEqual, type SessionPayload, verifySession } from '../session';
import { dashboardConfig } from './config';

export const NO_STORE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE, ...headers },
  });
}

export const errorJson = (status: number, code: string, message: string) => json(status, { code, message });

export function readUiSecret(): string | undefined {
  try {
    const v = fs.readFileSync(dashboardConfig().uiSecretPath, 'utf8').trim();
    return v.length >= 32 ? v : undefined;
  } catch {
    return undefined;
  }
}

export function sessionFromCookie(cookie: string | undefined): SessionPayload | undefined {
  return verifySession(cookie, readUiSecret());
}

export function currentSession(req: NextRequest): SessionPayload | undefined {
  return sessionFromCookie(req.cookies.get(SESSION_COOKIE)?.value);
}

const fail = (g: GuardResult) => (g.ok ? undefined : errorJson(g.status, g.code, g.message));

/** Host + session (+ Origin and CSRF for mutations). Returns an error response or the session. */
export function authorize(
  req: NextRequest,
  opts: { mutating: boolean },
): { session: SessionPayload } | { error: Response } {
  const host = fail(checkHost(req.headers.get('host')));
  if (host) return { error: host };
  if (opts.mutating) {
    const origin = fail(
      checkSameOrigin({
        host: req.headers.get('host'),
        origin: req.headers.get('origin'),
        secFetchSite: req.headers.get('sec-fetch-site'),
        csrfHeader: req.headers.get('x-csrf-token'),
      }),
    );
    if (origin) return { error: origin };
  }
  const session = currentSession(req);
  if (!session) return { error: errorJson(401, 'UNAUTHENTICATED', '로그인이 필요합니다') };
  if (opts.mutating && !safeEqual(req.headers.get('x-csrf-token'), session.csrf)) {
    return { error: errorJson(403, 'CSRF', 'CSRF token missing or invalid') };
  }
  return { session };
}
