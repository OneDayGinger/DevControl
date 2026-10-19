import 'server-only';
import path from 'node:path';
import { DEFAULT_SESSION_TTL_SECONDS } from '../session';

/** Server-side settings. Nothing here is ever sent to the browser. */
export function dashboardConfig() {
  // `next dev|start` runs in apps/dashboard; the DevControl home is two levels up by default.
  // Runtime-only paths: tell the bundler not to trace them into the build output.
  const home = path.resolve(
    /*turbopackIgnore: true*/ process.env.DEVCONTROL_HOME ??
      path.resolve(/*turbopackIgnore: true*/ process.cwd(), '..', '..'),
  );
  const ttl = Number(process.env.DEVCONTROL_UI_SESSION_TTL_SECONDS ?? DEFAULT_SESSION_TTL_SECONDS);
  return {
    home,
    daemonInfoPath: path.join(/*turbopackIgnore: true*/ home, 'data', 'daemon.json'),
    uiSecretPath: path.join(/*turbopackIgnore: true*/ home, 'data', 'ui-secret'),
    sessionTtlSeconds: Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_SESSION_TTL_SECONDS,
    secureCookie: process.env.DEVCONTROL_UI_SECURE_COOKIE === 'true',
    daemonTimeoutMs: 15_000,
  };
}
