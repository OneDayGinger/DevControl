import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config/schema.js';
import { DevControlError, errorFromJSON } from '../util/errors.js';
import { readDaemonInfo, type DaemonInfo } from './info.js';

/** Thin HTTP client for the local daemon API. */
export class DaemonClient {
  constructor(private readonly info: DaemonInfo) {}

  static connect(config: AppConfig): DaemonClient {
    const info = readDaemonInfo(config);
    if (!info) throw unavailable();
    return new DaemonClient(info);
  }

  get pid(): number {
    return this.info.pid;
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${this.info.port}/api${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.info.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw unavailable();
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = undefined;
    }
    if (!res.ok) throw errorFromJSON(json, `Daemon returned HTTP ${res.status}`);
    return json as T;
  }

  async health(): Promise<{ ok: boolean; pid: number; activeRuns: string[]; startedAt: string }> {
    return this.request('GET', '/health');
  }
}

function unavailable(): DevControlError {
  return new DevControlError(
    'DAEMON_UNAVAILABLE',
    'DevControl daemon is not running. Start it with `devcontrol daemon start`.',
  );
}

/** Returns a client for a live daemon, or undefined. */
export async function findDaemon(config: AppConfig): Promise<DaemonClient | undefined> {
  const info = readDaemonInfo(config);
  if (!info) return undefined;
  const client = new DaemonClient(info);
  try {
    await client.health();
    return client;
  } catch {
    return undefined;
  }
}

/** Path of the daemon entry next to this module (.ts under tsx, .js when built). */
export function daemonEntryPath(): string {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`./main${ext}`, import.meta.url));
}

/**
 * Starts the daemon as a detached background process that outlives this CLI invocation,
 * then waits until it answers /health.
 */
export async function spawnDetachedDaemon(config: AppConfig, env: NodeJS.ProcessEnv, timeoutMs = 20_000) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const log = fs.openSync(config.daemonLogPath, 'a');
  const child = spawn(process.execPath, [...process.execArgv, daemonEntryPath()], {
    cwd: config.home,
    env: { ...env, DEVCONTROL_HOME: config.home },
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  fs.closeSync(log);

  let exitCode: number | null = null;
  child.once('exit', (code) => (exitCode = code ?? 1));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exitCode !== null) {
      throw new DevControlError(
        'DAEMON_UNAVAILABLE',
        `Daemon exited during startup (code ${exitCode}); see ${config.daemonLogPath}`,
      );
    }
    const client = await findDaemon(config);
    if (client && client.pid === child.pid) return client;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new DevControlError('DAEMON_UNAVAILABLE', `Daemon did not become ready; see ${config.daemonLogPath}`);
}
