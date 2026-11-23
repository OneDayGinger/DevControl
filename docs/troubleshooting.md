# 문제 해결

`devcontrol doctor`가 내는 코드별 의미와 조치입니다. DevControl은 아래 어떤 경우에도 자동으로 고치거나 지우지 않습니다.

| 코드                                      | 의미                                             | 조치                                                                            |
| ----------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| `DAEMON_NOT_RUNNING`                      | 이 홈의 데몬 없음                                | `devcontrol daemon start`                                                       |
| `CLAUDE_NOT_FOUND` / `CLAUDE_AUTH_FAILED` | CLI 없음 / 로그인 안 됨                          | 설치 또는 `DEVCONTROL_CLAUDE_PATH`; `claude auth login`                         |
| `DB_CORRUPT` / `DB_UNREADABLE`            | SQLite 손상                                      | 데몬 중지, 파일을 증거로 보존, 마지막 VERIFIED 백업을 새 폴더로 복원            |
| `DB_NEWER_THAN_BUILD`                     | 더 새 빌드가 만든 DB                             | 새 빌드 사용 또는 이 빌드로 만든 백업 복원                                      |
| `DB_MIGRATION_PENDING`                    | 데몬이 다음 시작 때 올림                         | 먼저 백업. 실패해도 원본은 보존되고 `.pre-v<N>.bak`이 남음                      |
| `DISK_LOW` / `DB_TOO_LARGE`               | 자원 한도                                        | 공간 확보 / 백업 후 정리. 그동안 새 Run 거부                                    |
| `LEDGER_UNAVAILABLE`                      | 예산 장부 없음·손상·되감김                       | 장부를 지우거나 초기화하지 마세요. 원래 파일을 되돌리거나 GPT를 OFF로 둡니다    |
| `HOST_RESTRICTED_NOT_SANDBOX`             | 정상(경고) — 샌드박스 아님                       | GUIDED로 각 Run을 확인. DELEGATED가 필요하면 ISOLATED 구성                      |
| `ISOLATION_UNAVAILABLE`                   | ISOLATED 설정됐지만 검증 실패                    | Docker/이미지 확인. 호스트로 자동 강등되지 않음                                 |
| `CONTAINMENT_UNVERIFIED`                  | 자손 프로세스가 소유자와 함께 죽지 않음          | 데몬 크래시 후 `recovery report`와 작업 관리자 확인                             |
| `CANDIDATE_INTEGRITY`                     | 후보 ref/commit/tree 불일치                      | 승격하지 마세요. `automation candidates`로 확인, 백업 bundle에서 ref 복구       |
| `APPROVED_TIP_MISMATCH`                   | approved-tip이 마지막 승격 기록과 다름           | 누가 ref를 옮겼는지 확인. 필요 시 `git update-ref`로 기록된 값으로 되돌림(사람) |
| `APPROVED_TIP_UNRECORDED`                 | 승격 기록 없이 tip 존재 (예: 승격 직후 크래시)   | 계획 재개 → WAITING_PROMOTION에서 사람이 다시 승격 확인                         |
| `ORPHAN_CANDIDATE_REF`                    | DB 기록 없는 후보 ref (예: snapshot 직후 크래시) | 계획 재개 시 같은 Run의 ref면 자동 채택, 아니면 보존                            |
| `UNRESOLVED_INCIDENTS`                    | 복구 사고 미해결                                 | `recovery report` → 확인 후 `recovery resolve`                                  |
| `NO_BACKUP` / `BACKUP_OLD`                | 7일 넘게 백업 없음                               | `backup create --confirm`                                                       |
| `NO_VERIFICATION_COMMANDS`                | 승인된 검증 명령 없음                            | `project.yaml`의 `verification.commands`                                        |

## 자주 묻는 상황

- **계획이 재시작 후 PAUSED**: 의도된 동작입니다. 상태를 확인하고 `automation resume <plan> --confirm`.
- **Run이 `RESOURCE_LIMIT`로 실패**: 자동 재시도는 없습니다. 원인(이벤트 폭주, 큰 파일)을 확인한 뒤 사람이 다시 시작.
- **`MAINTENANCE` 409**: 백업 중입니다. 몇 초 뒤 다시 시도.
- **복원이 `.restoring-` 때문에 거부**: 이전 복원이 중단됨. 폴더를 확인하고 직접 삭제 후 재시도.
- **worktree를 지울 수 없음**: preview의 이유(활성/미승격/중단된 Run/다른 곳에 없는 변경)를 해결하세요. 강제 삭제 기능은 없습니다.
- **Run이 `error_max_turns`나 네트워크 끊김으로 완료 직전에 `TIMED_OUT`/`INTERRUPTED`/`FAILED`로 끝났지만 쓸만한 변경이 있음**: `devcontrol run start`로 다시 시작하면 깨끗한 worktree가 새로 만들어져 기존 변경이 사라집니다. 대신 `devcontrol run resume <run-id>`를 사용하세요 (아래 참고). 원본 Run/worktree/main은 그대로 남습니다.

## 막힌 Run 복구: `devcontrol run resume`

터미널 상태(`FAILED`, `TIMED_OUT`, `INTERRUPTED`)로 끝난 Run의 worktree에 쓸만한 변경이 있을 때, 그 변경을 잃지 않고 새 Run으로 이어가는 명시적인 방법입니다. Git 체크포인트 커밋 하나(`refs/devcontrol/resume/<run-id>`)를 만들어 그 지점에서 새 Run과 새 worktree를 시작합니다 — 원본 Run의 상태·증거·worktree, 그리고 `main`은 전혀 건드리지 않습니다. 백그라운드 재시도나 자동 Git 승격은 없습니다.

1. **미리보기 (부작용 없음, 데몬 불필요)**

   ```
   devcontrol run resume <run-id> --dry-run
   ```

   원본 Run 상태, task/스펙 해시, base/HEAD, worktree 존재 여부, staged/unstaged/untracked/커밋된 변경, scope/protected-path 위반, 체크포인트 계획, 막는 이유(blocker)를 보여줍니다. 커밋·ref·Run·worktree를 전혀 만들지 않습니다.

2. **명시적 재개 (데몬 필요)**

   ```
   devcontrol run resume <run-id> --confirm [--follow]
   ```

   자격 조건(원본 상태가 `FAILED`/`TIMED_OUT`/`INTERRUPTED`, worktree 존재, 스펙 변경 없음, 보호 경로·시크릿·심볼릭 링크·용량 위반 없음, 아직 재개되지 않음)을 데몬이 검증한 뒤에만 정확히 하나의 새 Run을 시작합니다. 레이스나 중복 요청은 같은 결과를 돌려줄 뿐, 두 번째 Claude 프로세스를 띄우지 않습니다 (`run_resumes.source_run_id` 유일성 제약).

   재개된 Run은 **새 Claude 프로세스**입니다. 기존 세션을 이어가는 것이 아니며, 프롬프트에 "이전 Run 상태와 변경된 파일 목록"만 사실 그대로 전달합니다. 성공 여부는 독립적으로 검증해야 하며, 재개 자체가 코드 품질을 승인하지 않습니다.

`run start`는 그대로 깨끗한 worktree에서 시작하는 동작을 유지합니다. 변경이 전혀 없는 Run은 `--dry-run`에서 "filesChanged: 0"으로 명확히 표시되며, 숨기거나 변경이 있는 것처럼 보이지 않습니다.
