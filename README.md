# DevControl

**AI를 활용한 소프트웨어 개발 과정을 관리하고 검증하는 로컬 개발 오케스트레이션 도구입니다.**

![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Next.js](https://img.shields.io/badge/dashboard-Next.js-000000?logo=next.js)
![SQLite](https://img.shields.io/badge/storage-SQLite-003B57?logo=sqlite)

## 프로젝트 소개

DevControl은 바이브 코딩을 통해 어느 정도까지 소프트웨어 개발을 자동화할 수 있는지 확인하고자 시작한 개인 프로젝트입니다.

장기적인 목표는 사용자가 간단한 목표와 아키텍처를 제시하면 AI가 이를 바탕으로 개발 계획을 수립하고, 코드를 작성하고, 테스트와 디버깅까지 수행하는 플랫폼을 만드는 것입니다.

하지만 AI에게 개발 작업 전체를 맡기면 변경 범위가 예상과 달라지거나, 검증되지 않은 코드가 반영되거나, 실행 비용이 통제되지 않는 문제가 발생할 수 있습니다. DevControl은 이러한 문제를 줄이기 위해 AI의 작업 범위를 명세로 정의하고, 실행 과정과 결과를 기록하며, 사람이 최종 결과를 검토하고 승인하도록 설계했습니다.

현재는 Markdown 기반 작업 실행, Claude Code 연동, GPT 기반 리뷰, 독립적인 검증 명령 실행, 프로젝트 계획 단위의 자동화 및 웹 대시보드를 중심으로 구현되어 있습니다.

## 어떻게 동작하나요?

```text
사용자 / 개발 작업 명세 (Markdown)
                  │
                  ▼
        DevControl Daemon
                  │
                  ▼
        Claude Code 실행
        (Run별 Git worktree)
                  │
                  ▼
        변경 사항 및 로그 수집
                  │
                  ▼
        검증 명령 실행 / GPT 리뷰 (선택)
                  │
                  ▼
         사용자 검토 및 승인
```

각 작업에는 목표, 수정 범위, 제외 범위, 완료 조건을 명시합니다. Claude Code는 작업별 Git worktree에서 실행되므로 일반적인 실행 과정에서 원본 checkout을 직접 수정하지 않습니다.

실행에 성공하더라도 작업은 검토 대기 상태로 전환될 뿐입니다. 작업 승인과 실제 Git 병합은 별개의 절차이며, 최종 결정은 사람이 내립니다.

## 주요 기능

| 기능 | 설명 |
| --- | --- |
| 작업 관리 | Markdown 명세를 가져와 개발 작업의 범위와 완료 조건을 관리 |
| Claude Code 연동 | 작업 실행, 중지, 타임아웃, 변경 파일 및 실행 결과 수집 |
| 작업 환경 분리 | Run별 Git worktree 및 선택적 Docker 격리 실행 |
| 실행 기록 | Claude Code의 스트림 출력을 구조화된 이벤트로 변환하여 SQLite에 저장 |
| 검증 및 리뷰 | 프로젝트별 테스트·빌드 등 검증 명령 실행, 선택적 GPT 리뷰 |
| 프로젝트 자동화 | 승인된 계획에 따라 작업 실행, 검증, 리뷰 및 제한된 재작업 수행 |
| 웹 대시보드 | 실시간 로그, 변경 사항, 검증 결과 확인 및 작업 승인·반려 |
| 운영 및 복구 | 환경 진단, 실행 복구, 암호화 백업·복원, worktree 정리 |

## 시스템 구조

```text
 Terminal CLI                   Web Dashboard (Next.js)
      │                                  │
      └──────────────┬───────────────────┘
                     ▼
             DevControl Daemon
          (Local HTTP + Bearer token)
                     │
      ├─ ExecutionService   작업 실행 및 상태 관리
      ├─ ClaudeCliAdapter   Claude Code 연동
      ├─ Git                worktree 및 변경 사항 관리
      ├─ Supervisor         GPT 기반 리뷰 (선택)
      └─ SQLite (WAL)       작업·실행·이벤트 저장
```

CLI와 웹 대시보드는 동일한 데몬을 통해 작업을 제어합니다. 실제 실행 및 상태 변경은 데몬이 담당하며, 데몬의 인증 토큰은 브라우저로 전달되지 않습니다.

상세 설계: [아키텍처 문서](docs/architecture.md)

## 시작하기

### 1. 설치

Node.js 22 이상과 Git이 필요합니다. Claude Code CLI는 실제 AI 작업을 실행할 때만 필요하며, DevControl 자체의 빌드와 기본 테스트에는 필요하지 않습니다.

```sh
git clone https://github.com/OneDayGinger/DevControl.git
cd DevControl
npm install
npm run build
npm link
```

`npm link`는 `devcontrol` 명령을 등록하는 선택 단계입니다. 등록하지 않은 경우 `node dist/cli/index.js`로 실행할 수 있습니다.

Claude Code가 설치되어 있지 않다면 다음과 같이 설치하고 로그인합니다.

```sh
npm i -g @anthropic-ai/claude-code
claude auth login
```

환경 설정을 변경하려면 [.env.example](.env.example)을 참고하세요. 별도의 설정 없이도 기본값으로 동작합니다.

### 2. 프로젝트 등록

`projects/myapp/project.yaml`에 작업 대상 저장소와 보호 경로, 허용 도구, 검증 명령을 정의합니다.

```yaml
id: myapp
name: My App
repoPath: ../../../myapp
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

`repoPath`는 설정 파일 기준 상대 경로입니다. `id`는 프로젝트 디렉터리 이름과 일치해야 합니다.

실제 예시: [InkGraph 프로젝트 설정](projects/inkgraph/project.yaml)

### 3. 작업 작성

`tasks/myapp/T-01.md`처럼 Markdown 파일로 작업을 정의합니다.

```markdown
---
id: T-01
title: 로그인 입력 검증 개선
---

## Objective
잘못된 로그인 입력을 검증한다.

## Scope
로그인 폼 및 입력 검증 코드

## Out of Scope
인증 API 및 데이터베이스 구조 변경

## Acceptance Criteria
- 빈 입력을 제출할 수 없다.
- 기존 단위 테스트가 통과한다.
```

위 내용은 작업 명세 작성 예시입니다. 의존성, 실행 시간 및 최대 턴 수도 frontmatter에 지정할 수 있고, `## Verification` 섹션도 추가할 수 있습니다.

실제 예시: [InkGraph 작업 명세](tasks/inkgraph/M0-01.md)

### 4. 실행 및 검토

```sh
devcontrol task import tasks/myapp/T-01.md
devcontrol run start T-01

devcontrol run logs <run-id> --follow
devcontrol run status <run-id>
devcontrol run diff <run-id>
```

작업을 검토한 뒤 승인하거나 다시 열 수 있습니다. 실행 중인 작업은 별도의 승인 없이 중지할 수 있습니다.

```sh
devcontrol run stop <run-id>
devcontrol task approve T-01
devcontrol task reopen T-01 --reason "수정 필요"
```

`Run SUCCEEDED`는 Claude 실행 성공, `Task AWAITING_REVIEW`는 검토 대기, `COMPLETED`는 사람의 작업 승인을 의미합니다. 어느 것도 자동으로 `main`에 병합되었다는 의미는 아닙니다.

## 웹 대시보드

웹 대시보드에서는 작업 상태, 실시간 실행 로그, 변경 파일, diff 및 검증 결과를 확인할 수 있습니다. 완료 조건과 실제 실행 증거를 대조해 작업을 검토하고 승인하거나 반려할 수 있습니다.

```sh
npm run dashboard:build
devcontrol daemon start
npm run dashboard:start
devcontrol ui open
```

기본 접속 주소는 `http://127.0.0.1:3000`입니다. `devcontrol ui open`은 로그인 페이지를 열고 터미널에 로그인 키를 출력합니다.

키 재발급은 `devcontrol ui key --rotate`, 대시보드 개발 모드는 `npm run dashboard:dev`를 사용합니다.

## 선택적 AI 리뷰 및 자동화

### GPT Supervisor

GPT는 작업 결과를 검토하고, 질문이나 명세 수정 초안을 제안하는 역할을 담당합니다. 기본적으로 비활성화되어 있으며, 기본 설정에서 실제 GPT API 호출은 발생하지 않습니다. API 호출에는 비용 한도가 적용됩니다.

[Supervisor 상세 문서](docs/phase3-supervisor.md)

### Supervised Automation

승인된 프로젝트 계획을 바탕으로 작업 실행 → 검증 → GPT 리뷰 → 최대 1회 재작업 → 사람 승인 및 승격 절차를 반복합니다.

기본적으로 비활성화되어 있으며, 작업 승인이나 Git 병합을 자동으로 수행하지 않습니다. 내부 승인 ref의 승격도 사람의 명시적인 결정을 필요로 합니다.

[자동화 상세 문서](docs/phase4-automation.md)

## 보안 및 운영 원칙

- 데몬과 대시보드는 로컬 주소(`127.0.0.1`)에만 바인딩됩니다. 로컬 서비스라는 뜻이며, 외부 AI 모델을 활성화하면 해당 서비스와 통신할 수 있습니다.
- 기본 실행 모드인 `HOST_RESTRICTED`는 보안 샌드박스가 아닙니다. Git worktree 역시 파일 시스템 전체를 격리하는 보안 경계가 아닙니다.
- 보호 경로·브랜치, 도구 허용/차단 목록, 실행 시간·턴·비용 한도 및 비밀값 마스킹을 적용합니다.
- `DELEGATED` 자동화는 자체 테스트를 통과한 `ISOLATED`(Docker) 환경에서만 실행됩니다.
- AI의 실행 성공과 작업 승인, Git 병합을 구분합니다. 실행 결과를 반드시 검토해야 합니다.
- `.env`, `data/`, `backups/`는 저장소에 커밋하지 않습니다.

상태 진단에는 `devcontrol doctor`, 복구 상태 확인에는 `devcontrol recovery report`를 사용할 수 있습니다. 백업·복원 및 작업 환경 정리 절차는 아래 운영 문서를 참고하세요.

[보안 모델](docs/security-model.md) · [운영 가이드](docs/operations.md) · [백업 및 복원](docs/backup-restore.md)

## 개발 및 테스트

```sh
npm test             # 단위·통합·E2E 테스트 (Fake Claude, 외부 호출 없음)
npm run test:ui      # 대시보드 빌드 및 Playwright E2E 테스트
npm run lint
npm run typecheck
npm run format
```

실제 Claude Code를 사용하는 `npm run test:live`는 별도의 선택 실행이며 비용이 발생할 수 있습니다.

### 디렉터리 구조

```text
src/
  cli/              CLI 명령
  daemon/           HTTP API, SSE 및 데몬 관리
  runner/           Claude 어댑터 및 프로세스 관리
  services/         프로젝트·작업·실행 관리
  storage/          SQLite 저장소 및 마이그레이션
  git/              worktree, diff, 보호 경로
  supervisor/       GPT 리뷰
  automation/       프로젝트 계획 자동화
  reliability/      진단·무결성·복구
apps/dashboard/     Next.js 웹 대시보드
projects/           프로젝트 설정
tasks/              Markdown 작업 명세
docs/               설계 및 운영 문서
tests/, e2e/        Vitest / Playwright 테스트
```

## 문서

| 문서 | 내용 |
| --- | --- |
| [Architecture](docs/architecture.md) | 전체 시스템 구조와 주요 모듈 |
| [Security Model](docs/security-model.md) | 실행 경계 및 보안 정책 |
| [GPT Supervisor](docs/phase3-supervisor.md) | AI 리뷰 및 API 호출 제어 |
| [Supervised Automation](docs/phase4-automation.md) | 계획 기반 개발 자동화 |
| [Operations](docs/operations.md) | 설치 이후 운영 및 유지보수 |
| [Backup & Restore](docs/backup-restore.md) | 백업과 복원 |
| [Troubleshooting](docs/troubleshooting.md) | 문제 해결 |
| [Release Checklist](docs/release-checklist.md) | 릴리스 전 검증 항목 |
