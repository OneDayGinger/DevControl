import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, ResourceLimits } from '../config/schema.js';

/**
 * Resource limits (P5-04/P5-08). Before a run: free disk and database size. During a run:
 * event count (checked on every append), workspace size and process count (sampled). Limits
 * stop new work and ask for a human; nothing is deleted automatically.
 */
export type ResourceViolation = {
  code: 'DISK_LOW' | 'DB_TOO_LARGE' | 'WORKSPACE_TOO_LARGE' | 'EVENT_QUOTA' | 'TOO_MANY_PROCESSES';
  detail: string;
  value: number;
  limit: number;
};

export type DiskProbe = (dir: string) => number | undefined;

/** Free space (MB) on the volume holding `dir`, or undefined when it cannot be read. */
export const diskFreeMb: DiskProbe = (dir) => {
  try {
    let d = dir;
    while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
    const s = fs.statfsSync(d);
    return Math.floor((Number(s.bavail) * Number(s.bsize)) / (1024 * 1024));
  } catch {
    return undefined;
  }
};

const sizeOf = (f: string) => {
  try {
    return fs.statSync(f).size;
  } catch {
    return 0;
  }
};

/** Database size including its WAL (MB). */
export function dbSizeMb(dbPath: string): number {
  return Math.ceil((sizeOf(dbPath) + sizeOf(`${dbPath}-wal`)) / (1024 * 1024));
}

/** Size of a directory tree in MB (links are not followed; `.git` contents skipped). */
export function dirSizeMb(dir: string, maxEntries = 500_000): number {
  let bytes = 0;
  let n = 0;
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++n > maxEntries) return;
      if (e.name === '.git') continue;
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) bytes += sizeOf(p);
    }
  };
  walk(dir);
  return Math.ceil(bytes / (1024 * 1024));
}

export class ResourceGuard {
  readonly limits: ResourceLimits;
  constructor(
    private readonly config: AppConfig,
    private readonly probe: DiskProbe = diskFreeMb,
  ) {
    this.limits = config.resources;
  }

  /** Checked before any new run, plan step or backup. */
  preflight(): { violations: ResourceViolation[]; metrics: Record<string, number | null> } {
    const free = this.probe(this.config.dataDir);
    const db = dbSizeMb(this.config.dbPath);
    const violations: ResourceViolation[] = [];
    if (free === undefined) {
      violations.push({ code: 'DISK_LOW', detail: 'free disk space cannot be determined (fail closed)', value: -1, limit: this.limits.minFreeDiskMb });
    } else if (free < this.limits.minFreeDiskMb) {
      violations.push({ code: 'DISK_LOW', detail: `${free} MB free < required ${this.limits.minFreeDiskMb} MB`, value: free, limit: this.limits.minFreeDiskMb });
    }
    if (db > this.limits.maxDbMb) violations.push({ code: 'DB_TOO_LARGE', detail: `database ${db} MB > ${this.limits.maxDbMb} MB; back it up and archive old data before new runs`, value: db, limit: this.limits.maxDbMb });
    return { violations, metrics: { freeDiskMb: free ?? null, dbMb: db, minFreeDiskMb: this.limits.minFreeDiskMb, maxDbMb: this.limits.maxDbMb } };
  } // prettier-ignore

  workspace(dir: string): ResourceViolation | undefined {
    const mb = dirSizeMb(dir);
    return mb > this.limits.maxWorkspaceMb ? { code: 'WORKSPACE_TOO_LARGE', detail: `workspace ${mb} MB > ${this.limits.maxWorkspaceMb} MB`, value: mb, limit: this.limits.maxWorkspaceMb } : undefined;
  } // prettier-ignore

  events(count: number): ResourceViolation | undefined {
    return count > this.limits.maxEventsPerRun ? { code: 'EVENT_QUOTA', detail: `${count} events > per-run limit ${this.limits.maxEventsPerRun}`, value: count, limit: this.limits.maxEventsPerRun } : undefined;
  } // prettier-ignore

  processes(count: number | undefined): ResourceViolation | undefined {
    return count !== undefined && count > this.limits.maxChildProcesses ? { code: 'TOO_MANY_PROCESSES', detail: `${count} processes in the run tree > ${this.limits.maxChildProcesses}`, value: count, limit: this.limits.maxChildProcesses } : undefined;
  } // prettier-ignore
}
