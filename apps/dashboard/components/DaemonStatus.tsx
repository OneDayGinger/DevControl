'use client';
import { useApi } from '@/lib/client/api';

/** Online/offline indicator, polled every 3 s. */
export function DaemonStatus() {
  const { data, error } = useApi<{ ok: boolean; pid: number; activeRuns: string[] }>('health', 3000);
  const online = Boolean(data) && !error;
  return (
    <span
      className={`daemon ${online ? 'online' : 'offline'}`}
      data-testid="daemon-status"
      data-online={online}
    >
      <span className="dot" />
      {online ? `데몬 온라인 · 활성 Run ${data?.activeRuns.length ?? 0}` : '데몬 오프라인'}
    </span>
  );
}
