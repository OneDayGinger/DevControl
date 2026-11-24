'use client';
import { useRef, useState } from 'react';
import type { PreviewDTO } from '@core/api/contracts';
import type { ApiError } from '@/lib/client/api';
import { BLOCK_LABEL, usd } from './labels';

/**
 * Two-step request: (1) fetch a preview — never calls a model — showing exactly what would
 * be sent and the worst-case cost; (2) only after the human ticks the consent box, submit with
 * that manifest hash and a fresh idempotency key (re-clicks reuse the same key).
 */
export function TransferDialog(props: {
  label: string;
  title: string;
  disabled?: boolean;
  testId: string;
  loadPreview: () => Promise<PreviewDTO>;
  submit: (p: {
    manifestHash: string;
    idempotencyKey: string;
    confirmExternalTransfer: boolean;
  }) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<PreviewDTO>();
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const idem = useRef('');

  return (
    <>
      <button
        className="btn btn-primary"
        disabled={props.disabled || busy}
        data-testid={props.testId}
        onClick={async () => {
          setError(undefined);
          setConsent(false);
          setPreview(undefined);
          idem.current = crypto.randomUUID();
          ref.current?.showModal();
          try {
            setPreview(await props.loadPreview());
          } catch (err) {
            setError((err as ApiError).message ?? String(err));
          }
        }}
      >
        {props.label}
      </button>
      <dialog ref={ref} className="dialog dialog-wide" data-testid={`${props.testId}-dialog`}>
        <h3>{props.title}</h3>
        {!preview && !error ? <p className="muted">전송 내용을 계산하는 중… (모델 호출 없음)</p> : null}
        {preview ? (
          <div className="small">
            <dl className="meta">
              <dt>대상</dt>
              <dd>
                {preview.provider === 'fake'
                  ? 'Fake Supervisor (외부 전송 없음, 비용 없음)'
                  : `OpenAI ${preview.model}`}
              </dd>
              <dt>입력 토큰 상한</dt>
              <dd>
                {preview.inputTokensUpperBound.toLocaleString()} /{' '}
                {preview.manifest.maxInputTokens.toLocaleString()}
              </dd>
              <dt>최대 예약 비용</dt>
              <dd data-testid="max-reservation">{usd(preview.maxReservationUsd)}</dd>
              <dt>근거 해시</dt>
              <dd className="mono">{preview.manifestHash.slice(0, 16)}…</dd>
            </dl>
            <h4>전송될 파일</h4>
            <ul className="plain" data-testid="manifest-files">
              {preview.manifest.included.files.map((f) => (
                <li key={f.path}>
                  <span className="mono">{f.path}</span> —{' '}
                  {f.diff === 'INCLUDED'
                    ? `diff ${f.hunks}개 hunk`
                    : f.diff === 'PARTIAL'
                      ? `일부 (${f.hunks} hunk)`
                      : f.diff === 'SNIPPET' ? '소스 앞부분 포함' : '내용 제외'}
                </li>
              ))}
            </ul>
            {preview.plannerPayload ? <details open><summary>실제 전송 데이터 (마스킹 적용)</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 320, overflow: 'auto' }}>{preview.plannerPayload}</pre></details> : null}
            {preview.manifest.omitted.length ? (
              <>
                <h4>제외된 자료</h4>
                <ul className="plain" data-testid="manifest-omitted">
                  {preview.manifest.omitted.map((o, i) => (
                    <li key={i}>
                      <span className="mono">{o.item}</span> — {o.reason}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {preview.manifest.evidenceIncomplete ? (
              <div className="notice notice-warn" data-testid="evidence-incomplete">
                EVIDENCE_INCOMPLETE — 일부 근거가 빠져 있어 결과는 최대 INCONCLUSIVE입니다.
              </div>
            ) : null}
            {preview.manifest.limitations.length ? (
              <ul className="small muted">
                {preview.manifest.limitations.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            ) : null}
            {preview.wouldBlock ? (
              <div className="notice notice-bad" data-testid="would-block">
                요청이 차단됩니다: {BLOCK_LABEL[preview.wouldBlock.reason] ?? preview.wouldBlock.reason} —{' '}
                {preview.wouldBlock.detail}
              </div>
            ) : null}
            <label className="row">
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
                data-testid={`${props.testId}-consent`}
              />
              위 내용을 {preview.provider === 'fake' ? 'Fake Supervisor로' : '외부(OpenAI)로'} 전송하는 것에
              동의합니다
              {preview.provider === 'fake' ? '' : ' (GPT 호출 1회 한도와 예약 비용을 소모합니다)'}
            </label>
          </div>
        ) : null}
        {error ? <div className="notice notice-bad">{error}</div> : null}
        <div className="row">
          <button className="btn" onClick={() => ref.current?.close()} disabled={busy}>
            취소
          </button>
          <button
            className="btn btn-primary"
            disabled={!preview || busy || !consent}
            data-testid={`${props.testId}-confirm`}
            onClick={async () => {
              if (!preview) return;
              setBusy(true);
              setError(undefined);
              try {
                await props.submit({
                  manifestHash: preview.manifestHash,
                  idempotencyKey: idem.current,
                  confirmExternalTransfer: consent,
                });
                ref.current?.close();
              } catch (err) {
                setError((err as ApiError).message ?? String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? '요청 중…' : '요청'}
          </button>
        </div>
      </dialog>
    </>
  );
}
