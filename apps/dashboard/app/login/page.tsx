'use client';
import { useEffect, useState } from 'react';

export default function LoginPage() {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [keyConfigured, setKeyConfigured] = useState(true);

  useEffect(() => {
    void fetch('/api/dashboard/session', { cache: 'no-store' })
      .then((r) => r.json())
      .then((s: { authenticated: boolean; keyConfigured: boolean }) => {
        if (s.authenticated) window.location.assign('/');
        setKeyConfigured(s.keyConfigured);
      })
      .catch(() => undefined);
  }, []);

  return (
    <main className="login">
      <h1>DevControl</h1>
      <p className="muted">
        로컬 대시보드 로그인 키를 입력하세요. 키는 터미널에서 <code>devcontrol ui key</code>로 확인합니다.
      </p>
      {!keyConfigured ? (
        <div className="notice notice-warn">
          아직 키가 없습니다. 먼저 <code>devcontrol ui key</code>를 실행하세요.
        </div>
      ) : null}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          try {
            const res = await fetch('/api/dashboard/session', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ key }),
            });
            if (res.ok) {
              setKey('');
              window.location.assign('/');
              return;
            }
            const body = (await res.json().catch(() => ({}))) as { message?: string };
            setError(body.message ?? `로그인 실패 (${res.status})`);
          } finally {
            setBusy(false);
          }
        }}
      >
        <input
          type="password"
          autoComplete="off"
          name="key"
          placeholder="로그인 키"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          data-testid="login-key"
        />
        <button className="btn btn-primary" disabled={busy || !key} data-testid="login-submit">
          로그인
        </button>
      </form>
      {error ? (
        <div className="notice notice-bad" role="alert">
          {error}
        </div>
      ) : null}
    </main>
  );
}
