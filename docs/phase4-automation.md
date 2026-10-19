# Phase 4 — Supervised Automation Loop 운영 문서

> 계획(plan)은 **Claude Run 시작 → 결정론적 검사 → 후보 snapshot → (사람 동의 또는 범위 제한 위임) GPT 리뷰 →
> 최대 1회 재작업 → 사람 승인 → 사람 승격 → 다음 작업**을 반복합니다. 자동화는 Task 승인, Git merge, main 변경,
> 명세 수정, 한도 증가를 **절대** 하지 않습니다. 불확실하면 `NEEDS_HUMAN`/`PAUSED`로 멈춥니다.
> 기준 명세: DC-P4-SPEC-v1.

## 1. 기본 상태

| 항목                    | 기본값                                                            |
| ----------------------- | ----------------------------------------------------------------- |
| `DEVCONTROL_AUTOMATION` | `off` — 계획 초안·미리보기는 가능, **활성화/재개 불가**           |
| 새 계획의 모드          | `OFF` (조회만 가능, 실행 불가)                                    |
| GPT 자동 호출           | 0회 (GUIDED는 매 리뷰마다 사람이 manifest 확인 후 요청)           |
| Phase 3 한도            | 그대로 적용 (변경 불가). 계획 한도는 그보다 낮게만 설정 가능      |
| 데몬 재시작             | 진행 중이던 계획은 모두 `PAUSED (DAEMON_RESTART)`, 자동 재개 없음 |

활성화하려면 데몬 환경(또는 `<home>/.env`)에 `DEVCONTROL_AUTOMATION=on`을 넣고 데몬을 재시작합니다.

## 2. 모드

| 모드        | GPT 리뷰 전송 조건                                                                                             |
| ----------- | -------------------------------------------------------------------------------------------------------------- |
| `OFF`       | 실행하지 않음                                                                                                  |
| `GUIDED`    | 계획이 `WAITING_CONSENT`에서 멈춤 → 사람이 리뷰 페이지에서 manifest를 확인하고 요청 → 계획이 그 리뷰를 채택    |
| `DELEGATED` | 유효한 **위임(delegation-v1)**이 있을 때만 범위 안의 리뷰를 자동 요청. 없거나 범위 밖이면 GUIDED처럼 동의 대기 |

## 3. 상태

`DRAFT → READY → RUNNING → WAITING_REVIEW / WAITING_CONSENT → WAITING_APPROVAL → WAITING_PROMOTION → READY(다음 작업) … → COMPLETED`

- 사람 대기: `WAITING_CONSENT`(외부 전송 동의), `WAITING_APPROVAL`(작업 승인), `WAITING_PROMOTION`(후보 승격),
  `WAITING_BUDGET`(한도 소진 — 여기서 올릴 수 없음), `NEEDS_HUMAN`(안전하지 않아 정지), `PAUSED`.
- 종료: `COMPLETED`, `CANCELLED`, `FAILED` (종료 상태는 DB 트리거로 변경 불가).
- 모든 전이는 버전 CAS로 기록되고(`automation_transitions`), 계획 이벤트는 순번이 있는 append-only 로그입니다.

`NEEDS_HUMAN` 주요 사유: `SPEC_CHANGED`(계획 승인 후 명세 변경), `CLAUDE_RUN_FAILED`(자동 재실행 없음),
`HIGH_RISK`(보호 경로/브랜치·scope 위반, 비밀 파일, HIGH/CRITICAL/SECURITY finding), `FIX_REJECTED`(GPT 문구에
권한 상승·비밀 요구·merge/push·네트워크 등 지시 포함), `RETRY_LIMIT`/`RUN_LIMIT`, `REVIEW_STALE`, `REVIEW_FAILED`,
`SNAPSHOT_FAILED`, `BASE_DRIFT`.

## 4. 한 작업의 흐름

1. **Run** — 기존 `ExecutionService`로 시작(프로젝트당 1개, 보호 규칙 동일). `origin: automation`, 기준 커밋은
   직전 승격 tip(없으면 계획 생성 시점의 approved-tip 또는 `baseRef`). 계획이 활성인 동안 수동 Run은 거부됩니다.
2. **검사** — 승인된 verification 명령의 실제 종료 코드. Claude의 자기 보고는 PASS가 아닙니다.
3. **Snapshot** — 작업 트리를 임시 인덱스로 커밋해 `refs/devcontrol/candidates/<planId>/<runId>`에 create-only로 기록.
   트리는 Run의 변경 기록과 일치해야 하며 symlink·submodule·`.git`·보호/비밀 경로·바이너리·5MB 초과 파일은 거부.
4. **리뷰** — GUIDED는 사람 동의, DELEGATED는 위임 범위 검사 후 자동 요청(멱등 키 `auto-review:<plan>:<run>`).
   Phase 3 BudgetGuard·Kill switch·manifest 검사가 그대로 적용됩니다.
5. **판정** — `PASS_RECOMMENDATION` → `WAITING_APPROVAL`. `CHANGES_RECOMMENDED` → 검증된 수정 지시(근거가 있는 finding만,
   4000자 이하)로 **이전 후보 위에서** 재작업 Run 1회. 두 번째 리뷰 이후 추가 자동 수정은 없습니다.
6. **승인** — 사람이 리뷰 페이지에서 작업을 승인(승인 ≠ merge).
7. **승격** — 사람이 확인하면 `refs/devcontrol/projects/<projectId>/approved-tip`을 CAS로 후보 커밋으로 이동.
   후보 무결성, 리뷰 STALE 여부, 리뷰 snapshot 트리 일치, 조상 관계(BASE_DRIFT)를 검사합니다. **main은 변경되지 않습니다.**
   다음 작업은 이 tip에서 시작합니다.

## 5. 위임 (DELEGATED)

- 생성 조건: 모드 DELEGATED, `DEVCONTROL_SUPERVISOR_PROVIDER=openai`, 프로젝트 `externalReview.enabled: true`,
  Kill switch 해제, 키 설정, `DEVCONTROL_AUTOMATION=on`, 그리고 확인 문구 `DELEGATE <planId>`를 정확히 입력.
- 범위: 계획·작업·명세 해시·허용 경로/확장자·데이터 종류·입력 크기·요청당 예약액(≤ $0.12)·계획당 2회/작업당 2회.
- 최대 24시간, 언제든 철회. 계획 취소 시 자동 철회. 만료·철회·범위 밖 파일(예: 새 `docs/` 파일)은 전송 없이
  `WAITING_CONSENT (DELEGATION_OUT_OF_SCOPE)`로 돌아갑니다. 비밀 경로는 범위와 무관하게 항상 제외.

## 6. 제어

| 동작     | 효과                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------ |
| pause    | 새 작업을 시작하지 않음. 진행 중 Run/리뷰가 끝나면 `PAUSED`                                                              |
| stop-now | 계획의 Claude Run을 즉시 중지하고 GPT 요청을 abort → `PAUSED (USER_STOP)`                                                |
| resume   | `PAUSED`/`NEEDS_HUMAN`에서만. 한도는 그대로이며 자동 재시도 없음                                                         |
| cancel   | 진행 중 작업 중지, 위임 철회, `CANCELLED`                                                                                |
| GPT 차단 | `devcontrol supervisor disable` → 진행 중 리뷰 abort, 계획은 `PAUSED (GPT_DISABLED)`. Claude에는 중지 신호를 보내지 않음 |

모든 명령은 멱등 키를 받으며, 같은 키의 반복은 처음 결과를 돌려줍니다.

## 7. CLI

```sh
devcontrol automation create -p <project> -t T1 T2 -m GUIDED
devcontrol automation preview <plan>            # 작업·사람 게이트·최대 GPT/Claude 사용량 (호출 없음)
devcontrol automation activate <plan> --confirm
devcontrol automation show <plan> | list | events <plan> [--follow] | candidates <plan>
devcontrol automation pause|stop-now <plan>
devcontrol automation resume|cancel <plan> --confirm
devcontrol automation promote <plan> -t T1 -c <candidate-commit> --confirm
devcontrol automation delegation preview <plan> [--paths 'src/**']
devcontrol automation delegation create <plan> --phrase "DELEGATE <plan>" [--paths 'src/**'] [--hours 24]
devcontrol automation delegation revoke <plan> <consent-id>
```

## 8. Daemon API v4 / 대시보드

`GET|POST /api/automation/plans`, `GET /api/automation/plans/:id[/preview|/events|/events/stream|/candidates]`,
`POST /api/automation/plans/:id/{activate,pause,stop-now,resume,cancel,promote}`,
`POST /api/automation/plans/:id/delegations[/preview]`, `POST …/delegations/:consentId/revoke`. `GET /api/health`의
`apiVersion`은 4입니다. 대시보드(`/automation`, `/automation/<id>`)는 BFF 허용 목록으로만 호출하며 변경 요청에는
세션·CSRF·Origin 검사와 `actor: dashboard`가 서버에서 찍힙니다. 동의는 기존 리뷰 페이지의 manifest 대화상자에서 합니다.

## 9. 테스트

- `tests/integration/automation.test.ts`, `automation-safety.test.ts`: AUTO-01~38을 실제 데몬 + Fake Claude + Fake GPT
  (DELEGATED·예산 시나리오는 실제 OpenAI SDK + 가짜 transport)로 검증. 외부 네트워크 0, 실제 GPT 호출 0.
- `tests/unit/automation.test.ts`: 상태 기계, 수정 지시 필터, 위임 범위 검사.
- `e2e/phase4-automation.spec.ts`: 브라우저에서 GUIDED 전체 흐름, 일시정지/재개/취소, XSS/토큰 비노출, BFF 인증.
- AUTO-39/40: 기존 Phase 0–3 테스트 전부와 `npm test`/`npm run test:ui`가 키 없이 통과.
