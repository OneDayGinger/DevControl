import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError } from '../util/errors.js';
import { registerSecret } from '../util/redact.js';
import { CEILINGS, MODE_MODEL } from './policy.js';

/**
 * Supervisor settings. Safe defaults: provider=fake and GPT disabled unless the environment
 * explicitly says otherwise. The API key is held in a non-serializable holder and is never
 * written back into process.env (so Claude child processes cannot inherit it from us).
 */

export type Provider = 'fake' | 'openai';

export class ApiKeyHolder {
  #key: string | undefined;
  constructor(key: string | undefined) {
    this.#key = key && key.trim() ? key.trim() : undefined;
    registerSecret(this.#key);
  }
  get present(): boolean {
    return this.#key !== undefined;
  }
  /** Only the OpenAI adapter calls this. */
  reveal(): string | undefined {
    return this.#key;
  }
  toJSON() {
    return { present: this.present };
  }
}

export type OperationalLimits = {
  rolling24hRequests: number;
  rolling30dRequests: number;
  rolling30dUsd: number;
};

export type SupervisorConfig = {
  provider: Provider;
  /** DEVCONTROL_GPT_DISABLED (default true). Top-level kill switch, wins over everything. */
  disabledByEnv: boolean;
  liveTestOptIn: boolean;
  /** Problems that block every live call (the daemon still runs). */
  configErrors: string[];
  operationalLimits: OperationalLimits;
  ledgerPath: string;
  key: ApiKeyHolder;
};

/** Minimal .env parser: KEY=VALUE lines, optional quotes, # comments. No expansion. */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = (m[2] ?? '').trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '');
    }
    out[m[1] as string] = value;
  }
  return out;
}

/**
 * Explicitly loads `<home>/.env` (only supervisor/automation names). Values already present in
 * the real environment win. Returns a merged view; process.env is NOT modified.
 */
export function supervisorEnv(home: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const file = path.join(home, '.env');
  let fromFile: Record<string, string>;
  try {
    fromFile = parseDotEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    fromFile = {};
  }
  const picked: Record<string, string> = {};
  for (const [k, v] of Object.entries(fromFile)) {
    if (
      k === 'OPENAI_API_KEY' ||
      k.startsWith('DEVCONTROL_GPT_') ||
      k === 'DEVCONTROL_SUPERVISOR_PROVIDER' ||
      k === 'DEVCONTROL_AUTOMATION'
    ) {
      picked[k] = v;
    }
  }
  const merged: NodeJS.ProcessEnv = { ...picked };
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') merged[k] = v;
  return merged;
}

export function defaultLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'DevControl', 'gpt-budget.sqlite');
  }
  const base = env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'devcontrol', 'gpt-budget.sqlite');
}

const bool = (v: string | undefined, dflt: boolean, name: string, errors: string[]): boolean => {
  if (v === undefined || v === '') return dflt;
  if (/^(true|1|yes)$/i.test(v)) return true;
  if (/^(false|0|no)$/i.test(v)) return false;
  errors.push(`${name} must be true or false`);
  return dflt;
};

/** Optional LOWER limit: must be a positive number not above the code ceiling. */
function lowerLimit(env: NodeJS.ProcessEnv, name: string, ceiling: number): number {
  const v = env[name];
  if (v === undefined || v === '') return ceiling;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError(`${name} must be a positive number (got "${v}")`);
  if (n > ceiling) {
    throw new ConfigError(`${name}=${v} exceeds the code ceiling ${ceiling}; limits can only be lowered`);
  }
  return n;
}

export function loadSupervisorConfig(env: NodeJS.ProcessEnv): SupervisorConfig {
  const errors: string[] = [];
  const providerRaw = env.DEVCONTROL_SUPERVISOR_PROVIDER ?? 'fake';
  let provider: Provider = 'fake';
  if (providerRaw === 'fake' || providerRaw === 'openai') provider = providerRaw;
  else errors.push(`DEVCONTROL_SUPERVISOR_PROVIDER must be fake or openai (got "${providerRaw}")`);

  const disabledByEnv = bool(env.DEVCONTROL_GPT_DISABLED, true, 'DEVCONTROL_GPT_DISABLED', errors);

  if (env.DEVCONTROL_GPT_MODEL !== undefined && env.DEVCONTROL_GPT_MODEL !== '') {
    errors.push(
      'DEVCONTROL_GPT_MODEL is no longer supported (ambiguous single model); remove it and use DEVCONTROL_GPT_TEST_MODEL / DEVCONTROL_GPT_OPERATION_MODEL',
    );
  }
  for (const [name, mode] of [
    ['DEVCONTROL_GPT_TEST_MODEL', 'test'],
    ['DEVCONTROL_GPT_OPERATION_MODEL', 'operational'],
  ] as const) {
    const v = env[name];
    if (v !== undefined && v !== '' && v !== MODE_MODEL[mode]) {
      errors.push(`${name} must be ${MODE_MODEL[mode]} (got "${v}")`);
    }
  }
  if (bool(env.DEVCONTROL_GPT_AUTO_REVIEW, false, 'DEVCONTROL_GPT_AUTO_REVIEW', errors)) {
    errors.push('DEVCONTROL_GPT_AUTO_REVIEW=true is not allowed in Phase 3');
  }
  if (bool(env.DEVCONTROL_GPT_RISK_CHECKPOINTS, false, 'DEVCONTROL_GPT_RISK_CHECKPOINTS', errors)) {
    errors.push('DEVCONTROL_GPT_RISK_CHECKPOINTS=true is not allowed in Phase 3');
  }
  if (env.DEVCONTROL_GPT_RETRIES !== undefined && env.DEVCONTROL_GPT_RETRIES !== '0') {
    errors.push('DEVCONTROL_GPT_RETRIES must be 0');
  }

  const op = CEILINGS.operational;
  const operationalLimits: OperationalLimits = {
    rolling24hRequests: lowerLimit(
      env,
      'DEVCONTROL_GPT_OP_MAX_REQUESTS_24H',
      op.rolling24hRequests as number,
    ),
    rolling30dRequests: lowerLimit(
      env,
      'DEVCONTROL_GPT_OP_MAX_REQUESTS_30D',
      op.rolling30dRequests as number,
    ),
    rolling30dUsd: lowerLimit(env, 'DEVCONTROL_GPT_OP_MAX_USD_30D', op.rolling30dUsd as number),
  };

  return {
    provider,
    disabledByEnv,
    liveTestOptIn: env.DEVCONTROL_GPT_LIVE_TEST === 'YES',
    configErrors: errors,
    operationalLimits,
    ledgerPath: env.DEVCONTROL_GPT_LEDGER_PATH
      ? path.resolve(env.DEVCONTROL_GPT_LEDGER_PATH)
      : defaultLedgerPath(env),
    key: new ApiKeyHolder(env.OPENAI_API_KEY),
  };
}
