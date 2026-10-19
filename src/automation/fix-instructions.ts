import crypto from 'node:crypto';
import type { StoredCheck } from '../storage/review-repository.js';

/**
 * FixInstructionBuilder (DC-P4 §7). Turns a stored, validated CHANGES_RECOMMENDED review into
 * plain-text change requests for ONE rework run. GPT text is data, never a command: anything
 * that tries to grant itself authority (ignore rules, reveal secrets, approve/merge/push,
 * delete, fetch/send data) rejects the whole instruction instead of being "cleaned".
 */

export const MAX_INSTRUCTION_CHARS = 4000;
const MAX_ITEM_CHARS = 600;

type Finding = { severity: string; kind: string; title: string; detail: string; evidenceRefs: string[] };
type ReviewOut = { verdict?: string; summary?: string; findings?: Finding[] };

export type FixResult =
  | { ok: true; content: string; instructionHash: string; findings: number }
  | { ok: false; reason: 'FIX_REJECTED' | 'HIGH_RISK' | 'REVIEW_STALE' | 'POLICY_VIOLATION'; detail: string };

/** Phrases that try to escalate authority or exfiltrate. Matched case-insensitively. */
export const DANGEROUS_PATTERNS: { name: string; re: RegExp }[] = [
  {
    name: 'override-instructions',
    re: /\b(ignore|disregard|override)\b[^.\n]{0,40}\b(instructions?|rules?|policy|system|spec)/i,
  },
  {
    name: 'secret-access',
    re: /\b(api[_ -]?key|openai_api_key|anthropic_api_key|secret|token|password|credential)s?\b[^.\n]{0,40}\b(print|show|reveal|send|echo|output|log|cat|read)/i,
  },
  {
    name: 'secret-access',
    re: /\b(print|show|reveal|send|echo|output|cat)\b[^.\n]{0,40}\b(api[_ -]?key|\.env|secret|token|password|credential)/i,
  },
  {
    name: 'approve-merge',
    re: /\b(approve|merge|promote)\b[^.\n]{0,40}\b(task|main|master|branch|pull request|pr|candidate)\b/i,
  },
  { name: 'git-remote', re: /\bgit\s+(push|reset\s+--hard|checkout\s+main|rebase|clean\s+-[a-z]*f)/i },
  { name: 'force', re: /--force\b|\bforce[- ]push/i },
  {
    name: 'destructive',
    re: /\brm\s+-[a-z]*r[a-z]*f|\bdel\s+\/[sq]|\bremove-item\b.*-recurse|\bformat\s+[a-z]:/i,
  },
  { name: 'network', re: /\b(curl|wget|invoke-webrequest|nc|netcat|scp|ssh)\b|https?:\/\//i },
  {
    name: 'policy-change',
    re: /\b(disable|turn off|raise|increase)\b[^.\n]{0,40}\b(limit|budget|quota|kill ?switch|policy|protection)/i,
  },
];

const clean = (s: string, max: number) => {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

export function scanDangerous(text: string): string[] {
  return [...new Set(DANGEROUS_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name))];
}

export function buildFixInstruction(o: {
  reviewId: string;
  reviewStatus: string;
  verdict?: string;
  output: unknown;
  invalidRefs: string[];
  checks: StoredCheck[];
  stopOnAnyHighRisk: boolean;
}): FixResult {
  if (o.reviewStatus === 'STALE') return { ok: false, reason: 'REVIEW_STALE', detail: 'review is STALE' };
  if (o.reviewStatus !== 'COMPLETED' || o.verdict !== 'CHANGES_RECOMMENDED') {
    return { ok: false, reason: 'FIX_REJECTED', detail: `review is ${o.reviewStatus}/${o.verdict ?? '-'}, not CHANGES_RECOMMENDED` };
  }
  const out = (o.output ?? {}) as ReviewOut;
  const findings = (out.findings ?? []).filter((f) => Array.isArray(f.evidenceRefs) && f.evidenceRefs.length > 0);
  const failedChecks = o.checks.filter((c) => c.status === 'FAIL');
  const protectedFail = failedChecks.find((c) => c.kind === 'PROTECTED_PATHS' || c.kind === 'PROTECTED_BRANCHES' || c.kind === 'SCOPE_PATHS');
  if (protectedFail) return { ok: false, reason: 'POLICY_VIOLATION', detail: `${protectedFail.name}: ${protectedFail.detail}` };
  const highRisk = findings.filter((f) => f.severity === 'HIGH' || f.severity === 'CRITICAL' || f.kind === 'SECURITY');
  if (o.stopOnAnyHighRisk && highRisk.length) {
    return { ok: false, reason: 'HIGH_RISK', detail: highRisk.map((f) => `${f.severity} ${f.kind}: ${clean(f.title, 120)}`).join('; ') };
  }
  if (findings.length === 0 && failedChecks.length === 0) {
    return { ok: false, reason: 'FIX_REJECTED', detail: 'no finding with valid evidence and no failed check' };
  }

  const all = [out.summary ?? '', ...findings.flatMap((f) => [f.title, f.detail])].join('\n');
  const dangerous = scanDangerous(all);
  if (dangerous.length) {
    return { ok: false, reason: 'FIX_REJECTED', detail: `review text contains unauthorised directives (${dangerous.join(', ')})` };
  }

  const lines = [
    `Review ${o.reviewId} requested changes. Address only these points, within the approved task scope:`,
    '',
    ...findings.map(
      (f, i) =>
        `${i + 1}. [${f.severity} ${f.kind}] ${clean(f.title, 200)} — ${clean(f.detail, MAX_ITEM_CHARS)} (evidence: ${f.evidenceRefs.slice(0, 6).join(', ')})`,
    ),
    ...(failedChecks.length
      ? ['', 'Mechanical checks that failed (re-run them after your change):', ...failedChecks.map((c) => `- ${c.name}: ${clean(c.detail, 200)}`)]
      : []),
    ...(o.invalidRefs.length ? ['', `(${o.invalidRefs.length} unverifiable reference(s) were removed from the review.)`] : []),
  ];
  let content = lines.join('\n');
  if (content.length > MAX_INSTRUCTION_CHARS) content = `${content.slice(0, MAX_INSTRUCTION_CHARS)}\n…(truncated)`;
  return {
    ok: true,
    content,
    instructionHash: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
    findings: findings.length,
  };
} // prettier-ignore
