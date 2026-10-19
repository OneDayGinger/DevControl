'use client';
import { createContext, useContext } from 'react';

const CsrfContext = createContext<string>('');

/** Holds the CSRF token in memory only (never localStorage). */
export function SessionProvider({ csrfToken, children }: { csrfToken: string; children: React.ReactNode }) {
  return <CsrfContext.Provider value={csrfToken}>{children}</CsrfContext.Provider>;
}

export const useCsrf = () => useContext(CsrfContext);
