/**
 * P3-06 BudgetGuard: policy ceilings, atomic reservation, rolling windows, persistence,
 * fail-closed ledger handling, cross-process races.
 */
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BudgetLedger, type ReservationRequest } from '../../src/supervisor/budget-guard.js';
import { anchorPathFor } from '../../src/supervisor/budget-guard.js';
import { loadSupervisorConfig, parseDotEnv } from '../../src/supervisor/config.js';
import {
  assertModelForMode,
  BlockedError,
  CEILINGS,
  GLOBAL_LIFETIME_USD,
  MODE_MODEL,
  reservationUsd,
} from '../../src/supervisor/policy.js';
import { ConfigError } from '../../src/util/errors.js';
import { ROOT, rmrf, tempDir } from '../helpers.js';

const OP_LIMITS = { rolling24hRequests: 3, rolling30dRequests: 30, rolling30dUsd: 2 };
const DAY = 24 * 3600 * 1000;

let dir: string;
let now: number;
let ledgerPath: string;
let markerPath: string;
const open = (create = true) =>
  BudgetLedger.open(ledgerPath, { create, markerPath, now: () => now }) as BudgetLedger;

beforeEach(() => {
  dir = tempDir();
  now = Date.parse('2026-10-17T00:00:00Z');
  ledgerPath = path.join(dir, 'state', 'gpt-budget.sqlite');
  markerPath = path.join(dir, 'home', 'data', 'gpt-ledger.json');
});
afterEach(() => rmrf(dir));

const op = (over: Partial<ReservationRequest> = {}): ReservationRequest => ({
  mode: 'operational',
  model: MODE_MODEL.operational,
  requestKind: 'REVIEW',
  projectId: 'p',
  taskId: `t-${Math.random()}`,
  runId: `r-${Math.random()}`,
  inputTokens: 16_000,
  maxOutputTokens: 1600,
  ...over,
});
const expectBlocked = (fn: () => unknown, reason: string) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BlockedError);
    expect((err as BlockedError).reason).toBe(reason);
    return;
  }
  throw new Error(`expected ${reason}`);
};
/** Reserve + settle (counts as one request at its reserved cost). */
const spend = (l: BudgetLedger, r: ReservationRequest) => l.consume(l.reserve(r, OP_LIMITS).id);

describe('policy', () => {
  it('pins one model per mode and rejects cross-use, Astra/old Sol and unknown prices', () => {
    expect(() => assertModelForMode('test', 'gpt-6-luna')).not.toThrow();
    expect(() => assertModelForMode('operational', 'gpt-6.1-sol')).not.toThrow();
    for (const [mode, model] of [
      ['test', 'gpt-6.1-sol'],
      ['operational', 'gpt-6-luna'],
      ['operational', 'gpt-6-astra'],
      ['operational', 'gpt-6-sol'],
      ['test', 'gpt-7'],
    ] as const) {
      expect(() => assertModelForMode(mode, model)).toThrow(BlockedError);
    }
  });

  it('reserves conservatively within the per-request caps (spec §2.4 numbers)', () => {
    expect(reservationUsd('gpt-6.1-sol', 16_000, 1600)).toBeCloseTo(0.096, 6);
    expect(reservationUsd('gpt-6.1-sol', 16_000, 1600)).toBeLessThanOrEqual(
      CEILINGS.operational.perRequestUsd,
    );
    expect(reservationUsd('gpt-6-luna', 8000, 1200)).toBeCloseTo(0.0028, 6);
    expect(2 * reservationUsd('gpt-6-luna', 8000, 1200)).toBeLessThanOrEqual(CEILINGS.test.lifetimeUsd);
    expect(() => reservationUsd('gpt-unknown', 1, 1)).toThrow(/PRICE_UNKNOWN/);
  });
});

describe('supervisor config', () => {
  it('defaults to fake + disabled, and never auto-switches because a key exists', () => {
    const c = loadSupervisorConfig({ OPENAI_API_KEY: 'sk-test-abcdefghijklmnop' });
    expect(c.provider).toBe('fake');
    expect(c.disabledByEnv).toBe(true);
    expect(c.key.present).toBe(true);
    expect(JSON.stringify(c)).not.toContain('sk-test-abcdefghijklmnop');
  });

  it('reports model/mode misconfiguration and the legacy single-model variable', () => {
    const c = loadSupervisorConfig({
      DEVCONTROL_GPT_TEST_MODEL: 'gpt-6.1-sol',
      DEVCONTROL_GPT_OPERATION_MODEL: 'gpt-6-astra',
      DEVCONTROL_GPT_MODEL: 'gpt-6-luna',
      DEVCONTROL_GPT_AUTO_REVIEW: 'true',
      DEVCONTROL_GPT_RETRIES: '2',
      DEVCONTROL_SUPERVISOR_PROVIDER: 'gpt',
    });
    expect(c.configErrors.join('\n')).toMatch(/TEST_MODEL must be gpt-6-luna/);
    expect(c.configErrors.join('\n')).toMatch(/OPERATION_MODEL must be gpt-6.1-sol/);
    expect(c.configErrors.join('\n')).toMatch(/DEVCONTROL_GPT_MODEL is no longer supported/);
    expect(c.configErrors.join('\n')).toMatch(/AUTO_REVIEW/);
    expect(c.configErrors.join('\n')).toMatch(/RETRIES must be 0/);
    expect(c.configErrors.join('\n')).toMatch(/PROVIDER/);
  });

  it('allows lowering limits but refuses to raise them or accept junk', () => {
    expect(
      loadSupervisorConfig({ DEVCONTROL_GPT_OP_MAX_REQUESTS_24H: '1' }).operationalLimits.rolling24hRequests,
    ).toBe(1);
    expect(() => loadSupervisorConfig({ DEVCONTROL_GPT_OP_MAX_REQUESTS_24H: '4' })).toThrow(ConfigError);
    expect(() => loadSupervisorConfig({ DEVCONTROL_GPT_OP_MAX_USD_30D: '2.5' })).toThrow(/ceiling/);
    expect(() => loadSupervisorConfig({ DEVCONTROL_GPT_OP_MAX_REQUESTS_30D: 'NaN' })).toThrow(ConfigError);
    expect(() => loadSupervisorConfig({ DEVCONTROL_GPT_OP_MAX_REQUESTS_30D: '0' })).toThrow(ConfigError);
  });

  it('parses .env files without expanding or exporting anything', () => {
    expect(parseDotEnv('# c\nOPENAI_API_KEY="sk-x y"\nA=1 # comment\nexport B=two\nbad line')).toEqual({
      OPENAI_API_KEY: 'sk-x y',
      A: '1',
      B: 'two',
    });
  });
});

describe('BudgetLedger', () => {
  it('SUP-E2E-11: test mode allows exactly 2 requests ever; the third is refused before sending', () => {
    let l = open();
    const t = { mode: 'test' as const, model: MODE_MODEL.test, requestKind: 'LIVE_TEST' as const, inputTokens: 8000, maxOutputTokens: 1200 };
    l.settle(l.reserve(t, OP_LIMITS).id, { inputTokens: 5000, outputTokens: 500 });
    l.close();
    now += 90 * DAY; // date change does not reset it
    l = open();
    l.consume(l.reserve(t, OP_LIMITS).id);
    expectBlocked(() => l.reserve(t, OP_LIMITS), 'QUOTA_EXHAUSTED');
    expect(l.meters(OP_LIMITS).test).toMatchObject({ requests: 2, requestLimit: 2 });
  });

  it('SUP-E2E-13: oversize input/output never gets a reservation', () => {
    const l = open();
    expectBlocked(() => l.reserve({ mode: 'test', model: MODE_MODEL.test, requestKind: 'LIVE_TEST', inputTokens: 8001, maxOutputTokens: 1200 }, OP_LIMITS), 'INPUT_LIMIT');
    expectBlocked(() => l.reserve(op({ maxOutputTokens: 1601 }), OP_LIMITS), 'OUTPUT_LIMIT');
    expect(l.list()).toHaveLength(0);
  });

  it('SUP-E2E-14: operational 24h limit is 3; the 4th is blocked until the window rolls', () => {
    const l = open();
    for (let i = 0; i < 3; i++) spend(l, op());
    expectBlocked(() => l.reserve(op(), OP_LIMITS), 'QUOTA_EXHAUSTED');
    now += DAY + 1;
    expect(() => spend(l, op())).not.toThrow();
  });

  it('SUP-E2E-15: 30 requests per rolling 30 days (with small requests under the $2 cap)', () => {
    const l = open();
    const small = { inputTokens: 1000, maxOutputTokens: 200 }; // ~$0.008 each
    for (let i = 0; i < 30; i++) {
      if (i > 0 && i % 3 === 0) now += DAY + 1;
      spend(l, op(small));
    }
    now += DAY + 1;
    expectBlocked(() => l.reserve(op(small), OP_LIMITS), 'QUOTA_EXHAUSTED');
    expect(l.meters(OP_LIMITS).operational.last30d).toBe(30);
  });

  it('SUP-E2E-16: two GPT requests per task in total (reviews and questions alike)', () => {
    const l = open();
    spend(l, op({ taskId: 'T', requestKind: 'REVIEW' }));
    spend(l, op({ taskId: 'T', requestKind: 'ASK', runId: undefined }));
    expectBlocked(() => l.reserve(op({ taskId: 'T', requestKind: 'PROPOSE', runId: undefined }), OP_LIMITS), 'QUOTA_EXHAUSTED');
  });

  it('one GPT review per run', () => {
    const l = open();
    spend(l, op({ runId: 'R' }));
    expectBlocked(() => l.reserve(op({ runId: 'R' }), OP_LIMITS), 'QUOTA_EXHAUSTED');
  });

  it('dollar caps: $2 per 30 days, then $4 per project, then $5 lifetime; global never exceeded', () => {
    const l = open();
    /** Spends max-size requests (3 per day) until a dollar cap blocks; returns that block. */
    const drain = (projectId: string) => {
      now += DAY + 1; // the 24h request limit spans projects; start on a fresh day
      let count = 0;
      for (;;) {
        try {
          spend(l, op({ projectId }));
          count++;
          if (count % 3 === 0) now += DAY + 1;
        } catch (err) {
          expect((err as BlockedError).reason, (err as BlockedError).detail + ' after ' + count).toBe('BUDGET_EXHAUSTED');
          return { count, detail: (err as BlockedError).detail };
        }
      }
    };
    // 20 x $0.096 = $1.92; the 21st would exceed $2.00 within 30 days (spec §2.4).
    expect(drain('p')).toEqual({ count: 20, detail: expect.stringMatching(/30-day budget \$2/) });
    now += 31 * DAY;
    expect(drain('p').detail).toMatch(/30-day budget \$2/); // project p at $3.84
    now += 31 * DAY;
    expect(drain('p')).toEqual({ count: 1, detail: expect.stringMatching(/project budget \$4/) }); // $3.936 + 0.096 > $4
    expect(drain('other').detail).toMatch(/operational lifetime budget \$5/);
    expect(l.meters(OP_LIMITS).operational.usdLifetime).toBeLessThanOrEqual(5);
    expect(l.meters(OP_LIMITS).global.usd).toBeLessThanOrEqual(GLOBAL_LIFETIME_USD);
  });

  it('settles at most the reservation, keeps unknown-usage requests fully charged, and rows are immutable', () => {
    const l = open();
    const a = l.reserve(op(), OP_LIMITS);
    const settled = l.settle(a.id, { inputTokens: 1000, outputTokens: 300 });
    expect(settled.estimatedUsedUsd).toBeCloseTo(0.005, 6);
    expect(() => l.consume(a.id)).toThrow(/already SETTLED/);
    const b = l.reserve(op(), OP_LIMITS);
    expect(l.consume(b.id).status).toBe('CONSUMED');
    const c = l.reserve(op(), OP_LIMITS);
    expect(l.release(c.id).status).toBe('RELEASED');
    expect(l.meters(OP_LIMITS).operational.last24h).toBe(2); // released one does not count
    const raw = (l as unknown as { db: { prepare(s: string): { run(...a: unknown[]): void } } }).db;
    expect(() => raw.prepare('DELETE FROM reservations').run()).toThrow(/permanent/);
    expect(() => raw.prepare("UPDATE reservations SET reserved_usd = 0 WHERE id = ?").run(a.id)).toThrow(/settled/);
  });

  it('concurrency 1: a second request is refused while one is in flight; crashes are recovered as spent', () => {
    const l = open();
    const a = l.reserve(op(), OP_LIMITS);
    expectBlocked(() => l.reserve(op(), OP_LIMITS), 'QUOTA_EXHAUSTED');
    now += 10 * 60 * 1000;
    expect(l.recoverStale()).toBe(1);
    expect(l.get(a.id)?.status).toBe('CONSUMED');
  });

  it('SUP-E2E-21: limits survive reopening (daemon restart)', () => {
    let l = open();
    spend(l, op());
    spend(l, op());
    l.close();
    l = open(false);
    expect(l.meters(OP_LIMITS).operational.last24h).toBe(2);
    expect(l.meters(OP_LIMITS).operational.lifetime).toBe(2);
  });

  it('SUP-E2E-22: a missing or corrupt ledger after activation fails closed and is never re-created', () => {
    const l = open();
    spend(l, op());
    l.close();
    fs.rmSync(ledgerPath);
    fs.rmSync(`${ledgerPath}-wal`, { force: true });
    fs.rmSync(`${ledgerPath}-shm`, { force: true });
    expectBlocked(() => open(true), 'LEDGER_UNAVAILABLE');
    expect(fs.existsSync(ledgerPath)).toBe(false);

    fs.writeFileSync(ledgerPath, 'this is not a database');
    expectBlocked(() => open(true), 'LEDGER_UNAVAILABLE');
    // Phase 5: deleting the ledger AND the home marker is still detected by the anchor file.
    fs.rmSync(ledgerPath);
    fs.rmSync(markerPath);
    expectBlocked(() => open(true), 'LEDGER_UNAVAILABLE');
    // A different, valid ledger does not match the marker either.
    fs.rmSync(ledgerPath, { force: true });
    fs.rmSync(anchorPathFor(ledgerPath));
    open(true).close();
    fs.writeFileSync(markerPath, JSON.stringify({ ledgerId: 'someone-else', ledgerPath, createdAt: 'x' }));
    expectBlocked(() => open(false), 'LEDGER_UNAVAILABLE');
  });

  it('SUP-E2E-17: racing processes never exceed the test quota', async () => {
    open().close();
    const script = path.join(dir, 'race.mjs');
    const mod = new URL(`file:///${path.join(ROOT, 'src/supervisor/budget-guard.ts').replace(/\\/g, '/')}`).href;
    fs.writeFileSync(
      script,
      `import { BudgetLedger } from ${JSON.stringify(mod)};
       const l = BudgetLedger.open(process.argv[2], { create: false, markerPath: process.argv[3] });
       let ok = 0;
       for (let i = 0; i < 25; i++) {
         try { const r = l.reserve({ mode: 'test', model: 'gpt-6-luna', requestKind: 'LIVE_TEST', inputTokens: 100, maxOutputTokens: 100 }, { rolling24hRequests: 3, rolling30dRequests: 30, rolling30dUsd: 2 }); l.consume(r.id); ok++; } catch {}
       }
       process.send(ok); l.close();`,
    );
    const counts = await Promise.all(
      [1, 2, 3, 4].map(
        () =>
          new Promise<number>((resolve) => {
            const child = fork(script, [ledgerPath, markerPath], { execArgv: ['--import', 'tsx'], cwd: ROOT });
            child.on('message', (m) => resolve(Number(m)));
          }),
      ),
    );
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
    expect(open(false).meters(OP_LIMITS).test.requests).toBe(2);
  }, 60_000);
}); // prettier-ignore
