/**
 * TEST-ONLY daemon entry for fault injection (P5-11). Not part of the product: the production
 * entry (src/daemon/main.ts) has no way to enable failpoints.
 *
 * argv: <failpoint> [hits-before-crash=1]
 * When the failpoint is reached for the N-th time the process kills itself without any cleanup
 * (SIGKILL / TerminateProcess) — the closest thing to a power cut a test can do.
 * Env FAULT_TRANSPORT_LOG: if set, the OpenAI SDK uses a fake transport that appends one line per
 * request to this file (so the test can prove no request is ever re-sent).
 */
import fs from 'node:fs';
import { loadConfig } from '../../../src/config/schema.js';
import { Daemon } from '../../../src/daemon/server.js';
import type { FailpointName } from '../../../src/reliability/failpoints.js';
import { loadSupervisorConfig, supervisorEnv } from '../../../src/supervisor/config.js';
import { FakeSupervisorAdapter } from '../../../src/supervisor/fake-adapter.js';
import { silentLogger } from '../../../src/util/logger.js';
import { fakeOpenAI, solReview } from '../../supervisor-helpers.js';

const [name, countArg] = process.argv.slice(2) as [FailpointName, string | undefined];
let remaining = Number(countArg ?? '1');
const log = process.env.FAULT_TRANSPORT_LOG;
const transport = fakeOpenAI({ output: solReview('PASS_RECOMMENDATION') });
const fetchLogged: typeof fetch = async (input, init) => {
  if (log) fs.appendFileSync(log, `${new Date().toISOString()}\n`);
  return transport.fetch(input, init);
};

const config = loadConfig(process.env);
await Daemon.start({
  config,
  logger: silentLogger,
  env: process.env,
  supervisor: loadSupervisorConfig(supervisorEnv(config.home, process.env)),
  fakeSupervisor: new FakeSupervisorAdapter({ slowMs: 2000 }),
  openaiFetch: fetchLogged,
  automationEnabled: true,
  automationTickMs: 150,
  failpoints: (fp) => {
    if (fp !== name) return;
    remaining--;
    if (remaining > 0) return;
    fs.writeFileSync(`${config.dataDir}/failpoint-hit`, fp);
    process.kill(process.pid, 'SIGKILL');
  },
});
setInterval(() => {}, 1 << 30);
