import { createContext, useContext, useState, type JSX, type ReactNode } from 'react';
import { clearSession, loadSession, saveSession, type Session } from './session';

const SessionContext = createContext<{
  session: Session | null;
  storeNotice: string | null;
  setSignedIn(session: Session, storeNotice?: string | null): void;
  signOut(): void;
} | null>(null);

export function SessionProvider({ children }: { children: ReactNode }): JSX.Element {
  const [session, setSession] = useState(loadSession);
  const [storeNotice, setStoreNotice] = useState<string | null>(null);
  function setSignedIn(nextSession: Session, notice?: string | null) {
    saveSession(nextSession);
    setSession(nextSession);
    if (notice !== undefined) setStoreNotice(notice);
  }
  function signOut() {
    clearSession();
    setSession(null);
    setStoreNotice(null);
  }
  return (
    <SessionContext.Provider value={{ session, storeNotice, setSignedIn, signOut }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const context = useContext(SessionContext);
  if (!context) throw new Error('useSession must be used within SessionProvider');
  return context;
}
