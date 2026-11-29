# DevControl

> Markdown으로 작성한 개발 작업을 Claude Code에 맡겨 실행하고, 모든 과정을 기록하며, 사람이 언제든 멈추고 검토·승인하는 **로컬 전용** 오케스트레이션 도구

![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Next.js](https://img.shields.io/badge/dashboard-Next.js-000000?logo=next.js)
![SQLite](https://img.shields.io/badge/storage-SQLite-003B57?logo=sqlite)

## 개요

DevControl은 "AI가 코드를 쓰되, 결정은 사람이 한다"는 원칙으로 만든 도구입니다.

- **작업 = Markdown 파일.** 목표·범위·제외 범위·완료 조건을 적은 명세를 그대로 Claude Code에 전달합니다.
- **격리된 실행.** 각 Run은 전용 Git worktree에서 돌기 때문에 원본 checkout과 `main` 브랜치는 바뀌지 않습니다.
- **모든 것을 기록.** Claude의 stream-json 출력을 구조화된 이벤트로 변환해 SQLite(WAL)에 저장합니다.
- **사람이 최종 결정.** Run 성공은 "검토 대기"일 뿐이며, 승인·병합은 항상 사람이 합니다. 중지는 승인 없이 즉시 가능합니다.
- **안전 장치 우선.** 보호 경로·브랜치, 도구 허용/차단 목록, 시간·턴·비용 한도, 비밀값 마스킹이 기본 적용됩니다.

```
Terminal CLI (devcontrol) ──┐                 ┌── Web Dashboard (Next.js, 127.0.0.1)
                            ▼                 ▼
              DevControl Daemon  (127.0.0.1 HTTP + Bearer token)
               ├─ ExecutionService   실행 생명주기 · 중지 · 타임아웃 · 복구
               ├─ ClaudeCliAdapter   claude -p --output-format stream-json
               ├─ Git                Run별 worktree, 변경 수집
               ├─ Supervisor (opt)   GPT 권고 전용 리뷰
               └─ SQLite (WAL)       Project / Task / Run / Event
```

자세한 설계는 [docs/architecture.md](docs/architecture.md)를 보세요.

## 주요 기능

| 영역                      | 내용                                                                          |
| ------------------------- | ----------------------------------------------------------------------------- |
| **CLI + 데몬**            | 작업 import, Run 시작/중지/로그 추적, diff 확인, 승인·반려·메모 감사 기록     |
| **웹 대시보드**           | 실시간 이벤트 스트림, 완료 조건 ↔ 변경 파일·diff·명령 증거 대조 검토 화면     |
| **GPT Supervisor**        | 리뷰·질문·명세 수정 초안만 만드는 권고 전용 계층 (기본: Fake + 비활성)        |
| **Supervised Automation** | 작업 계획 단위로 Run → 검사 → 리뷰 → 재작업(최대 1회) → 사람 승인을 반복      |
| **운영 · 신뢰성**         | `doctor` 진단, 복구 리포트, 암호화 백업/복원, worktree 정리, Docker 격리 실행 |
| **다중 실행**             | 한도가 걸린 Claude 동시 실행 및 승인된 프로젝트 계획 오케스트레이션           |

## 요구 사항

- **Node.js 22+**, **Git**
- **Claude Code CLI** — 실제 실행 시에만 필요합니다. 빌드와 `npm test`에는 필요 없습니다.
  ```sh
  npm i -g @anthropic-ai/claude-code
  claude auth login
  ```

## 빠른 시작

```sh
git clone https://github.com/OneDayGinger/DevControl.git
cd DevControl
npm install
npm run build
npm link            # 선택: `devcontrol` 명령 등록 (또는 `node dist/cli/index.js`)
cp .env.example .env  # 선택: 기본값으로도 동작합니다
```

### 1. 프로젝트 정의 — `projects/<id>/project.yaml`

Claude가 작업할 저장소, 보호 경로, 허용 도구, 검증 명령을 정의합니다.

```yaml
id: myapp # 디렉터리 이름과 같아야 함
name: My App
repoPath: ../../../myapp # 이 파일 기준 상대 경로
baseRef: main
protectedBranches: [main, master]
protectedPaths: [.env, '*.pem', .github/workflows/**]
claude:
  model: sonnet
  permissionMode: acceptEdits
  allowedTools: ['Bash(npm run:*)', 'Bash(git diff:*)']
  disallowedTools: ['Bash(git push:*)']
verification:
  commands:
    - name: unit-tests
      run: ['npm', 'test']
      timeoutSeconds: 900
```

예시: [projects/inkgraph/project.yaml](projects/inkgraph/project.yaml)

### 2. 작업 명세 — `tasks/<id>/<TASK>.md`

- frontmatter: `id`(필수), `title`, `dependencies`, `limits.timeoutSeconds`, `limits.maxTurns`
- 필수 섹션: `## Objective`, `## Scope`, `## Out of Scope`, `## Acceptance Criteria`
- 선택 섹션: `## Verification`

예시: [tasks/inkgraph/M0-01.md](tasks/inkgraph/M0-01.md)

### 3. 실행 · 검토 · 승인

```sh
devcontrol project list
devcontrol task import tasks/myapp/T-01.md
devcontrol task show T-01

devcontrol run start T-01             # 데몬이 없으면 백그라운드로 자동 시작
devcontrol run logs <run-id> --follow # 다른 터미널에서도 가능
devcontrol run stop <run-id>          # 즉시 중지 (승인 불필요)
devcontrol run status <run-id>
devcontrol run diff <run-id> [--stat]

devcontrol task approve T-01          # 사람이 검토 후 COMPLETED 처리 (Git 병합 아님)
devcontrol task reopen T-01 --reason "..."
devcontrol task note T-01 "메모" [--run <id>]
devcontrol task history T-01
devcontrol daemon status | stop
```

- 모든 조회 명령은 `--json`을 지원하고, Run ID는 앞 8자 이상으로 줄여 쓸 수 있습니다.
- 조회 명령은 SQLite를 직접 읽으므로 데몬 없이도 동작합니다.

> **상태 구분:** `Run SUCCEEDED`(Claude 실행 성공) ≠ `Task AWAITING_REVIEW`(검토 대기) ≠ `COMPLETED`(사람 승인) ≠ `main` 병합

## 웹 대시보드

실행 중인 작업을 실시간으로 보고 시작·중지·검토·승인하는 로컬 전용 UI입니다 ([apps/dashboard](apps/dashboard)).
실제 실행과 상태 변경은 모두 데몬이 수행하며, 데몬 토큰은 브라우저로 전달되지 않습니다.

```sh
npm run dashboard:build
devcontrol daemon start
npm run dashboard:start      # http://127.0.0.1:3000
devcontrol ui open           # 로그인 페이지를 열고 로그인 키를 터미널에 출력
devcontrol ui key --rotate   # 키 재발급 (기존 세션 모두 만료)
```

개발 모드는 `npm run dashboard:dev`. 다른 위치의 DevControl 홈을 쓰려면 `DEVCONTROL_HOME`을 지정하세요.

## 선택 기능

<details>
<summary><b>GPT Supervisor</b> — 권고 전용 리뷰 계층</summary>

기본값은 Fake + 비활성화이며 실제 API 호출은 0회입니다. 비용 한도는 코드에 고정되어 설정으로 올릴 수 없습니다.

```sh
devcontrol supervisor status [-p <project>]   # 모드·한도·차단 사유 (호출 없음)
devcontrol run verify <run-id>                # 결정론적 검증 (실제 종료 코드)
devcontrol supervisor disable | enable --confirm
npm run test:gpt:live -- --dry-run            # 실제 호출 없는 미리보기
```

자세히: [docs/phase3-supervisor.md](docs/phase3-supervisor.md)

</details>

<details>
<summary><b>Supervised Automation</b> — 계획 단위 반복 실행</summary>

**Run → 검사 → 후보 snapshot → GPT 리뷰 → 최대 1회 재작업 → 사람 승인 → 사람 승격**을 반복합니다.
기본값은 꺼짐(`DEVCONTROL_AUTOMATION=off`)이며, 자동화는 Task 승인·merge·`main` 변경을 하지 않습니다.
승격은 내부 ref `refs/devcontrol/projects/<id>/approved-tip`만 움직입니다.

```sh
devcontrol automation create -p demo -t T1 T2 -m GUIDED
devcontrol automation preview <plan>
devcontrol automation activate <plan> --confirm
devcontrol automation show <plan>
devcontrol automation promote <plan> -t T1 -c <commit> --confirm
devcontrol automation pause|stop-now <plan>   /   resume|cancel <plan> --confirm
```

자세히: [docs/phase4-automation.md](docs/phase4-automation.md)

</details>

<details>
<summary><b>운영 · 신뢰성</b> — 진단, 복구, 백업</summary>

```sh
devcontrol version                         # DevControl / API / 스키마 버전
devcontrol doctor [--json] [-p <id>]       # 상태 점검만, BLOCK이면 종료 코드 4
devcontrol recovery report | resolve <id> --confirm
devcontrol backup preview | create --confirm | list | verify <id>
devcontrol daemon stop && devcontrol backup restore <id> --target <새 폴더> --confirm
devcontrol backup export <id> --out <file> --passphrase-env <VAR>   # 외부 반출은 암호화만
devcontrol maintenance worktrees preview -p <id>
devcontrol project handoff <id>            # main 반영용 명령을 출력만 (merge/push 안 함)
```

대시보드 `/operations`에서 상태·격리 경고·복구 사고·무결성·백업 생성을 볼 수 있습니다(복원은 CLI 전용).

</details>

## 설정

모든 환경변수는 선택 사항이며 [.env.example](.env.example)에 기본값과 설명이 있습니다.
기본적으로 현재 디렉터리를 `DEVCONTROL_HOME`으로 사용합니다(`projects/`, `tasks/`, `data/` 위치).

## 보안 참고

- 데몬과 대시보드는 `127.0.0.1`에만 바인딩됩니다.
- 기본 실행 경계는 **HOST_RESTRICTED이며 보안 샌드박스가 아닙니다.** 모든 Run을 검토하세요.
  `DELEGATED` 자동화는 자체 테스트를 통과한 ISOLATED(Docker) 환경에서만 실행됩니다.
- `.env`, `data/`, `backups/`는 커밋하지 마세요(`.gitignore`에 포함됨).

자세히: [docs/security-model.md](docs/security-model.md)

## 개발

```sh
npm test            # 단위 + 통합 + E2E (Fake Claude, 외부 호출 없음)
npm run test:ui     # 대시보드 빌드 + Playwright 브라우저 E2E
npm run test:live   # 실제 Claude Code 사용 (opt-in, 비용 발생)
npm run lint
npm run typecheck
npm run format
```

### 디렉터리 구조

```
src/
  cli/        Commander 기반 CLI
  daemon/     HTTP API 서버, SSE, 단일 인스턴스 잠금
  runner/     Claude 어댑터, 스트림 파서, 프로세스 관리
  services/   프로젝트 동기화, 작업 import, ExecutionService
  storage/    SQLite 마이그레이션과 저장소
  git/        worktree, diff, 보호 경로
  supervisor/ GPT Supervisor
  automation/ Supervised Automation
  reliability/ doctor, 무결성, 복구
apps/dashboard/  Next.js 대시보드
projects/        프로젝트 정의 (project.yaml)
tasks/           작업 명세 (Markdown)
docs/            설계·운영 문서
tests/, e2e/     Vitest / Playwright 테스트
```

## 문서

[아키텍처](docs/architecture.md) · [운영](docs/operations.md) · [보안 모델](docs/security-model.md) ·
[백업/복원](docs/backup-restore.md) · [문제 해결](docs/troubleshooting.md) ·
[릴리스 체크리스트](docs/release-checklist.md)
