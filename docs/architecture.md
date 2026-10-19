# DevControl 아키텍처 (Phase 0–1)

> Markdown으로 작성된 개발 작업을 읽고, Claude Code에 전달하며, 실행 과정을 구조화된 이벤트로
> 기록하고, 사람이 언제든 중지할 수 있는 시스템.

## 1. 구성 요소

```
Terminal CLI (devcontrol)          ──읽기──▶ SQLite (WAL)
     │  run start / run stop                    ▲
     │  127.0.0.1 HTTP + Bearer token           │ 쓰기
     ▼                                          │
DevControl Daemon (장기 실행 Node.js 프로세스) ──┘
     ├── ExecutionService   실행 생명주기 / 중지 / 타임아웃 / 복구
     ├── ClaudeCliAdapter   claude -p --output-format stream-json (shell: false)
     ├── Stream parser      JSON 라인 → 내부 표준 이벤트
     ├── Process manager    플랫폼별 프로세스 트리 종료
     └── Git                실행별 worktree, 변경 수집
```

| 경로                          | 역할                                                |
| ----------------------------- | --------------------------------------------------- |
| `src/config/schema.ts`        | 환경변수·`project.yaml` Zod 검증                    |
| `src/domain/*`                | `Task`, `Run`, `RunEvent` 타입과 상태 머신          |
| `src/parser/markdown-task.ts` | frontmatter + 본문 섹션 파싱, 경로 이탈 차단        |
| `src/storage/*`               | SQLite 마이그레이션, 저장소(Project/Task/Run/Event) |
| `src/runner/*`                | Claude 어댑터, 스트림 파서, 프로세스 종료, 프롬프트 |
| `src/git/git.ts`              | worktree 생성, 변경 수집, 보호 경로 glob            |
| `src/services/*`              | 프로젝트 동기화·작업 import, `ExecutionService`     |
| `src/daemon/*`                | HTTP API 서버, 클라이언트, 단일 인스턴스 잠금       |
| `src/cli/*`                   | Commander 기반 CLI                                  |

**Claude 프로세스는 CLI가 아니라 데몬이 소유합니다.** 그래서 `run start`를 실행한 터미널을 닫아도 실행이
계속되고, 다른 터미널에서 `run stop`을 보낼 수 있습니다. `run start`는 데몬이 없으면 백그라운드로 자동
시작합니다(`--no-autostart`로 끌 수 있음).

조회 명령(`list`/`show`/`status`/`logs`/`diff`)은 SQLite를 직접 읽으므로 데몬 없이도 동작합니다.
제어 명령(`run start`/`run stop`/`daemon stop`)만 데몬 API를 거칩니다.

## 2. 상태 모델

Task 상태는 _목표의 진행도_, Run 상태는 *Claude 프로세스 1회의 결과*입니다.

```
Task:  PENDING ⇄ READY → IN_PROGRESS → AWAITING_REVIEW → COMPLETED
                   ▲          │               │  (사람: task approve)
                   └──────────┘ (실패/취소/타임아웃/중단)
       BLOCKED ⇄ READY/PENDING,   COMPLETED → READY (task reopen)

Run:   CREATED → STARTING → RUNNING → SUCCEEDED | FAILED | TIMED_OUT | INTERRUPTED
                     │          │
                     └──────────┴→ STOPPING → CANCELLED | TIMED_OUT | INTERRUPTED | FAILED
```

- `SUCCEEDED` = 프로세스가 정상 종료했고 결과 메시지가 성공. 코드 품질 보장이 아니므로 Task는
  `AWAITING_REVIEW`로만 이동하며, `COMPLETED`는 `task approve`(사람)로만 됩니다.
- 종료 상태에서 나가는 전이는 없습니다. 같은 실행의 종료가 두 번 기록될 수 없습니다.
- 중지 사유(`stop_reason`)가 최종 상태를 결정합니다: `USER→CANCELLED`, `TIMEOUT→TIMED_OUT`,
  `SHUTDOWN→INTERRUPTED`.
- 실패·중지된 작업은 `READY`로 돌아갈 뿐 자동으로 다시 실행되지 않습니다 (스케줄러 없음).

## 3. 데이터 저장 (SQLite)

| 테이블        | 내용                                                                            |
| ------------- | ------------------------------------------------------------------------------- |
| `projects`    | `project.yaml` 사본 (YAML이 원본)                                               |
| `tasks`       | 파싱된 필드 + **import된 Markdown 원문과 sha256** (`spec_content`, `spec_hash`) |
| `runs`        | 실행 1회. `task_spec_hash`/`task_spec_content`에 Claude가 받은 명세 스냅샷      |
| `events`      | append-only 이벤트 로그                                                         |
| `run_changes` | 실행 종료 시 수집한 변경 파일 목록과 diff                                       |

DB 레벨에서 강제되는 불변식:

- **프로젝트당 활성 Run 1개** — `CREATE UNIQUE INDEX … ON runs(project_id) WHERE status IN (활성 상태)`.
  동시에 두 요청이 들어와도 하나만 성공합니다 (E2E-07).
- **이벤트 append-only** — `UPDATE`/`DELETE` 트리거가 `RAISE(ABORT)`.
- **`(run_id, sequence)` 유일** — sequence는 실행별 1부터 빈틈 없이 증가. `BEGIN IMMEDIATE` 안에서
  할당되므로 여러 프로세스가 동시에 써도 충돌하지 않습니다.
- Run 상태 변경과 `RUN_STATUS_CHANGED` 이벤트, Task 상태 변경은 한 트랜잭션입니다.
- 마이그레이션은 `PRAGMA user_version` 기반이며 기존 마이그레이션은 수정하지 않고 추가만 합니다.

클라이언트(향후 대시보드 포함)는 `after=<마지막 sequence>`로 끊긴 지점부터 이벤트를 이어 받을 수 있습니다.

## 4. 이벤트 형식

| type                                                                                  | 의미                                                          |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `RUN_CREATED`, `RUN_STATUS_CHANGED`, `RUN_STARTED`, `STOP_REQUESTED`                  | 생명주기                                                      |
| `RUN_FINISHED` / `RUN_FAILED` / `RUN_CANCELLED` / `RUN_TIMED_OUT` / `RUN_INTERRUPTED` | 종료 이벤트 (실행당 정확히 1개)                               |
| `SESSION_STARTED`                                                                     | Claude `system/init` (세션 ID, 모델)                          |
| `ASSISTANT_MESSAGE`                                                                   | 텍스트(`kind: text`) 또는 사고 과정(`kind: thinking`)         |
| `TOOL_STARTED` / `TOOL_FINISHED`                                                      | 도구 호출과 결과 (`toolUseId`로 연결)                         |
| `CLAUDE_RESULT`                                                                       | 최종 결과 메시지 (턴 수, 비용, usage)                         |
| `CLAUDE_SYSTEM`                                                                       | 그 밖의 system 메시지, `rate_limit_event`                     |
| `UNKNOWN_EVENT`                                                                       | 모르는 메시지 유형 — 버리지 않고 `originalType`과 원본 보존   |
| `STDERR`                                                                              | stderr 한 줄                                                  |
| `WORKSPACE_SNAPSHOT`                                                                  | 시작 시 Git HEAD·작업 트리 상태 / 종료 시 변경 요약           |
| `FILE_CHANGED`                                                                        | 변경 파일 1개                                                 |
| `SYSTEM_WARNING`                                                                      | 파싱 오류, 명세 변경, 보호 위반, 이벤트 유실 등 (`code` 필드) |

스트림 파서 규칙:

- 청크가 JSON 중간이나 UTF-8 문자 중간에서 끊겨도 처리합니다 (`StringDecoder` + 라인 버퍼).
- 8MB 넘는 한 줄은 버퍼링하지 않고 건너뛰며 경고를 남깁니다. 긴 문자열 필드는 16KB로 자릅니다.
- 같은 `uuid` 메시지는 한 번만 저장합니다. 결과 메시지가 두 번 오면 두 번째는 경고로 기록합니다.
- `system/thinking_tokens`는 토큰 배치마다 오는 진행 신호라 개별 저장하지 않고 개수만 종료 이벤트에 집계합니다.
- 각 메시지의 원본은 첫 파생 이벤트의 `payload.raw`에 보존됩니다.

## 5. 실행 흐름

1. `run start` → 데몬이 Task 상태·의존성을 확인하고, 트랜잭션으로 Run(`CREATED`) 생성 + Task `IN_PROGRESS`.
2. `STARTING`: 디스크의 명세가 import 이후 바뀌었으면 경고(실행은 **import된 승인본**으로).
   `claude --version`, `claude auth status --json`으로 사전 점검 (API 키가 있으면 auth 점검 생략).
3. 저장소 HEAD(`baseRef`), 작업 트리 상태, 보호 브랜치 HEAD를 기록하고
   `data/worktrees/<project>/<runId>`에 `devcontrol/<task>/<runId 8자>` 브랜치로 worktree 생성.
4. `RUNNING`: `claude -p --output-format stream-json --verbose --permission-mode …`를 `shell: false`로 실행,
   프롬프트(운영 규칙 + 명세 원문)는 stdin으로 전달. stdout/stderr/종료 코드는 각각 수집.
5. 종료 후 임시 index(`GIT_INDEX_FILE`)로 `git add -A` → `git diff --cached <base>`: Claude의 커밋,
   수정, 삭제, untracked, 바이너리 파일을 모두 포함하면서 worktree의 실제 index는 건드리지 않습니다.
6. 결과 판정: 중지 사유 → 보호 경로/브랜치 위반 → 결과 메시지 없음 → 오류 결과 → 비정상 종료 코드 → 성공.

worktree와 브랜치는 실패·중지 후에도 삭제하지 않습니다 (검토 대상). 원본 checkout과 보호 브랜치는
절대 변경하지 않으며, 실행 전후 보호 브랜치 HEAD를 비교해 바뀌면 실행을 `FAILED`로 처리합니다.

## 6. 중지·타임아웃·복구

- `run stop`은 어떤 모델의 승인도 필요 없습니다. 이미 종료된 실행에 대한 Stop, 중복 Stop은 무해한 no-op입니다.
- 종료 대상은 해당 Run이 spawn한 PID를 루트로 하는 트리로 한정됩니다.
  - Windows: `taskkill /T` (정상 종료 요청) → 콘솔 프로세스가 거부하면 즉시 `taskkill /T /F`.
  - POSIX: 자식을 별도 프로세스 그룹으로 실행하고 `SIGTERM` → 유예 시간 후 `SIGKILL`.
  - 유예 시간: `DEVCONTROL_STOP_GRACE_MS` (기본 5초).
- 타임아웃: Task `limits.timeoutSeconds` → 프로젝트 `defaultTimeoutSeconds` → `DEVCONTROL_DEFAULT_TIMEOUT_SECONDS`.
  사전 점검·worktree 생성 단계도 제한 시간에 포함됩니다.
- 데몬 정상 종료(`daemon stop`, SIGINT/SIGTERM): 활성 실행을 중지하고 `INTERRUPTED`로 기록.
- 데몬 비정상 종료 후 재시작: DB에 활성으로 남은 실행을 찾아, PID가 살아 있고 실행 파일 이름이
  `claude`/`node`이면 트리를 종료(PID 재사용 보호), 변경 사항을 수집한 뒤 `INTERRUPTED`로 정리합니다.
  Windows에서는 libuv가 자식을 `KILL_ON_JOB_CLOSE` Job Object에 넣으므로 데몬이 죽으면 Claude도 OS가 함께 종료합니다.

## 7. 보안

- 데몬 API는 `127.0.0.1`에만 바인딩, 부팅마다 새로 만든 Bearer 토큰(`data/daemon.json`, 0600) 필요,
  `Host` 헤더 검사로 DNS rebinding 차단.
- Claude에 전달되는 환경변수는 허용 목록 방식(`BASE_ENV_ALLOWLIST` + 프로젝트 `passEnv`). 로그에는 이름만 기록.
- 저장되는 모든 이벤트 payload, stderr, 오류 메시지, diff, 데몬 로그는 마스킹을 거칩니다:
  비밀 필드명(`api_key`, `token`, `password`, `authorization` …), 알려진 키 형식(`sk-ant-…`, `ghp_…`,
  AWS, Slack, Bearer, PEM), 시작 시 등록한 비밀 환경변수 값.
- 작업 명세는 `tasks/` 아래 `.md`만 읽으며 `..`·심볼릭 링크로 벗어나는 경로는 거부합니다.
- 보호 경로는 Claude 권한 거부 규칙(`Edit(<glob>)` 등)으로 전달하고, 최종 diff에서 다시 검사합니다.

## 8. CLI 종료 코드

| 코드 | 의미                                        |
| ---- | ------------------------------------------- |
| 0    | 성공                                        |
| 1    | 일반 오류                                   |
| 2    | 사용법/검증 오류 (잘못된 옵션, 잘못된 명세) |
| 3    | 대상 없음 (작업·실행·프로젝트)              |
| 4    | 상태 충돌 (중복 실행, 허용되지 않는 전이)   |
| 5    | 데몬 미실행                                 |
| 6    | 설정 오류 (잘못된 환경변수)                 |

`--json`을 주면 오류도 `{"error": {"code", "message"}}` 형식으로 stdout에 출력합니다.

## 9. 데몬 HTTP API (v1, Phase 2에서 v2로 확장 — 12절 참고)

모든 요청에 `Authorization: Bearer <token>` 필요. 아래 v1 경로의 요청·응답·오류 코드는 v2에서도 그대로입니다.

| 메서드 | 경로                                                 | 설명                    |
| ------ | ---------------------------------------------------- | ----------------------- |
| GET    | `/api/health`                                        | 상태, 활성 실행         |
| GET    | `/api/projects`                                      | 프로젝트 목록           |
| GET    | `/api/tasks?project=&status=`                        | 작업 목록               |
| GET    | `/api/runs?project=&task=&active=true\|false&limit=` | 실행 목록               |
| POST   | `/api/runs` `{task, project?, timeoutSeconds?}`      | 실행 시작 (201)         |
| GET    | `/api/runs/:id`                                      | 실행 + 작업 + 변경 파일 |
| GET    | `/api/runs/:id/events?after=&limit=&type=`           | 이벤트 (sequence 커서)  |
| GET    | `/api/runs/:id/diff`                                 | 변경 내역               |
| POST   | `/api/runs/:id/stop`                                 | 중지 (202)              |
| POST   | `/api/shutdown`                                      | 데몬 종료               |

## 10. 테스트

- `npm test` — 단위 + 통합 테스트. Fake Claude CLI(`tests/fixtures/fake-claude.mjs`)를 사용하며 외부 API를 호출하지 않습니다.
  Fake CLI는 명세 안의 `<!-- fake: … -->` 지시문(파일 쓰기/삭제, hang, 자식 프로세스, 오류 결과 등)대로 동작합니다.
- `tests/integration/e2e.test.ts` — 수락 시나리오 E2E-01 ~ E2E-12.
- `npm run test:live` — 설치된 실제 Claude Code로 임시 저장소를 수정하는 opt-in 테스트 (비용 발생,
  기본 모델 `haiku`, `DEVCONTROL_LIVE_MODEL`로 변경).

## 11. 의도적으로 제외한 범위 (Phase 0–1 기준)

GPT 작업 분해·리뷰(Phase 3), 자동 수정 루프·자동 승인(Phase 4), 멀티 에이전트 동시 실행, 원격 실행,
Docker 격리(Phase 5). 웹 대시보드는 Phase 2에서 추가되었습니다(12절).

---

## 12. Phase 2 — Live Control Dashboard

```
Browser (127.0.0.1:3000)
  ├─ 페이지: / · /projects/[id] · /tasks/[id] · /runs/[id] · /runs/[id]/review · /login
  ├─ EventSource → /api/dashboard/runs/:id/stream   (same-origin SSE)
  └─ fetch       → /api/dashboard/*                 (세션 쿠키 + CSRF 헤더)
        ▼
Next.js BFF (apps/dashboard, Node.js runtime, 127.0.0.1)
  ├─ 세션(HttpOnly·SameSite=Strict) / Host·Origin·Sec-Fetch-Site / CSRF 검사
  ├─ 허용 목록 라우팅(lib/routes.ts) + Zod 응답 계약 검증(src/api/contracts.ts)
  ├─ SSE 중계: 프레임마다 thinking 원문·서명 제거, pull 기반 backpressure
  └─ data/daemon.json에서 Bearer 토큰을 요청마다 읽음 (브라우저로 절대 전달하지 않음)
        ▼  Authorization: Bearer … (서버 측에서만)
DevControl Daemon (기존) — 실행·중지·승인의 유일한 주체, SQLite의 유일한 웹 경로 쓰기 주체
```

- 웹 서버는 조회·제어 계층일 뿐입니다. Claude 실행, 상태 전이, DB 쓰기는 모두 기존 Daemon의
  도메인 서비스가 수행합니다. 대시보드가 꺼져도 Daemon/CLI는 그대로 동작합니다.
- 추가 의존성: `next`, `react`, `react-dom`(대시보드), `@playwright/test`(브라우저 E2E). Tailwind/shadcn,
  TanStack Query는 쓰지 않았습니다 — 화면 수가 적어 순수 CSS와 작은 fetch 훅으로 충분했습니다.

### 12.1 Daemon API v2 추가분

| 메서드 | 경로                                                          | 설명                                                     |
| ------ | ------------------------------------------------------------- | -------------------------------------------------------- |
| GET    | `/api/runs/:id/events/stream?after=N` (`Last-Event-ID`)       | SSE. 저장된 이벤트 재생 후 tailing, 종료 시 `stream-end` |
| GET    | `/api/runs/:id/changes`                                       | 변경 파일 목록 + diff 크기 (diff 본문 제외)              |
| GET    | `/api/runs/:id/diff?path=&maxLines=&maxBytes=`                | 파일 하나의 diff (기본 512KB/5000줄 제한, 잘림 표시)     |
| GET    | `/api/tasks/:id?project=`                                     | 명세·SHA·디스크 변경 여부·미충족 의존성·Run·결정 기록    |
| POST   | `/api/tasks/:id/approve` `{project?, confirm: true}`          | AWAITING_REVIEW → COMPLETED. **Git 병합 없음**           |
| POST   | `/api/tasks/:id/reopen` `{project?, confirm: true, reason?}`  | → READY (활성 Run이 있으면 409)                          |
| POST   | `/api/tasks/:id/notes` `{project?, runId?, text}`             | 메모(최대 4000자). 실행 지시가 아님                      |
| POST   | `/api/tasks/:id/criteria` `{project?, runId, index, verdict}` | 완료 조건 수동 표시 (UNKNOWN/PASS/FAIL)                  |
| GET    | `/api/ui/summary?project=&recent=`                            | 작업 상태 집계, 진행도, 활성/최근 Run과 이슈 수          |

`GET /api/runs/:id`에는 `issues`(경고·도구 오류·stderr·보호 위반·이벤트 유실 수)와 `lastSequence`가 추가되었습니다.
`/health`의 `apiVersion`은 2입니다. 응답 계약은 `src/api/contracts.ts`(Zod)에 고정되어 있고,
`tests/integration/daemon-api.test.ts`가 모든 엔드포인트를 이 계약으로 검증합니다.

**승인 정책:** AWAITING_REVIEW가 아니면(이미 COMPLETED 포함) 항상 409 `INVALID_TRANSITION`. 동시 승인 요청은
Daemon 안에서 직렬화되어 정확히 하나만 성공합니다. 실패 시 DB는 바뀌지 않습니다. CLI `task approve`와 HTTP 승인은
같은 `TaskService.approve()`(같은 트랜잭션, 같은 감사 기록)를 사용하며 `actor`(cli/dashboard/api)만 다릅니다.

### 12.2 사람의 결정 기록 (`operator_actions`, 마이그레이션 2)

APPROVE / REOPEN / NOTE / CRITERION_MARK를 append-only로 저장합니다(UPDATE/DELETE 트리거로 차단, 저장 전 마스킹).
Run 이벤트 테이블은 Run 단위라 Task 단위 결정을 담을 수 없어 별도 테이블로 분리했습니다.
CLI: `devcontrol task note <task> <text> [--run <id>]`, `devcontrol task history <task>`.

### 12.3 SSE 프로토콜

```
retry: 2000

id: 42
event: run-event
data: {"runId":"…","sequence":42,"type":"TOOL_STARTED","timestamp":"…","payload":{…}}

: heartbeat

event: stream-end
data: {"runId":"…","status":"CANCELLED","lastSequence":57}
```

- 커서는 `Last-Event-ID`와 `?after` 중 큰 값. 이벤트 `id`는 Run 안의 sequence입니다.
- DB는 한 번에 200개씩만 읽습니다. 새 이벤트는 같은 프로세스의 append 알림으로 즉시 깨어나고, 1초 폴링으로 보완합니다.
- heartbeat 15초(`DEVCONTROL_SSE_HEARTBEAT_MS`). 클라이언트 연결이 끊기면 즉시 정리합니다.
- 느린 수신자: 소켓이 30초 동안 비워지지 않으면 연결을 끊습니다(재접속 시 커서로 복구). 동시 스트림 최대 64개.
- Run이 종료되고 남은 이벤트를 모두 보낸 뒤 `stream-end`를 보내고 닫습니다.
- 브라우저 쪽은 sequence로 중복을 제거하고, 503(데몬 다운) 등으로 연결이 영구 종료되면 마지막 sequence부터
  백오프(1→10초)로 재접속합니다. 화면에는 최근 1000개 이벤트만 메모리에 두고 300행만 렌더링하며,
  이전 기록은 REST 페이지(`/events?after=`)로 봅니다.

### 12.4 인증·보안

- 로그인 키(`data/ui-secret`, `devcontrol ui key [--rotate]`)는 Daemon 토큰과 별개입니다. 로그인하면 HMAC 서명된
  HttpOnly·SameSite=Strict 세션 쿠키(기본 12시간)를 받습니다. 키를 바꾸면 모든 세션이 무효화됩니다.
  실패한 로그인은 분당 10회로 제한합니다. `devcontrol ui open`은 키를 URL에 넣지 않고 터미널에 출력합니다.
- 모든 BFF 요청: Host가 loopback이어야 함. 변경 요청: Origin == Host, Sec-Fetch-Site가 cross-site가 아님,
  `x-csrf-token` == 세션에 묶인 CSRF 토큰(메모리에만 보관, localStorage 미사용).
- BFF는 허용 목록에 있는 Daemon 경로만 중계합니다(`/shutdown` 등은 불가). 요청 본문도 허용 필드만 전달하고
  `actor`는 서버에서 `dashboard`로 고정합니다. Daemon 응답은 Zod 계약을 통과해야 브라우저로 갑니다.
- `thinking` 원문과 서명은 BFF에서 제거되어 브라우저에 도달하지 않습니다(길이만 표시).
- 로그·diff·메모·명세는 모두 텍스트로만 렌더링합니다(`dangerouslySetInnerHTML` 미사용, CSP·`nosniff`·
  `frame-ancestors 'none'`). 정적 검사(`apps/dashboard/tests/static.test.ts`)가 `NEXT_PUBLIC_`, HTML 주입,
  브라우저 저장소 사용, 클라이언트 컴포넌트의 서버 모듈 import, 빌드된 번들의 비밀 경로 참조를 막습니다.

### 12.5 화면과 상태 표기

| 표기                   | 의미                                                      |
| ---------------------- | --------------------------------------------------------- |
| Run `Claude 실행 성공` | `SUCCEEDED` — 프로세스가 정상 종료. 작업 완료나 검증 아님 |
| Task `검토 대기`       | `AWAITING_REVIEW` — 사람이 결과를 봐야 함                 |
| Task `승인 완료`       | `COMPLETED` — 사람이 승인. **main 병합과는 별개**         |
| 병합                   | 대시보드에 없음. worktree 브랜치는 그대로 남음            |

- 진행도는 `COMPLETED / 전체 Task`(BLOCKED 등도 분모에 포함). Run 진행률(%)은 표시하지 않습니다.
- "현재 확인된 동작"은 마지막 TOOL_STARTED와 대응하는 TOOL_FINISHED로만 판단합니다. 결과가 없으면
  "실행 중(결과 미수신)", 도구 이벤트가 없으면 "현재 동작 확인 불가".
- 검토 화면의 완료 조건은 기본 `미확인`이며 사람이 직접 표시합니다. 셸 명령은 도구가 보고한 오류 여부만
  보여주고 "통과"로 표시하지 않습니다. Claude의 최종 보고는 "자기 보고"로 라벨링합니다.
- Start는 확인 다이얼로그에 제한 시간과 명세 SHA를 보여주고, 서버가 같은 규칙을 다시 검사합니다. Stop은 확인 없이
  즉시 전송되고 중복 클릭이 막힙니다. 실패한 명령은 이유를 표시하며 자동 재시도하지 않습니다.

### 12.6 Phase 3 연결 지점

- `src/api/review.ts`: `ReviewEvidence`, `CriterionAssessment`, `ReviewDecision` **인터페이스만** 정의. GPT
  Supervisor가 이 형태로 결과를 내면 검토 화면의 사람 판단 옆에 표시하면 됩니다. Phase 2에는 생성·저장 로직이 없습니다.
- `operator_actions`의 NOTE/CRITERION_MARK는 Supervisor가 읽을 수 있는 사람의 맥락입니다(실행 지시로 쓰지 않음).
- SSE와 `/ui/summary`는 Supervisor의 관찰 입력으로 그대로 재사용할 수 있습니다.

### 12.7 명세(DC-P2-SPEC) 대비 차이

| 명세                                           | 구현                                                            | 이유                                      |
| ---------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------- |
| BFF `GET /api/dashboard/runs/:id/events` = SSE | SSE는 `/api/dashboard/runs/:id/stream`, `/events`는 페이지 REST | 같은 경로에 두 응답 형식을 두지 않기 위해 |
| 승인에 "사용자 확인 동작"                      | API가 `confirm: true`를 요구, UI는 확인 다이얼로그              | 확인 없는 호출을 서버에서도 거부          |
| (명세에 없음)                                  | `reopen`, `criteria` 엔드포인트 추가                            | 검토 화면의 "수정 필요"·수동 판정 지원    |
| `changes`/`summary`는 필요 시                  | 둘 다 추가                                                      | 기존 `/diff`가 최대 5MB 전체 diff를 반환  |
| Tailwind + shadcn/ui, TanStack Query           | 순수 CSS, 작은 fetch 훅                                         | 의존성 최소화                             |

### 12.8 테스트

- `npm test`: 기존 Phase 0–1 테스트 + `tests/integration/daemon-api.test.ts`(API 계약, 승인 정책·동시성,
  메모·판정, 파일별 diff, SSE: 재생·커서·Last-Event-ID·tailing·heartbeat·3000개 버스트·중단·느린 수신자·데몬 재시작)
  - `apps/dashboard/tests/*`(세션 위조·만료, Origin/CSRF, 라우트 허용 목록, thinking 제거, 리듀서 중복 제거·
    10,500개 이벤트 상한, 증거 계산, 정적 비밀 검사).
- `npm run test:ui`: 대시보드 빌드 후 Playwright로 UI-E2E-01~16 실행. 설치된 Chrome을 사용(`PLAYWRIGHT_CHANNEL`로 변경),
  실제 Daemon 프로세스 + `next start` + Fake Claude, 외부 호출 없음.

---

## 13. Phase 3 — GPT Supervisor

권고 전용 GPT 계층(리뷰·질문·명세 변경 초안)과 비용 제어(BudgetGuard), 결정론적 검증, Kill switch는
[phase3-supervisor.md](phase3-supervisor.md)에 정리되어 있습니다. 구성 요소는 `src/supervisor/*`, 저장소는
마이그레이션 3(`src/storage/review-repository.ts`), Daemon API는 `/api/supervisor/*`, `/api/runs/:id/reviews|checks`,
`/api/reviews/*`, `/api/tasks/:id/supervisor/*`, 대시보드는 `apps/dashboard/components/supervisor/*`입니다.

## 14. Phase 4 — Supervised Automation

`AutomationCoordinator`(`src/automation/coordinator.ts`)는 계획별로 직렬화된 결정론적 reconciler입니다. Run 종료·리뷰 종료
이벤트와 주기 tick에서 `advance()`를 호출하며, 기존 `ExecutionService`/`ReviewService`만 사용하므로 Phase 0–3 규칙
(프로젝트당 1 Run, BudgetGuard, manifest, Kill switch)이 그대로 적용됩니다. 저장소는 마이그레이션 4
(`src/storage/automation-repository.ts`: plans, plan_tasks, steps, transitions, events, commands, delegations,
fix_instructions, candidate_snapshots, candidate_promotions — append-only 트리거와 부분 unique 인덱스).
후보·승격 ref는 `src/automation/candidates.ts`, 수정 지시 필터는 `src/automation/fix-instructions.ts`,
API는 `/api/automation/*`(v4), CLI는 `src/cli/automation.ts`, 대시보드는 `apps/dashboard/app/(app)/automation/*`.
운영 문서: [phase4-automation.md](phase4-automation.md).

## 15. Phase 5 — Reliability, Security & Release Readiness

신뢰성 서비스는 데몬 안의 작은 어댑터입니다: 실행 경계(`src/isolation`), 프로세스·자원 가드·doctor·무결성·복구·failpoint
(`src/reliability`), 백업(`src/backup`). 마이그레이션 5는 append-only 감사 테이블(`operations_incidents`, `operations_audit`,
`backup_manifests`, `execution_resources`, `isolation_attestations`, `run_processes`)만 추가합니다. API v5는 `/api/ops/*`.
자세한 내용과 수락 매트릭스: [phase5-reliability.md](phase5-reliability.md).
