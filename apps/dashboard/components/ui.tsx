'use client';
import { useRef, useState } from 'react';
import type { RunStatusT, TaskStatusT } from '@core/api/contracts';
import type { ApiError } from '@/lib/client/api';
import { RUN_LABEL, TASK_LABEL, type Tone } from '@/lib/labels';

export function Badge({ tone, children, title }: { tone: Tone; children: React.ReactNode; title?: string }) {
  return (
    <span className={`badge tone-${tone}`} title={title}>
      {children}
    </span>
  );
}

export function RunBadge({ status }: { status: RunStatusT }) {
  const l = RUN_LABEL[status];
  return (
    <Badge tone={l.tone} title={l.hint}>
      <span data-run-status={status}>{l.text}</span>
    </Badge>
  );
}

export function TaskBadge({ status }: { status: TaskStatusT }) {
  const l = TASK_LABEL[status];
  return (
    <Badge tone={l.tone} title={l.hint}>
      <span data-task-status={status}>{l.text}</span>
    </Badge>
  );
}

/** Loading / error / empty states are distinct: an empty list is not an error. */
export function Status({ loading, error, stale }: { loading?: boolean; error?: ApiError; stale?: boolean }) {
  if (error) {
    const offline = error.code === 'DAEMON_UNAVAILABLE' || error.code === 'NETWORK';
    return (
      <div
        className={`notice ${offline ? 'notice-warn' : 'notice-bad'}`}
        role="alert"
        data-testid="api-error"
      >
        {offline ? '데몬 오프라인 — ' : '오류 — '}
        {error.message}
        {stale ? ' (아래는 마지막으로 받은 데이터입니다)' : ''}
      </div>
    );
  }
  if (loading) return <div className="muted">불러오는 중…</div>;
  return null;
}

export function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="empty" data-testid="empty">
      {children}
    </div>
  );
}

/** Untrusted text: rendered as text only, length-limited with an explicit expand control. */
export function LongText({ text, limit = 600 }: { text: string; limit?: number }) {
  const [open, setOpen] = useState(false);
  if (text.length <= limit) return <span className="pre-wrap">{text}</span>;
  return (
    <span className="pre-wrap">
      {open ? text : `${text.slice(0, limit)}…`}{' '}
      <button className="link" onClick={() => setOpen(!open)}>
        {open ? '접기' : `전체 보기 (${text.length.toLocaleString()}자)`}
      </button>
    </span>
  );
}

/** Native <dialog> confirmation. Resolves the action only on an explicit click. */
export function ConfirmButton(props: {
  label: string;
  title: string;
  body: React.ReactNode;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  disabled?: boolean;
  danger?: boolean;
  testId?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <>
      <button
        className={props.danger ? 'btn btn-danger' : 'btn btn-primary'}
        disabled={props.disabled || busy}
        onClick={() => {
          setError(undefined);
          ref.current?.showModal();
        }}
        data-testid={props.testId}
      >
        {props.label}
      </button>
      <dialog ref={ref} className="dialog">
        <h3>{props.title}</h3>
        <div>{props.body}</div>
        {error ? <div className="notice notice-bad">{error}</div> : null}
        <div className="row">
          <button className="btn" onClick={() => ref.current?.close()} disabled={busy}>
            취소
          </button>
          <button
            className={props.danger ? 'btn btn-danger' : 'btn btn-primary'}
            disabled={busy}
            data-testid={props.testId ? `${props.testId}-confirm` : undefined}
            onClick={async () => {
              setBusy(true);
              try {
                await props.onConfirm();
                ref.current?.close();
              } catch (err) {
                setError((err as ApiError).message ?? String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? '처리 중…' : props.confirmLabel}
          </button>
        </div>
      </dialog>
    </>
  );
}
