import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AppConfig } from '../config/schema.js';
import { isProcessAlive } from '../runner/process-manager.js';

/** Discovery file written by the daemon: where it listens and the per-boot access token. */
export const DaemonInfoSchema = z.object({
  pid: z.number().int(),
  port: z.number().int(),
  token: z.string().min(16),
  instanceId: z.string(),
  startedAt: z.string(),
  home: z.string(),
});
export type DaemonInfo = z.infer<typeof DaemonInfoSchema>;

export function readDaemonInfo(config: AppConfig): DaemonInfo | undefined {
  try {
    const parsed = DaemonInfoSchema.safeParse(JSON.parse(fs.readFileSync(config.daemonInfoPath, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function writeDaemonInfo(config: AppConfig, info: DaemonInfo): void {
  fs.mkdirSync(path.dirname(config.daemonInfoPath), { recursive: true });
  const tmp = `${config.daemonInfoPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, config.daemonInfoPath);
}

export function removeDaemonInfo(config: AppConfig, instanceId: string): void {
  const current = readDaemonInfo(config);
  if (current?.instanceId === instanceId) fs.rmSync(config.daemonInfoPath, { force: true });
}

const lockPath = (config: AppConfig) => path.join(config.dataDir, 'daemon.lock');

/**
 * Single-daemon guard: an exclusively created lock file holding the owner PID.
 * A lock whose PID is dead is stale and taken over.
 */
export function acquireDaemonLock(config: AppConfig): { release(): void } | { heldBy: number } {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const file = lockPath(config);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return {
        release() {
          try {
            if (fs.readFileSync(file, 'utf8').trim() === String(process.pid))
              fs.rmSync(file, { force: true });
          } catch {
            /* already gone */
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const owner = Number(fs.readFileSync(file, 'utf8').trim());
      if (Number.isInteger(owner) && owner > 0 && isProcessAlive(owner)) {
        return { heldBy: owner };
      }
      fs.rmSync(file, { force: true }); // stale
    }
  }
  throw new Error(`Could not acquire daemon lock ${file}`);
}
