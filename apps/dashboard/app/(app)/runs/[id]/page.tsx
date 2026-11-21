'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { ChecksDTO, RunDetailDTO } from '@core/api/contracts';
import { CHECK_LABEL, CHECK_TONE } from '@/components/supervisor/labels';
import { EventHistory } from '@/components/EventHistory';
import { FileList } from '@/components/FileList';
import { useCsrf } from '@/components/session';
import { Timeline } from '@/components/Timeline';
import { Badge, LongText, RunBadge, Status, TaskBadge } from '@/components/ui';
import { apiPost, useApi } from '@/lib/client/api';
import { useRunStream } from '@/lib/client/useRunStream';
import { currentActivity } from '@/lib/events';
import { ACTIVE_RUN, formatDuration, formatTime, RUN_LABEL } from '@/lib/labels';

const CONNECTION_LABEL = {
  connecting: '연결 중',
  live: '실시간 수신 중',
  reconnecting: '재연결 중',
  offline: '연결 끊김 — 재시도 중',
  ended: '스트림 종료 (Run 종료)',
} as const;

const TERMINAL_WITH_PROBLEM = new Set(['FAILED', 'CANCELLED', 'TIMED_OUT', 'INTERRUPTED']);
const CHECK_SEVERITY_ORDER = ['FAIL', 'UNKNOWN', 'NOT_RUN', 'PASS'] as const;

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

export default function RunPage() {
  const { id } = useParams<{ id: string }>();
  const csrf = useCsrf();
  const { timeline, connection, reconnects } = useRunStream(id);
  // Poll details too; refresh immediately when the stream reports the end.
  const { data, error, reload } = useApi<RunDetailDTO>(`runs/${encodeURIComponent(id)}`, 2000);
  const [stopState, setStopState] = useState<{ busy: boolean; message?: string; error?: string }>({
    busy: false,
  });
  const [showHistory, setShowHistory] = useState(false);
  useEffect(() => {
    if (timeline.ended) void reload();
  }, [timeline.ended, reload]);

  const run = data?.run;
  const active = run ? ACTIVE_RUN.has(run.status) : false;
  // "기계적 검증" stage: same endpoint the review screen uses, read-only here too.
  const checks = useApi<ChecksDTO>(run ? `runs/${encodeURIComponent(run.id)}/checks` : null, 5000);
  const now = useNow(active);
  const activity = currentActivity(timeline.tools);

  if (!run) return <Status loading={!error} error={error} />;
  const stopping = run.status === 'STOPPING' || stopState.busy;

  const checksList = checks.data?.checks ?? [];
  const worstCheck = checksList.length
    ? CHECK_SEVERITY_ORDER.find((s) => checksList.some((c) => c.status === s)) ?? 'PASS'
    : undefined;

  const issues = data.issues;
  const hasDiagnostics = Boolean(
    issues && (issues.warnings || issues.toolErrors || issues.stderrLines || issues.droppedEvents),
  );
  const openDiagnostics = Boolean(issues?.protectionViolations) || TERMINAL_WITH_PROBLEM.has(run.status);

  return (
    <>
      <p className="crumbs">
        <Link href="/">Overview</Link> /{' '}
        <Link href={`/tasks/${encodeURIComponent(run.taskId)}?project=${encodeURIComponent(run.projectId)}`}>
          {run.projectId}/{run.taskId}
        </Link>{' '}
        / Run
      </p>
      <Status error={error} stale />

      <div className="run-hero">
        <div>
          <h1>{data.task?.title ?? run.taskId}</h1>
          <div className="sub mono">
            {run.projectId}/{run.taskId} · Run {run.id.slice(0, 8)} · 시도 {run.attempt} · 제한{' '}
            {run.timeoutSeconds}초
          </div>
        </div>
        <div className="run-hero-actions">
          <span data-testid="run-status">
            <RunBadge status={run.status} />
          </span>
          <span className="small muted">경과 {formatDuration(run.startedAt ?? run.createdAt, run.endedAt, now)}</span>
          <Link className="btn btn-primary" href={`/runs/${run.id}/review`} data-testid="review-link">
            결과 검토
          </Link>
        </div>
      </div>

      <div className="stages" data-testid="run-stages">
        <span className="stage">
          <span className="stage-label">Claude 실행</span>
          <Badge tone={RUN_LABEL[run.status].tone} title={RUN_LABEL[run.status].hint}>
            {RUN_LABEL[run.status].text}
          </Badge>
        </span>
        <span className="stage">
          <span className="stage-label">기계적 검증</span>
          {worstCheck ? (
            <Badge tone={CHECK_TONE[worstCheck] ?? 'neutral'}>{CHECK_LABEL[worstCheck]}</Badge>
          ) : (
            <Badge tone="neutral" title="아직 수집된 검증 결과가 없습니다">
              미확인
            </Badge>
          )}
        </span>
        <span className="stage">
          <span className="stage-label">사람 검토</span>
          {data.task ? (
            <TaskBadge status={data.task.status} />
          ) : (
            <Badge tone="neutral" title="Task 정보를 불러오지 못했습니다">
              미확인
            </Badge>
          )}
        </span>
        <span className="stage">
          <span className="stage-label">Git main 반영</span>
          <Badge tone="neutral" title="대시보드는 main 반영 여부를 추적하지 않습니다 — 저장소에서 직접 확인하세요">
            별도 확인 필요
          </Badge>
        </span>
      </div>

      {run.errorCode || run.errorMessage ? (
        <div className="notice notice-bad" data-testid="run-error">
          [{run.errorCode}] <LongText text={run.errorMessage ?? ''} />
        </div>
      ) : null}

      <section className="cards">
        <div className="card">
          <div className="card-label">작업 목표</div>
          <div className="small">
            <LongText text={data.task?.objective ?? '-'} limit={240} />
          </div>
        </div>
        <div className="card" data-testid="current-activity">
          <div className="card-label">현재 확인된 동작</div>
          {activity.kind === 'unknown' ? (
            <div className="muted">현재 동작 확인 불가 (도구 이벤트 없음)</div>
          ) : activity.kind === 'running-tool' ? (
            <div>
              <b>{activity.tool.name}</b> 실행 중 (결과 미수신)
              <div className="small mono pre-wrap">{activity.tool.summary}</div>
            </div>
          ) : (
            <div>
              마지막 동작: <b>{activity.tool.name}</b>{' '}
              {activity.tool.finished?.isError ? '— 도구가 오류를 보고함' : '— 도구 결과 수신'}
              <div className="small mono pre-wrap">{activity.tool.summary}</div>
            </div>
          )}
        </div>
        <div className="card" data-testid="connection">
          <div className="card-label">연결 상태</div>
          <div data-connection={connection}>{CONNECTION_LABEL[connection]}</div>
          <div className="muted small">
            마지막 수신 sequence <span data-testid="last-seq">{timeline.lastSequence}</span> · 수신{' '}
            {timeline.received.toLocaleString()}
            {timeline.duplicates ? ` · 중복 무시 ${timeline.duplicates}` : ''}
            {reconnects ? ` · 재연결 ${reconnects}` : ''}
            {timeline.lastEventAt ? ` · ${formatTime(timeline.lastEventAt)}` : ''}
          </div>
        </div>
      </section>

      <section className="controls">
        <button
          className="btn btn-danger"
          disabled={!active || stopping}
          data-testid="stop-run"
          onClick={async () => {
            // Immediate: no confirmation round-trip, no model involved.
            setStopState({ busy: true });
            try {
              const res = await apiPost<{ result: string }>(
                `runs/${encodeURIComponent(run.id)}/stop`,
                {},
                csrf,
              );
              setStopState({ busy: false, message: res.result });
              await reload();
            } catch (err) {
              setStopState({ busy: false, error: (err as { message?: string }).message });
            }
          }}
        >
          {stopping ? '중지 중…' : 'Run 중지'}
        </button>
        {stopState.error ? <span className="notice notice-bad">{stopState.error}</span> : null}
        {stopState.message === 'already-finished' ? (
          <span className="muted">이미 종료된 Run입니다</span>
        ) : null}
      </section>

      {hasDiagnostics ? (
        <details className="diagnostics" data-testid="run-issues" open={openDiagnostics}>
          <summary>
            진단 — 경고 {issues!.warnings} · 도구 오류 {issues!.toolErrors} · stderr {issues!.stderrLines}줄
            {issues!.protectionViolations ? ' · 보호 규칙 위반!' : ''}
          </summary>
          <div className="diagnostics-body">
            {issues!.protectionViolations ? (
              <p className="notice notice-bad">
                보호 규칙 위반 {issues!.protectionViolations}건이 감지되었습니다. 결과 검토에서 상세를
                확인하세요.
              </p>
            ) : null}
            {issues!.droppedEvents ? (
              <p className="notice notice-warn">일부 이벤트 저장 실패 ({issues!.droppedEvents}개)</p>
            ) : null}
            <p className="muted small">
              경고 {issues!.warnings}건 · 도구 오류 {issues!.toolErrors}건 · stderr {issues!.stderrLines}줄.
              이 숫자는 실행이 끝났다는 사실과는 별개이며, Task 승인 전 결과 검토에서 근거를 확인하세요.
            </p>
          </div>
        </details>
      ) : null}

      {!active ? (
        <section>
          <h2>결과</h2>
          <dl className="meta">
            <dt>종료 코드</dt>
            <dd>{run.exitCode ?? '-'}</dd>
            <dt>종료 시각</dt>
            <dd>{formatTime(run.endedAt)}</dd>
            <dt>브랜치</dt>
            <dd className="mono">{run.branchName ?? '-'}</dd>
            <dt>Claude 세션</dt>
            <dd className="mono">{run.claudeSessionId ?? '-'}</dd>
          </dl>
          {data.changes ? (
            <FileList files={data.changes} runId={run.id} />
          ) : (
            <p className="muted">변경 사항이 수집되지 않았습니다.</p>
          )}
        </section>
      ) : null}

      <h2>실시간 이벤트</h2>
      <Timeline events={timeline.events} evicted={timeline.evicted} />

      <p>
        <button className="link" onClick={() => setShowHistory(!showHistory)} data-testid="toggle-history">
          {showHistory ? '전체 기록 닫기' : '전체 기록 (페이지)'}
        </button>
      </p>
      {showHistory ? (
        <EventHistory runId={run.id} total={Math.max(data.lastSequence ?? 0, timeline.lastSequence)} />
      ) : null}
    </>
  );
}
