'use client';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { describeEvent, EVENT_GROUPS, type UiEvent } from '@/lib/events';
import { LongText } from './ui';

/** DOM rows are capped regardless of how many events the run produced. */
export const MAX_RENDERED_ROWS = 300;
const RAW_LIMIT = 20_000;

const Row = memo(function Row({ e }: { e: UiEvent }) {
  const [raw, setRaw] = useState(false);
  const v = describeEvent(e);
  const rawText = raw ? JSON.stringify(e.payload, null, 2) : '';
  return (
    <li className={`ev tone-${v.tone}`} id={`seq-${e.sequence}`} data-seq={e.sequence} data-type={e.type}>
      <span className="ev-seq mono">#{e.sequence}</span>
      <span className="ev-time mono">{e.timestamp.slice(11, 19)}</span>
      <span className="ev-title">{v.title}</span>
      <span className="ev-detail">
        <LongText text={v.detail} limit={300} />
      </span>
      <button className="link small" onClick={() => setRaw(!raw)}>
        {raw ? '원본 닫기' : '원본'}
      </button>
      {raw ? (
        <pre className="raw">
          {rawText.length > RAW_LIMIT
            ? `${rawText.slice(0, RAW_LIMIT)}\n… (${rawText.length - RAW_LIMIT}자 생략)`
            : rawText}
        </pre>
      ) : null}
    </li>
  );
});

export function Timeline({ events, evicted }: { events: UiEvent[]; evicted: number }) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);

  const filtered = useMemo(
    () => (hidden.size ? events.filter((e) => !hidden.has(describeEvent(e).group)) : events),
    [events, hidden],
  );
  const shown = filtered.slice(-MAX_RENDERED_ROWS);
  const notShown = evicted + (filtered.length - shown.length);

  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length, follow, events]);

  return (
    <section>
      <div className="row wrap">
        {EVENT_GROUPS.map((g) => (
          <label key={g.id} className="chip">
            <input
              type="checkbox"
              checked={!hidden.has(g.id)}
              onChange={() => {
                const next = new Set(hidden);
                if (next.has(g.id)) next.delete(g.id);
                else next.add(g.id);
                setHidden(next);
              }}
              data-testid={`filter-${g.id}`}
            />
            {g.label}
          </label>
        ))}
        <label className="chip">
          <input
            type="checkbox"
            checked={follow}
            onChange={() => setFollow(!follow)}
            data-testid="autoscroll"
          />
          자동 스크롤
        </label>
      </div>
      {notShown > 0 ? (
        <div className="muted small" data-testid="not-shown">
          이전 이벤트 {notShown.toLocaleString()}개는 화면에서 생략되었습니다 (아래 ‘전체 기록’에서 페이지로
          볼 수 있음).
        </div>
      ) : null}
      <div
        className="timeline"
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          if (!atBottom && follow) setFollow(false);
        }}
      >
        <ul data-testid="timeline">
          {shown.map((e) => (
            <Row key={e.sequence} e={e} />
          ))}
        </ul>
        {shown.length === 0 ? <div className="muted">아직 이벤트가 없습니다.</div> : null}
      </div>
    </section>
  );
}
