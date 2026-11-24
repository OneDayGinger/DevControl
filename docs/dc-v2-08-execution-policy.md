# DC-V2-08: bounded execution policy

## Quality before aggressive optimization

Use approved task scope, acceptance criteria and short navigation hints; do not force a narrow read allow-list, reduced thinking, or a low output-token ceiling. Keep existing protected paths, tool permissions, denial guard and isolation. Allow focused permitted self-checks; avoid repeated full suites. Independent verification remains a separately requested action, not an assumed success or a new automatic AI call.

The `devcontrol-v2` self-development profile has an initial emergency ceiling of 40 native agentic turns and USD 3 estimated spend per run. These are provisional engineering choices, not empirically optimal settings or targets. Existing other project profiles are unchanged. Adjust deliberately before a new approved run if real measured completion rates show the cap is too small. The effective ceilings are the minimum of project, approved Task and optional internal request bounds. Manual resume is a new run and needs its own approved budget; this is not a cumulative plan spend ledger. The native CLI `--max-budget-usd` is based on estimated cost and can overshoot; it is not an invoice guarantee. No auto retries, auto resumes, auto model invocation, or merges are added.

## Task metadata example

```yaml
limits:
  maxTurns: 25
  maxBudgetUsd: 2.0
scopePaths: [src/runner/prompt.ts]
contextFiles: [src/runner/prompt.ts, src/domain/task.ts]
```

`contextFiles` is a navigation hint from the immutable imported spec, not an authorization to read a protected secret or to write a file. Existing scope verification continues to apply. Preflight rejects definite protected-scope contradictions (literal targets or a wholly protected directory tree); ambiguous glob intersections are not all solved. Runtime file-protection and verification remain necessary.

Repeated identical failed Bash command/result pairs produce one advisory warning after three consecutive failures. Other completed actions reset the count. No automatic stop on this heuristic, no guessed turn counting from tool calls, no new per-tool subprocess, no additional model call. The existing policy-denial circuit breaker remains unchanged. Native CLI limit exits become `CLAUDE_TURN_LIMIT` or `CLAUDE_BUDGET_LIMIT` while retaining FAILED status and worktree; inspect/verify the changes or use existing explicitly confirmed checkpoint resume. The monitor is deliberately conservative and does not detect all stalls.

## Evidence and follow-up

- Official Claude Code practices: https://code.claude.com/docs/en/best-practices
- Native CLI flags and estimated budget caveats: https://code.claude.com/docs/en/cli-reference
- Actual CI/context report: https://www.reddit.com/r/ClaudeCode/comments/1xroq2g/agents_waiting_on_ci_were_31_of_my_claude_code/
- Community workflow discussion: https://www.reddit.com/r/ClaudeCode/comments/1qd64xx/tdd_workflows_with_claude_code_whats_actually/
- GitHub report on mismatched turn counting: https://github.com/anthropics/claude-code-action/issues/1795

Measure independent PASS rate, estimated cost per verified task, time-to-verified-result, limit exits and manual interventions. Compare similar tasks before changing ceilings. Community anecdotes do not establish a universally optimal cap. Plan materialization, approved aggregate reservations, model routing, native/Qwen execution and multiplexing are later stages.
