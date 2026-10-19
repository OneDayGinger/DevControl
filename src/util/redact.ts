/**
 * Secret redaction applied to everything DevControl persists or logs
 * (events, stderr, error messages, daemon logs).
 *
 * Three layers:
 *  1. Field names that denote credentials (string values only, so `input_tokens: 42` is kept).
 *  2. Well-known secret value shapes (Anthropic/OpenAI/GitHub/AWS/Slack keys, bearer tokens, PEM keys).
 *  3. Literal values of secret-looking environment variables registered at startup.
 */

export const REDACTED = '[REDACTED]';

const SECRET_KEY_PATTERN =
  /(^|[_-])(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|passphrase|authorization|cookie|set[_-]?cookie|credentials?|private[_-]?key)$/i;

const VALUE_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

const SECRET_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

const registeredSecrets = new Set<string>();

/** Registers a literal secret value that must never appear in stored data. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 8) registeredSecrets.add(value);
}

/** Registers values of environment variables whose names look secret. */
export function registerSecretsFromEnv(env: NodeJS.ProcessEnv): void {
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_ENV_NAME.test(name)) registerSecret(value);
  }
}

export function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

export function redactString(input: string): string {
  let out = input;
  for (const secret of registeredSecrets) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  for (const pattern of VALUE_PATTERNS) {
    out = out.replace(pattern, (match, scheme?: string) =>
      typeof scheme === 'string' && /^(bearer|basic)$/i.test(scheme) ? `${scheme} ${REDACTED}` : REDACTED,
    );
  }
  return out;
}

/** Deep-copies a JSON-like value with secrets masked. */
export function redactValue<T>(value: T): T {
  return redactInner(value, 0) as T;
}

function redactInner(value: unknown, depth: number): unknown {
  if (depth > 64) return '[TRUNCATED: too deep]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redactInner(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = typeof v === 'string' && isSecretKey(k) && v.length > 0 ? REDACTED : redactInner(v, depth + 1);
    }
    return out;
  }
  return value;
}
