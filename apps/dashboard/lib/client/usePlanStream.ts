'use client';
import { useEffect, useState } from 'react';
import type { PlanEventDTO } from '@core/api/contracts';
import type { ConnectionState } from './useRunStream';

/**
 * Live plan events over same-origin SSE. Like useRunStream it resumes from the highest
 * applied sequence after a reconnect and drops duplicates, so nothing is shown twice.
 */
export function usePlanStream(planId: string) {
  const [events, setEvents] = useState<PlanEventDTO[]>([]);
  const [connection, setConnection] = useState<ConnectionState>('connecting');

  useEffect(() => {
    let es: EventSource | undefined;
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let backoff = 1000;
    let highest = 0;

    const connect = () => {
      if (closed) return;
      es = new EventSource(
        `/api/dashboard/automation/plans/${encodeURIComponent(planId)}/stream?after=${highest}`,
      );
      es.onopen = () => {
        backoff = 1000;
        setConnection('live');
      };
      es.addEventListener('plan-event', (msg) => {
        try {
          const e = JSON.parse((msg as MessageEvent<string>).data) as PlanEventDTO;
          if (e.sequence <= highest) return;
          highest = e.sequence;
          setEvents((prev) => [...prev, e].slice(-1000));
        } catch {
          /* ignore malformed frame */
        }
      });
      es.addEventListener('stream-end', () => {
        closed = true;
        es?.close();
        setConnection('ended');
      });
      es.onerror = () => {
        if (closed) return;
        if (es?.readyState === EventSource.CONNECTING) {
          setConnection('reconnecting');
          return;
        }
        es?.close();
        setConnection('offline');
        retryTimer = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 10_000);
      };
    };

    setEvents([]);
    setConnection('connecting');
    connect();
    return () => {
      closed = true;
      es?.close();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [planId]);

  return { events, connection };
}
