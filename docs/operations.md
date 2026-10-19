# 운영 가이드

## 설치 (새 PC, VS Code 불필요)

1. Node.js 22 이상, Git, Claude Code CLI(`claude --version`, `claude auth login`)를 설치합니다.
2. ```sh
   git clone <이 저장소> devcontrol && cd devcontrol
   npm install
   npm run build && npm run dashboard:build
   ```
3. 홈 디렉터리(`DEVCONTROL_HOME`, 기본 현재 폴더)에 `projects/<id>/project.yaml`과 `tasks/<id>/*.md`를 둡니다.
4. `.env.example`을 참고해 `<home>/.env`를 만듭니다. 기본값은 GPT OFF, Fake provider, HOST_RESTRICTED입니다.
5. `devcontrol doctor` → BLOCK이 없을 때 시작합니다. WARN(`HOST_RESTRICTED_NOT_SANDBOX`, `NO_BACKUP` 등)은 의미를 읽고 판단하세요.

## 시작 / 종료

```sh
devcontrol daemon start          # 127.0.0.1, 홈당 한 개만 (data/daemon.lock); 이미 실행 중이면 거부
devcontrol daemon status
npm run dashboard:start          # http://127.0.0.1:3000 (다른 포트: next start -p 3100 -H 127.0.0.1)
devcontrol ui open               # 로그인 키 출력
devcontrol daemon stop           # 진행 중 Run은 INTERRUPTED, 계획은 다음 시작 때 PAUSED
```

- 포트 충돌: `DEVCONTROL_PORT=0`이면 빈 포트를 고르고 `data/daemon.json`에 기록합니다(CLI/BFF가 그 파일을 읽음).
- 자동 시작(Windows 작업 스케줄러, systemd 등)은 **opt-in**입니다. 재부팅 후에도 자동화 계획은 PAUSED로 남고
  자동 재개하지 않습니다. 자동 시작을 쓰더라도 `--automation`류 자동 재개 옵션은 존재하지 않습니다.

## 일상 점검

| 언제                | 명령                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| 시작 전 / 이상할 때 | `devcontrol doctor` (JSON: `--json`; 프로세스 probe 생략: `--no-probe`)                          |
| 크래시·복원 후      | `devcontrol recovery report` → 확인 후 `devcontrol recovery resolve <id> [--confirm]`            |
| 주 1회              | `devcontrol backup create --confirm` + 암호화 export를 별도 매체로                               |
| 디스크 정리         | `devcontrol maintenance worktrees preview -p <id>` → 삭제 가능 항목만 `... remove ... --confirm` |
| main 반영           | `devcontrol project handoff <id>` (명령을 **출력만** 함; merge/push는 사람이 직접)               |
| 버전                | `devcontrol version`                                                                             |

대시보드 `/operations`: 데몬/자원/GPT/사고/마지막 백업, 실행 경계 경고, 진단 실행, 무결성, 백업 미리보기·생성.

## 중지 수단

| 수단                                       | 효과                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Run 중지 (`devcontrol run stop`, Run 화면) | 해당 Claude 프로세스 트리만 종료. 재시도 없음                                             |
| GPT 중지 (`devcontrol supervisor disable`) | 진행 중 GPT 요청 abort, 새 요청 차단(영구). Claude에는 신호 없음. 리뷰 대기 계획은 PAUSED |
| 계획 일시정지 (`automation pause`)         | 다음 안전 지점에서 새 작업 시작만 멈춤                                                    |
| 계획 즉시 중지 (`automation stop-now`)     | 계획의 Run 종료 + GPT 요청 abort → PAUSED                                                 |

## 자원 한도 (설정은 더 엄격하게만)

| 변수                             | 기본                 | 초과 시                                                                 |
| -------------------------------- | -------------------- | ----------------------------------------------------------------------- |
| `DEVCONTROL_MIN_FREE_DISK_MB`    | 1024 (올리기만 가능) | 새 Run/계획 단계/백업 거부 (`RESOURCE_LIMIT`)                           |
| `DEVCONTROL_MAX_DB_MB`           | 8192 (내리기만)      | 새 Run 거부. 아무것도 삭제하지 않음 — 백업 후 사람이 정리               |
| `DEVCONTROL_MAX_EVENTS_PER_RUN`  | 200000               | `SYSTEM_WARNING EVENT_QUOTA` 기록 후 Run 중지(FAILED, `RESOURCE_LIMIT`) |
| `DEVCONTROL_MAX_WORKSPACE_MB`    | 4096                 | 표본 검사에서 초과 시 Run 중지                                          |
| `DEVCONTROL_MAX_CHILD_PROCESSES` | 256                  | 표본 검사에서 초과 시 Run 중지                                          |
| `DEVCONTROL_RESOURCE_SAMPLE_MS`  | 15000                | 표본 간격                                                               |

## 실행 경계 설정

- 기본 `DEVCONTROL_ISOLATION=host`: HOST_RESTRICTED. 보안 샌드박스가 아니며 GUIDED + 사람 확인으로만 사용하세요.
- Linux/WSL2: rootless Docker + `DEVCONTROL_ISOLATION=docker`, `DEVCONTROL_ISOLATION_IMAGE=<Claude Code CLI가 든 이미지>`,
  필요 시 `DEVCONTROL_ISOLATION_NETWORK=none|bridge`. 데몬 시작 시 자체 검증이 통과해야만 ISOLATED로 동작하고,
  실패하면 Run이 거부됩니다(`doctor`: `ISOLATION_UNAVAILABLE`).
