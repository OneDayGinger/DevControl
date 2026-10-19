/**
 * Live timeline state for one run. Pure reducer:
 *  - de-duplicates by sequence (an event at or below the cursor is ignored),
 *  - flags gaps (the caller then resumes from the cursor),
 *  - keeps only the newest `windowSize` events in memory, so a 10,000-event run stays bounded,
 *  - tracks tool start/finish pairs without ever assuming success.
 */

export type UiEvent = { runId: string; sequence: number; type: string; timestamp: string; payload: unknown };

export type ToolCall = {
  toolUseId: string;
  name: string;
  summary: string;
  startedSeq: number;
  startedAt: string;
  finished?: { seq: number; at: string; isError: boolean };
};

export type TimelineState = {
  lastSequence: number;
  events: UiEvent[];
  /** Events received but no longer kept in the window. */
  evicted: number;
  received: number;
  duplicates: number;
  gaps: number;
  countsByType: Record<string, number>;
  tools: ToolCall[];
  lastEventAt?: string;
  ended?: { status: string };
};

export const DEFAULT_WINDOW = 1000;
const MAX_TOOLS = 300;

export const initialTimeline = (): TimelineState => ({
  lastSequence: 0,
  events: [],
  evicted: 0,
  received: 0,
  duplicates: 0,
  gaps: 0,
  countsByType: {},
  tools: [],
});

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});

export function toolSummary(input: unknown): string {
  const i = obj(input);
  for (const k of ['command', 'file_path', 'notebook_path', 'path', 'pattern', 'url', 'description']) {
    const v = i[k];
    if (typeof v === 'string') return v.length > 160 ? `${v.slice(0, 159)}…` : v;
  }
  return '';
}

export type TimelineAction =
  { type: 'events'; events: UiEvent[] } | { type: 'end'; status: string } | { type: 'reset' };

export function timelineReducer(
  state: TimelineState,
  action: TimelineAction,
  windowSize = DEFAULT_WINDOW,
): TimelineState {
  if (action.type === 'reset') return initialTimeline();
  if (action.type === 'end') return { ...state, ended: { status: action.status } };

  let { lastSequence, evicted, received, duplicates, gaps, lastEventAt } = state;
  const countsByType = { ...state.countsByType };
  const added: UiEvent[] = [];
  let tools = state.tools;
  let toolsCopied = false;
  const mutableTools = () => {
    if (!toolsCopied) {
      tools = tools.map((t) => ({ ...t }));
      toolsCopied = true;
    }
    return tools;
  };

  for (const e of [...action.events].sort((a, b) => a.sequence - b.sequence)) {
    if (e.sequence <= lastSequence) {
      duplicates++;
      continue;
    }
    if (e.sequence !== lastSequence + 1 && lastSequence !== 0) gaps++;
    lastSequence = e.sequence;
    received++;
    lastEventAt = e.timestamp;
    countsByType[e.type] = (countsByType[e.type] ?? 0) + 1;
    added.push(e);

    const p = obj(e.payload);
    if (e.type === 'TOOL_STARTED' && typeof p.toolUseId === 'string') {
      mutableTools().push({
        toolUseId: p.toolUseId,
        name: typeof p.name === 'string' ? p.name : '(tool)',
        summary: toolSummary(p.input),
        startedSeq: e.sequence,
        startedAt: e.timestamp,
      });
    } else if (e.type === 'TOOL_FINISHED' && typeof p.toolUseId === 'string') {
      const t = mutableTools().find((x) => x.toolUseId === p.toolUseId);
      if (t) t.finished = { seq: e.sequence, at: e.timestamp, isError: p.isError === true };
    }
  }
  if (tools.length > MAX_TOOLS) tools = tools.slice(tools.length - MAX_TOOLS);

  let events = added.length ? state.events.concat(added) : state.events;
  if (events.length > windowSize) {
    evicted += events.length - windowSize;
    events = events.slice(events.length - windowSize);
  }
  return {
    ...state,
    lastSequence,
    events,
    evicted,
    received,
    duplicates,
    gaps,
    countsByType,
    tools,
    lastEventAt,
  };
}

export type CurrentActivity =
  { kind: 'running-tool'; tool: ToolCall } | { kind: 'last-tool'; tool: ToolCall } | { kind: 'unknown' };

/** What Claude is observably doing. An unfinished tool is "running", never "succeeded". */
export function currentActivity(tools: ToolCall[]): CurrentActivity {
  const last = tools.at(-1);
  if (!last) return { kind: 'unknown' };
  return last.finished ? { kind: 'last-tool', tool: last } : { kind: 'running-tool', tool: last };
}

export type Tone = 'neutral' | 'active' | 'good' | 'warn' | 'bad';
export type EventView = { group: string; title: string; detail: string; tone: Tone };

/** One-line description of an event. Returns plain strings — rendering is always as text. */
export function describeEvent(e: UiEvent): EventView {
  const p = obj(e.payload);
  const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));
  switch (e.type) {
    case 'ASSISTANT_MESSAGE':
      if (p.kind === 'thinking')
        return {
          group: 'claude',
          title: 'Claude 사고',
          detail: `(내용 비공개, ${s(p.length)}자)`,
          tone: 'neutral',
        };
      return { group: 'claude', title: 'Claude', detail: s(p.text), tone: 'neutral' };
    case 'TOOL_STARTED':
      return {
        group: 'tool',
        title: `도구 시작: ${s(p.name)}`,
        detail: toolSummary(p.input),
        tone: 'active',
      };
    case 'TOOL_FINISHED':
      return {
        group: 'tool',
        title: `도구 ${p.isError ? '오류' : '종료'}: ${s(p.name ?? p.toolUseId)}`,
        detail: typeof p.content === 'string' ? p.content : JSON.stringify(p.content ?? ''),
        tone: p.isError ? 'bad' : 'neutral',
      };
    case 'STDERR':
      return { group: 'issue', title: 'stderr', detail: s(p.line), tone: 'warn' };
    case 'SYSTEM_WARNING':
      return { group: 'issue', title: `경고 ${s(p.code)}`, detail: s(p.message), tone: 'warn' };
    case 'FILE_CHANGED':
      return {
        group: 'file',
        title: `파일 ${s(p.changeType)}`,
        detail: s(p.path),
        tone: p.protectedPathViolation ? 'bad' : 'neutral',
      };
    case 'RUN_STATUS_CHANGED':
      return { group: 'lifecycle', title: '상태 변경', detail: `${s(p.from)} → ${s(p.to)}`, tone: 'neutral' };
    case 'RUN_STARTED':
      return {
        group: 'lifecycle',
        title: 'Claude 시작',
        detail: `pid ${s(p.pid)} · ${s(p.claudeVersion)}`,
        tone: 'active',
      };
    case 'SESSION_STARTED':
      return {
        group: 'lifecycle',
        title: '세션 시작',
        detail: `${s(p.sessionId)} (${s(p.model)})`,
        tone: 'neutral',
      };
    case 'CLAUDE_RESULT':
      return {
        group: 'lifecycle',
        title: `Claude 결과: ${s(p.subtype)}${p.isError ? ' (오류)' : ''}`,
        detail: s(p.result),
        tone: p.isError ? 'bad' : 'neutral',
      };
    case 'STOP_REQUESTED':
      return { group: 'lifecycle', title: '중지 요청', detail: s(p.reason), tone: 'warn' };
    case 'RUN_FINISHED':
      return { group: 'lifecycle', title: 'Run 종료 (Claude 실행 성공)', detail: '', tone: 'good' };
    case 'RUN_FAILED':
      return {
        group: 'issue',
        title: 'Run 실패',
        detail: `[${s(p.errorCode)}] ${s(p.message)}`,
        tone: 'bad',
      };
    case 'RUN_CANCELLED':
      return { group: 'lifecycle', title: 'Run 취소됨', detail: s(p.message), tone: 'warn' };
    case 'RUN_TIMED_OUT':
      return { group: 'issue', title: 'Run 시간 초과', detail: s(p.message), tone: 'bad' };
    case 'RUN_INTERRUPTED':
      return { group: 'issue', title: 'Run 중단됨', detail: s(p.reason), tone: 'bad' };
    case 'WORKSPACE_SNAPSHOT':
      return {
        group: 'file',
        title: p.phase === 'start' ? 'Worktree 준비' : 'Worktree 변경 수집',
        detail:
          p.phase === 'start' ? `base ${s(p.baseCommit).slice(0, 12)}` : `${s(p.filesChanged)}개 파일 변경`,
        tone: 'neutral',
      };
    case 'RUN_CREATED':
      return {
        group: 'lifecycle',
        title: 'Run 생성',
        detail: `시도 ${s(p.attempt)} · 제한 ${s(p.timeoutSeconds)}초`,
        tone: 'neutral',
      };
    case 'CLAUDE_SYSTEM':
      return { group: 'lifecycle', title: `시스템: ${s(p.subtype)}`, detail: '', tone: 'neutral' };
    default:
      return { group: 'other', title: e.type, detail: s(p.originalType), tone: 'neutral' };
  }
}

export const EVENT_GROUPS: { id: string; label: string }[] = [
  { id: 'claude', label: 'Claude 메시지' },
  { id: 'tool', label: '도구' },
  { id: 'file', label: '파일' },
  { id: 'issue', label: '오류/경고' },
  { id: 'lifecycle', label: '수명주기' },
  { id: 'other', label: '기타' },
];

// ---------------------------------------------------------------------------
// Review evidence
// ---------------------------------------------------------------------------

export type CommandEvidence = {
  toolUseId: string;
  name: string;
  command: string;
  startedSeq: number;
  /** OK/ERROR only when the tool reported a result; UNKNOWN when no result was recorded. */
  outcome: 'OK' | 'ERROR' | 'UNKNOWN';
};

/** Shell commands Claude ran and what the tool reported. Running a test is not passing it. */
export function commandEvidence(events: UiEvent[]): CommandEvidence[] {
  const out = new Map<string, CommandEvidence>();
  for (const e of events) {
    const p = obj(e.payload);
    if (e.type === 'TOOL_STARTED' && typeof p.toolUseId === 'string') {
      const name = typeof p.name === 'string' ? p.name : '';
      if (!/^(Bash|PowerShell)$/.test(name)) continue;
      out.set(p.toolUseId, {
        toolUseId: p.toolUseId,
        name,
        command: toolSummary(p.input),
        startedSeq: e.sequence,
        outcome: 'UNKNOWN',
      });
    } else if (e.type === 'TOOL_FINISHED' && typeof p.toolUseId === 'string') {
      const c = out.get(p.toolUseId);
      if (c) c.outcome = p.isError === true ? 'ERROR' : 'OK';
    }
  }
  return [...out.values()];
}
