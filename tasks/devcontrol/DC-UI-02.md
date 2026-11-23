---
id: DC-UI-02
title: Finish and verify DevControl dashboard UX from UI-01 checkpoint
dependencies: []
scopePaths:
  - apps/dashboard/**
limits:
  timeoutSeconds: 3600
  maxTurns: 50
---

# DC-UI-02 — 체크포인트 이어서 UI 마무리 및 검증

## 시작점 (필독)

이 Run은 프로젝트 `devcontrol`의 `baseRef: wip/DC-UI-01-checkpoint`에서 시작해야 한다. 해당 브랜치는 **커밋 `c80983048b259f7663ec8f9bc6827edd208ce67b`**이며, `main`의 `94e1e24`를 기반으로 6개 대시보드 파일을 이미 변경해 두었다.

선행 Run `DC-UI-01`은 `error_max_turns`로 종료했지만 다음 작업물이 체크포인트 커밋에 저장돼 있다.

- `apps/dashboard/app/(app)/layout.tsx`
- `apps/dashboard/app/(app)/page.tsx`
- `apps/dashboard/app/(app)/runs/[id]/page.tsx`
- `apps/dashboard/app/globals.css`
- `apps/dashboard/components/RunTable.tsx`
- `apps/dashboard/components/NavLinks.tsx`

**처음부터 재구현하지 말 것.** 시작 직후 `git rev-parse HEAD`로 `c809830...` 기준인지 확인한다. 기준이 다르면 안전하게 중단하고 보고한다. 이전 코드의 실제 상태를 먼저 점검한다. 이 체크포인트는 아직 검증·승인되지 않았다.

## 목표

상단 메뉴가 붙어 보이는 CSS 오류, Run의 경고/도구 오류가 애매하게 노출되는 문제, 장황한 회색 보충 문구 등 DevControl Dashboard의 불편함을 해결하고, 검증 가능한 완성 상태로 만든다. **핵심 상태와 다음 행동을 먼저 보여주고, 로그/진단/부연은 필요할 때 펼치는 구조**를 지향한다.

## Scope

- 기존 UI 체크포인트를 이어서 수정하고 검증한다.

## 우선순위 및 작업 순서

1. **체크포인트 코드부터 점검**: 기존 6개 파일의 변경과 TypeScript 구조를 확인한다. 특히 Run 상세의 큰 재작성 파일에 문법 오류·누락된 import·상태 오표시가 없는지 우선 확인한다. 단순히 턴을 소비하는 광범위 코드 조사는 반복하지 않는다.
2. **Run 상세 최종 정리**: Run 종료 상태, 기계적 검증, 인간 승인, Git main 반영을 구분한다. 확인 가능한 근거가 없는 단계는 `미확인` 또는 `별도 확인`으로 표시하며 성공으로 추론하지 않는다. CTA(결과 검토)는 맥락이 맞을 때만 눈에 띄게 둔다. 중복된 회색 설명은 제거하되 중요한 안전 구분은 짧게 보존한다.
3. **결과 검토 페이지 간결화(최소 범위)**: `apps/dashboard/app/(app)/runs/[id]/review/page.tsx`에서 완료 조건/기계적 검증/사람의 판정 흐름을 읽기 쉽게 배치한다. 기존 판단·승인·검증 API와 기능은 변경하지 않는다. UI에서 검증이 없는 항목을 자동 PASS로 표시하지 않는다.
4. **헤더·Overview·진단 UX 점검**: 기존 `NavLinks`, `globals.css`, `RunTable`의 구현을 재사용한다. 1762/1280/768px에서 헤더의 링크 겹침이나 가로 overflow가 없어야 한다. `경고 N`, `도구 오류 N`, stderr 등 실제 수치는 보존하되 정상 Run의 주요 요약을 지배하지 않게 한다. 실패 Run은 쉽게 구분한다.
5. **검증 실행**: 실제 루트/대시보드 package.json에 존재하는 명령만 사용하여 `npm run typecheck`, `npm run lint`, `npm run test`, `npm run dashboard:build`의 실행 가능 여부를 판단하고 가능한 검사를 수행한다. DevControl의 별도 기계적 검증도 후속으로 실행된다. 셸 권한 제한으로 명령을 실행할 수 없다면 우회 시도를 반복하지 말고 `미실행`으로 보고한다.
6. **보고**: 변경 파일 목록, 각 검사 PASS/FAIL/미실행, 사람의 브라우저 확인이 필요한 사항, 남은 문제를 간결하게 정리한다. 브라우저 화면을 보지 못했다면 봤다고 주장하지 않는다.

전체 코드 재작성, 의존성 추가, 기능 확장은 피한다. **작업 턴 일부를 반드시 빌드·테스트와 최종 보고에 남긴다.**

## 완료 조건

- 체크포인트의 6개 파일을 보존·검토하고, 그 위에서 추가 수정했다. `main`에 직접 수정하지 않았다.
- Run 상세에서 실행/검증/승인/병합의 서로 다른 상태를 잘못 성공으로 표시하지 않는다.
- 반복적 회색 문구를 정리하고, 경고 및 오류의 실제 값은 상세에서 확인할 수 있다.
- 상단 메뉴가 명료하고, 폭 1762/1280/768px에서 배치 문제가 없다. 확인하지 못한 폭은 미확인으로 적는다.
- 기존 Overview / Automation / Operations / Run / 결과 검토의 탐색 및 승인 UI가 훼손되지 않았다.
- 대시보드 관련 검증과 결과를 구체적으로 보고한다.
- **체크포인트까지 포함한 전체 차이**(`94e1e24..최종 커밋`, 혹은 `main` 대비 전체 변경)를 검토하고 변경 파일이 모두 `apps/dashboard/**`에만 속한다.

## Out of Scope

- Dashboard 외부 코드, 데몬, DB 및 승인 로직 변경 금지.

## 금지·보호 사항

- 데몬/DB/상태 머신/검증·승인 API/자동화 및 GPT Supervisor 설정 변경 금지.
- `projects/**`, `tasks/**`, `src/**`, `data/**`, `.github/**`, Android InkGraph 프로젝트 수정 금지.
- Git commit, merge, push 자동 수행 금지. 사용자 검토·명시적 승인 전 `main` 반영 금지.
- 루트 `package.json`, 잠금 파일, 의존성, Next.js 프레임워크 업그레이드 금지.
- 로컬 운영 대시보드의 3000번 포트를 임의로 종료하거나 점유하지 말 것.

## 참고

원래 DC-UI-01은 최대 턴 수에 도달하여 FAILED이고, 체크포인트는 작업을 보존하는 용도다. **후속 Task가 성공하더라도 선행 Run이 성공으로 바뀌는 것은 아니다.** Run 검토에서는 선행 6개 파일을 포함한 최종 전체 변경을 함께 확인한다.
