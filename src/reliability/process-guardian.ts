import { execFile, spawn } from 'node:child_process';
import { isProcessAlive } from '../runner/process-manager.js';

/**
 * Process ownership (P5-04/P5-07). A run's process is identified by PID **and** OS start time;
 * a live PID whose start time differs (or cannot be read) is never killed — PIDs are reused.
 */

function exec(cmd: string, args: string[], timeoutMs = 15_000): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
        resolve({ code: err ? 1 : 0, stdout: String(stdout ?? '') });
      });
    } catch {
      resolve({ code: 1, stdout: '' });
    }
  });
} // prettier-ignore

const ps = (script: string) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);

/** OS start time of a process in epoch ms, or undefined when it cannot be determined. */
export async function processStartTime(pid: number): Promise<number | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'win32') {
    const r = await ps(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() }`);
    const n = Number(r.stdout.trim());
    return r.code === 0 && Number.isFinite(n) && n > 0 ? n : undefined;
  }
  const r = await exec('ps', ['-o', 'lstart=', '-p', String(pid)]);
  const t = Date.parse(r.stdout.trim());
  return r.code === 0 && Number.isFinite(t) ? t : undefined;
} // prettier-ignore

/** Start times are compared with tolerance (second resolution on POSIX `ps`, clock skew). */
export const START_TIME_TOLERANCE_MS = 2000;

export type Ownership =
  | { state: 'GONE' }
  | { state: 'OWNED'; startedAtMs: number }
  | { state: 'REUSED'; recordedMs?: number; actualMs: number }
  | { state: 'UNVERIFIABLE'; reason: string };

/** Decides whether a recorded run process is still the very same OS process. */
export async function verifyOwnership(pid: number, recordedStartMs: number | undefined): Promise<Ownership> {
  if (!isProcessAlive(pid)) return { state: 'GONE' };
  const actual = await processStartTime(pid);
  if (actual === undefined) return { state: 'UNVERIFIABLE', reason: 'start time of the live process cannot be read' };
  if (recordedStartMs === undefined) return { state: 'UNVERIFIABLE', reason: 'no start time was recorded for the run process' };
  if (Math.abs(actual - recordedStartMs) <= START_TIME_TOLERANCE_MS) return { state: 'OWNED', startedAtMs: actual };
  return { state: 'REUSED', recordedMs: recordedStartMs, actualMs: actual };
} // prettier-ignore

/** Number of processes in the tree rooted at `pid` (including it), or undefined if unknown. */
export async function processTreeSize(pid: number): Promise<number | undefined> {
  const r =
    process.platform === 'win32'
      ? await ps('Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }')
      : await exec('ps', ['-A', '-o', 'pid=,ppid=']);
  if (r.code !== 0) return undefined;
  const children = new Map<number, number[]>();
  for (const line of r.stdout.split(/\r?\n/)) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (!a || b === undefined || Number.isNaN(b)) continue;
    const list = children.get(b) ?? [];
    list.push(a);
    children.set(b, list);
  }
  let n = 0;
  const seen = new Set<number>();
  const stack = [pid];
  while (stack.length) {
    const p = stack.pop() as number;
    if (seen.has(p)) continue;
    seen.add(p);
    n++;
    stack.push(...(children.get(p) ?? []).filter((c) => c !== p));
  }
  return n;
}

export type Containment = {
  platform: string;
  /** How a run's process tree is owned/terminated on this platform. */
  mechanism: 'PROCESS_GROUP' | 'JOB_OBJECT_KILL_ON_CLOSE' | 'TASKKILL_TREE';
  /** True only when the probe observed descendants dying with their owner. */
  verified: boolean;
  detail: string;
};

/**
 * Live probe: a disposable Node process starts a grandchild, the probe hard-kills the Node
 * process only, then checks whether the grandchild died with it (Windows: libuv job object with
 * KILL_ON_JOB_CLOSE; POSIX: the detached process group is signalled). Never assumed.
 */
export async function probeContainment(timeoutMs = 8000): Promise<Containment> {
  const win = process.platform === 'win32';
  const script = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{stdio:'ignore'});process.stdout.write(String(c.pid)+'\\n');setInterval(()=>{},1e9);";
  const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, detached: !win });
  const grandchild = await new Promise<number | undefined>((resolve) => {
    const t = setTimeout(() => resolve(undefined), timeoutMs);
    parent.stdout.once('data', (d: Buffer) => {
      clearTimeout(t);
      resolve(Number(String(d).trim()) || undefined);
    });
    parent.once('error', () => resolve(undefined));
  });
  const cleanup = async () => {
    if (grandchild && isProcessAlive(grandchild)) {
      if (win) await exec('taskkill', ['/PID', String(grandchild), '/F']);
      else {
        try {
          process.kill(grandchild, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
  };
  if (!grandchild || !parent.pid) {
    parent.kill();
    await cleanup();
    return { platform: process.platform, mechanism: win ? 'TASKKILL_TREE' : 'PROCESS_GROUP', verified: false, detail: 'probe could not start' };
  }
  if (win) await exec('taskkill', ['/PID', String(parent.pid), '/F']); // the parent only, no /T
  else {
    try {
      process.kill(-parent.pid, 'SIGKILL'); // the group, as stopProcessTree does
    } catch {
      parent.kill('SIGKILL');
    }
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isProcessAlive(grandchild)) await new Promise((r) => setTimeout(r, 100));
  const died = !isProcessAlive(grandchild);
  await cleanup();
  if (win) {
    return died
      ? { platform: 'win32', mechanism: 'JOB_OBJECT_KILL_ON_CLOSE', verified: true, detail: 'a descendant died when its Node owner was force-killed (job object kill-on-close observed); stop also uses taskkill /T /F' }
      : { platform: 'win32', mechanism: 'TASKKILL_TREE', verified: false, detail: 'descendants survive their owner on this host; only taskkill /T (parent-PID walk) is available' };
  }
  return died
    ? { platform: process.platform, mechanism: 'PROCESS_GROUP', verified: true, detail: 'signalling the detached process group ended the descendant' }
    : { platform: process.platform, mechanism: 'PROCESS_GROUP', verified: false, detail: 'a descendant survived its process group signal (it may have changed group)' };
} // prettier-ignore
