# Phase 5 — Reliability, Security & Release Readiness

기준 명세: DC-P5-SPEC-v1. 실행·검토·승인 권한은 바꾸지 않았고(INV-01~14 유지), 신뢰성 기능은 기존 데몬 안의 작은
서비스로 추가했습니다(별도 워커·브로커·DB 없음).

## 구성 요소

| 작업                  | 위치                                                                                       | 요약                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| P5-01 기준선          | `docs/phase5-baseline.md`, `docs/compatibility-manifest.json`, `src/reliability/compat.ts` | 미커밋 상태 기록, 계약 manifest + drift 테스트                                                                         |
| P5-02 Doctor          | `src/reliability/doctor.ts`, `devcontrol doctor`, `GET /api/ops/doctor`                    | PASS/WARN/BLOCK + 원인 코드 + 조치. 쓰기·모델 호출 없음                                                                |
| P5-03 실행 경계       | `src/isolation/*`                                                                          | HOST_RESTRICTED(샌드박스 아님 명시) / ISOLATED(Docker, 자체 검증 필수), staging export·검증 import, 실행별 attestation |
| P5-04 프로세스·자원   | `src/reliability/process-guardian.ts`, `resource-guard.ts`                                 | PID+시작 시각 소유권, 격리 probe, 디스크/DB/이벤트/workspace/프로세스 한도                                             |
| P5-05 Git 무결성      | `src/automation/candidates.ts`, `src/reliability/integrity.ts`                             | ref→commit→tree·조상 검증, CAS 경합 409, worktree preview/remove, handoff(출력만)                                      |
| P5-06 백업            | `src/backup/backup.ts`                                                                     | Online Backup API, git bundle, manifest 해시, 새 홈 복원, 암호화 export, 장부 high-water                               |
| P5-07 복구            | `src/reliability/recovery.ts`, `devcontrol recovery`                                       | 시작 시 사고 기록(dedupe), 미검증 PID kill 금지, 크래시 예약 즉시 소진, 후보 ref 멱등 채택                             |
| P5-08 이벤트·저장     | `ExecutionService.appendEvents`, migration 5                                               | 이벤트 한도 → 가시적 경고 후 중지, DB 한도 → 신규 거부, 삭제 없음                                                      |
| P5-09 보안 회귀       | `docs/security-model.md`                                                                   | 비밀 비노출·경로 공격 테스트                                                                                           |
| P5-10 운영 UI         | `apps/dashboard/app/(app)/operations`                                                      | 상태·격리 경고·사고·진단·무결성·백업(복원은 CLI만)                                                                     |
| P5-11 Fault injection | `src/reliability/failpoints.ts`, `tests/fixtures/fault-injection/daemon.ts`                | 운영 빌드에서 켤 방법 없음(주입 전용)                                                                                  |
| P5-12 Soak            | `tests/integration/phase5-chaos.test.ts`                                                   | 50k 이벤트 재생, 반복 flood + 재접속 뷰어                                                                              |
| P5-13 패키징·문서     | `docs/operations.md`, `backup-restore.md`, `troubleshooting.md`, `release-checklist.md`    |                                                                                                                        |
| P5-14 릴리스 게이트   | `docs/phase5-release-report.md`, `scripts/claude-smoke.ts`                                 | 수동 실기기 스모크는 이중 opt-in                                                                                       |

API v5(`GET /api/health`의 `apiVersion: 5`)는 `/api/ops/*`만 추가했고 v1–v4는 그대로입니다. REST로 restore, 임의 PID
kill, git prune/merge는 제공하지 않습니다.

## 동작 변경 (의도적)

- 데몬 재시작 복구는 더 이상 프로세스 이름(`node`/`claude`)으로 kill하지 않습니다. 기록된 PID+시작 시각이 일치할 때만
  종료하고, 재사용·검증 불가 PID는 사고로 남깁니다.
- DELEGATED 자동화는 검증된 ISOLATED 프로파일이 필요합니다(이 Windows PC에서는 실행되지 않음 → `NEEDS_HUMAN`).
- 예산 장부와 anchor가 어긋나거나 장부가 기록된 high-water보다 작으면 `LEDGER_UNAVAILABLE`.
- 승격 CAS 경합의 패자는 500이 아니라 409(`APPROVED_TIP_CHANGED`).
- `stop_reason` 컬럼(v1 스키마)은 그대로 두고, 자원 한도 중지는 `FAILED` + `errorCode: RESOURCE_LIMIT`로 기록합니다.

## 수락 매트릭스 → 테스트

| ID                 | 테스트                                                                    |
| ------------------ | ------------------------------------------------------------------------- |
| 01                 | 기존 Phase 0–4 전체 (`npm test`, `npm run test:ui`)                       |
| 02, 03, 04, 05, 06 | `phase5-reliability.test.ts` › P5-02 doctor                               |
| 07, 08, 09, 10, 11 | `phase5-reliability.test.ts` › P5-03 execution boundary                   |
| 12, 15, 16         | `phase5-reliability.test.ts` › P5-04                                      |
| 13, 30             | `phase5-chaos.test.ts` › hard daemon kill (+ AUTO-32)                     |
| 14                 | `execution.test.ts` › recovery kills only a verified orphan …             |
| 17–21              | `phase5-reliability.test.ts` › P5-05                                      |
| 22–26              | `phase5-backup.test.ts` › P5-06                                           |
| 27, 28, 29         | `phase5-chaos.test.ts` › failpoints                                       |
| 31, 38             | `phase5-chaos.test.ts` › events under load (`npm run test:soak`로 장시간) |
| 32                 | `daemon-api.test.ts` › slow SSE consumer (Phase 2)                        |
| 33                 | `phase5-reliability.test.ts` › event quota / DB size                      |
| 34                 | `tests/unit/reliability.test.ts` (경로 규칙, 링크) + P5-E2E-09/11         |
| 35                 | `phase5-reliability.test.ts` › secrets                                    |
| 36                 | `e2e/phase5-operations.spec.ts` OPS-UI-03 + UI-E2E-12/13/14               |
| 37                 | `phase5-reliability.test.ts` › duplicate backups + AUTO-36                |
| 39                 | `phase5-backup.test.ts` › install and upgrade                             |
| 40                 | `phase5-backup.test.ts` › rehearsal                                       |

보조: SQLite I/O 오류 주입(`event.append`), 장부 되감기 unit, 자원 설정 하한, 호환 manifest.
