---
id: DC-V2-06-UI
title: Complete GPT chat dashboard MVP after DC-V2-06 policy-scope conflict
dependencies: []
scopePaths:
  - apps/dashboard/**
  - src/**
  - tests/**
  - docs/**
limits:
  timeoutSeconds: 3600
  maxTurns: 90
---

# DC-V2-06-UI — Complete dashboard chat MVP

## Goal

Complete the actual **browser-facing GPT chat MVP** not delivered by the prior DC-V2-06 Run. The previous Run succeeded at the process level but declined to modify `apps/dashboard/**` because of the global `apps/**` protectedPaths rule. For THIS Run, the operator has temporarily adjusted project policy to permit the existing dashboard directory, within this Task's scope. The protected paths policy is authoritative; if it still blocks dashboard edits, STOP early and report the collision rather than spending further Claude turns. Do not modify paths outside the Task scope or other `apps/**` paths.

Current main contains DC-V2-01..05. The previous DC-V2-06 run added **only** backend routes `POST /api/runs/:id/verify-independent` and `GET /api/runs/:id/verifications` plus tests and docs. They are now committed to main by the operator's preparatory script. The previous Run did NOT build any chat UI, persisted chat, GPT messaging, or Confirm/Cancel. Do not duplicate the verification routes. Reuse existing dashboard auth, Next.js App Router BFF, daemon, supervisor budget/disabled policies, CLI run start/resume and verification flow.

## Scope

1. **Start implementing within first 10–15 turns.** Inspect only the relevant current dashboard pages/layout, auth/BFF utilities, existing OpenAI Supervisor client+ledger, and daemon routes/services. No secondary Explore Agent. No broad repository grep or repeated all-tests before changes. Prefer existing modules and current dependencies. Make a minimal working vertical slice before optional polish.
2. Add one discoverable authenticated dashboard **Chat** page and an actual message input with send, persisted project-scoped conversation (bounded history), clear GPT ON/OFF status and useful read-only project/run state when GPT is disabled. Only operator gestures initiate paid GPT requests, and only when enabled by EXISTING configuration and current budget checks. Never request OpenAI or Claude automatically on mount or refresh.
3. Use existing server-side BFF conventions including CSRF, origin, session and daemon secret handling. Do not send env/secrets, complete logs, private filesystem paths or the daemon bearer token to browser/model. Do not create a generic model-to-shell/HTTP executor.
4. GPT response should be informational with typed proposals at most for an existing Task run, failed Run resume, or independent verification. Display concrete source IDs and proposal status. **No** model-triggered execution. If safe persisted model chat/typed proposals cannot be implemented without a dangerous DB migration, implement the safe read-only status+chat UI, document the missing pieces and do not simulate functionality.
5. Real Confirm/Cancel controls: confirm only one operator-reviewed proposal through existing guarded daemon methods and fresh state checks. Idempotency/concurrency and stale version rejection must be server-side. If a proposed action cannot be safely bound to a current source/version using existing methods, show an explicit BLOCKED/preview-only UI instead of wiring a bypass or calling a CLI wrapper. No automatic Git merge, tasks import, budget reset or automatic retry.
6. True outcomes: independent verify PASS only from independent report; Run success/error_max_turns/FAILED and no verification are distinct. GPT disabled/budget blocked produce no API calls. Test with fake model, not paid API. Scope restricted to `apps/dashboard/**`, `src/**`, `tests/**`, `docs/**`.
7. **Budget time.** Prioritize actual UI above optional service additions and large schema migrations. Use targeted tests while coding. Run typecheck + lint + `git diff --check` when changes stabilize. Run full test suite at most once near completion if time remains; report a truthful incomplete result rather than exhausting turns. No secondary agents.

## Acceptance Criteria

- An authenticated operator can open a **working, visible Chat page** in the existing dashboard, type and submit a message, and see a meaningful response or explicit configuration/disabled status.
- With GPT disabled, chat page/status refresh causes **zero OpenAI/Claude calls**; no fake success messages or hidden automatic calls.
- If enabled, GPT calls use the existing configured client, budget reservation/settlement and model; a fake client test verifies that no bypass or new budget pool is created.
- Project context is allowlisted, bounded and redacted; no arbitrary file/command execution; prompt injection from task/log inputs remains data.
- Where implemented, proposal Confirm and Cancel are real, with fresh server-side validation and idempotency; unsupported actions are visibly BLOCKED, not silently operational.
- Screens distinguish GPT answer, Claude Run status, independent verification report and human approval. No automatic main/push or approval.
- At minimum add tests for chat access/auth, GPT-disabled zero requests, and an actionable existing-project status view; other flows tested according to implemented behavior. No live Claude/OpenAI in tests.
- Final report states exactly which pieces are working and which remain preview-only or blocked.

## Out of Scope

- Automatic Git merge, push, or approval.
- GPT or Claude calls without explicit operator action.
- Modifications to other apps or protected secrets.
- Local Qwen integration.

## Verification

Check `npm run typecheck`, `npm run lint`, targeted dashboard/backend tests, `git diff --check`, and full `npm run test` once only if time allows. Do not repeatedly re-run unrelated flaky WAL tests. Keep API/backend integration safe and backwards-compatible.
