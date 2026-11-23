# 보안 모델

DevControl은 **로컬 단일 사용자** 도구입니다. 보안 경계는 코드로 강제한 것만 주장합니다. 모델(Claude/GPT)의 판단이나
문자열 패턴 검사(프롬프트 인젝션 필터)는 방어의 한 층일 뿐 경계가 아닙니다.

## 1. 신뢰 경계

```text
브라우저 ── HttpOnly 세션 + CSRF + Origin + loopback Host ──▶ Next.js BFF (허용 목록, actor 서버 지정)
                                                             │ 데몬 토큰은 서버에만
                                                             ▼
CLI ───────────── Bearer 토큰 (data/daemon.json, 소유자 전용) ──▶ Daemon (127.0.0.1 전용)
                                                             │
                     Execution Boundary ◀────────────────────┤
                     ├─ HOST_RESTRICTED (기본, 샌드박스 아님)   ├─ GPT Supervisor (조언 전용, 예산 장부, kill switch)
                     └─ ISOLATED (Docker, 자체 검증 통과 시만)  └─ SQLite / Git refs (호스트 데몬만 변경)
```

## 2. 실행 경계

| 프로파일                                   | 보장하는 것                                                                                                                                                                        | 보장하지 않는 것                                                                            |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `HOST_RESTRICTED` (기본)                   | OpenAI/DevControl GPT 변수·데몬 토큰이 Claude 환경에 없음, 보호 경로 deny 규칙, 실행 후 보호 경로/브랜치 검사                                                                      | 파일 시스템 격리, 네트워크 통제, worktree 밖 파일 읽기/쓰기 차단 — **보안 샌드박스가 아님** |
| `ISOLATED` (`DEVCONTROL_ISOLATION=docker`) | staging export만 쓰기 가능(read-only root, tmpfs /tmp), 홈·SSH 키·`.env`·장부·데몬 토큰·Docker 소켓·Git 메타데이터 미전달, capability 제거, 프로세스 수 제한, 검증된 변경만 import | `--network bridge`(기본)에서는 임의 인터넷 접근 가능. `none`이면 Claude 인증 불가           |

- DELEGATED 계획은 **검증된 ISOLATED**에서만 실행됩니다. 아니면 `NEEDS_HUMAN (ISOLATION_UNAVAILABLE)`.
- ISOLATED가 설정됐지만 자체 검증에 실패하면 모든 Run이 거부됩니다. **호스트로 자동 강등하지 않습니다.**
- staging import 규칙: 심볼릭 링크/정션, 특수 파일, `..`/절대/백슬래시 경로, `.git`/`.gitmodules`, 비밀·보호 경로
  (대소문자 무시 비교), 5MB 초과 파일, 대상 worktree 경로 중간의 링크는 거부되고 Run은 `PROTECTION_VIOLATION`으로 실패.
- 이 PC(Windows, Docker 없음)에서 ISOLATED는 **검증되지 않았습니다.** 테스트는 `tests/fixtures/isolation.ts`의 시뮬레이션
  경계로 staging 파이프라인만 검증하며, OS 수준 격리를 증명하지 않습니다.

## 2.1 진단 Artifact 격리 (DC-V2-03)

- 각 Run은 `<dataDir>/run-artifacts/<runId>/`를 예약합니다. worktree/`.git` 밖, Run ID 단위로 완전히 분리되고
  경로 순회(`..`)·심볼릭 링크/정션·외부 경로·쓰기 실패는 거부/보고되며, 파일 수·총 크기 한도를 넘으면
  `ARTIFACT_LIMIT_EXCEEDED`로 표시됩니다(`src/isolation/run-artifacts.ts`).
- **Claude Code의 그 경로 쓰기 권한은 항상 `NOT_AVAILABLE`입니다.** 이를 가능하게 하는 별도 실행 도구나 확장된
  Bash 권한이 없기 때문이며, Run 프롬프트는 이 사실을 그대로 전달합니다 — 실제로 없는 권한을 있다고 주장하지 않습니다.
- Worktree 안에서 발견된, 조사/디컴파일/덤프성 신규 파일은 보수적 휴리스틱(확장자·디렉터리명 완전일치)으로
  `SUSPECTED_ARTIFACT`로 표시됩니다. 자동 삭제·이동·무시는 하지 않고, Git 변경 목록과 Run 이벤트에 그대로
  보이며 사람이 판단합니다. 수정된 기존 소스 파일은 절대 artifact로 재분류하지 않습니다(`ADDED`만 검사).

## 3. 비밀

| 비밀                                      | 통제                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| OpenAI 키 / `DEVCONTROL_GPT_*`            | Claude·검증 명령 환경에서 항상 제거(deny-list), 로그 마스킹, evidence/manifest 제외, 백업 제외                     |
| Claude 인증                               | 호스트 모드에서만 기본 전달. ISOLATED는 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`이 설정된 경우만 컨테이너에 전달 |
| 데몬 토큰                                 | `data/daemon.json`(0600), BFF 서버만 사용, UI/API 응답에 없음                                                      |
| 대시보드 키                               | `data/ui-secret`, 백업 제외                                                                                        |
| `.env`, `*.pem`, `*.key`, `secrets/**` 등 | evidence 제외, staging export 제외, 백업 제외                                                                      |
| 백업                                      | 로컬 소유자 전용 권한(Windows ACL/0700). 외부 반출은 `backup export`(AES-256-GCM, scrypt)만                        |

## 4. 위협별 통제

| 위협                  | 통제                                                                              | 검증                             |
| --------------------- | --------------------------------------------------------------------------------- | -------------------------------- |
| 저장소 속 악성 지시   | 명세·로그·모델 답변은 데이터, 정책은 코드로 강제, 수정 지시의 권한 상승 문구 거부 | AUTO-19, unit `fix instructions` |
| worktree 밖 파일 수정 | ISOLATED staging / HOST에선 사후 diff만 — 안전성 주장 안 함                       | P5-E2E-09/11/34                  |
| 인증정보 유출         | 환경변수 allow/deny-list, 마스킹, 백업 제외                                       | P5-E2E-10/35, SUP-E2E-24         |
| 프로세스 유령화       | PID+시작 시각 소유권, 그룹/job 종료, 미검증 PID는 kill 안 함                      | P5-E2E-12/13/14                  |
| Git ref 불일치        | ref→commit→tree·조상 검증, CAS, 크래시 후 멱등 채택                               | P5-E2E-17/18/19/27/29            |
| 저장 손상/디스크 부족 | Online Backup, integrity_check, 자원 한도로 신규 작업 차단                        | P5-E2E-04/06/22/33               |
| 비용 폭주             | Phase 3 장부·한도 그대로 + high-water 되감기 탐지 + 크래시 예약 소진              | P5-E2E-25/28                     |
| 브라우저 경유 위조    | 세션·CSRF·Origin·Host·허용 목록, 텍스트 렌더링, restore는 웹에 없음               | UI-E2E-12/13/14, OPS-UI-02/03    |

## 5. 잔여 위험

- HOST_RESTRICTED에서 Claude가 실행한 명령은 사용자 권한을 가집니다. GUIDED로 각 Run을 사람이 확인하세요.
- 새 홈 디렉터리와 장부 디렉터리(장부 + anchor)를 **모두** 과거 상태로 되돌리면 되감기를 탐지할 수 없습니다.
- `npm audit`/라이선스 검사는 네트워크가 필요하므로 선택 단계입니다(`docs/release-checklist.md`).
