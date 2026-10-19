'use client';

export function LogoutButton() {
  return (
    <button
      className="btn btn-small"
      onClick={async () => {
        await fetch('/api/dashboard/session', { method: 'DELETE', credentials: 'same-origin' });
        window.location.assign('/login');
      }}
    >
      로그아웃
    </button>
  );
}
