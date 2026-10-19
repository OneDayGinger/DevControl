import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { DaemonStatus } from '@/components/DaemonStatus';
import { LogoutButton } from '@/components/LogoutButton';
import { SessionProvider } from '@/components/session';
import { sessionFromCookie } from '@/lib/server/http';
import { SESSION_COOKIE } from '@/lib/session';

export const dynamic = 'force-dynamic';

/** Every page below requires a valid dashboard session; the CSRF token is handed to the client. */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = sessionFromCookie((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session) redirect('/login');
  return (
    <SessionProvider csrfToken={session.csrf}>
      <header className="topbar">
        <Link href="/" className="brand">
          DevControl
        </Link>
        <nav>
          <Link href="/">Overview</Link>
          <Link href="/automation">Automation</Link>
          <Link href="/operations">Operations</Link>
        </nav>
        <div className="spacer" />
        <DaemonStatus />
        <LogoutButton />
      </header>
      <main className="page">{children}</main>
    </SessionProvider>
  );
}
