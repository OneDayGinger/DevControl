'use client';
import { useState } from 'react';
import type { PreviewDTO, TaskThreadDTO } from '@core/api/contracts';
import { useCsrf } from '@/components/session';
import { Badge, LongText, Status } from '@/components/ui';
import { apiPost, useApi } from '@/lib/client/api';
import { formatTime } from '@/lib/labels';
import { BLOCK_LABEL, STATUS_LABEL } from './labels';
import { TransferDialog } from './TransferDialog';

type Draft = {
  summary: string;
  changes: { section: string; action: string; text: string; rationale: string }[];
  risks: string[];
};

/**
 * Human questions and spec-change drafts. Answers and drafts are advice: nothing here sends
 * anything to Claude, edits the task file or controls a run (Stop is the Run page button).
 */
export function AskPanel({ projectId, taskId, runId }: { projectId: string; taskId: string; runId?: string }) {
  const csrf = useCsrf();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<'ASK' | 'PROPOSE'>('ASK');
  const thread = useApi<TaskThreadDTO>(`tasks/${encodeURIComponent(taskId)}/supervisor?project=${encodeURIComponent(projectId)}`, 3000);
  const base = `tasks/${encodeURIComponent(taskId)}/supervisor`;

  return (
    <section data-testid="ask-panel">
      <h2>GPT에게 질문 / 명세 변경 초안</h2>
      <p className="muted small">
        답변과 초안은 기록만 됩니다. Claude에게 전달되지 않고, 명세 파일을 바꾸지 않으며, Run을 멈추지 않습니다(중지는 Run 화면의
        Stop 버튼). 실제 GPT 사용 시 리뷰와 같은 호출 한도·예산을 소모합니다.
      </p>
      <div className="row">
        <label className="chip">
          <input type="radio" checked={kind === 'ASK'} onChange={() => setKind('ASK')} /> 질문
        </label>
        <label className="chip">
          <input type="radio" checked={kind === 'PROPOSE'} onChange={() => setKind('PROPOSE')} /> 변경 초안
        </label>
      </div>
      <div className="row">
        <textarea value={text} maxLength={1000} onChange={(e) => setText(e.target.value)} placeholder="최대 1000자" data-testid="ask-text" />
        <TransferDialog
          label={kind === 'ASK' ? '질문 보내기' : '초안 요청'}
          title={kind === 'ASK' ? 'GPT 질문 — 전송 내용 확인' : '명세 변경 초안 — 전송 내용 확인'}
          testId="ask"
          disabled={!text.trim()}
          loadPreview={() => apiPost<PreviewDTO>(`${base}/preview`, { kind, project: projectId, runId, text }, csrf)}
          submit={async (p) => {
            const path = kind === 'ASK' ? 'questions' : 'plan-drafts';
            const field = kind === 'ASK' ? { question: text } : { request: text };
            await apiPost(`${base}/${path}`, { project: projectId, runId, ...field, ...p }, csrf);
            setText('');
            await thread.reload();
          }}
        />
      </div>
      <Status error={thread.error} />
      {thread.data?.requests.filter((r) => r.status === 'BLOCKED' || r.status === 'FAILED').slice(0, 3).map((r) => (
        <div key={r.id} className="notice notice-warn small" data-testid="ask-blocked">
          {STATUS_LABEL[r.status]?.text}: {r.blockReason ? BLOCK_LABEL[r.blockReason] ?? r.blockReason : r.errorCode}
        </div>
      ))}
      <ul className="thread" data-testid="thread">
        {thread.data?.messages.map((m, i) => (
          <li key={i} data-role={m.role}>
            <Badge tone={m.role === 'human' ? 'neutral' : 'active'}>{m.role === 'human' ? '사람' : 'GPT (권고)'}</Badge>{' '}
            <span className="muted small">{formatTime(m.createdAt)}</span>
            <div><LongText text={m.content} limit={800} /></div>
          </li>
        ))}
      </ul>
      {thread.data?.drafts.length ? (
        <>
          <h3>명세 변경 초안</h3>
          <ul className="thread" data-testid="drafts">
            {thread.data.drafts.map((d, i) => {
              const draft = d.draft as Draft;
              return (
                <li key={i} data-stale={d.stale}>
                  {d.stale ? <Badge tone="warn">STALE — 명세가 바뀜</Badge> : <Badge tone="neutral">초안</Badge>}{' '}
                  <span className="muted small">{formatTime(d.createdAt)} · 원본 .md는 변경되지 않음</span>
                  <div className="small"><LongText text={draft.summary ?? ''} limit={400} /></div>
                  <ul className="small">
                    {draft.changes?.map((c, j) => (
                      <li key={j}>
                        <b>{c.action}</b> {c.section}: <LongText text={c.text} limit={300} /> <span className="muted">— {c.rationale}</span>
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
    </section>
  );
} // prettier-ignore
