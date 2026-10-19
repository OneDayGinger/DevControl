/**
 * Human-facing wording. SUCCEEDED, AWAITING_REVIEW, COMPLETED and "merge" are deliberately
 * different phrases: a successful Claude process is not an approved task, and approval is
 * not a merge.
 */
import type { RunStatusT, TaskStatusT } from '@core/api/contracts';

export type Tone = 'neutral' | 'active' | 'good' | 'warn' | 'bad';

export const RUN_LABEL: Record<RunStatusT, { text: string; tone: Tone; hint: string }> = {
  CREATED: { text: '생성됨', tone: 'active', hint: 'Run이 만들어졌고 곧 시작됩니다' },
  STARTING: { text: '시작 중', tone: 'active', hint: '사전 점검과 Git worktree 준비 중' },
  RUNNING: { text: '실행 중', tone: 'active', hint: 'Claude 프로세스가 동작 중' },
  STOPPING: { text: '중지 중', tone: 'warn', hint: '중지 요청을 처리하는 중' },
  SUCCEEDED: {
    text: 'Claude 실행 성공',
    tone: 'good',
    hint: '프로세스가 정상 종료했다는 뜻입니다. 작업 완료나 코드 검증을 의미하지 않습니다.',
  },
  FAILED: { text: '실패', tone: 'bad', hint: '오류 결과, 비정상 종료 또는 보호 규칙 위반' },
  CANCELLED: { text: '취소됨', tone: 'warn', hint: '사람이 중지했습니다' },
  TIMED_OUT: { text: '시간 초과', tone: 'bad', hint: '제한 시간을 넘어 자동 중지되었습니다' },
  INTERRUPTED: { text: '중단됨', tone: 'bad', hint: '데몬 종료/재시작으로 중단되었습니다' },
};

export const TASK_LABEL: Record<TaskStatusT, { text: string; tone: Tone; hint: string }> = {
  PENDING: { text: '대기 (의존성)', tone: 'neutral', hint: '선행 작업이 승인되지 않았습니다' },
  READY: { text: '시작 가능', tone: 'neutral', hint: '실행을 시작할 수 있습니다' },
  IN_PROGRESS: { text: '진행 중', tone: 'active', hint: '활성 Run이 있습니다' },
  AWAITING_REVIEW: {
    text: '검토 대기',
    tone: 'warn',
    hint: 'Claude 실행은 성공했지만 사람이 결과를 검토해야 합니다',
  },
  COMPLETED: { text: '승인 완료', tone: 'good', hint: '사람이 승인했습니다 (main 병합과는 별개)' },
  BLOCKED: { text: '보류', tone: 'bad', hint: '수동으로 보류된 작업' },
};

export const ACTIVE_RUN = new Set<RunStatusT>(['CREATED', 'STARTING', 'RUNNING', 'STOPPING']);
export const TERMINAL_RUN = new Set<RunStatusT>([
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'INTERRUPTED',
]);

export function formatDuration(startIso?: string, endIso?: string, now = Date.now()): string {
  if (!startIso) return '-';
  const start = Date.parse(startIso);
  const end = endIso ? Date.parse(endIso) : now;
  if (Number.isNaN(start) || Number.isNaN(end)) return '-';
  const s = Math.max(0, Math.round((end - start) / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분`;
  if (s >= 60) return `${Math.floor(s / 60)}분 ${s % 60}초`;
  return `${s}초`;
}

/** Local date-time, or '-' for missing values (never "Invalid Date"). */
export function formatTime(iso?: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('ko-KR', { hour12: false });
}
