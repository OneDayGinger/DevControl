'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import type {
  DelegationPreviewDTO,
  PlanCandidatesDTO,
  PlanDetailDTO,
  PlanDTO,
  PlanEventDTO,
} from '@core/api/contracts';
import { MODE_LABEL, PLAN_LABEL } from '@/components/automation/labels';
import { useCsrf } from '@/components/session';
import { Badge, ConfirmButton, Empty, LongText, Status } from '@/components/ui';
import { type ApiError, apiPost, useApi } from '@/lib/client/api';
import { usePlanStream } from '@/lib/client/usePlanStream';

const ACTIVE = [
  'READY',
  'RUNNING',
  'WAITING_REVIEW',
  'WAITING_CONSENT',
  'WAITING_APPROVAL',
  'WAITING_PROMOTION',
  'WAITING_BUDGET',
  'NEEDS_HUMAN',
  'PAUSING',
  'PAUSED',
];
const newKey = () => crypto.randomUUID();

function eventText(e: PlanEventDTO): string {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  if (e.type === 'PLAN_STATUS_CHANGED' || e.type === 'PLAN_WAIT_REASON') {
    return `${String(p.from)} → ${String(p.to)}${p.reason ? ` [${String(p.reason)}]` : ''}${p.detail ? ` — ${String(p.detail)}` : ''}`;
  }
  return Object.entries(p)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
    .map(([k, v]) => `${k}=${String(v).slice(0, 80)}`)
    .join(' ');
}

/** What the human does next, with a link to where it is done. Never an automatic action. */
function NextAction({ detail }: { detail: PlanDetailDTO }) {
  const p = detail.plan;
  const lastRun = [...detail.steps]
    .reverse()
    .find((s) => s.stepType === 'RUN' && s.taskId === detail.currentTaskId)?.runId;
  const link =
    p.status === 'WAITING_CONSENT' && lastRun ? (
      <Link href={`/runs/${encodeURIComponent(lastRun)}/review`} data-testid="go-review">
        evidence manifest 확인 후 리뷰 요청 →
      </Link>
    ) : p.status === 'WAITING_APPROVAL' && detail.currentTaskId ? (
      <Link
        href={`/tasks/${encodeURIComponent(detail.currentTaskId)}?project=${encodeURIComponent(p.projectId)}`}
        data-testid="go-approve"
      >
        작업 페이지에서 승인 (승인 ≠ merge) →
      </Link>
    ) : null;
  if (!detail.nextHumanAction) return null;
  return (
    <div className="notice notice-warn" data-testid="next-action">
      다음 사람 작업: {detail.nextHumanAction} {link}
    </div>
  );
}

function Controls({ plan, reload }: { plan: PlanDTO; reload: () => Promise<void> }) {
  const csrf = useCsrf();
  const [error, setError] = useState<string>();
  const send = (cmd: string, confirm: boolean) => async () => {
    setError(undefined);
    await apiPost(`automation/plans/${encodeURIComponent(plan.id)}/${cmd}`, { confirm: confirm || undefined, idempotencyKey: newKey(), expectedVersion: plan.version }, csrf);
    await reload();
  };
  const quick = (cmd: string, label: string, testId: string, danger = false) => (
    <button
      className={danger ? 'btn btn-danger' : 'btn'}
      data-testid={testId}
      onClick={() => send(cmd, false)().catch((e: ApiError) => setError(e.message))}
    >
      {label}
    </button>
  );
  const active = ACTIVE.includes(plan.status);
  return (
    <section className="controls" data-testid="plan-controls">
      {plan.status === 'DRAFT' && plan.mode !== 'OFF' ? (
        <ConfirmButton
          label="활성화"
          title="계획 활성화"
          testId="plan-activate"
          confirmLabel="활성화"
          body={
            <p>
              첫 작업부터 Claude Run을 시작합니다. GPT 리뷰는{' '}
              {plan.mode === 'GUIDED' ? '매번 당신의 manifest 동의가 있어야만' : '위임 범위 안에서만'} 전송됩니다. 작업 승인과 후보 승격은 항상 사람이 합니다.
            </p>
          }
          onConfirm={send('activate', true)}
        />
      ) : null}
      {active && plan.status !== 'PAUSED' && plan.status !== 'PAUSING' ? quick('pause', '일시정지 (안전 지점)', 'plan-pause') : null}
      {active ? quick('stop-now', '즉시 중지', 'plan-stop-now', true) : null}
      {plan.status === 'PAUSED' || plan.status === 'NEEDS_HUMAN' ? (
        <ConfirmButton label="재개" title="계획 재개" testId="plan-resume" confirmLabel="재개" body={<p>상태를 확인했고 계속 진행합니다. 자동 재시도·한도 증가는 없습니다.</p>} onConfirm={send('resume', true)} />
      ) : null}
      {plan.status === 'DRAFT' || active ? (
        <ConfirmButton label="취소" title="계획 취소" danger testId="plan-cancel" confirmLabel="계획 취소" body={<p>진행 중인 Run/리뷰를 멈추고 위임을 철회합니다. 되돌릴 수 없습니다.</p>} onConfirm={send('cancel', true)} />
      ) : null}
      {error ? (
        <div className="notice notice-bad" role="alert" data-testid="control-error">
          {error}
        </div>
      ) : null}
    </section>
  );
} // prettier-ignore

function Candidates({ plan, detail, reload }: { plan: PlanDTO; detail: PlanDetailDTO; reload: () => Promise<void> }) {
  const csrf = useCsrf();
  const { data } = useApi<PlanCandidatesDTO>(`automation/plans/${encodeURIComponent(plan.id)}/candidates`, 4000);
  if (!data) return null;
  if (!data.candidates.length) return <Empty>아직 후보 snapshot이 없습니다.</Empty>;
  const current = detail.currentTaskId;
  const latestForCurrent = [...data.candidates].reverse().find((c) => c.taskId === current);
  return (
    <table className="table" data-testid="candidates">
      <thead>
        <tr>
          <th>작업</th>
          <th>Run</th>
          <th>시도</th>
          <th>후보 커밋</th>
          <th>검사</th>
          <th>리뷰 (조언)</th>
          <th>승격</th>
        </tr>
      </thead>
      <tbody>
        {data.candidates.map((c) => (
          <tr key={c.runId} data-testid={`candidate-${c.runId}`}>
            <td>{c.taskId}</td>
            <td>
              <Link href={`/runs/${encodeURIComponent(c.runId)}`}>{c.runId.slice(0, 8)}</Link>
            </td>
            <td>{c.attempt ?? ''}</td>
            <td className="mono">{c.candidateCommit.slice(0, 12)}</td>
            <td>{c.checks.map((x) => `${x.name}:${x.status}`).join(' ')}</td>
            <td>{c.review ? `${c.review.status}${c.review.verdict ? ` / ${c.review.verdict}` : ''}` : '-'}</td>
            <td>
              {c.promoted ? (
                <Badge tone="good">승격됨</Badge>
              ) : plan.status === 'WAITING_PROMOTION' && c === latestForCurrent ? (
                <ConfirmButton
                  label="승격"
                  title="후보 승격"
                  testId="promote"
                  confirmLabel="approved-tip 이동"
                  body={
                    <p>
                      작업 {c.taskId}의 승인된 후보 <span className="mono">{c.candidateCommit.slice(0, 12)}</span>를 내부 ref{' '}
                      <span className="mono">refs/devcontrol/projects/{plan.projectId}/approved-tip</span>로 옮깁니다. main 브랜치는 변경되지 않습니다. 다음 작업이 이 후보에서 시작됩니다.
                    </p>
                  }
                  onConfirm={async () => {
                    await apiPost(`automation/plans/${encodeURIComponent(plan.id)}/promote`, { confirm: true, taskId: c.taskId, candidateCommit: c.candidateCommit, idempotencyKey: newKey() }, csrf);
                    await reload();
                  }}
                />
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
} // prettier-ignore

function DelegationPanel({ plan, detail, reload }: { plan: PlanDTO; detail: PlanDetailDTO; reload: () => Promise<void> }) {
  const csrf = useCsrf();
  const [paths, setPaths] = useState('src/**');
  const [preview, setPreview] = useState<DelegationPreviewDTO>();
  const [phrase, setPhrase] = useState('');
  const [error, setError] = useState<string>();
  const d = detail.delegation;
  if (plan.mode !== 'DELEGATED') return null;
  const allowedPaths = paths.split(',').map((s) => s.trim()).filter(Boolean);
  return (
    <section className="card" data-testid="delegation">
      <h2>위임 (delegation-v1)</h2>
      {d ? (
        <p>
          동의 <span className="mono">{d.consentId}</span> — {d.revokedAt ? `철회됨 (${d.revokedAt})` : `만료 ${d.expiresAt}`}{' '}
          {!d.revokedAt ? (
            <button className="btn btn-danger" data-testid="delegation-revoke" onClick={async () => {
              try {
                await apiPost(`automation/plans/${encodeURIComponent(plan.id)}/delegations/${encodeURIComponent(d.consentId)}/revoke`, {}, csrf);
                await reload();
              } catch (e) {
                setError((e as ApiError).message);
              }
            }}>
              즉시 철회
            </button>
          ) : null}
        </p>
      ) : (
        <>
          <label>
            허용 경로 (쉼표 구분){' '}
            <input value={paths} onChange={(e) => { setPaths(e.target.value); setPreview(undefined); }} data-testid="delegation-paths" />
          </label>{' '}
          <button className="btn" data-testid="delegation-preview" onClick={async () => {
            setError(undefined);
            try {
              setPreview(await apiPost<DelegationPreviewDTO>(`automation/plans/${encodeURIComponent(plan.id)}/delegations/preview`, { allowedPaths }, csrf));
            } catch (e) {
              setError((e as ApiError).message);
            }
          }}>
            위험·범위 미리보기
          </button>
          {preview ? (
            <div data-testid="delegation-risks">
              <ul>
                {preview.risks.map((r) => <li key={r}>{r}</li>)}
              </ul>
              <ul className="plain">
                {preview.prerequisites.map((p) => <li key={p.what}>{p.ok ? '✔' : '✘'} {p.what}</li>)}
              </ul>
              <p>
                계속하려면 정확히 입력하세요: <span className="mono" data-testid="delegation-phrase-hint">{preview.confirmationPhrase}</span>
              </p>
              <input value={phrase} onChange={(e) => setPhrase(e.target.value)} data-testid="delegation-phrase" aria-label="확인 문구" />{' '}
              <button className="btn btn-primary" disabled={!preview.ready || phrase !== preview.confirmationPhrase} data-testid="delegation-create" onClick={async () => {
                setError(undefined);
                try {
                  await apiPost(`automation/plans/${encodeURIComponent(plan.id)}/delegations`, { confirm: true, confirmationPhrase: phrase, allowedPaths, idempotencyKey: newKey() }, csrf);
                  await reload();
                } catch (e) {
                  setError((e as ApiError).message);
                }
              }}>
                위임 동의
              </button>
            </div>
          ) : null}
        </>
      )}
      {error ? <div className="notice notice-bad" role="alert">{error}</div> : null}
    </section>
  );
} // prettier-ignore

function Timeline({ planId }: { planId: string }) {
  const { events, connection } = usePlanStream(planId);
  return (
    <section>
      <h2>
        타임라인{' '}
        <span className="muted" data-testid="plan-stream-state">
          ({connection})
        </span>
      </h2>
      {events.length ? (
        <ol className="plain" data-testid="plan-timeline">
          {events.map((e) => (
            <li key={e.sequence} data-seq={e.sequence}>
              <span className="muted">
                #{e.sequence} {e.createdAt}
              </span>{' '}
              <strong>{e.type}</strong> <LongText text={eventText(e)} limit={300} />
            </li>
          ))}
        </ol>
      ) : (
        <Empty>이벤트 없음</Empty>
      )}
    </section>
  );
}

export default function PlanPage() {
  const { id } = useParams<{ id: string }>();
  const { data, error, loading, reload } = useApi<PlanDetailDTO>(
    `automation/plans/${encodeURIComponent(id)}`,
    2000,
  );
  if (!data) return <Status loading={loading} error={error} />;
  const p = data.plan;
  const label = PLAN_LABEL[p.status];
  return (
    <>
      <p className="crumbs">
        <Link href="/">Overview</Link> / <Link href="/automation">Automation</Link> / 계획
      </p>
      <h1 className="mono">{p.id}</h1>
      <Status error={error} stale />
      <div className="row wrap">
        <Badge tone={label.tone} title={label.hint}>
          <span data-plan-status={p.status} data-testid="plan-status">
            {label.text}
          </span>
        </Badge>
        <span>{MODE_LABEL[p.mode]}</span>
        <span>프로젝트 {p.projectId}</span>
        <span>
          작업{' '}
          {p.tasks.map((t) => (t.taskId === data.currentTaskId ? `[${t.taskId}]` : t.taskId)).join(' → ')}
        </span>
        <span className="muted">
          Claude {data.counts.claudeRuns}/{p.limits.maxTotalClaudeRuns} · 리뷰 {data.counts.reviews}/
          {p.limits.maxAutoReviewsPerPlan}
        </span>
      </div>
      {p.waitReason ? (
        <p data-testid="wait-reason">
          <strong>{p.waitReason}</strong> {p.waitDetail ? <LongText text={p.waitDetail} limit={400} /> : null}
        </p>
      ) : null}
      <NextAction detail={data} />
      <Controls plan={p} reload={reload} />
      <DelegationPanel plan={p} detail={data} reload={reload} />
      <h2>후보 (내부 ref, main과 무관)</h2>
      <Candidates plan={p} detail={data} reload={reload} />
      {data.fixes.length ? (
        <section>
          <h2>수정 지시 (GPT 조언에서 생성, 검증됨)</h2>
          {data.fixes.map((f) => (
            <details key={f.targetRunId}>
              <summary className="mono">
                → run {f.targetRunId.slice(0, 8)} · {f.instructionHash.slice(0, 12)}
              </summary>
              <LongText text={f.content} limit={2000} />
            </details>
          ))}
        </section>
      ) : null}
      <Timeline planId={p.id} />
    </>
  );
}
