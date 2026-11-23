# Phase 3 — GPT Supervisor 운영 문서

> GPT는 **검토·질문 답변·명세 변경 초안만** 만듭니다. Claude 실행/중지, Task 승인, Git 병합, 파일 변경은
> 기존 Daemon과 사람만 수행합니다. 비용 제어에 실패하면 **호출하지 않습니다(fail closed)**.
> 기준 명세: DC-P3-SPEC-v3.

## 1. 기본 상태

| 항목                        | 기본값                                                       |
| --------------------------- | ------------------------------------------------------------ |
| Provider                    | `fake` (오프라인, 비용 0)                                    |
| `DEVCONTROL_GPT_DISABLED`   | `true` (설정하지 않아도 true) → 모드 `DISABLED`              |
| 자동 리뷰 / 위험 체크포인트 | 없음 (켜면 설정 오류)                                        |
| 실제 API 호출               | 0회 — `npm test`, `npm run test:ui`, 빌드/린트/타입체크 모두 |

API 키가 있다는 이유만으로 실제 GPT로 바뀌지 않습니다. `fake → openai`는 사람이 설정해야 합니다.

## 2. 모드와 모델 (고정)

| 모드             | 모델             | 사용처                                                                   |
| ---------------- | ---------------- | ------------------------------------------------------------------------ |
| Test live        | `gpt-6-luna` 만  | `devcontrol supervisor live-test` (이중 opt-in)                          |
| Operational live | `gpt-6.1-sol` 만 | Dashboard/API의 사람 요청 버튼 (`DEVCONTROL_SUPERVISOR_PROVIDER=openai`) |

Astra, 구 Sol, 모드 교차 사용, 자동 대체·승격은 요청 전에 거부됩니다(`MODEL_NOT_ALLOWED`). 가격표에 없는 모델은
`PRICE_UNKNOWN`. 구버전 `DEVCONTROL_GPT_MODEL`이 남아 있으면 실제 호출 전에 설정 오류가 납니다.

요청 옵션(코드 고정): Responses API, `service_tier: "default"`, `store: false`, `reasoning.effort: "low"`,
`max_output_tokens` 상한, 도구 없음, `background: false`, SDK `maxRetries: 0`, 60초 timeout.
OpenAI SDK를 import하는 곳은 `src/supervisor/openai-adapter.ts` 한 곳뿐이며 정적 테스트가 이를 감시합니다.

## 3. 한도 (코드 상한, 환경변수로는 낮추기만 가능)

|                  | Test (Luna)                                              | Operational (Sol)                                                              |
| ---------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 요청             | 실행당 1회, **평생 2회**                                 | 24h **3** · 30일 **30** · Task당 **2**(ASK/초안 포함) · Run당 리뷰 1 · 평생 60 |
| 입력 / 출력 토큰 | 8,000 / 1,200                                            | 16,000 / 1,600                                                                 |
| 요청당 예약      | ≤ $0.005                                                 | ≤ $0.12 (최대 크기 요청 예약 $0.096)                                           |
| 금액             | 평생 $0.01                                               | 30일 **$2.00** · 프로젝트 **$4.00** · 평생 **$5.00**                           |
| 공통             | 동시 요청 1 · 재시도 0 · Test+Operational 합산 **$5.01** |                                                                                |

- 예약액 = `max((입력토큰상한 × 입력단가 + max_output_tokens × 출력단가) / 1e6 × 2, $0.001)`.
  입력 토큰은 실제로 보낼 요청(시스템 지시문·스키마·근거)의 **UTF-8 바이트 수**로 계산합니다(토큰 수의 상한).
- 모든 한도를 **하나의 `BEGIN IMMEDIATE` 트랜잭션**에서 검사하고 예약해야만 SDK 호출이 시작됩니다.
- 응답 성공 시 usage로 정산(예약액 이하), 응답 유실·취소·네트워크 오류 등 usage를 모르면 **예약액 전액 소진**으로 기록.
  확실히 전송 전에 실패한 경우만 해제(RELEASED). 429/5xx/timeout/잘못된 출력은 재요청하지 않습니다.

## 4. 예산 장부 (Budget Ledger)

- 위치: `%LOCALAPPDATA%\DevControl\gpt-budget.sqlite` (Linux: `~/.local/state/devcontrol/`). 프로젝트 DB·Git과 분리.
  `DEVCONTROL_GPT_LEDGER_PATH`로 바꿀 수 있지만, 홈의 `data/gpt-ledger.json` 표식과 장부 ID가 맞아야 합니다.
- 행은 삭제할 수 없고(트리거), 정산은 한 번뿐입니다. Daemon 재시작·날짜 변경·DB 초기화·Task reopen으로 초기화되지 않습니다.
- 표식이 있는데 장부가 없거나 손상·불일치하면 **LEDGER_UNAVAILABLE**로 모든 실제 호출을 막고, 자동 재생성하지 않습니다.
- 충돌한 프로세스가 남긴 예약(2분 이상 RESERVED)은 다음 시작 때 **소진**으로 처리됩니다.
- 한계: 로컬 장부는 이 PC의 DevControl이 보내는 요청만 통제합니다. 같은 키를 다른 곳에서 쓰거나 장부를 수동으로
  지우면 보장할 수 없습니다. **DevControl 전용 OpenAI 프로젝트와 전용 키**, 낮은 예산 알림을 함께 쓰세요
  (OpenAI 프로젝트 예산은 soft limit입니다).

## 5. API 키

- Daemon/CLI가 `<DEVCONTROL_HOME>/.env`를 **명시적으로** 읽습니다(`OPENAI_API_KEY`, `DEVCONTROL_GPT_*`만). 키는
  `process.env`에 다시 쓰지 않고 직렬화되지 않는 홀더에만 둡니다.
- Claude와 검증 명령에는 `OPENAI_*`, `DEVCONTROL_GPT_*`를 **어떤 경우에도** 넘기지 않습니다(`passEnv`로도 불가).
- 키는 로그·SQLite·장부·리포트에서 마스킹되며, 대시보드는 `keyConfigured: true/false`만 받습니다.
- `.gitignore`: `.env`, `.env.*`(단 `.env.example` 제외). Windows는 사용자 전용 ACL을 권장합니다.
- 키가 노출됐다면 즉시 OpenAI Platform에서 revoke하고 재발급하세요.

## 6. 실제 운영(Sol) 켜는 법 — 사람만

1. `.env`: `DEVCONTROL_SUPERVISOR_PROVIDER=openai`, `DEVCONTROL_GPT_DISABLED=false`, `OPENAI_API_KEY=...`
   (`DEVCONTROL_GPT_MODEL` 줄은 삭제).
2. 프로젝트 동의: `projects/<id>/project.yaml`에 `externalReview: { enabled: true }`.
3. Daemon 재시작 → `devcontrol supervisor status -p <id>`로 `OPERATIONAL-SOL`, `callable: yes` 확인.
4. 대시보드 검토 화면에서 **GPT 리뷰 요청** → 전송 파일·제외 자료·최대 예약 비용 확인 → 동의 체크 → 요청.
   매 요청마다 manifest 확인과 멱등 키가 필요하며, 같은 근거로 반복 클릭하면 새 호출 없이 거부됩니다.

차단 사유는 화면과 API에 `REQUEST_BLOCKED` / `BLOCK_REASON`으로 그대로 표시됩니다.

## 7. Kill switch

- 대시보드 **Disable GPT** 또는 `devcontrol supervisor disable [--reason]` → 즉시 새 요청 차단 + 진행 중 요청 Abort.
  GPT에 묻지 않으며 Claude 실행에는 영향이 없습니다. 이미 전송된 요청의 예약은 보존됩니다.
- 해제는 CLI만: `devcontrol supervisor enable --confirm`.
- `DEVCONTROL_GPT_DISABLED=true`는 최상위 스위치로 모든 것보다 우선합니다.

## 8. 리뷰가 하는 일과 하지 않는 일

- 근거 스냅샷(`evidence-v1`): Run이 받은 승인 명세와 해시, 기록된 diff(hunk 단위 ref `diff:path:L1-L9`),
  기계적 검증 결과(`check:*`), 핵심 이벤트(`event:<run8>:<seq>`), 사람 메모, Claude 최종 보고(`claim:result`, **주장**으로 표시).
  전체 코드·thinking·전체 로그는 보내지 않습니다. 민감 경로(`.env*`, `*.pem`, 보호 경로 등)·바이너리·심볼릭 링크·
  예산 초과 파일은 사유와 함께 제외하고 manifest에 기록합니다. 같은 입력은 같은 `evidenceHash`.
- 기계적 검증(`devcontrol run verify <run>` / 대시보드 "검증 실행"): 보호 경로/브랜치, 명세의 `scopePaths`(선택),
  `project.yaml`의 `verification.commands`(관리자 승인 argv, 셸 없음)의 **실제 종료 코드** → PASS/FAIL/NOT_RUN/UNKNOWN.
  Claude의 "테스트 통과" 보고는 절대 PASS가 되지 않으며, GPT는 이 결과를 바꿀 수 없습니다.
- **독립 검증(DC-V2-05, opt-in)**: `devcontrol run verify <run> --independent --confirm [--json]`.
  종료된(terminal) Run의 워크트리를 불변 체크포인트 커밋(`refs/devcontrol/verify/<run>`)으로 고정한 뒤, 그 커밋만을
  담은 별도의 임시 worktree(`<dataDir>/verify-worktrees/<id>`, 완료 후 삭제)에서 `verification.commands`를 Claude CLI
  프로세스 바깥에서 직접 실행합니다. 결과는 Run 상태와 분리된 append-only 표(`independent_verifications`)에
  `PASS`/`FAIL`/`BLOCKED`/`INCONCLUSIVE`로 기록되며 — 필요한 명령이 실제로 실행되어 통과한 경우에만 `PASS`이고, 명령이
  없거나(`verification.commands` 미설정) 시작할 수 없거나 타임아웃하면 절대 `PASS`가 아닙니다. 기본 `run verify`는
  이 옵션 없이는 전혀 바뀌지 않으며 모델을 호출하지도, 자동으로 실행되지도 않습니다. `--confirm`은 명령이 이 호스트에서
  직접 실행된다는 것(`HOST_RESTRICTED`는 샌드박스가 아님)을 운영자가 명시적으로 인지했다는 표시이며, 매 호출마다 필요합니다.
  동일 Run에 대한 동시 호출은 DB 유일 인덱스로 단일화되고(둘째 호출은 충돌 오류), 크래시로 멈춘 시도는 자동 재시도 없이
  `INCONCLUSIVE(ORPHANED)`로 종결된 뒤에만 새 시도가 허용됩니다. `Run.status`(SUCCEEDED/FAILED 등)·사람 승인·GPT 사용량은
  이 결과로 절대 바뀌지 않습니다.
- **DC-V2-06 (GPT 채팅형 개발 감독관, 범위 축소됨)**: 이번 작업 실행 환경에서는 `apps/**` 경로 전체가 쓰기 금지 보호 경로로
  지정되어 있어 `apps/dashboard`의 채팅 페이지·BFF 엔드포인트를 구현할 수 없었습니다. 추가된 것은 `/api/runs/:id/verify-
  independent`뿐이며, 기존 CLI 전용 메서드(`run verify --independent`)를 daemon HTTP 경로로도 노출해 향후 채팅 UI가
  child_process 래퍼 없이 바로 쓸 수 있게 한 것입니다. 모델이 타입드 액션(Task 실행/재개/검증)을 직접 제안하는 새 출력
  스키마와 "제안 확인" 게이트웨이는 구현되지 않았습니다 — `review_requests`/`review_snapshots`의 `kind` CHECK 제약을
  바꾸는 스키마 마이그레이션이 필요한데, UI 없이는 검증할 수 없는 상태로 그 위험을 감수할 가치가 없다고 판단했습니다.
- 판정 규칙(코드로 강제): 존재하지 않는 ref는 제거·기록, 근거 없는 HIGH/CRITICAL finding 제거, 근거 없는(또는 Claude 주장만
  있는) MET → UNCLEAR, PASS 권고는 모든 조건이 근거 있는 MET이고 기계적 FAIL이 없을 때만(아니면 NEEDS_HUMAN), 근거가
  빠졌으면 INCONCLUSIVE. 거부·불완전·JSON/스키마 오류는 **재호출 없이** INCONCLUSIVE.
- 리뷰 이후 worktree(또는 초안의 기준 명세)가 바뀌면 `STALE`.
- `PASS_RECOMMENDATION`은 권고일 뿐입니다. Task 승인은 여전히 사람의 `task approve`이며 병합이 아닙니다.
- 질문(ASK)·변경 초안(PROPOSE)은 기록만 됩니다. Claude에 전달되지 않고 `.md`를 바꾸지 않으며 같은 한도를 소모합니다.

## 9. Test-mode 실제 스모크 테스트 (최대 2회, 사람이 실행)

```bash
# 1) 무료 확인: 모델·전송 내용·최대 예약·남은 횟수만 출력 (키 불필요, 호출 없음)
npm run test:gpt:live -- --dry-run

# 2) 실제 1회 (합성 데이터만 전송; 실제 프로젝트 코드는 보내지 않음)
#    .env: DEVCONTROL_GPT_DISABLED=false, DEVCONTROL_GPT_MODEL 줄 삭제, OPENAI_API_KEY 설정
DEVCONTROL_GPT_LIVE_TEST=YES npm run test:gpt:live -- --confirm-live
```

PowerShell: `$env:DEVCONTROL_GPT_LIVE_TEST='YES'; npm run test:gpt:live -- --confirm-live; Remove-Item Env:DEVCONTROL_GPT_LIVE_TEST`

결과(모델, usage, provider request ID, evidence hash, 예약/사용 추정액, 응답 판정, 키 누출 검사)는
`data/supervisor-live-test/<시각>.json`에 남습니다. 두 번 사용하면 세 번째는 네트워크 없이 차단됩니다.
운영 Sol 경로는 실제로 호출하지 않고 Fake SDK transport로 검증합니다.

## 10. API (Daemon v3 추가분, 모두 Bearer 필요 / BFF는 세션+CSRF+Origin)

| Method   | Path                                                              | 설명                                                                       |
| -------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------- |
| GET      | `/api/supervisor/status?project=&task=`                           | 모드, 모델·요율, 호출 가능 여부, 차단 사유, 계량기 (키는 boolean만)        |
| POST     | `/api/supervisor/disable` `{confirm:true}`                        | Kill switch                                                                |
| GET/POST | `/api/runs/:id/checks`                                            | 기계적 검증 조회/실행                                                      |
| POST     | `/api/runs/:id/verify-independent` `{confirm:true}`               | DC-V2-06: 독립 검증(DC-V2-05) 실행 게이트웨이. CLI와 동일한 서비스 메서드    |
| GET      | `/api/runs/:id/verifications`                                     | 해당 Run의 독립 검증 기록(append-only) 조회                                |
| GET      | `/api/runs/:id/reviews/preview`                                   | manifest·예약 비용 미리보기 (호출 없음)                                    |
| GET/POST | `/api/runs/:id/reviews`                                           | 리뷰 이력 / 요청 `{confirmExternalTransfer, manifestHash, idempotencyKey}` |
| GET      | `/api/reviews/:id`, `/api/reviews/:id/evidence`                   | 상태·판정·사용량·STALE / 전송 근거                                         |
| POST     | `/api/reviews/:id/cancel`                                         | 리뷰만 취소                                                                |
| GET      | `/api/tasks/:id/supervisor`                                       | 질문/답변·초안(stale 표시)                                                 |
| POST     | `/api/tasks/:id/supervisor/preview` · `questions` · `plan-drafts` | ASK/PROPOSE (같은 확인 절차)                                               |

저장: 마이그레이션 3 — `review_requests`(상태 전이 검증), `review_snapshots`, `review_results`, `review_events`,
`supervisor_messages`, `plan_drafts`, `check_results` (요청 상태 외에는 모두 append-only), `run_changes.tree_hash`.
Daemon 재시작 시 진행 중이던 요청은 `FAILED (INTERRUPTED)`로 정리됩니다.

## 11. 테스트

- `npm test`: `tests/unit/supervisor-budget.test.ts`(정책·한도·장부·다중 프로세스 경쟁), `supervisor-static.test.ts`
  (SDK 호출 지점·키 차단·요청 형태·ref 검증), `tests/integration/supervisor.test.ts`(SUP-E2E 시나리오, 실제 SDK + 가짜 transport).
  `tests/setup/no-network.ts`가 모든 외부 네트워크를 차단하고 키를 제거하며 임시 장부를 씁니다.
- `npm run test:ui`: `e2e/supervisor.spec.ts`(GPT 패널, 동의, 근거 링크, Disable, CSRF/Origin, XSS).
- 기존 Phase 0–2 테스트 전부 회귀 확인.
