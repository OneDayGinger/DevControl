'use client';
import { useEffect, useReducer, useRef, useState } from 'react';
import {
  initialTimeline,
  timelineReducer,
  type TimelineAction,
  type TimelineState,
  type UiEvent,
} from '../events';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'ended';

const reducer = (s: TimelineState, a: TimelineAction) => timelineReducer(s, a);

/**
 * Live run events over same-origin SSE (the BFF injects the daemon token server-side).
 * Resumes from the last applied sequence on every reconnect, so events missed while
 * disconnected are replayed exactly once.
 */
export function useRunStream(runId: string) {
  const [timeline, dispatch] = useReducer(reducer, undefined, initialTimeline);
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [reconnects, setReconnects] = useState(0);
  const cursor = useRef(0);
  cursor.current = timeline.lastSequence;

  useEffect(() => {
    let es: EventSource | undefined;
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let backoff = 1000;
    let pending: UiEvent[] = [];
    let highest = cursor.current;

    const flush = () => {
      flushTimer = undefined;
      if (!pending.length) return;
      const batch = pending;
      pending = [];
      dispatch({ type: 'events', events: batch });
    };

    const connect = () => {
      if (closed) return;
      // `highest` covers events received but not yet flushed into state.
      const after = Math.max(highest, cursor.current);
      es = new EventSource(`/api/dashboard/runs/${encodeURIComponent(runId)}/stream?after=${after}`);
      es.onopen = () => {
        backoff = 1000;
        setConnection('live');
      };
      es.addEventListener('run-event', (msg) => {
        try {
          const e = JSON.parse((msg as MessageEvent<string>).data) as UiEvent;
          if (e.sequence <= highest) return; // duplicate after reconnect
          highest = e.sequence;
          pending.push(e);
          flushTimer ??= setTimeout(flush, 100);
        } catch {
          /* ignore malformed frame */
        }
      });
      es.addEventListener('stream-end', (msg) => {
        flush();
        try {
          const end = JSON.parse((msg as MessageEvent<string>).data) as { status: string };
          dispatch({ type: 'end', status: end.status });
        } catch {
          dispatch({ type: 'end', status: 'UNKNOWN' });
        }
        closed = true;
        es?.close();
        setConnection('ended');
      });
      es.onerror = () => {
        if (closed) return;
        if (es?.readyState === EventSource.CONNECTING) {
          setConnection('reconnecting'); // browser retries by itself with Last-Event-ID
          return;
        }
        // Closed for good (e.g. 503 while the daemon is down): retry ourselves with backoff.
        es?.close();
        setConnection('offline');
        setReconnects((n) => n + 1);
        retryTimer = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 10_000);
      };
    };

    dispatch({ type: 'reset' });
    cursor.current = 0;
    highest = 0;
    setConnection('connecting');
    connect();
    return () => {
      closed = true;
      es?.close();
      if (retryTimer) clearTimeout(retryTimer);
      if (flushTimer) clearTimeout(flushTimer);
    };
  }, [runId]);

  return { timeline, connection, reconnects };
}
