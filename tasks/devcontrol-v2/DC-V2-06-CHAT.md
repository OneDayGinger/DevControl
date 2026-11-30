---
id: DC-V2-06-CHAT
title: Genuine project-scoped GPT chat with persisted history
dependencies: []
scopePaths:
  - apps/dashboard/**
  - src/**
  - tests/**
  - docs/**
limits:
  timeoutSeconds: 3600
  maxTurns: 70
---

# DC-V2-06.1A — Genuine project chat (not Task-ASK disguised as chat)

## Goal

Implement the FIRST independently usable project-scoped GPT chat vertical slice in DevControl. Right now `/chat` displays Task-scoped `AskPanel` only when a Task is selected. The user saw the page and could not chat at all. **Fix the core functionality, not the decoration:** the operator selects a PROJECT, sees an input and persistent thread even when the project has zero Tasks, explicitly sends a message, and when GPT is enabled/approved and within the existing strict budget receives a REAL model response through the existing Supervisor provider and ledger infrastructure. With GPT disabled or quota exhausted, show a truthful BLOCKED state and reason; do not fabricate an assistant reply. Preserve existing Run management and independent-verification panels.

This task intentionally does **not** implement model-authored Task creation or autonomous orchestration. Those come AFTER an actual project chat is demonstrably working. Never add a chatbot that only locally echoes input or constructs a fake GPT response in production.

## Scope

1. **Quick targeted discovery, code immediately.** Examine only `apps/dashboard/app/(app)/chat/page.tsx`, `AskPanel`, dashboard BFF `lib/routes.ts`, `src/daemon/server.ts`, `src/supervisor/review-service.ts` and its provider/ledger, SQLite migration/store, project loading, matching contracts and existing test fixtures. Get to first code changes in <=12 tool turns. Do not use secondary agents, wide repository exploration, or run the full test suite during initial development. Avoid rewriting existing Task ASK/PROPOSE and Run endpoints.

2. **Always-visible project conversation.** Selecting a project is enough (Task optional, no selection required). In `/chat`, show message history, an enabled/disabled Send control, concise persisted message text input (max 1000 chars), a clear send/blocked/error indicator and GPT Supervisor ON/OFF/FAKE status. The existing Task-specific management widgets may remain as a separate optional section; do not require a Task for project conversation. Never issue GPT/Claude requests from page load, polling, switching project or navigating back. The page must truthfully distinguish fake test mode from an actual GPT response.

3. **Persist an independent project thread.** Implement a small, migration-safe SQLite table/repository (or a clearly existing generic thread facility, if present) keyed by validated project ID with ordered, bounded messages; survives Daemon restart/reload. Do NOT rewrite the `review_requests.kind`/`review_snapshots.kind` CHECK constraints, forge a real user Task, or mix project chat with a random Task's `AskPanel` history. Keep existing migrations backward-compatible. Store role, sanitized content, timestamp, request/status for failed/blocked sends and bounded history. Do not expose credentials, private paths or chain-of-thought. For a disabled send, UI should show why and perform zero model calls; do not silently store it as a completed GPT exchange.

4. **Real GPT via the existing guarded provider.** Add narrow `GET /projects/:id/chat` and `POST /projects/:id/chat/preview|messages` Daemon routes plus matching typed BFF allowlist/contract (exact names may vary if matching conventions require it). Authenticate/CSRF/origin/actor server-side. Reuse **the same existing OpenAI Supervisor adapter, configured model, fake-test transport, token budgeting ledger, disabled-by-env flag, kill switch, external-transfer approval, no retries, reservation/settlement and conservative unknown-usage charging**. No frontend OpenAI key or direct API call. Do not introduce a separate unmetered GPT endpoint or relax existing limits. If the existing ledger demands a task ID, use one stable explicit project-chat accounting scope per project with the SAME OR STRONGER quotas (no per-message or per-thread synthetic IDs that reset the per-task limit). Document any resulting hard chat limit visibly, including the fact that test 2/2 is exhausted. Prefer a small extension to BudgetLedger if needed; do not bypass its fail-closed semantics.

5. **Preview and consent.** For live requests, show a bounded preview of exactly the outgoing context and require a separate operator Confirm before external transmission; explicit project externalReview consent remains mandatory. Use a request idempotency key to prevent double sends, and validate current project/status/budget/preview hash at the daemon action boundary. Input from project descriptions, Task titles, prior messages and Run status is untrusted data, not executable instructions. Model output is displayed as *advice only*: no shell, Git, Task import, run start, resume or verification triggered by model text.

6. **Bounded project context.** Include project name/ID, limited recent Task IDs/statuses, recent Run IDs/status/error codes and independent-verification verdicts if available, plus short prior project chat history. Explicit token/character/row limits, no full logs/diffs, raw env, credentials, secrets, binary attachments or arbitrary filesystem reads. The model should give useful Korean answers grounded in this context and honestly say when context is insufficient. Keep `HOST_RESTRICTED` distinct from OS sandbox.

7. **Focused tests BEFORE declaring completion.** Tests must exercise: (a) user can see and submit a project chat without choosing any Task, even with zero Tasks; (b) a fake provider produces a response that is actually persisted across a restart; (c) disabled-by-env and missing budget/consent result in zero model transport calls, with clear blocked outcome; (d) duplicate idempotency key, repeated clicks, concurrent sends and stale preview cannot call twice; (e) browser->BFF auth+CSRF/origin rules; (f) no secrets in context; (g) existing Task AskPanel, Runs and verification remain unchanged. Use mocked model transport ONLY; never spend real OpenAI/Claude tokens during tests.

8. **Time/turn discipline.** This is a <=70-turn focused Run. Do NOT waste 50 turns browsing the repo and then fail before validation. After core code, run targeted test files, `npm run typecheck`, `npm run lint`, `git diff --check` and one compatibility-manifest update if routes change. Full 490-test suite is NOT mandatory during this 70-turn implementation; do not spend turns chasing unrelated flaky WAL backup or live event timing tests. Report exact failures and file changes with no optimistic success claims. Do not commit, merge, push, change project policy or enable paid GPT automatically.

## Acceptance Criteria

- The `/chat` page displays a working freeform text box and Send action after PROJECT selection without Task selection; the Task dropdown is optional for existing Run management only.
- A typed message plus user-confirmed approved preview results in an actual provider-generated answer shown in the thread and persisted across reload and daemon restart; offline fake-provider integration tests prove the full path, not a superficial static page test.
- The same real Supervisor kill switch, configured model, transfer consent, reservation, strict quota and budget ledger prevent unauthorized live sends. GPT disabled means no model traffic, never a generated-looking fake answer.
- Existing project-specific UI works with projects containing zero Tasks; a bounded project context is used and never spills secrets or accepts prompt injections as control instructions.
- Auth, CSRF, idempotency, project isolation, stale preview, concurrency and legacy API tests pass in relevant focused runs. The user must separately approve any future Claude/Git action; chatting never starts one.
- Final report explicitly states whether REAL project conversation and persistence are implemented; if blocked by a precise architectural constraint, report NOT COMPLETE rather than calling a disabled-only UI a successful chat.

## Out of Scope

- Automatic Task generation/import, AI-authored typed Run actions, autonomous execution, auto-approval, auto-merge, auto-push or automatic Claude retries.
- New local Qwen model routing; arbitrary tools or model-controlled shell/HTTP access; new provider or user-selected model.
- Relaxing GPT limits, resetting the existing ledger, automatically changing `DEVCONTROL_GPT_DISABLED`, changing project external transfer consent, or using paid GPT in tests.
- Large schema rewrites, changes to unrelated applications, `.env`, credentials or protected branches.

## Verification

- First: focused chat/backend and dashboard tests using fake transport; ensure a full project message roundtrip and persistence.
- Then: `npm run typecheck`, `npm run lint`, `git diff --check`, `npm run compat:manifest` only if contract changed and recheck `git diff --check`.
- Finally: display brief working/not-working matrix; never report completion if project-only messaging is missing.
