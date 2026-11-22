#!/usr/bin/env node
/**
 * DC-V2-02 PreToolUse hook, invoked directly by the Claude Code CLI (via `--settings`) once per
 * Bash tool call, before it runs. Reads one JSON object on stdin (the CLI's PreToolUse payload),
 * decides `deny` or stays silent (pass-through to Claude Code's own permission system), and never
 * decides `allow` — this process only ever narrows what already would have been prompted/denied,
 * it never grants anything Claude Code's own --allowedTools/--disallowedTools would not have.
 *
 * Runs standalone under plain `node` (no TypeScript, no project build step): it is spawned by the
 * Claude CLI as a child process, not by DevControl's own tsx/compiled runtime, so it only imports
 * the plain-JS guard-core.mjs sitting next to it.
 *
 * Failure policy: ANY problem (missing env, unreadable policy, malformed stdin, unknown tool) is
 * treated as "say nothing" (exit 0, empty stdout) — i.e. defer to Claude Code's existing
 * permission checks. This is fail-open for this additional guard, NOT a security boundary;
 * it never authorizes a command otherwise denied by Claude Code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { classifyCommand } from './guard-core.mjs';

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function appendDenial(guardDir, record) {
  try {
    fs.appendFileSync(path.join(guardDir, 'denials.jsonl'), JSON.stringify(record) + '\n', { encoding: 'utf8' });
  } catch {
    // Best effort only: a failed audit write must never block or crash the hook.
  }
}

function main() {
  const guardDir = process.env.DEVCONTROL_GUARD_DIR;
  const runId = process.env.DEVCONTROL_RUN_ID ?? '';
  if (!guardDir) return; // Guard not wired for this run: say nothing.
  let input;
  try {
    input = JSON.parse(readStdin());
  } catch {
    return; // Malformed hook input: never interpreted as a grant, just say nothing.
  }
  if (!input || typeof input !== 'object') return;
  if (input.tool_name !== 'Bash') return;
  const command = input.tool_input && input.tool_input.command;
  if (typeof command !== 'string') return;

  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(path.join(guardDir, 'policy.json'), 'utf8'));
  } catch {
    return; // Can't load policy safely: pass through rather than guess.
  }
  if (!policy || !Array.isArray(policy.allowedTools) || !Array.isArray(policy.disallowedTools) ||
      !policy.npmScripts || typeof policy.npmScripts !== 'object') return;

  let decision;
  try {
    decision = classifyCommand(command, policy);
  } catch {
    return; // A classifier bug must never become a denial (or a grant) by accident.
  }
  // A genuinely loaded policy and a completed Bash classification mean the hook was invoked.
  try {
    fs.writeFileSync(path.join(guardDir, 'hook-invoked.marker'), '', { flag: 'wx' });
  } catch {
    // Already exists or unavailable: never allow on the basis of this marker.
  }
  if (!decision || decision.action !== 'deny') return;

  const reasonText = `${decision.reason} Approved alternative: ${decision.alternative}.`;
  appendDenial(guardDir, {
    ts: new Date().toISOString(),
    runId,
    intent: decision.intent,
    reason: decision.reason,
    alternative: decision.alternative,
    fingerprint: decision.fingerprint,
    toolName: 'Bash',
  });
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reasonText,
      },
    }),
  );
}

try {
  main();
} catch {
  // Never throw out of a hook invocation: an uncaught exception must not break the CLI turn.
}
process.exit(0);
