# DC-V2-09 — bounded manual multiplexing foundation

Default operation is unchanged: one active run per project. This phase enables a manually requested, bounded pair of independent Claude runs. It does not materialize a project plan, execute a DAG, auto-retry, auto-merge, auto-approve, or launch a local Qwen worker. Those require the explicit orchestration approval of a later phase.

## Opt-in and operation

Add to the target project's `project.yaml` (choose your own approved limits; merge with any existing `claude` settings, do not duplicate keys):

```yaml
multiplexing:
  maxReservedBudgetUsd: 2
claude:
  maxTurns: 30
  maxBudgetUsd: 1
```

Each imported, independent root task must specify explicit `scopePaths` with portable literal file paths. Optional `contextFiles` declare known read dependencies. They guide exploration; they do not prevent ordinary reads or searches. Example frontmatter:

```yaml
---
id: FEATURE-A
scopePaths: [src/feature-a.ts, tests/feature-a.test.ts]
contextFiles: [src/types.ts]
limits:
  maxTurns: 20
  maxBudgetUsd: 1
---
```

The normal Markdown task sections are still required. The task must have no dependencies in this initial mode. Dependent tasks require explicit integration of predecessor results and later orchestration; `COMPLETED` alone does not imply integration into the Git base. Each task still requires its own explicit start: `devcontrol run start FEATURE-A --parallel` (or check the parallel request box on the task page before confirming). Start the other independent task the same way. A legacy/automation/resume run is never silently switched to this mode.

The pool has at most two active workers and is exclusive to one project while in parallel mode; other projects cannot start until both workers are terminal. This conservative first implementation avoids cross-project repo aliases and shared-host contention. SQLite admission atomically reserves scopes, the pinned Git base and the sum of native CLI spend ceilings. The reservation is a concurrent exposure cap, **not** a cumulative spend cap or exact billing guarantee; a later explicitly started worker reserves new budget. Claude's native spend ceiling is estimated. No automatic retries. The worker owns a separate worktree; its final recorded changes must stay inside declared write paths, including rename sources. Snapshot creation also checks the persisted reservation. Declared read/write intersections are checked, but undeclared reads and semantic integration conflicts remain possible. Worktrees are not security sandboxes; no live lock on arbitrary host writes is promised.

Independent verification admits at most one running report per DevControl SQLite database. If busy, it returns a conflict with the owning run; inspect it and explicitly retry later. Existing same-run stale-report recovery applies; a stale report on another run must be resolved on its owning run first. This is admission control, not an automatic verification queue, and it does not serialize arbitrary shell commands/tests executed by agents themselves. Use isolated ports/databases for shared service tests. No automatic combined-tree test or merge is performed. Do integration verification before promoting any result.

## Rationale and metrics

- Anthropic power user tips: independent sessions/worktrees can accelerate independent work: https://support.claude.com/en/articles/14554000-claude-code-power-user-tips
- Anthropic SDLC playbook: use separate worktrees for separate file scopes: https://claude.com/resources/articles/the-ai-native-sdlc-playbook?lang=ko
- Community observations: simultaneous builds/tests compete for shared CPU/RAM, and individually green branches can still fail when combined: https://www.reddit.com/r/ClaudeCode/comments/1uvysm6/best_practices_for_running_multiple_coding_agents/ ; https://www.reddit.com/r/ClaudeCode/comments/1xcy4a6/running_multiple_claude_code_agents_on_one_repo_i/

Start with two workers, not a presumed optimal number. Measure end-to-end verified tasks/hour, cost per verified task, and integration failures against sequential runs before raising concurrency. Real-provider throughput, billing and performance have not been validated by the offline tests.
