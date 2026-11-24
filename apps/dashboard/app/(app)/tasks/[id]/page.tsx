'use client';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import type { RunDTO, SummaryDTO, TaskDetailDTO } from '@core/api/contracts';
import { NotesPanel } from '@/components/NotesPanel';
import { AskPanel } from '@/components/supervisor/AskPanel';
import { RunTable } from '@/components/RunTable';
import { useCsrf } from '@/components/session';
import { ConfirmButton, Status, TaskBadge } from '@/components/ui';
import { apiPost, useApi } from '@/lib/client/api';

function List({ items }: { items: string[] }) {
  return items.length ? (
    <ul>
      {items.map((i, n) => (
        <li key={n}>{i}</li>
      ))}
    </ul>
  ) : (
    <p className="muted">(없음)</p>
  );
}

function TaskView() {
  const { id } = useParams<{ id: string }>();
  const project = useSearchParams().get('project') ?? '';
  const router = useRouter();
  const csrf = useCsrf();
  const q = project ? `?project=${encodeURIComponent(project)}` : '';
  const { data, error, loading, reload } = useApi<TaskDetailDTO>(`tasks/${encodeURIComponent(id)}${q}`, 4000);
  const summary = useApi<SummaryDTO>(
    data ? `summary?project=${encodeURIComponent(data.task.projectId)}` : null,
    4000,
  );
  const [startError, setStartError] = useState<string>();
  const [parallel, setParallel] = useState(false);

  if (!data) return <Status loading={loading} error={error} />;
  const t = data.task;
  const activeInProject = summary.data?.activeRuns ?? [];
  const projectConfig = summary.data?.projects.find(p => p.id === t.projectId)?.config as { multiplexing?: { maxReservedBudgetUsd: number } } | undefined;
  const parallelEnabled = Boolean(projectConfig?.multiplexing);
  const requestParallel = parallelEnabled && parallel && t.dependencies.length === 0;
  const startable =
    (t.status === 'READY' || t.status === 'AWAITING_REVIEW') &&
    data.unmetDependencies.length === 0 &&
    (requestParallel ? activeInProject.length < 2 : activeInProject.length === 0);
  const startBlocker =
    t.status !== 'READY' && t.status !== 'AWAITING_REVIEW'
      ? `작업 상태가 ${t.status}이므로 시작할 수 없습니다`
      : data.unmetDependencies.length
        ? `선행 작업 미승인: ${data.unmetDependencies.join(', ')}`
        : activeInProject.length && !requestParallel
          ? `프로젝트에 활성 Run이 있습니다 (${activeInProject[0]?.id.slice(0, 8)})`
          : undefined;
  const timeout = t.limits.timeoutSeconds;
  const latest: RunDTO | undefined = data.runs[0];

  return (
    <>
      <p className="crumbs">
        <Link href="/">Overview</Link> /{' '}
        <Link href={`/projects/${encodeURIComponent(t.projectId)}`}>{t.projectId}</Link> / 작업
      </p>
      <Status error={error} stale />
      <div className="row between">
        <h1>
          {t.id} · {t.title}
        </h1>
        <TaskBadge status={t.status} />
      </div>

      {data.specFile.changedSinceImport ? (
        <div className="notice notice-warn" data-testid="spec-drift">
          디스크의 명세 파일({data.specFile.path})이 import 이후 변경되었습니다. 실행에는 import된 승인본이
          사용됩니다. 새 내용을 쓰려면 <code>devcontrol task import {data.specFile.path}</code>로 다시
          import하세요.
        </div>
      ) : null}
      {data.specFile.missing ? (
        <div className="notice notice-warn">명세 파일이 디스크에 없습니다.</div>
      ) : null}

      <section className="controls">
        <div>
          {parallelEnabled && t.dependencies.length === 0 ? (
            <label className="small"><input type="checkbox" checked={parallel} onChange={e => setParallel(e.target.checked)} /> 병렬 Worker 요청 (최대 2개, 예산/범위 서버 검사)</label>
          ) : null}
          <ConfirmButton
            label="Run 시작"
            title={`${t.id} 실행 시작`}
            testId="start-run"
            disabled={!startable}
            body={
              <>
                <p>
                  Claude Code가 새 Git worktree에서 이 작업을 실행합니다. 제한 시간:{' '}
                  {timeout ? `${timeout}초 (작업 설정)` : '프로젝트/데몬 기본값'}.
                </p>
                {requestParallel ? <p>병렬 실행 요청: 독립 worktree, 선언 범위 및 합산 예약 예산을 검사합니다.</p> : null}
                <p className="muted small">명세 SHA-256: {t.specHash}</p>
              </>
            }
            confirmLabel="시작"
            onConfirm={async () => {
              setStartError(undefined);
              try {
                const res = await apiPost<{ run: RunDTO }>(
                  'runs',
                  { task: t.id, project: t.projectId, parallel: requestParallel },
                  csrf,
                );
                router.push(`/runs/${res.run.id}`);
              } catch (err) {
                setStartError((err as { message?: string }).message);
                await reload();
                throw err;
              }
            }}
          />
          {startBlocker ? <div className="muted small">{startBlocker}</div> : null}
          {startError ? <div className="notice notice-bad">{startError}</div> : null}
        </div>
        <div>
          <ConfirmButton
            label="작업 승인"
            title={`${t.id} 승인`}
            testId="approve-task"
            disabled={t.status !== 'AWAITING_REVIEW'}
            body={
              <>
                <p>
                  작업 상태를 <b>COMPLETED</b>로 바꿉니다. <b>코드 병합이 아닙니다</b> — worktree 브랜치
                  {latest?.branchName ? ` (${latest.branchName})` : ''}의 변경은 main에 반영되지 않습니다.
                </p>
                <p className="muted small">승인 기록은 감사 로그에 남습니다.</p>
              </>
            }
            confirmLabel="승인 (병합 아님)"
            onConfirm={async () => {
              await apiPost(
                'tasks/' + encodeURIComponent(t.id) + '/approve',
                { project: t.projectId, confirm: true },
                csrf,
              );
              await reload();
            }}
          />
          {t.status !== 'AWAITING_REVIEW' ? (
            <div className="muted small">검토 대기(AWAITING_REVIEW) 상태에서만 승인할 수 있습니다</div>
          ) : null}
        </div>
        {latest ? (
          <div>
            <Link className="btn" href={`/runs/${latest.id}`} data-testid="latest-run">
              최신 Run 보기
            </Link>{' '}
            <Link className="btn" href={`/runs/${latest.id}/review`}>
              검토 화면
            </Link>
          </div>
        ) : null}
      </section>

      <div className="grid2">
        <section>
          <h2>목표</h2>
          <p className="pre-wrap">{t.objective}</p>
          <h2>범위</h2>
          <List items={t.scope} />
          <h2>제외 범위</h2>
          <List items={t.outOfScope} />
        </section>
        <section>
          <h2>완료 조건</h2>
          <List items={t.acceptanceCriteria} />
          <h2>검증</h2>
          <List items={t.verification} />
          <h2>메타데이터</h2>
          <dl className="meta">
            <dt>명세 파일</dt>
            <dd>{data.specFile.path}</dd>
            <dt>명세 SHA-256</dt>
            <dd className="mono small">{t.specHash}</dd>
            <dt>선행 작업</dt>
            <dd>{t.dependencies.join(', ') || '-'}</dd>
          </dl>
        </section>
      </div>

      <h2>Run 기록</h2>
      {data.runs.length ? (
        <RunTable runs={data.runs} showTask={false} />
      ) : (
        <p className="muted">아직 Run이 없습니다.</p>
      )}

      <NotesPanel projectId={t.projectId} taskId={t.id} actions={data.actions} onSaved={reload} />

      <AskPanel projectId={t.projectId} taskId={t.id} runId={latest?.id} />
    </>
  );
}

export default function Page() {
  return (
    <Suspense>
      <TaskView />
    </Suspense>
  );
}
