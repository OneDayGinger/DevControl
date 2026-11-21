'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import type { SummaryDTO } from '@core/api/contracts';
import { RunTable } from '@/components/RunTable';
import { Empty, Status } from '@/components/ui';
import { useApi } from '@/lib/client/api';
import { formatTime, TASK_LABEL } from '@/lib/labels';

function Overview() {
  const router = useRouter();
  const params = useSearchParams();
  const project = params.get('project') ?? '';
  const { data, error, loading } = useApi<SummaryDTO>(
    `summary${project ? `?project=${encodeURIComponent(project)}` : ''}`,
    3000,
  );
  // "Needs attention" groups everything a human should look at; the breakdown underneath keeps
  // the exact counts visible instead of folding them into one opaque number.
  const attentionCount = data
    ? data.tasks.byStatus.BLOCKED + data.issues.runsWithFailure + data.issues.protectionViolations
    : 0;

  return (
    <>
      <div className="row between">
        <h1>Overview</h1>
        <label className="row">
          프로젝트
          <select
            value={project}
            onChange={(e) =>
              router.push(e.target.value ? `/?project=${encodeURIComponent(e.target.value)}` : '/')
            }
            data-testid="project-select"
          >
            <option value="">전체</option>
            {data?.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.id})
              </option>
            ))}
          </select>
        </label>
      </div>
      <Status loading={loading && !data} error={error} stale={Boolean(data)} />
      {data ? (
        <>
          {data.projects.length === 0 ? (
            <Empty>
              등록된 프로젝트가 없습니다. <code>projects/&lt;id&gt;/project.yaml</code>을 만들고{' '}
              <code>devcontrol project list</code>를 실행하세요.
            </Empty>
          ) : null}
          <section className="cards" data-testid="summary-cards">
            <div className="card">
              <div className="card-label">승인 완료 / 전체</div>
              <div className="card-value" data-testid="progress">
                {data.progress.completed} / {data.progress.total}
              </div>
              <div className="muted small">BLOCKED·대기 작업도 분모에 포함</div>
            </div>
            <div className="card">
              <div className="card-label">{TASK_LABEL.AWAITING_REVIEW.text}</div>
              <div className="card-value" data-testid="awaiting-review">
                {data.tasks.byStatus.AWAITING_REVIEW}
              </div>
            </div>
            <div className="card">
              <div className="card-label">활성 Run</div>
              <div className="card-value" data-testid="active-runs">
                {data.activeRuns.length}
              </div>
            </div>
            <div className="card">
              <div className="card-label">주의 필요</div>
              <div
                className={`card-value ${attentionCount > 0 ? 'tone-bad' : ''}`}
                data-testid="issues"
                title={`범위: ${data.issues.scope}`}
              >
                {attentionCount}
              </div>
              <div className="muted small">
                보류 {data.tasks.byStatus.BLOCKED} · 실패·시간초과·중단 {data.issues.runsWithFailure}
                {data.issues.protectionViolations ? ` · 보호 위반 ${data.issues.protectionViolations}` : ''}
                {data.issues.warningEvents ? ` · 경고 ${data.issues.warningEvents}` : ''}
                {data.issues.droppedEvents ? ` · 이벤트 유실 ${data.issues.droppedEvents}` : ''}
              </div>
            </div>
          </section>

          <h2>프로젝트</h2>
          {data.projects.length ? (
            <ul className="plain">
              {data.projects
                .filter((p) => !project || p.id === project)
                .map((p) => (
                  <li key={p.id}>
                    <Link href={`/projects/${encodeURIComponent(p.id)}`}>{p.name}</Link>{' '}
                    <span className="muted small">{p.repoPath}</span>
                  </li>
                ))}
            </ul>
          ) : null}

          {data.activeRuns.length ? (
            <>
              <h2>활성 Run</h2>
              <RunTable runs={data.activeRuns} />
            </>
          ) : null}

          <h2 className="row between">
            <span>최근 Run</span>
            <span className="muted small">마지막 이벤트 {formatTime(data.lastEventAt)}</span>
          </h2>
          {data.recentRuns.length ? (
            <RunTable runs={data.recentRuns} />
          ) : (
            <Empty>아직 실행 기록이 없습니다. 작업 화면에서 Run을 시작할 수 있습니다.</Empty>
          )}
          <p className="muted small">
            ‘Claude 실행 성공’은 Claude 프로세스가 정상 종료했다는 뜻이며, 작업 완료(승인)나 main 병합을
            의미하지 않습니다.
          </p>
        </>
      ) : null}
    </>
  );
}

export default function Page() {
  return (
    <Suspense>
      <Overview />
    </Suspense>
  );
}
