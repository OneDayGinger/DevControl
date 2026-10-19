import type { PlanDTO } from '@core/api/contracts';
import type { Tone } from '@/lib/labels';

type PlanStatusT = PlanDTO['status'];

/** Plan states in human words. Waiting states always say who has to act. */
export const PLAN_LABEL: Record<PlanStatusT, { text: string; tone: Tone; hint: string }> = {
  DRAFT: { text: '초안', tone: 'neutral', hint: '아직 아무것도 실행되지 않았습니다' },
  READY: { text: '준비', tone: 'active', hint: '다음 단계를 계산 중' },
  RUNNING: { text: 'Claude 실행 중', tone: 'active', hint: '계획이 시작한 Claude Run이 동작 중' },
  WAITING_REVIEW: { text: 'GPT 리뷰 중', tone: 'active', hint: '조언 전용 GPT 리뷰를 기다리는 중' },
  WAITING_CONSENT: {
    text: '외부 전송 동의 필요',
    tone: 'warn',
    hint: '사람이 manifest를 확인하고 리뷰를 요청해야 합니다',
  },
  WAITING_APPROVAL: {
    text: '사람 승인 필요',
    tone: 'warn',
    hint: 'GPT 결과는 조언일 뿐입니다. 작업 승인은 사람만 합니다',
  },
  WAITING_PROMOTION: {
    text: '승격 필요',
    tone: 'warn',
    hint: '승인된 후보를 내부 approved-tip으로 옮겨야 다음 작업이 시작됩니다',
  },
  WAITING_BUDGET: {
    text: '예산/할당량 대기',
    tone: 'warn',
    hint: 'GPT 한도 소진. 한도는 여기서 올릴 수 없습니다',
  },
  NEEDS_HUMAN: { text: '사람 판단 필요', tone: 'bad', hint: '자동 진행이 안전하지 않아 멈췄습니다' },
  PAUSING: { text: '일시정지 중', tone: 'warn', hint: '현재 작업이 끝나면 멈춥니다' },
  PAUSED: { text: '일시정지', tone: 'neutral', hint: '재개하거나 취소하세요' },
  COMPLETED: { text: '완료', tone: 'good', hint: '모든 작업이 승인·승격되었습니다 (main은 변경되지 않음)' },
  CANCELLED: { text: '취소됨', tone: 'neutral', hint: '사람이 취소했습니다' },
  FAILED: { text: '실패', tone: 'bad', hint: '계획이 실패 상태로 끝났습니다' },
};

export const MODE_LABEL: Record<PlanDTO['mode'], string> = {
  OFF: 'OFF (실행 안 함)',
  GUIDED: 'GUIDED (리뷰마다 사람 동의)',
  DELEGATED: 'DELEGATED (범위 제한 위임)',
};
