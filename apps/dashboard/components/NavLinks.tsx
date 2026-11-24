'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const ITEMS = [
  { href: '/', label: 'Overview' },
  { href: '/chat', label: 'Chat' },
  { href: '/automation', label: 'Automation' },
  { href: '/operations', label: 'Operations' },
] as const;

/** Top nav with an explicit active-page marker (aria-current, styled in globals.css). */
export function NavLinks() {
  const pathname = usePathname();
  return (
    <nav>
      {ITEMS.map((item) => {
        const active = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
        return (
          <Link key={item.href} href={item.href} aria-current={active ? 'page' : undefined}>
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
