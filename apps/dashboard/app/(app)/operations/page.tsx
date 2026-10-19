'use client';
import Link from 'next/link';
import { useState } from 'react';
import type {
  BackupDTO,
  BackupPreviewDTO,
  DoctorDTO,
  IncidentDTO,
  IntegrityDTO,
  OpsHealthDTO,
} from '@core/api/contracts';
import { useCsrf } from '@/components/session';
import { Badge, ConfirmButton, Empty, LongText, Status } from '@/components/ui';
import { type ApiError, apiGet, apiPost, useApi } from '@/lib/client/api';
import type { Tone } from '@/lib/labels';

const TONE: Record<string, Tone> = { PASS: 'good', WARN: 'warn', BLOCK: 'bad', INFO: 'neutral' };

/** Never shows green unless the daemon actually reported PASS. */
function StatusBadge({ status, testId }: { status: string; testId?: string }) {
  return (
    <Badge tone={TONE[status] ?? 'neutral'}>
      <span data-status={status} data-testid={testId}>
        {status}
      </span>
    </Badge>
  );
}

function Isolation({ h }: { h: OpsHealthDTO }) {
  const iso = h.isolation;
  if (!iso) return <p className="muted">격리 상태 알 수 없음</p>;
  const host = iso.profile === 'HOST_RESTRICTED';
  return (
    <div className={`notice ${host || !iso.verified ? 'notice-warn' : ''}`} data-testid="isolation" data-profile={iso.profile} data-verified={String(iso.verified)}>
      <strong>실행 경계: {iso.profile}</strong> ({iso.adapter}){' '}
      {host ? (
        <span data-testid="host-warning">— 보안 샌드박스가 아닙니다. Claude와 그 명령은 이 PC의 사용자 권한으로 실행됩니다. DELEGATED 계획은 실행되지 않습니다.</span>
      ) : iso.verified ? (
        <span>— 검증됨. 보장: {iso.guarantees.join('; ')}. 보장하지 않음: {iso.notGuaranteed.join('; ')}</span>
      ) : (
        <span>— 검증되지 않음: {iso.reason}. 실행이 차단됩니다(호스트로 자동 강등하지 않음).</span>
      )}
      <div className="muted">네트워크: {iso.network}</div>
    </div>
  );
} // prettier-ignore

function Controls() {
  return (
    <section className="card" data-testid="control-differences">
      <h2>중지 수단의 차이</h2>
      <ul>
        <li>
          <strong>Run 중지</strong> (Run 화면): 해당 Claude 프로세스 트리만 종료합니다. 모델 허가가 필요 없고 재시도하지 않습니다.
        </li>
        <li>
          <strong>GPT 중지</strong> (Supervisor): 진행 중 GPT 요청을 중단하고 새 요청을 막습니다. Claude Run에는 중지 신호를 보내지 않으며, 그 리뷰를 기다리던 계획은 PAUSED가 됩니다.
        </li>
        <li>
          <strong>계획 일시정지</strong> (Automation): 다음 안전 지점에서 새 작업 시작만 멈춥니다. 즉시 멈추려면 계획의 &ldquo;즉시 중지&rdquo;를 쓰세요.
        </li>
      </ul>
    </section>
  );
} // prettier-ignore

function Incidents() {
  const { data } = useApi<{ incidents: IncidentDTO[] }>('ops/incidents?unresolved=1', 5000);
  if (!data) return null;
  if (!data.incidents.length) return <Empty>미해결 사고 없음</Empty>;
  return (
    <table className="table" data-testid="incidents">
      <thead>
        <tr>
          <th>심각도</th>
          <th>종류</th>
          <th>대상</th>
          <th>내용</th>
          <th>시각</th>
        </tr>
      </thead>
      <tbody>
        {data.incidents.map((i) => (
          <tr key={i.id} data-kind={i.kind}>
            <td>
              <StatusBadge status={i.severity} />
            </td>
            <td>{i.kind}</td>
            <td className="mono">{i.subject ?? ''}</td>
            <td>
              <LongText text={JSON.stringify(i.detail)} limit={200} />
            </td>
            <td className="muted">{i.createdAt}</td>
          </tr>
        ))}
      </tbody>
      <caption className="muted">해결 기록: devcontrol recovery resolve &lt;id&gt; --confirm (CLI)</caption>
    </table>
  );
} // prettier-ignore

function Doctor() {
  const [report, setReport] = useState<DoctorDTO>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  return (
    <section data-testid="doctor">
      <h2>운영 진단</h2>
      <button
        className="btn"
        disabled={busy}
        data-testid="run-doctor"
        onClick={async () => {
          setBusy(true);
          setError(undefined);
          try {
            setReport(await apiGet<DoctorDTO>('ops/doctor?fresh=1'));
          } catch (e) {
            setError((e as ApiError).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? '진단 중…' : '진단 실행 (모델 호출 없음)'}
      </button>
      {error ? <div className="notice notice-bad">{error}</div> : null}
      {report ? (
        <>
          <p>
            종합: <StatusBadge status={report.status} testId="doctor-status" /> · GPT 호출 가능: {report.gpt.callable ? '예' : `아니오 (${report.gpt.mode})`}
          </p>
          <table className="table" data-testid="doctor-checks">
            <tbody>
              {report.checks.map((c, n) => (
                <tr key={n} data-code={c.code} data-status={c.status}>
                  <td>
                    <StatusBadge status={c.status} />
                  </td>
                  <td>{c.id}</td>
                  <td className="mono">{c.code}</td>
                  <td>
                    <LongText text={c.detail} limit={300} />
                    {c.remedy && c.status !== 'PASS' ? <div className="muted">→ {c.remedy}</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </section>
  );
} // prettier-ignore

function Integrity() {
  const { data } = useApi<IntegrityDTO>('ops/integrity', 15000);
  if (!data) return null;
  return (
    <section data-testid="integrity">
      <h2>무결성 (DB · 후보 ref · approved-tip)</h2>
      <p>
        DB: <StatusBadge status={data.db.ok ? 'PASS' : 'BLOCK'} /> {data.db.detail}
      </p>
      {data.projects.map((p) => (
        <div key={p.projectId}>
          <strong>{p.projectId}</strong>
          <ul className="plain">
            {p.findings.map((f, n) => (
              <li key={n} data-code={f.code}>
                <StatusBadge status={f.severity} /> {f.code} — <LongText text={f.detail} limit={200} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
} // prettier-ignore

function Backups() {
  const csrf = useCsrf();
  const list = useApi<{ backups: BackupDTO[] }>('ops/backups', 10000);
  const [preview, setPreview] = useState<BackupPreviewDTO>();
  const [result, setResult] = useState<string>();
  return (
    <section className="card" data-testid="backups">
      <h2>백업</h2>
      <p className="muted">
        백업에는 API 키·Claude 로그인·대시보드 키·데몬 토큰·GPT 예산 장부 파일이 포함되지 않습니다. 복원은 보안상 웹에서 제공하지 않습니다: <span className="mono">devcontrol daemon stop</span> 후 <span className="mono">devcontrol backup restore &lt;id&gt; --target &lt;새 폴더&gt; --confirm</span>.
      </p>
      <div className="row">
        <button className="btn" data-testid="backup-preview" onClick={async () => setPreview(await apiPost<BackupPreviewDTO>('ops/backups/preview', {}, csrf))}>
          백업 미리보기
        </button>
        <ConfirmButton
          label="백업 만들기"
          title="백업 만들기"
          testId="backup-create"
          confirmLabel="백업 생성"
          body={<p>잠시 새 Run·리뷰·승격을 막고(유지보수 게이트) 일관된 스냅샷을 만든 뒤 검증합니다. 외부 매체로는 암호화 내보내기(CLI)만 사용하세요.</p>}
          onConfirm={async () => {
            const r = await apiPost<{ backup: BackupDTO; verify: { ok: boolean } }>('ops/backups', { confirm: true, idempotencyKey: crypto.randomUUID() }, csrf);
            setResult(`${r.backup.id}: ${r.backup.status}`);
            await list.reload();
          }}
        />
      </div>
      {preview ? (
        <div data-testid="backup-preview-result">
          원본 파일 {preview.sourceFiles}개, 프로젝트 {preview.projects.map((p) => `${p.projectId}(ref ${p.refs})`).join(', ')}
          {preview.blockers.length ? <div className="notice notice-warn">{preview.blockers.join('; ')}</div> : null}
          <div className="muted">제외: {preview.excluded.slice(0, 10).join(', ')}</div>
        </div>
      ) : null}
      {result ? <div className="notice" data-testid="backup-result">{result}</div> : null}
      {list.data?.backups.length ? (
        <table className="table" data-testid="backup-list">
          <tbody>
            {list.data.backups.map((b) => (
              <tr key={b.id} data-backup-status={b.status}>
                <td className="mono">{b.id}</td>
                <td>
                  <StatusBadge status={b.status === 'VERIFIED' ? 'PASS' : b.status === 'FAILED' ? 'BLOCK' : 'WARN'} /> {b.status}
                </td>
                <td className="muted">{b.createdAt}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <Empty>백업 없음</Empty>
      )}
    </section>
  );
} // prettier-ignore

export default function OperationsPage() {
  const { data, error, loading } = useApi<OpsHealthDTO>('ops/health', 4000);
  return (
    <>
      <p className="crumbs">
        <Link href="/">Overview</Link> / Operations
      </p>
      <h1>Operations</h1>
      <Status loading={loading && !data} error={error} stale={Boolean(data)} />
      {data ? (
        <>
          <div className="cards" data-testid="ops-summary">
            <div className="card">
              <div className="card-label">데몬</div>
              <div className="card-value" data-testid="ops-daemon">v{data.daemon.version} · API v{data.daemon.apiVersion}</div>
              {data.daemon.maintenance ? <div className="notice notice-warn">유지보수 중: {data.daemon.maintenance}</div> : null}
            </div>
            <div className="card">
              <div className="card-label">자원</div>
              <div className="card-value">
                <StatusBadge status={data.resources.ok ? 'PASS' : 'BLOCK'} testId="ops-resources" />
              </div>
              {data.resources.violations.map((v) => <div key={v.code} className="notice notice-bad">{v.detail}</div>)}
            </div>
            <div className="card">
              <div className="card-label">GPT</div>
              <div className="card-value" data-testid="ops-gpt">{data.gpt.callable ? '호출 가능' : `호출 불가 (${data.gpt.blockReason ?? data.gpt.mode})`}</div>
            </div>
            <div className="card">
              <div className="card-label">미해결 사고</div>
              <div className="card-value" data-testid="ops-incidents">{data.incidents.unresolved}{data.incidents.block ? ` (BLOCK ${data.incidents.block})` : ''}</div>
            </div>
            <div className="card">
              <div className="card-label">마지막 백업</div>
              <div className="card-value" data-testid="ops-last-backup">{data.lastBackup ? `${data.lastBackup.status} · ${data.lastBackup.createdAt.slice(0, 16)}` : '없음'}</div>
            </div>
          </div>
          <Isolation h={data} />
          <section>
            <h2>활성 작업 · 계획</h2>
            {data.activeWork.length ? <ul>{data.activeWork.map((w) => <li key={w}>{w}</li>)}</ul> : <p className="muted">진행 중인 Run/GPT 요청 없음</p>}
            {data.plans.length ? (
              <ul data-testid="ops-plans">
                {data.plans.map((p) => (
                  <li key={p.id}>
                    <Link href={`/automation/${encodeURIComponent(p.id)}`}>{p.id.slice(0, 13)}</Link> {p.projectId} {p.mode} <strong>{p.status}</strong>
                    {p.waitReason ? ` (${p.waitReason})` : ''}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        </>
      ) : null}
      <Controls />
      <h2>복구 사고</h2>
      <Incidents />
      <Doctor />
      <Integrity />
      <Backups />
    </>
  );
} // prettier-ignore
