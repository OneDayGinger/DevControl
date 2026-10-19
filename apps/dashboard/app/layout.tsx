import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DevControl',
  description: 'Live control dashboard for Claude Code runs',
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
