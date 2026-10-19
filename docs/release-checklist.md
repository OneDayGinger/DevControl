# v1.0 릴리스 체크리스트

`RELEASE_READY`는 자동 게이트 통과만으로 선언하지 않습니다. 아래 항목을 사람이 확인하고 서명합니다.
미검증 항목은 PASS로 표시하지 않습니다.

## 1. 자동 게이트 (네트워크 GPT/Claude 호출 0)

```sh
npm test               # Phase 0–5 전체 (vitest; 외부 fetch 차단)
npm run test:ui        # 대시보드 빌드 + Playwright (Fake Claude/GPT)
npm run lint
npm run typecheck
npm run format:check
npm run build
```

- [ ] 모두 통과
- [ ] 테스트 중 외부 요청 0: `tests/setup/no-network.ts`가 비-loopback fetch를 차단·기록하고 모든 통합 테스트가 그 목록이 비었음을 단언
- [ ] `docs/compatibility-manifest.json`이 코드와 일치 (`tests/unit/compat.test.ts`)

## 2. 수동 검증

- [ ] **MANUAL-01 Windows 실제 Claude**: `DEVCONTROL_CLAUDE_SMOKE=YES npm run smoke:claude -- --confirm-real-claude`
      (Claude 구독/쿼터 사용 가능성 사람 승인 후) → `pass: true`, run1 SUCCEEDED, run2 CANCELLED + processGone, main 불변
- [ ] **MANUAL-02 WSL2/Linux ISOLATED**: rootless Docker + 이미지 구성 → `devcontrol doctor`가 `ISOLATION_VERIFIED`,
      worktree 밖 쓰기 거부·자식 종료·네트워크 정책 확인. 미수행 시 해당 플랫폼은 "미검증", DELEGATED 사용 금지
- [ ] **MANUAL-03 사람 제어**: 대시보드에서 stop-now, GPT Disable, 위임 철회, 승인, 승격 실습
- [ ] **MANUAL-04 복원 리허설**: `docs/backup-restore.md`의 리허설 수행, 계획 PAUSED 유지 확인
- [ ] MANUAL-05 (선택) 실제 Sol 1회: 키·manifest·예산·전송 동의 후에만. v1.0 필수 아님
- [ ] 선택: `npm audit --omit=dev`, 라이선스 검토 (네트워크 필요)

## 3. 기준점

- [ ] 미커밋 변경 전체를 사람이 검토 (`git status`) — `.env`, `data/`, `backups/`가 커밋 대상에 없는지
- [ ] 사람이 첫 커밋/`v1.0.0` 태그 작성 (DevControl은 자동 커밋·태그·merge·push를 하지 않음)
- [ ] `docs/phase5-release-report.md`의 잔여 위험과 미검증 환경을 승인권자가 확인
