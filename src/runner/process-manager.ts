import { execFile } from 'node:child_process';

/**
 * Platform-specific process-tree termination. Each strategy only ever targets the tree
 * rooted at the PID DevControl itself spawned for a run.
 */
export interface ProcessTreeKiller {
  readonly platform: string;
  /** Graceful request. Returns false when the platform could not deliver it (caller escalates immediately). */
  terminate(pid: number): Promise<boolean>;
  /** Forced termination of the whole tree. */
  kill(pid: number): Promise<void>;
}

function run(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 15_000 }, (err, stdout, stderr) => {
      const code = err
        ? typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : 1
        : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Windows: taskkill /T walks the parent-PID tree; without /F it posts WM_CLOSE. */
export class WindowsTreeKiller implements ProcessTreeKiller {
  readonly platform = 'win32';
  async terminate(pid: number): Promise<boolean> {
    const r = await run('taskkill', ['/PID', String(pid), '/T']);
    // Console processes (node, claude) usually reject WM_CLOSE: "can only be terminated forcefully".
    return r.code === 0;
  }
  async kill(pid: number): Promise<void> {
    await run('taskkill', ['/PID', String(pid), '/T', '/F']);
  }
}

/** POSIX: the child is spawned detached, so it leads its own process group (-pid). */
export class PosixTreeKiller implements ProcessTreeKiller {
  readonly platform = 'posix';
  async terminate(pid: number): Promise<boolean> {
    return signalGroup(pid, 'SIGTERM');
  }
  async kill(pid: number): Promise<void> {
    signalGroup(pid, 'SIGKILL');
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

export function defaultTreeKiller(): ProcessTreeKiller {
  return process.platform === 'win32' ? new WindowsTreeKiller() : new PosixTreeKiller();
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Executable name of a PID (lower-case, no extension), used to avoid killing a recycled PID. */
export async function processImageName(pid: number): Promise<string | undefined> {
  if (process.platform === 'win32') {
    const r = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
    const m = /^"([^"]+)"/m.exec(r.stdout.trim());
    return m?.[1]?.toLowerCase().replace(/\.exe$/, '');
  }
  const r = await run('ps', ['-p', String(pid), '-o', 'comm=']);
  const name = r.stdout.trim().split('/').pop();
  return name ? name.toLowerCase() : undefined;
}

export type StopOutcome = { graceful: boolean; forced: boolean; exited: boolean };

/**
 * Graceful-then-forced stop: deliver a terminate request, wait up to `graceMs` for the
 * process to exit, then force-kill the tree. `exited` resolves when the process is gone.
 */
export async function stopProcessTree(
  pid: number,
  exited: Promise<unknown>,
  killer: ProcessTreeKiller,
  graceMs: number,
): Promise<StopOutcome> {
  let done = false;
  void exited.then(() => {
    done = true;
  });
  const waitExit = (ms: number) =>
    Promise.race([
      exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(done), ms).unref()),
    ]);

  const delivered = await killer.terminate(pid);
  if (delivered && (await waitExit(graceMs))) return { graceful: true, forced: false, exited: true };
  if (done) return { graceful: delivered, forced: false, exited: true };
  await killer.kill(pid);
  const exitedAfterKill = await waitExit(10_000);
  return { graceful: false, forced: true, exited: exitedAfterKill };
}
