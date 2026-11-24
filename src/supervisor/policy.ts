/**
 * GPT Supervisor cost/permission policy (DC-P3-SPEC-v3 §2). These are CODE CEILINGS:
 * environment variables may only lower them, never raise them. Changing a number here is
 * a deliberate, reviewed code change.
 */

export const POLICY_VERSION = 'dc-p3-v3/2026-10-17';
export const PRICE_TABLE_VERSION = 'openai-standard/2026-10-17';

export type SupervisorMode = 'test' | 'operational';

/** The ONLY model each mode may use. No fallback, no promotion, no cross-use. */
export const MODE_MODEL: Readonly<Record<SupervisorMode, string>> = {
  test: 'gpt-6-luna',
  operational: 'gpt-6.1-sol',
};

/** Explicitly forbidden even if someone adds them to a table by mistake. */
export const FORBIDDEN_MODELS = ['gpt-6-astra', 'gpt-6-sol'];

/** USD per 1M tokens, Standard processing. Unknown model => no price => call blocked. */
export const PRICES: Readonly<Record<string, { inputPerMillion: number; outputPerMillion: number }>> = {
  'gpt-6-luna': { inputPerMillion: 0.1, outputPerMillion: 0.5 },
  'gpt-6.1-sol': { inputPerMillion: 2.0, outputPerMillion: 10.0 },
};

export const RESERVATION_SAFETY_FACTOR = 2;
export const MINIMUM_RESERVATION_USD = 0.001;

export type ModeCeilings = {
  maxInputTokens: number;
  maxOutputTokens: number;
  perRequestUsd: number;
  lifetimeRequests: number;
  lifetimeUsd: number;
  concurrency: number;
  /** operational only */
  rolling24hRequests?: number;
  rolling30dRequests?: number;
  rolling30dUsd?: number;
  perTaskRequests?: number;
  perProjectUsd?: number;
  perRunReviews?: number;
};

export const CEILINGS: Readonly<Record<SupervisorMode, ModeCeilings>> = {
  test: {
    maxInputTokens: 8000,
    maxOutputTokens: 1200,
    perRequestUsd: 0.005,
    lifetimeRequests: 2,
    lifetimeUsd: 0.01,
    concurrency: 1,
  },
  operational: {
    maxInputTokens: 16_000,
    maxOutputTokens: 1600,
    perRequestUsd: 0.12,
    lifetimeRequests: 60,
    lifetimeUsd: 5.0,
    concurrency: 1,
    rolling24hRequests: 3,
    rolling30dRequests: 30,
    rolling30dUsd: 2.0,
    perTaskRequests: 2,
    perProjectUsd: 4.0,
    perRunReviews: 1,
  },
};

/** Test + Operational share one real key, so one global lifetime cap applies to both. */
export const GLOBAL_LIFETIME_USD = 5.01;

export const REQUEST_TIMEOUT_MS = 60_000;
export const REASONING_EFFORT = 'low' as const;

export const BLOCK_REASONS = [
  'GPT_DISABLED',
  'FAKE_ONLY',
  'KEY_MISSING',
  'AUTH_REJECTED',
  'MODEL_NOT_ALLOWED',
  'EXTERNAL_TRANSFER_DENIED',
  'INPUT_LIMIT',
  'OUTPUT_LIMIT',
  'BUDGET_EXHAUSTED',
  'QUOTA_EXHAUSTED',
  'LEDGER_UNAVAILABLE',
  'PRICE_UNKNOWN',
] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

export class BlockedError extends Error {
  constructor(
    readonly reason: BlockReason,
    readonly detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = 'BlockedError';
  }
}

/** Verifies that `model` is exactly the model of `mode`. Throws BlockedError otherwise. */
export function assertModelForMode(mode: SupervisorMode, model: string): void {
  if (FORBIDDEN_MODELS.includes(model)) {
    throw new BlockedError('MODEL_NOT_ALLOWED', `${model} is forbidden`);
  }
  if (MODE_MODEL[mode] !== model) {
    throw new BlockedError(
      'MODEL_NOT_ALLOWED',
      `${mode} mode only allows ${MODE_MODEL[mode]} (got ${model})`,
    );
  }
  if (!PRICES[model]) throw new BlockedError('PRICE_UNKNOWN', `no price for ${model}`);
}

/** Worst-case reservation for a request (input tokens are an upper bound, see token-counter). */
export function reservationUsd(model: string, inputTokens: number, maxOutputTokens: number): number {
  const price = PRICES[model];
  if (!price) throw new BlockedError('PRICE_UNKNOWN', `no price for ${model}`);
  const worst = (inputTokens * price.inputPerMillion + maxOutputTokens * price.outputPerMillion) / 1_000_000;
  return Math.max(worst * RESERVATION_SAFETY_FACTOR, MINIMUM_RESERVATION_USD);
}

export function usageUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = PRICES[model];
  if (!price) throw new BlockedError('PRICE_UNKNOWN', `no price for ${model}`);
  return (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000;
}
