# DevControl

Markdown으로 작성한 개발 작업을 Claude Code에 전달해 실행하고, 실행 과정을 구조화된 이벤트로 SQLite에
기록하며, 사람이 언제든 중지할 수 있게 하는 로컬 도구입니다. (Phase 0–1)

설계 상세: [docs/architecture.md](docs/architecture.md)

## 요구 사항

- Node.js 22 이상, Git
- Claude Code CLI (`npm i -g @anthropic-ai/claude-code`, `claude auth login`) — 실제 실행 시에만 필요.
  빌드와 `npm test`에는 필요 없습니다.

## 설치

```sh
npm install
npm run build
npm link        # 선택: `devcontrol` 명령 등록 (또는 `node dist/cli/index.js`)
```

## 사용법

1. 프로젝트 정의: `projects/<id>/project.yaml` (예: [projects/inkgraph/project.yaml](projects/inkgraph/project.yaml))
2. 작업 명세: `tasks/<id>/<TASK>.md` (예: [tasks/inkgraph/M0-01.md](tasks/inkgraph/M0-01.md))
   - frontmatter: `id`(필수), `title`, `dependencies`, `limits.timeoutSeconds`, `limits.maxTurns`
   - 필수 섹션: `## Objective`(목표), `## Scope`(범위), `## Out of Scope`(제외 범위), `## Acceptance Criteria`(완료 조건)
   - 선택 섹션: `## Verification`(검증)

```sh
devcontrol project list
devcontrol task import tasks/inkgraph/M0-01.md
devcontrol task show M0-01

devcontrol run start M0-01            # 데몬이 없으면 백그라운드로 자동 시작
devcontrol run logs <run-id> --follow # 다른 터미널에서도 가능
devcontrol run stop <run-id>          # 즉시 중지 (승인 불필요)
devcontrol run status <run-id>
devcontrol run show <run-id>
devcontrol run diff <run-id> [--stat]

devcontrol task approve M0-01         # 사람의 검토 후 COMPLETED 처리 (Git 병합 아님)
devcontrol task reopen M0-01 --reason "..."  # 검토 반려 → READY
devcontrol task note M0-01 "메모" [--run <id>]
devcontrol task history M0-01         # 승인·재개·메모 감사 기록
devcontrol daemon status | stop
```

## 웹 대시보드 (Phase 2)

실행 중인 Claude 작업을 실시간으로 보고, 시작·중지·검토·승인하는 로컬 전용 UI입니다
(`apps/dashboard`, Next.js). 실제 실행과 상태 변경은 모두 기존 데몬이 수행합니다.

```sh
npm run dashboard:build
devcontrol daemon start               # 대시보드는 데몬 API를 사용합니다
npm run dashboard:start               # http://127.0.0.1:3000
devcontrol ui open                    # 로그인 페이지를 열고 로그인 키를 터미널에 출력
devcontrol ui key --rotate            # 키 재발급 (기존 세션 모두 만료)
```

- 화면: Overview(진행도·검토 대기·활성 Run·이슈) → 프로젝트 → 작업(명세, Start/Approve) → Run(실시간 이벤트, Stop)
  → 검토(완료 조건 ↔ 변경 파일·diff·명령 증거).
- `Claude 실행 성공`(Run SUCCEEDED) ≠ `검토 대기`(Task AWAITING_REVIEW) ≠ `승인 완료`(COMPLETED) ≠ main 병합.
- 데몬 토큰은 브라우저로 전달되지 않습니다. 개발 모드는 `npm run dashboard:dev`.
- 대시보드 서버가 다른 위치의 DevControl 홈을 쓰려면 `DEVCONTROL_HOME`을 지정하세요(기본: 저장소 루트).

모든 조회 명령은 `--json`을 지원하고, 실행 ID는 앞 8자 이상으로 줄여 쓸 수 있습니다.
Claude는 `data/worktrees/` 아래의 실행 전용 Git worktree에서 작업하므로 원본 checkout과 main 브랜치는 바뀌지 않습니다.

## 설정

환경변수는 [.env.example](.env.example) 참고. 기본적으로 현재 디렉터리를 `DEVCONTROL_HOME`으로 사용합니다.

## 개발

```sh
npm test            # 단위 + 통합 + E2E (Fake Claude, 외부 호출 없음)
npm run test:ui     # 대시보드 빌드 + Playwright 브라우저 E2E UI-E2E-01~16 (설치된 Chrome 사용)
npm run test:live   # 실제 Claude Code 사용 (opt-in, 비용 발생)
npm run lint
npm run typecheck
npm run format
```

## GPT Supervisor (Phase 3)

검토·질문·명세 변경 초안만 만드는 **권고 전용** GPT 계층입니다. 기본값은 Fake + 비활성화이며 실제 API 호출은 0회입니다.
실제 사용, 비용·호출 한도, 키 보관, Kill switch, 1회성 스모크 테스트는 [docs/phase3-supervisor.md](docs/phase3-supervisor.md)를 보세요.

```sh
devcontrol supervisor status [-p <project>]   # 모드·한도·차단 사유 (호출 없음)
devcontrol run verify <run-id>                # 결정론적 검증(실제 종료 코드)
devcontrol supervisor disable | enable --confirm
npm run test:gpt:live -- --dry-run             # 실제 호출 없는 미리보기
```

## Supervised Automation (Phase 4)

작업 목록을 계획으로 묶어 **Run → 검사 → 후보 snapshot → GPT 리뷰(사람 동의 또는 제한된 위임) → 최대 1회 재작업 →
사람 승인 → 사람 승격**을 반복합니다. 기본값은 꺼짐(`DEVCONTROL_AUTOMATION=off`, 모드 `OFF`)이며, 자동화는 Task 승인·merge·
main 변경을 하지 않습니다. 승격은 내부 ref `refs/devcontrol/projects/<id>/approved-tip`만 움직입니다.
자세한 내용은 [docs/phase4-automation.md](docs/phase4-automation.md)를 보세요.

```sh
devcontrol automation create -p demo -t T1 T2 -m GUIDED
devcontrol automation preview <plan>
devcontrol automation activate <plan> --confirm      # DEVCONTROL_AUTOMATION=on 필요
devcontrol automation show <plan>                    # 다음에 사람이 할 일 표시
devcontrol automation promote <plan> -t T1 -c <commit> --confirm
devcontrol automation pause|stop-now <plan>   /   resume|cancel <plan> --confirm
```

## 운영 · 신뢰성 (Phase 5)

```sh
devcontrol version                         # DevControl / API v5 / 스키마 버전
devcontrol doctor [--json] [-p <id>]       # 상태 점검만 (모델 호출·변경 없음), BLOCK이면 종료 코드 4
devcontrol recovery report | resolve <id> --confirm
devcontrol backup preview | create --confirm | list | verify <id>
devcontrol daemon stop && devcontrol backup restore <id> --target <새 폴더> --confirm
devcontrol backup export <id> --out <file> --passphrase-env <VAR>   # 외부 반출은 암호화만
devcontrol maintenance worktrees preview -p <id>                     # 삭제는 remove ... --confirm (강제 없음)
devcontrol project handoff <id>            # main 반영용 명령을 출력만 (merge/push 안 함)
```

- 기본 실행 경계는 **HOST_RESTRICTED(보안 샌드박스 아님)** 입니다. DELEGATED 자동화는 검증된 ISOLATED(Docker)에서만 실행됩니다.
- 대시보드 `/operations`: 상태, 격리 경고, 복구 사고, 진단, 무결성, 백업 생성(복원은 CLI 전용).
- 문서: [운영](docs/operations.md) · [보안 모델](docs/security-model.md) · [백업/복원](docs/backup-restore.md) ·
  [문제 해결](docs/troubleshooting.md) · [릴리스 체크리스트](docs/release-checklist.md) · [Phase 5](docs/phase5-reliability.md)
