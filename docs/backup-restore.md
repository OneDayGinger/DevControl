# 백업과 복원

## 무엇이 들어가나

| 포함                                                                           | 제외 (항상)                                                  |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `projects/`, `tasks/` 원본                                                     | OpenAI 키, `.env*`, `*.pem`, `*.key`, 비밀처럼 보이는 파일   |
| SQLite DB — **Online Backup API** 스냅샷 (WAL 파일 복사 아님)                  | Claude 로그인 정보                                           |
| 각 프로젝트의 후보 ref, approved-tip, 보호 브랜치(main)를 담은 `git bundle`    | 대시보드 키(`data/ui-secret`), 데몬 토큰(`data/daemon.json`) |
| `manifest.json` (모든 파일 SHA-256, 스키마 버전, ref 목록, 장부 ID·high-water) | GPT 예산 장부 파일 자체 (되감기 방지)                        |

백업은 `<home>/backups/<id>/`에 소유자 전용 권한으로 만들어집니다. 생성 중에는 짧은 **유지보수 게이트**가 새 Run·GPT 요청·
승격·계획 활성화를 막고, 자동화 계획은 그 동안 상태를 바꾸지 않고 기다립니다. 활성 Run/GPT 요청이 있으면 백업을 거부합니다.

## 명령

```sh
devcontrol backup preview                 # 범위만 표시 (쓰기 없음)
devcontrol backup create --confirm        # 생성 후 즉시 검증 → VERIFIED
devcontrol backup list
devcontrol backup verify <id>             # 해시, integrity_check, git bundle verify, ref 대조
devcontrol daemon stop
devcontrol backup restore <id> --target <새 폴더> --confirm [--restore-refs]
```

대시보드 `/operations`에서는 미리보기와 생성만 가능합니다. 복원은 웹에 없습니다.

## 복원 규칙

1. 백업 검증에 실패하면 복원하지 않습니다.
2. 대상은 **비어 있는 새 폴더**만 허용. `<target>.restoring-<id>`에서 작업하고 끝에서만 이름을 바꿉니다.
   중단되면 원본 홈은 그대로, 대상은 생기지 않고, 남은 `.restoring-` 폴더는 사람이 확인 후 지웁니다.
3. 복원된 계획은 모두 `PAUSED (RESTORED)`, 활성 Run은 `INTERRUPTED`, 위임은 모두 철회됩니다. 자동 실행·자동 GPT 호출 없음.
4. `--restore-refs`는 저장소에 **없는** DevControl ref만 만듭니다. 기존 ref를 옮기지 않고(다르면 `CONFLICT_SKIPPED`),
   main 등 브랜치는 절대 쓰지 않습니다.
5. 예산 장부는 복원하지 않습니다. 새 홈의 marker에 백업 시점 high-water를 기록하므로, 현재 장부가 그보다 작으면(되감김)
   `LEDGER_UNAVAILABLE`로 막힙니다. 한도는 절대 초기화되지 않습니다.
6. 원본 홈은 복원 중 바이트 단위로 변경되지 않습니다.

## 다른 PC로 옮기기 / 별도 매체 보관

```sh
# 평문 복사는 금지. 암호화 내보내기만 사용 (passphrase는 환경변수로, 12자 이상, 분실 시 복구 불가)
set DEVCONTROL_BACKUP_PASS=...   # PowerShell: $env:DEVCONTROL_BACKUP_PASS = '...'
devcontrol backup export <id> --out E:\devcontrol\<id>.dcbk --passphrase-env DEVCONTROL_BACKUP_PASS
# 새 PC
devcontrol backup import E:\devcontrol\<id>.dcbk --passphrase-env DEVCONTROL_BACKUP_PASS
devcontrol backup verify <id>
devcontrol backup restore <id> --target C:\devcontrol-home --confirm
```

새 PC에서는 `projects/<id>/project.yaml`의 `repoPath`가 새 위치의 clone을 가리키도록 직접 수정한 뒤
`--restore-refs`로 후보 ref를 복구하세요(bundle 파일은 `git fetch <bundle> <ref>`로 수동 사용도 가능).

## 복원 리허설 (권장: 월 1회)

1. `devcontrol backup create --confirm` → `VERIFIED` 확인
2. `devcontrol daemon stop` → `devcontrol backup restore <id> --target <임시 폴더> --confirm`
3. `DEVCONTROL_HOME=<임시 폴더> devcontrol doctor` → BLOCK 없음 확인, 계획이 PAUSED인지 확인
4. 임시 폴더 삭제, 원래 데몬 재시작

## 마이그레이션과 롤백

마이그레이션은 up-only입니다. 기존 DB를 올릴 때 `devcontrol.db.pre-v<N>.bak`(VACUUM INTO 스냅샷)을 자동으로 남기고,
실패하면 트랜잭션이 롤백되어 원본이 그대로 남고 데몬은 시작을 거부합니다. 더 새 스키마의 DB는 손대지 않고 거부합니다.
롤백은 이전 빌드 + 이전 백업의 수동 복원으로만 합니다.
