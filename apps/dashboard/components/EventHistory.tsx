'use client';
import { useState } from 'react';
import type { RunEventDTO } from '@core/api/contracts';
import { useApi } from '@/lib/client/api';
import { describeEvent } from '@/lib/events';
import { LongText, Status } from './ui';

const PAGE = 200;

/** Paged view of the stored log (REST, sequence cursor) — for runs larger than the live window. */
export function EventHistory({ runId, total }: { runId: string; total: number }) {
  const [after, setAfter] = useState(0);
  const { data, error, loading } = useApi<{ events: RunEventDTO[] }>(
    `runs/${encodeURIComponent(runId)}/events?after=${after}&limit=${PAGE}`,
  );
  return (
    <section data-testid="history">
      <div className="row">
        <button
          className="btn btn-small"
          disabled={after === 0}
          onClick={() => setAfter(Math.max(0, after - PAGE))}
        >
          이전
        </button>
        <span className="small">
          #{after + 1} – #{Math.min(after + PAGE, total)} / {total.toLocaleString()}
        </span>
        <button
          className="btn btn-small"
          disabled={after + PAGE >= total}
          onClick={() => setAfter(after + PAGE)}
        >
          다음
        </button>
      </div>
      <Status loading={loading} error={error} />
      <ul className="history">
        {data?.events.map((e) => {
          const v = describeEvent(e);
          return (
            <li key={e.sequence} className={`tone-${v.tone}`}>
              <span className="mono">#{e.sequence}</span> {v.title} <LongText text={v.detail} limit={200} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
