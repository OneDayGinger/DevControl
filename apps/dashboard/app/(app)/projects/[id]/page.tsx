'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import type { TaskDTO, TaskStatusT } from '@core/api/contracts';
import { Empty, Status, TaskBadge } from '@/components/ui';
import { useApi } from '@/lib/client/api';
import { TASK_LABEL } from '@/lib/labels';

const STATUSES = Object.keys(TASK_LABEL) as TaskStatusT[];

export default function ProjectPage() {
  const { id } = useParams<{ id: string }>();
  const [status, setStatus] = useState<TaskStatusT | ''>('');
  const query = `project=${encodeURIComponent(id)}${status ? `&status=${status}` : ''}`;
  const { data, error, loading } = useApi<{ tasks: TaskDTO[] }>(`tasks?${query}`, 5000);
  const all = useApi<{ tasks: TaskDTO[] }>(`tasks?project=${encodeURIComponent(id)}`, 5000);
  const statusOf = new Map((all.data?.tasks ?? []).map((t) => [t.id, t.status]));

  return (
    <>
      <p className="crumbs">
        <Link href="/">Overview</Link> / 프로젝트
      </p>
      <h1>{id}</h1>
      <div className="row">
        <label className="row">
          상태 필터
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as TaskStatusT | '')}
            data-testid="status-filter"
          >
            <option value="">전체</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {TASK_LABEL[s].text}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Status loading={loading && !data} error={error} stale={Boolean(data)} />
      {data && data.tasks.length === 0 ? (
        <Empty>
          {status ? '이 상태의 작업이 없습니다.' : '작업이 없습니다. '}
          {!status ? (
            <>
              <code>devcontrol task import tasks/{id}</code>로 Markdown 작업을 등록하세요.
            </>
          ) : null}
        </Empty>
      ) : null}
      {data && data.tasks.length ? (
        <table className="table" data-testid="task-table">
          <thead>
            <tr>
              <th>Task</th>
              <th>제목</th>
              <th>상태</th>
              <th>선행 작업</th>
            </tr>
          </thead>
          <tbody>
            {data.tasks.map((t) => (
              <tr key={t.id} data-task-id={t.id}>
                <td>
                  <Link
                    href={`/tasks/${encodeURIComponent(t.id)}?project=${encodeURIComponent(t.projectId)}`}
                  >
                    {t.id}
                  </Link>
                </td>
                <td>{t.title}</td>
                <td>
                  <TaskBadge status={t.status} />
                </td>
                <td className="small">
                  {t.dependencies.length
                    ? t.dependencies.map((d) => (
                        <span key={d} className={statusOf.get(d) === 'COMPLETED' ? 'dep dep-ok' : 'dep'}>
                          {d}
                          {statusOf.get(d) === 'COMPLETED' ? ' ✓' : statusOf.has(d) ? '' : ' (없음)'}
                        </span>
                      ))
                    : '-'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );
}
