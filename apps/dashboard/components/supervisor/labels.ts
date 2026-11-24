import type { Tone } from '@/lib/labels';

/** GPT output is a recommendation; none of these words mean "approved" or "tests passed". */
export const VERDICT_LABEL: Record<string, { text: string; tone: Tone }> = {
  PASS_RECOMMENDATION: { text: 'GPT 권고: 통과 (승인 아님)', tone: 'good' },
  CHANGES_RECOMMENDED: { text: 'GPT 권고: 수정 필요', tone: 'bad' },
  NEEDS_HUMAN: { text: 'GPT 권고: 사람 판단 필요', tone: 'warn' },
  INCONCLUSIVE: { text: 'GPT 판단 불가 (INCONCLUSIVE)', tone: 'warn' },
};

export const STATUS_LABEL: Record<string, { text: string; tone: Tone }> = {
  QUEUED: { text: '대기', tone: 'active' },
  PREPARING: { text: '준비 중', tone: 'active' },
  RUNNING: { text: '요청 중', tone: 'active' },
  COMPLETED: { text: '완료', tone: 'neutral' },
  FAILED: { text: '실패', tone: 'bad' },
  CANCELLED: { text: '취소됨', tone: 'warn' },
  STALE: { text: 'STALE (근거 변경됨)', tone: 'warn' },
  BLOCKED: { text: '차단됨 (호출 안 함)', tone: 'bad' },
};

export const BLOCK_LABEL: Record<string, string> = {
  GPT_DISABLED: 'GPT가 비활성화됨',
  FAKE_ONLY: 'Fake 모드 (실제 GPT 호출 없음)',
  KEY_MISSING: 'API 키 없음 (KEY_MISSING)',
  AUTH_REJECTED: 'API 인증 실패: 키 확인 및 데몬 재시작 필요',
  MODEL_NOT_ALLOWED: '허용되지 않은 모델/설정',
  EXTERNAL_TRANSFER_DENIED: '외부 전송 미동의',
  INPUT_LIMIT: '입력 토큰 한도 초과',
  OUTPUT_LIMIT: '출력 토큰 한도 초과',
  BUDGET_EXHAUSTED: '예산 소진 (BUDGET_EXHAUSTED)',
  QUOTA_EXHAUSTED: '호출 횟수 한도 도달',
  LEDGER_UNAVAILABLE: '예산 장부 사용 불가 (fail closed)',
  PRICE_UNKNOWN: '가격 정보 없음',
};

export const MODE_LABEL: Record<string, { text: string; tone: Tone }> = {
  DISABLED: { text: 'DISABLED', tone: 'bad' },
  FAKE: { text: 'FAKE (오프라인)', tone: 'neutral' },
  'TEST-LUNA': { text: 'TEST-LUNA', tone: 'warn' },
  'OPERATIONAL-SOL': { text: 'OPERATIONAL-SOL', tone: 'warn' },
};

export const CHECK_TONE: Record<string, Tone> = {
  PASS: 'good',
  FAIL: 'bad',
  NOT_RUN: 'neutral',
  UNKNOWN: 'warn',
};
export const CHECK_LABEL: Record<string, string> = {
  PASS: '검증 통과',
  FAIL: '검증 실패',
  NOT_RUN: '미실행',
  UNKNOWN: '알 수 없음',
};

/** Independent verification (DC-V2-05) outcomes — DevControl's own verdict, never GPT's and never Run.status. */
export const INDEPENDENT_VERDICT_LABEL: Record<string, { text: string; tone: Tone }> = {
  RUNNING: { text: '독립 검증 실행 중', tone: 'active' },
  PASS: { text: '독립 검증 통과 (PASS)', tone: 'good' },
  FAIL: { text: '독립 검증 실패 (FAIL)', tone: 'bad' },
  BLOCKED: { text: '독립 검증 차단됨', tone: 'warn' },
  INCONCLUSIVE: { text: '독립 검증 불확정', tone: 'warn' },
};

export const ASSESSMENT_LABEL: Record<string, { text: string; tone: Tone }> = {
  MET: { text: '충족 (GPT)', tone: 'good' },
  NOT_MET: { text: '미충족 (GPT)', tone: 'bad' },
  UNCLEAR: { text: '불명확 (GPT)', tone: 'warn' },
};

export const usd = (n: number | null | undefined, digits = 4) =>
  typeof n === 'number' ? `$${n.toFixed(digits)}` : '-';
