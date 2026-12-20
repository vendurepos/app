import { useEffect, useRef, useState } from 'react';
import type { ServerCapabilities } from '@tallyui/core';
import { defaultStore, sessionContext, sessionKey, type Session } from './session';

function stored(key: string): string | null {
  try { return defaultStore().getItem(key); } catch { return null; }
}

/** Reads /tally/v1/info on mount and whenever `capabilities` (the sale settings' read) changes.
 * A refused or failed read or a missing array keeps the last good list. An empty list replaces it. */
export function useInfoList(session: Session, storagePrefix: string, field: string, capabilities?: ServerCapabilities): string | null {
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const storageKey = `${storagePrefix}:${sessionKey(session)}`;
  const [entry, setEntry] = useState(() => ({ key: storageKey, json: stored(storageKey) }));
  useEffect(() => {
    const unmount = new AbortController();
    void (async () => {
      try {
        const current = sessionRef.current;
        const response = await fetch(`${current.url}/tally/v1/info`, { headers: sessionContext(current).headers, signal: unmount.signal });
        if (!response.ok) return;
        const listed = ((await response.json()) as Record<string, unknown> | null)?.[field];
        if (!Array.isArray(listed) || unmount.signal.aborted) return;
        const next = JSON.stringify(listed);
        setEntry((last) => last.key === storageKey && last.json === next ? last : { key: storageKey, json: next });
        defaultStore().setItem(storageKey, next);
      } catch {
        // Offline, aborted or unreadable: the last good list stands.
      }
    })();
    return () => unmount.abort();
  }, [storageKey, field, capabilities]);
  return entry.key === storageKey ? entry.json : stored(storageKey);
}
