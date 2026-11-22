/**
 * DC-V2-02: pure, dependency-free command classification shared by two consumers that cannot
 * both depend on compiled TypeScript output:
 *   - src/runner/pretool-guard.ts (the daemon, via tsx/ts-node at dev time or dist/ once built)
 *   - src/runner/pretool-guard-hook.mjs (spawned directly by the Claude CLI as a PreToolUse hook;
 *     it runs under plain `node`, so it cannot import .ts sources)
 * Kept as plain JS (typed by the sibling guard-core.d.mts) so both sides import the exact same
 * algorithm instead of two copies that could silently drift apart.
 *
 * This module never decides to ALLOW anything — its only two outcomes are `deny` (a
 * representative, confidently-misused command) and `pass` (defer to Claude Code's own
 * permission system, which still prompts/allows/denies independently of this result).
 */

/** @typedef {'test'|'typecheck'|'network'|'unsafe-git'|'outside-workspace'} DeniedIntent */

/**
 * @typedef {Object} GuardPolicy
 * @property {string[]} allowedTools
 * @property {string[]} disallowedTools
 * @property {Record<string, boolean>} npmScripts
 */

const NO_ALTERNATIVE = 'no approved alternative';

/** Splits on top-level &&, ||, ;, | and newlines — never inside a quoted string. */
export function splitShellSegments(command) {
  const segments = [];
  let buf = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      buf += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      buf += c;
      continue;
    }
    if ((c === '&' && command[i + 1] === '&') || (c === '|' && command[i + 1] === '|')) {
      segments.push(buf);
      buf = '';
      i++;
      continue;
    }
    if (c === ';' || c === '|' || c === '\n') {
      segments.push(buf);
      buf = '';
      continue;
    }
    buf += c;
  }
  segments.push(buf);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Whitespace tokenizer that honors a single leading quoted token (Windows paths with spaces). */
export function tokenize(segment) {
  const s = segment.trim();
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '"' || s[i] === "'") {
      const quote = s[i];
      let j = i + 1;
      let buf = '';
      while (j < s.length && s[j] !== quote) {
        buf += s[j];
        j++;
      }
      tokens.push(buf);
      i = j + 1;
    } else {
      let j = i;
      while (j < s.length && !/\s/.test(s[j])) j++;
      tokens.push(s.slice(i, j));
      i = j;
    }
  }
  return tokens;
}

/** Normalizes a program token: strips directory parts, .exe/.cmd/.bat, lowercases. */
export function programBase(token) {
  const base = token.replace(/^.*[\\/]/, '');
  return base.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

const RULES = [
  {
    intent: 'test',
    reason: '`npm test` invokes the test lifecycle script, but this run\'s allow-pattern requires the approved `npm run test` spelling.',
    test: (p0, p1) => p0 === 'npm' && p1 === 'test',
  },
  {
    intent: 'test',
    reason: '`npx vitest` bypasses the project\'s approved npm script scoping.',
    test: (p0, p1) => p0 === 'npx' && (p1 === 'vitest' || p1 === 'jest' || p1 === 'mocha' || p1 === 'ava'),
  },
  {
    intent: 'test',
    reason: 'Calling the test runner binary directly bypasses the project\'s approved npm script scoping.',
    test: (p0) => p0 === 'vitest' || p0 === 'jest' || p0 === 'mocha' || p0 === 'ava',
  },
  {
    intent: 'typecheck',
    reason: '`npx tsc` bypasses the project\'s approved npm script scoping.',
    test: (p0, p1) => p0 === 'npx' && p1 === 'tsc',
  },
  {
    intent: 'typecheck',
    reason: 'Calling the tsc binary directly bypasses the project\'s approved npm script scoping.',
    test: (p0) => p0 === 'tsc',
  },
  {
    intent: 'network',
    reason: 'Outbound network access is not part of this run\'s approved tooling.',
    test: (p0) => p0 === 'curl' || p0 === 'wget',
  },
  // Unsafe Git operations are checked separately and ALWAYS denied, even when a
  // broad Bash allow-pattern accidentally matches. No rule here can override them.
];

/** Find the Git subcommand after supported global options (including git -C path). */
function gitSubcommand(tokens) {
  if (programBase(tokens[0] ?? '') !== 'git') return undefined;
  let i = 1;
  while (i < tokens.length) {
    const arg = tokens[i].toLowerCase();
    if (['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--path-format'].includes(arg)) {
      if (i + 1 >= tokens.length) return undefined;
      i += 2;
      continue;
    }
    if (['--bare', '--no-pager', '-p', '--paginate', '--no-replace-objects', '--no-optional-locks', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs'].includes(arg) ||
        /^(?:-c.+|--(?:git-dir|work-tree|namespace|config-env|path-format)=.+)$/.test(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) return undefined; // Unknown grammar: delegate to Claude's own permissions.
    return { command: arg, args: tokens.slice(i + 1).map((token) => token.toLowerCase()) };
  }
  return undefined;
}

function unsafeGitReason(tokens) {
  const git = gitSubcommand(tokens);
  if (git?.command === 'push') return 'Pushing from a run worktree is never permitted.';
  if (git?.command === 'reset' && git.args.includes('--hard'))
    return '`git reset --hard` can destroy uncommitted work and is never permitted.';
  return undefined;
}

function collapseWhitespace(s) {
  return s.trim().replace(/\s+/g, ' ');
}

function patternInner(pattern) {
  const m = /^Bash\((.*)\)$/.exec(pattern);
  return m ? m[1] : undefined;
}

function bashPatternMatches(pattern, command) {
  const inner = patternInner(pattern);
  if (inner === undefined) return false;
  if (inner === '*') return true;
  if (inner.endsWith(':*')) {
    const prefix = inner.slice(0, -2);
    return command === prefix || command.startsWith(prefix + ' ');
  }
  return command === inner;
}

/** True when some pattern (Bash(...) form) specifically covers this literal, normalized command. */
export function isAllowedByPattern(patterns, command) {
  return patterns.some((p) => bashPatternMatches(p, command));
}

export function isDeniedByPattern(patterns, command) {
  return patterns.some((p) => bashPatternMatches(p, command));
}

/** Only ever returns an npm-run alternative that is both a real script and specifically allowed. */
function alternativeFor(intent, policy) {
  const candidates = intent === 'test' ? ['test'] : intent === 'typecheck' ? ['typecheck', 'type-check'] : [];
  for (const name of candidates) {
    if (!policy.npmScripts?.[name]) continue;
    const command = `npm run ${name}`;
    if (isDeniedByPattern(policy.disallowedTools ?? [], command)) continue;
    if (isAllowedByPattern(policy.allowedTools ?? [], command)) return command;
  }
  return NO_ALTERNATIVE;
}

/**
 * Classifies one Bash tool_input.command string against the project's own policy.
 * Returns `{ action: 'pass' }` for anything not on the small, representative denylist below —
 * that is the overwhelming majority of commands, and they are left entirely to Claude Code's
 * own permission system (prompt/allow/deny), unmodified.
 * @param {string} rawCommand
 * @param {GuardPolicy} policy
 */
export function classifyCommand(rawCommand, policy) {
  if (typeof rawCommand !== 'string' || rawCommand.trim() === '') return { action: 'pass' };
  const segments = splitShellSegments(rawCommand);
  for (const seg of segments) {
    const tokens = tokenize(seg);
    if (tokens.length === 0) continue;
    const p0 = programBase(tokens[0]);
    const p1 = tokens[1] !== undefined ? tokens[1].toLowerCase() : undefined;
    // Never let a permissive allow-pattern bypass destructive Git restrictions.
    const gitReason = unsafeGitReason(tokens);
    if (gitReason) return {
      action: 'deny', intent: 'unsafe-git', reason: gitReason,
      alternative: NO_ALTERNATIVE, fingerprint: `unsafe-git:${p0}`,
    };
    const rule = RULES.find((r) => r.test(p0, p1, tokens));
    if (!rule) continue;
    const normalized = collapseWhitespace(seg);
    if (isAllowedByPattern(policy.allowedTools ?? [], normalized) && !isDeniedByPattern(policy.disallowedTools ?? [], normalized)) {
      // Only non-destructive representative rules may be bypassed by an explicit allow-pattern.
      continue;
    }
    return {
      action: 'deny',
      intent: rule.intent,
      reason: rule.reason,
      alternative: alternativeFor(rule.intent, policy),
      fingerprint: `${rule.intent}:${p0}:${p1 ?? ''}`,
    };
  }
  return { action: 'pass' };
}
