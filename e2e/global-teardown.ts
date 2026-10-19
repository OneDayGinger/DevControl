import fs from 'node:fs';
import { killTree, readDaemonInfo, state, STATE_FILE } from './harness';

export default async function globalTeardown() {
  if (!fs.existsSync(STATE_FILE)) return;
  const s = state();
  const info = readDaemonInfo(s.home);
  for (const pid of [s.nextPid, s.daemonPid, info?.pid]) if (pid) killTree(pid);
  await new Promise((r) => setTimeout(r, 500));
  if (!process.env.KEEP_E2E_HOME) {
    try {
      fs.rmSync(s.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      /* temp dir; ignore */
    }
  }
  fs.rmSync(STATE_FILE, { force: true });
}
