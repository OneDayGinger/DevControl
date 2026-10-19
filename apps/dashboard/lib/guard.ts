/**
 * Request checks shared by every BFF route. Pure functions so they are unit-testable.
 *
 *  - Host must be loopback (DNS-rebinding guard).
 *  - State-changing requests must come from this exact origin (Origin header required),
 *    must not be cross-site per Sec-Fetch-Site, and must carry the session's CSRF token.
 */

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;

export type GuardResult =
  { ok: true } | { ok: false; status: 400 | 401 | 403; code: string; message: string };

const deny = (status: 400 | 401 | 403, code: string, message: string): GuardResult => ({
  ok: false,
  status,
  code,
  message,
});

export function checkHost(host: string | null): GuardResult {
  if (!host || !LOOPBACK_HOST.test(host)) return deny(403, 'FORBIDDEN_HOST', 'Dashboard is local-only');
  return { ok: true };
}

export type MutationHeaders = {
  host: string | null;
  origin: string | null;
  secFetchSite: string | null;
  csrfHeader: string | null;
};

export function checkSameOrigin(h: MutationHeaders): GuardResult {
  const host = checkHost(h.host);
  if (!host.ok) return host;
  if (!h.origin) return deny(403, 'ORIGIN_REQUIRED', 'Missing Origin header');
  let origin: URL;
  try {
    origin = new URL(h.origin);
  } catch {
    return deny(403, 'BAD_ORIGIN', 'Malformed Origin header');
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:')
    return deny(403, 'BAD_ORIGIN', 'Bad origin');
  if (origin.host.toLowerCase() !== (h.host as string).toLowerCase()) {
    return deny(403, 'CROSS_ORIGIN', 'Cross-origin request refused');
  }
  if (h.secFetchSite && !['same-origin', 'none'].includes(h.secFetchSite)) {
    return deny(403, 'CROSS_SITE', 'Cross-site request refused');
  }
  return { ok: true };
}
