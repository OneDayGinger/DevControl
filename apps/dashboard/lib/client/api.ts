'use client';
import { useCallback, useEffect, useRef, useState } from 'react';

export type ApiError = { status: number; code: string; message: string };

const BASE = '/api/dashboard/';

async function toError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  return {
    status: res.status,
    code: body.code ?? `HTTP_${res.status}`,
    message: body.message ?? res.statusText,
  };
}

function redirectIfUnauthenticated(err: ApiError) {
  if (err.status === 401 && typeof window !== 'undefined') window.location.assign('/login');
}

export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, { cache: 'no-store', credentials: 'same-origin', signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw { status: 0, code: 'NETWORK', message: '대시보드 서버에 연결할 수 없습니다' } satisfies ApiError;
  }
  if (!res.ok) {
    const err = await toError(res);
    redirectIfUnauthenticated(err);
    throw err;
  }
  return (await res.json()) as T;
}

export async function apiPost<T>(path: string, body: unknown, csrf: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify(body),
    });
  } catch {
    throw { status: 0, code: 'NETWORK', message: '대시보드 서버에 연결할 수 없습니다' } satisfies ApiError;
  }
  if (!res.ok) {
    const err = await toError(res);
    redirectIfUnauthenticated(err);
    throw err;
  }
  return (await res.json()) as T;
}

export type ApiState<T> = { data?: T; error?: ApiError; loading: boolean; reload: () => Promise<void> };

/**
 * GET with optional polling. On failure the last good data is kept (shown as stale) so an
 * offline daemon never blanks the screen.
 */
export function useApi<T>(path: string | null, refreshMs?: number): ApiState<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<ApiError>();
  const [loading, setLoading] = useState(path !== null);
  const pathRef = useRef(path);
  pathRef.current = path;

  const load = useCallback(async () => {
    const p = pathRef.current;
    if (p === null) return;
    try {
      const result = await apiGet<T>(p);
      if (pathRef.current === p) {
        setData(result);
        setError(undefined);
      }
    } catch (err) {
      if (pathRef.current === p) setError(err as ApiError);
    } finally {
      if (pathRef.current === p) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(path !== null);
    setData(undefined);
    setError(undefined);
    void load();
    if (!refreshMs || path === null) return;
    const t = setInterval(() => void load(), refreshMs);
    return () => clearInterval(t);
  }, [path, refreshMs, load]);

  return { data, error, loading, reload: load };
}
