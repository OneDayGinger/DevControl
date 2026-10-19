/**
 * Loaded before every test file (vitest setupFiles). Guarantees that `npm test` can never
 * reach OpenAI (or anything off-box), even if a real key exists on this machine, and that
 * tests never touch the real per-user GPT budget ledger.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

delete process.env.OPENAI_API_KEY;
delete process.env.DEVCONTROL_GPT_LIVE_TEST;
process.env.DEVCONTROL_GPT_LEDGER_PATH = path.join(
  os.tmpdir(),
  `devcontrol-test-ledger-${process.pid}-${crypto.randomUUID()}.sqlite`,
);

const realFetch = globalThis.fetch;
const blocked: string[] = [];
(globalThis as { __blockedExternalRequests?: string[] }).__blockedExternalRequests = blocked;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') {
    blocked.push(url.href);
    throw new Error(`[test network guard] external request blocked: ${url.origin}`);
  }
  return realFetch(input, init);
}) as typeof fetch;
