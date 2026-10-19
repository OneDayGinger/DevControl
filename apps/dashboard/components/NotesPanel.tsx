'use client';
import { useState } from 'react';
import type { OperatorActionDTO } from '@core/api/contracts';
import { useCsrf } from '@/components/session';
import { LongText } from '@/components/ui';
import { apiPost } from '@/lib/client/api';
import { formatTime } from '@/lib/labels';

const KIND_LABEL: Record<OperatorActionDTO['kind'], string> = {
  APPROVE: '승인',
  REOPEN: '재개',
  NOTE: '메모',
  CRITERION_MARK: '완료 조건 표시',
};

/** Human notes + decision log. Notes are context only — they are never sent to Claude. */
export function NotesPanel(props: {
  projectId: string;
  taskId: string;
  runId?: string;
  actions: OperatorActionDTO[];
  onSaved: () => Promise<void>;
}) {
  const csrf = useCsrf();
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  return (
    <section>
      <h2>사람의 결정과 메모</h2>
      <p className="muted small">메모는 검토 기록용입니다. Claude에게 전달되거나 실행되지 않습니다.</p>
      {props.actions.length ? (
        <ul className="actions" data-testid="actions">
          {props.actions.map((a) => (
            <li key={a.id}>
              <span className="muted small">
                {formatTime(a.createdAt)} · {a.actor}
                {a.runId ? ` · run ${a.runId.slice(0, 8)}` : ''}
              </span>{' '}
              <b>{KIND_LABEL[a.kind]}</b>{' '}
              {a.kind === 'NOTE' ? (
                <LongText text={String(a.payload.text ?? '')} />
              ) : a.kind === 'CRITERION_MARK' ? (
                `#${Number(a.payload.index) + 1} → ${String(a.payload.verdict)}`
              ) : a.kind === 'APPROVE' ? (
                `${String(a.payload.fromStatus)} → COMPLETED (병합 없음)`
              ) : (
                `${String(a.payload.fromStatus)} → ${String(a.payload.toStatus)}`
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">기록 없음</p>
      )}
      <form
        className="row"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          try {
            await apiPost(
              `tasks/${encodeURIComponent(props.taskId)}/notes`,
              { project: props.projectId, runId: props.runId, text },
              csrf,
            );
            setText('');
            await props.onSaved();
          } catch (err) {
            setError((err as { message?: string }).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <textarea
          value={text}
          maxLength={4000}
          onChange={(e) => setText(e.target.value)}
          placeholder="메모 (최대 4000자)"
          data-testid="note-text"
        />
        <button className="btn" disabled={busy || !text.trim()} data-testid="note-save">
          메모 저장
        </button>
      </form>
      {error ? <div className="notice notice-bad">{error}</div> : null}
    </section>
  );
}
