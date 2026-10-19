'use client';
import Link from 'next/link';
import type { RunDTO, RunWithIssuesDTO } from '@core/api/contracts';
import { RunBadge } from '@/components/ui';
import { formatDuration, formatTime } from '@/lib/labels';

const isWithIssues = (r: RunDTO | RunWithIssuesDTO): r is RunWithIssuesDTO => 'issues' in r;

export function RunTable({
  runs,
  showTask = true,
}: {
  runs: (RunDTO | RunWithIssuesDTO)[];
  showTask?: boolean;
}) {
  return (
    <table className="table" data-testid="run-table">
      <thead>
        <tr>
          <th>Run</th>
          {showTask ? <th>Task</th> : null}
          <th>시도</th>
          <th>상태</th>
          <th>시작</th>
          <th>소요</th>
          <th>종료 코드</th>
          <th>문제</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.id} data-run-id={r.id}>
            <td>
              <Link href={`/runs/${r.id}`} className="mono">
                {r.id.slice(0, 8)}
              </Link>
            </td>
            {showTask ? (
              <td>
                <Link
                  href={`/tasks/${encodeURIComponent(r.taskId)}?project=${encodeURIComponent(r.projectId)}`}
                >
                  {r.projectId}/{r.taskId}
                </Link>
              </td>
            ) : null}
            <td>{r.attempt}</td>
            <td>
              <RunBadge status={r.status} />
            </td>
            <td>{formatTime(r.startedAt ?? r.createdAt)}</td>
            <td>{formatDuration(r.startedAt ?? r.createdAt, r.endedAt)}</td>
            <td>{r.exitCode ?? '-'}</td>
            <td className="small">
              {isWithIssues(r)
                ? [
                    r.issues.warnings ? `경고 ${r.issues.warnings}` : '',
                    r.issues.toolErrors ? `도구 오류 ${r.issues.toolErrors}` : '',
                    r.issues.protectionViolations ? `보호 위반` : '',
                    r.errorCode ? r.errorCode : '',
                  ]
                    .filter(Boolean)
                    .join(' · ') || '-'
                : (r.errorCode ?? '-')}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
