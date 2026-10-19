import fs from 'node:fs';
import path from 'node:path';
import { cli, createHome, ROOT, saveState, startDaemon, startNext, STATE_FILE } from './harness';

export default async function globalSetup() {
  if (!fs.existsSync(path.join(ROOT, 'apps', 'dashboard', '.next', 'BUILD_ID'))) {
    throw new Error('Dashboard is not built. Run `npm run dashboard:build` (or `npm run test:ui`).');
  }
  fs.rmSync(STATE_FILE, { force: true });
  const { base, home, repo } = createHome();
  const key = cli(home, 'ui', 'key').stdout.trim();
  cli(home, 'project', 'list');
  const daemonPid = await startDaemon(home);
  const nextPid = await startNext(home);
  saveState({ base, home, repo, daemonPid, nextPid, key });
}
