'use client';
import type { ChecksDTO, PreviewDTO, ReviewListDTO, SupervisorStatusDTO } from '@core/api/contracts';
import { useCsrf } from '@/components/session';
import { Badge, ConfirmButton, LongText, Status } from '@/components/ui';
import { apiGet, apiPost, useApi } from '@/lib/client/api';
import { formatTime } from '@/lib/labels';
import { BLOCK_LABEL, CHECK_LABEL, CHECK_TONE, MODE_LABEL, STATUS_LABEL, usd, VERDICT_LABEL } from './labels';
import { RefLink } from './RefLink';
import { TransferDialog } from './TransferDialog';

type Meters = {
  test: { requests: number; requestLimit: number; usd: number; usdLimit: number };
  operational: {
    last24h: number;
    limit24h: number;
    last30d: number;
    limit30d: number;
    usd30d: number;
    usd30dLimit: number;
    usdLifetime: number;
    usdLifetimeLimit: number;
    usdProject: number | null;
    usdProjectLimit: number;
    taskRequests: number | null;
    taskLimit: number;
  };
  global: { usd: number; usdLimit: number };
};

export function SupervisorStatusCard({ status }: { status: SupervisorStatusDTO }) {
  const csrf = useCsrf();
  const meters = (status.ledger as { meters?: Meters }).meters;
  const mode = MODE_LABEL[status.mode] ?? { text: status.mode, tone: 'neutral' as const };
  return (
    <div className="card" data-testid="supervisor-status" data-mode={status.mode} data-callable={status.callable}>
      <div className="row between">
        <div className="row">
          <b>GPT Supervisor</b> <Badge tone={mode.tone}>{mode.text}</Badge>
          {status.callable ? <Badge tone="good">요청 가능</Badge> : <Badge tone="bad">REQUEST_BLOCKED</Badge>}
        </div>
        <ConfirmButton
          label="Disable GPT"
          title="GPT Supervisor 비활성화"
          danger
          testId="disable-gpt"
          disabled={status.killSwitch.disabled}
          body={<p>새 GPT 요청을 즉시 모두 차단하고 진행 중인 요청을 중단합니다. 다시 켜려면 CLI에서 <code>devcontrol supervisor enable --confirm</code>을 실행해야 합니다.</p>}
          confirmLabel="즉시 비활성화"
          onConfirm={async () => {
            await apiPost('supervisor/disable', { confirm: true }, csrf);
            window.location.reload();
          }}
        />
      </div>
      {status.blockReason ? (
        <div className="small" data-testid="block-reason" data-reason={status.blockReason}>
          BLOCK_REASON: <b>{BLOCK_LABEL[status.blockReason] ?? status.blockReason}</b>
          {status.blockDetail ? <span className="muted"> — {status.blockDetail}</span> : null}
        </div>
      ) : null}
      <div className="small muted">
        운영 모델 <span className="mono">{status.operational.model}</span> · 입력 ${status.operational.price.inputPerMillion}/1M · 출력 $
        {status.operational.price.outputPerMillion}/1M · 요청당 예약 최대 {usd(status.operational.maxReservationUsd, 3)} (상한{' '}
        {usd(status.operational.perRequestUsd, 2)}) · API 키 {status.keyConfigured ? '설정됨' : '없음 (KEY_MISSING)'}
        {status.provider === 'fake' ? ' · 현재 Fake 모드라 실제 GPT를 호출하지 않습니다' : ''}
      </div>
      {status.configErrors.length ? <div className="notice notice-warn small">{status.configErrors.join(' / ')}</div> : null}
      <div className="meters small" data-testid="meters">
        {meters ? (
          <>
            <span>Test {meters.test.requests}/{meters.test.requestLimit}</span>
            <span>운영 {meters.operational.last24h}/{meters.operational.limit24h} (24h)</span>
            <span>{meters.operational.last30d}/{meters.operational.limit30d} (30d)</span>
            {meters.operational.taskRequests !== null ? <span>Task {meters.operational.taskRequests}/{meters.operational.taskLimit}</span> : null}
            <span>30일 {usd(meters.operational.usd30d)}/{usd(meters.operational.usd30dLimit, 2)}</span>
            <span>누적 {usd(meters.operational.usdLifetime)}/{usd(meters.operational.usdLifetimeLimit, 2)}</span>
            {meters.operational.usdProject !== null ? <span>프로젝트 {usd(meters.operational.usdProject)}/{usd(meters.operational.usdProjectLimit, 2)}</span> : null}
            <span>전역 {usd(meters.global.usd)}/{usd(meters.global.usdLimit, 2)}</span>
          </>
        ) : (
          <span>예산 장부: {status.ledger.state === 'NOT_CREATED' ? '아직 실제 호출 없음 (0회 사용)' : status.ledger.state}</span>
        )}
      </div>
    </div>
  );
} // prettier-ignore

export function ChecksTable({ checks }: { checks: ChecksDTO['checks'] }) {
  if (!checks.length)
    return <p className="muted small">기계적 검증이 아직 실행되지 않았습니다 (모두 미실행).</p>;
  return (
    <table className="table small" data-testid="checks">
      <tbody>
        {checks.map((c) => (
          <tr key={c.name} id={`check-${c.name}`} data-check={c.name} data-status={c.status}>
            <td className="mono">{c.name}</td>
            <td>
              <Badge tone={CHECK_TONE[c.status] ?? 'neutral'}>{CHECK_LABEL[c.status] ?? c.status}</Badge>
            </td>
            <td>
              <LongText text={c.detail} limit={200} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

type Finding = { severity: string; kind: string; title: string; detail: string; evidenceRefs: string[] };

/** Reviews of one run: request, status polling, cancel, findings with evidence links. */
export function SupervisorPanel(props: { runId: string; projectId: string; taskId: string; runFinished: boolean }) {
  const csrf = useCsrf();
  const status = useApi<SupervisorStatusDTO>(
    `supervisor/status?project=${encodeURIComponent(props.projectId)}&task=${encodeURIComponent(props.taskId)}`,
    4000,
  );
  const checks = useApi<ChecksDTO>(`runs/${props.runId}/checks`);
  const reviews = useApi<ReviewListDTO>(`runs/${props.runId}/reviews`, 2000);

  return (
    <section data-testid="supervisor-panel">
      <h2>GPT Supervisor (권고 전용)</h2>
      <p className="muted small">
        GPT 결과는 권고일 뿐입니다. 테스트 합격·작업 승인·Git 병합을 의미하지 않으며 Claude 실행을 제어하지 않습니다. 중지는
        Run 화면의 Stop 버튼을 사용하세요.
      </p>
      {status.data ? <SupervisorStatusCard status={status.data} /> : <Status loading={status.loading} error={status.error} />}

      <h3>기계적 검증 (DevControl이 직접 확인한 사실)</h3>
      <div className="row">
        <ConfirmButton
          label="검증 실행"
          title="결정론적 검증 실행"
          testId="run-checks"
          disabled={!props.runFinished}
          body={<p>보호 경로/브랜치, scopePaths, project.yaml에 승인된 검증 명령을 worktree에서 실행합니다. GPT를 호출하지 않습니다.</p>}
          confirmLabel="실행"
          onConfirm={async () => {
            await apiPost(`runs/${props.runId}/checks`, {}, csrf);
            await checks.reload();
          }}
        />
      </div>
      {checks.data ? <ChecksTable checks={checks.data.checks} /> : null}

      <h3>GPT 리뷰</h3>
      <TransferDialog
        label="GPT 리뷰 요청"
        title="GPT 리뷰 요청 — 전송 내용 확인"
        testId="request-review"
        disabled={!props.runFinished}
        loadPreview={() => apiGet<PreviewDTO>(`runs/${props.runId}/reviews/preview`)}
        submit={async (p) => {
          await apiPost(`runs/${props.runId}/reviews`, p, csrf);
          await reviews.reload();
        }}
      />
      {!props.runFinished ? <span className="muted small"> Run이 끝난 뒤 요청할 수 있습니다.</span> : null}
      <Status error={reviews.error} />
      <ul className="reviews" data-testid="reviews">
        {reviews.data?.reviews.map((r) => {
          const st = STATUS_LABEL[r.status] ?? { text: r.status, tone: 'neutral' as const };
          const out = (r.result?.output ?? {}) as { summary?: string; findings?: Finding[]; limitations?: string[] };
          const validation = (r.result?.validation ?? {}) as { invalidRefs?: string[]; downgrades?: string[]; failure?: string };
          const verdict = r.result?.verdict ? VERDICT_LABEL[r.result.verdict] : undefined;
          const active = ['QUEUED', 'PREPARING', 'RUNNING'].includes(r.status);
          return (
            <li key={r.id} data-review-status={r.status} data-verdict={r.result?.verdict ?? ''}>
              <div className="row">
                <Badge tone={st.tone}>{st.text}</Badge>
                {verdict ? <Badge tone={verdict.tone}>{verdict.text}</Badge> : null}
                {r.blockReason ? <span className="small" data-testid="review-block">BLOCKED: {BLOCK_LABEL[r.blockReason] ?? r.blockReason}</span> : null}
                {r.errorCode ? <span className="small">[{r.errorCode}] {r.errorMessage}</span> : null}
                <span className="muted small">{formatTime(r.createdAt)} · {r.model}</span>
                {r.result ? <span className="muted small">예약 {usd(r.result.reservedUsd)} · 사용 추정 {usd(r.result.estimatedUsedUsd, 6)}</span> : null}
                {active ? (
                  <button className="btn btn-small" onClick={async () => { await apiPost(`reviews/${r.id}/cancel`, {}, csrf); await reviews.reload(); }}>
                    리뷰 취소
                  </button>
                ) : null}
              </div>
              {r.status === 'STALE' ? <div className="notice notice-warn small">STALE — 리뷰 이후 worktree나 명세가 바뀌었습니다. 결과를 현재 코드에 적용하지 마세요.</div> : null}
              {out.summary ? <p className="small"><LongText text={out.summary} limit={400} /></p> : null}
              {out.findings?.length ? (
                <ul className="findings">
                  {out.findings.map((f, i) => (
                    <li key={i}>
                      <Badge tone={f.severity === 'CRITICAL' || f.severity === 'HIGH' ? 'bad' : f.severity === 'MEDIUM' ? 'warn' : 'neutral'}>{f.severity}</Badge>{' '}
                      <b>{f.title}</b> <span className="muted small">({f.kind})</span>
                      <div className="small"><LongText text={f.detail} limit={400} /></div>
                      <div className="small">근거: {f.evidenceRefs.map((ref) => <RefLink key={ref} refId={ref} runId={props.runId} />)}</div>
                    </li>
                  ))}
                </ul>
              ) : null}
              {validation.failure ? <div className="small muted">응답 처리: {validation.failure} (재호출하지 않음)</div> : null}
              {validation.invalidRefs?.length ? (
                <div className="small notice notice-warn" data-testid="invalid-refs">존재하지 않는 근거 참조 제거됨: {validation.invalidRefs.join(', ')}</div>
              ) : null}
              {validation.downgrades?.length ? <ul className="small muted">{validation.downgrades.map((d, i) => <li key={i}>{d}</li>)}</ul> : null}
              {out.limitations?.length ? <div className="small muted">한계: {out.limitations.join(' / ')}</div> : null}
            </li>
          );
        })}
      </ul>
      {reviews.data && !reviews.data.reviews.length ? <p className="muted small">아직 GPT 리뷰가 없습니다.</p> : null}
    </section>
  );
} // prettier-ignore
