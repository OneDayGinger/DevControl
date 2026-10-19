import 'server-only';
import fs from 'node:fs';
import { dashboardConfig } from './config';

/**
 * Server-side daemon client. The bearer token is read from data/daemon.json on every call
 * (it changes on each daemon boot) and only ever placed in requests to 127.0.0.1.
 */

type DaemonInfo = { port: number; token: string; pid: number };

export class DaemonUnavailable extends Error {}

function readInfo(): DaemonInfo {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(dashboardConfig().daemonInfoPath, 'utf8'));
  } catch {
    throw new DaemonUnavailable('daemon.json not found');
  }
  const i = raw as Partial<DaemonInfo>;
  if (typeof i.port !== 'number' || typeof i.token !== 'string' || i.token.length < 16) {
    throw new DaemonUnavailable('daemon.json is invalid');
  }
  return { port: i.port, token: i.token, pid: i.pid ?? 0 };
}

export async function daemonFetch(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    headers?: Record<string, string>;
    timeoutMs?: number;
  } = {},
): Promise<Response> {
  const info = readInfo();
  const signals = [init.signal, init.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined].filter(
    (s): s is AbortSignal => s !== undefined,
  );
  try {
    return await fetch(`http://127.0.0.1:${info.port}/api${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${info.token}`,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: signals.length ? AbortSignal.any(signals) : undefined,
      cache: 'no-store',
    });
  } catch (err) {
    if (init.signal?.aborted) throw err;
    throw new DaemonUnavailable((err as Error).message);
  }
}
