# DevControl v1.0 릴리스 보고서 (후보 `1.0.0-rc.1`)

> 판정: **자동 게이트 PASS / 릴리스 승인 대기**. `RELEASE_READY`는 아래 수동 항목과 사람의 최종 결정 후에만 선언합니다.
> 커밋·태그·merge·push는 하지 않았습니다(저장소에 아직 커밋이 없음 — `docs/phase5-baseline.md`).

## 1. 자동 게이트 (2026-10-18, Windows 11, Node.js 22.20.0)

| 게이트                                                  | 결과                                                                                                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`                                              | 26 파일, 315 테스트 통과 (Phase 0–4 전체 + Phase 5)                                                                                                  |
| `npm run test:ui`                                       | 대시보드 빌드 + Playwright 26 통과 (Phase 5 운영 화면 3 포함)                                                                                        |
| `npm run lint` / `typecheck` / `format:check` / `build` | 모두 통과                                                                                                                                            |
| 외부 네트워크                                           | 0 — `tests/setup/no-network.ts`가 비-loopback fetch를 차단·기록하고 각 통합 테스트가 빈 목록을 단언. OpenAI 호출은 가짜 transport, Claude는 Fake CLI |
| 실제 GPT / 실제 Claude 호출                             | 0 / 0                                                                                                                                                |

재현: `npm test && npm run test:ui && npm run lint && npm run typecheck && npm run format:check && npm run build`.
장시간 soak: `DEVCONTROL_SOAK_ROUNDS=40 DEVCONTROL_SOAK_EVENTS=20000 npm run test:soak` (기본 실행은 짧은 버전).

## 2. 수락 매트릭스

P5-E2E-01~40 전부 자동 테스트로 매핑·통과 — `docs/phase5-reliability.md`의 표 참조. 주의할 해석:

- **09/10/11 (샌드박스)**: 시뮬레이션 경계(`tests/fixtures/isolation.ts`)로 DevControl이 직접 통제하는 부분(최소화된 입력,
  격리 env/home, 검증된 import, 링크·경로 거부)만 증명합니다. **OS 수준 격리(절대 경로 쓰기 차단 등)는 증명하지 않습니다.**
- **38 (soak)**: 자동 테스트는 3라운드 × 8,000 이벤트 + 재접속 뷰어. 명세의 1–2시간 soak는 실행하지 않았습니다.
- **31**: 50,000 이벤트 재생, 커서 재접속 무중복·무누락, 힙 증가 < 200MB 단언.

## 3. 플랫폼별 상태

| 플랫폼             | 모드                            | 상태                                                                               |
| ------------------ | ------------------------------- | ---------------------------------------------------------------------------------- |
| Windows 11 (이 PC) | HOST_RESTRICTED                 | **검증됨** (자동 테스트, 프로세스 트리 종료, job object kill-on-close probe 통과)  |
| Windows 11         | ISOLATED                        | 미지원/미검증 (Docker·WSL 배포판 없음). DELEGATED 자동화는 이 PC에서 실행되지 않음 |
| WSL2 / Linux       | HOST_RESTRICTED (프로세스 그룹) | **미검증** (실행 환경 없음)                                                        |
| WSL2 / Linux       | ISOLATED (rootless Docker)      | **미검증** — 어댑터와 자체 검증 코드만 존재                                        |

## 4. 수동 항목 (미수행 — 사람 결정 필요)

| 항목                             | 상태                                                                                                                                                                              | 방법                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| MANUAL-01 실제 Claude CLI 스모크 | 1차(2026-10-19) **FAIL**: 임시 경로의 Windows 8.3 짧은 이름(`ONEDAY~1`)을 Claude Code가 차단해 `error_max_turns`(run2 중지·main 불변은 정상). 경로 정규화 수정 후 **재실행 필요** | `DEVCONTROL_CLAUDE_SMOKE=YES npm run smoke:claude -- --confirm-real-claude` |
| MANUAL-02 WSL2/Linux 격리        | 미실행 (환경 없음)                                                                                                                                                                | `docs/operations.md` 실행 경계 설정                                         |
| MANUAL-03 사람 제어 실습         | 미실행                                                                                                                                                                            | 대시보드 stop-now / GPT Disable / 위임 철회 / 승인 / 승격                   |
| MANUAL-04 복원 리허설 (실제 홈)  | 미실행 (자동 테스트로는 통과)                                                                                                                                                     | `docs/backup-restore.md` 리허설                                             |
| MANUAL-05 실제 Sol 1회           | 선택, 미실행                                                                                                                                                                      | 필수 아님                                                                   |

## 5. 이번 단계의 동작 변경

- 재시작 복구가 프로세스 **이름**으로 kill하지 않음(PID+시작 시각 검증). 미검증 PID는 사고로만 기록.
- DELEGATED는 검증된 ISOLATED에서만 실행.
- 예산 장부 high-water 검사 추가 — 실제 홈의 기존 장부(2건)는 점검 시 정상(`LEDGER_OK`)으로 열렸고, marker/anchor에
  high-water가 기록되었습니다.
- 실제 홈의 DB는 아직 스키마 v3입니다. 다음 데몬 시작 때 v5로 올라가며 직전에 `devcontrol.db.pre-v5.bak`이 생깁니다
  (이 스냅샷이 업그레이드 직전 상태를 보존합니다. 업그레이드 후 `devcontrol backup create --confirm`으로 첫 백업을 만드세요).

## 6. 잔여 위험

1. HOST_RESTRICTED는 보안 샌드박스가 아님 — Claude가 실행한 명령은 사용자 권한으로 동작.
2. 새 홈 + 장부 디렉터리를 **함께** 과거로 되돌리면 장부 되감기를 탐지할 수 없음.
3. Windows의 자손 프로세스 종료는 libuv job object(관찰됨)와 taskkill /T에 의존 — 다른 Windows 정책에서는 doctor probe로 재확인.
4. Docker ISOLATED의 네트워크는 `bridge`에서 제한되지 않음(명시됨).
5. 백업은 로컬에서 소유자 전용 ACL로 보호되지만 디스크 암호화는 사용자의 책임. 외부 반출은 암호화 export만.
