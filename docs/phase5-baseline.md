# Phase 5 기준선 감사 (P5-01)

> 작성 시점: Phase 5 착수 직후 (2026-10-18). 이 문서는 **사실 기록**이며 저장소 상태를 바꾸지 않았습니다.
> 커밋·stash·reset은 하지 않았습니다. 기준점 확정(첫 커밋)은 사람이 검토한 뒤 직접 수행해야 합니다.

## 1. 저장소 상태

| 항목                      | 값                                                                                      |
| ------------------------- | --------------------------------------------------------------------------------------- |
| 브랜치                    | `main` (커밋 없음 — `git log` 실패: "does not have any commits yet")                    |
| 추적되지 않은 최상위 항목 | 23개 (`src/`, `apps/`, `tests/`, `e2e/`, `docs/`, 설정 파일 등 Phase 0–4 전체가 미커밋) |
| 서브모듈                  | 없음                                                                                    |
| worktree                  | 메인 1개(`C:/dev/DevControl`)만. 테스트 worktree는 임시 디렉터리에서 생성·정리됨        |
| 런타임                    | Node.js 22.20.0, Git 2.37.0.windows.1, Claude Code 2.1.234 (Windows 11)                 |
| 격리 도구                 | Docker 없음, WSL 배포판 없음 → ISOLATED 프로파일은 이 PC에서 **검증 불가**              |

**권고:** 첫 커밋 전에 `data/`, `.env`, `backups/`가 `.gitignore`에 포함되어 있는지 사람이 확인하세요(현재 `.gitignore`가 이를 제외하도록 작성되어 있음).

## 2. Phase 4 종료 시점 테스트 스냅샷

`npm test` 264개, `npm run test:ui` 23개, lint/typecheck/format/build 통과, 실제 OpenAI 호출 0회 (Phase 4 보고).
Phase 5 착수 후 같은 명령으로 재확인한 뒤 진행했습니다(회귀 없음).

## 3. 계약 요약

기계가 읽는 요약: [`compatibility-manifest.json`](compatibility-manifest.json) — Daemon 라우트, BFF 허용 목록, CLI 명령,
마이그레이션별 테이블, GPT 비용 정책(모델·상한). `tests/unit/compat.test.ts`가 코드와 대조하며, v1–v4 경로가 사라지거나
restore/merge/prune/kill 같은 민감 경로가 API에 생기면 실패합니다. 계약을 의도적으로 바꿀 때만 `npm run compat:manifest`.

## 4. 구현됨 / Phase 5에서 추가 / 검증되지 않은 주장

| 영역          | Phase 0–4에 이미 있음                                       | Phase 5에서 추가                                                      | 검증되지 않은 주장 (이 PC 기준)                          |
| ------------- | ----------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------- |
| 프로세스 종료 | taskkill /T(Windows), 프로세스 그룹(POSIX), graceful→forced | PID + **OS 시작 시각** 소유권 기록, 이름 기반 kill 제거, 격리 probe   | POSIX 프로세스 그룹 동작은 Linux에서 미실행              |
| 데몬 crash    | Windows에서 Claude가 함께 종료됨을 E2E-06이 관찰            | `doctor`의 실측 probe (job object kill-on-close)                      | 다른 Windows 정책/버전에서는 재확인 필요                 |
| 실행 경계     | 환경변수 allow-list, Claude 권한 규칙                       | HOST_RESTRICTED/ISOLATED 분리, staging 입출력 검증, Docker 어댑터     | **Docker ISOLATED는 이 PC에서 실행·검증되지 않음**       |
| 저장          | append-only 트리거, WAL                                     | 마이그레이션 5, 사전 스냅샷, 자원 한도                                | —                                                        |
| 백업          | 없음                                                        | Online Backup API, Git bundle, 검증, 새 홈 복원, 암호화 반출          | 별도 매체 보관 절차는 사람이 수행                        |
| GPT 예산 장부 | marker(ledgerId)                                            | high-water mark(홈 marker + 장부 옆 anchor), 크래시 시 예약 즉시 소진 | 새 홈 + 장부 디렉터리 통째 되감기는 탐지 불가(잔여 위험) |
| 실제 Claude   | 수동 실행 가능                                              | `npm run smoke:claude` (이중 opt-in)                                  | **실행하지 않음** (사람 승인 필요)                       |
