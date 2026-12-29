import { useEffect, useRef, useState } from 'react';
import type { ServerCapabilities } from '@tallyui/core';
import { defaultStore, sessionContext, sessionKey, type Session } from './session';

function stored(key: string): string | null {
  try { return defaultStore().getItem(key); } catch { return null; }
}

/** Reads /tally/v1/info on mount and whenever `capabilities` (the sale settings' read) changes.
 * Only a value `isValue` accepts (an array by default) replaces the last good one; clearWhenMissing treats a missing or null field
 * as an empty array. Pass an `isValue` defined at module level: the read runs again when it changes. */
export function useInfoList(session: Session, storagePrefix: string, field: string, capabilities?: ServerCapabilities, clearWhenMissing = false, isValue: (value: unknown) => boolean = Array.isArray): string | null {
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
        const body = await response.json() as Record<string, unknown> | null;
        if (!body || typeof body !== 'object' || Array.isArray(body)) return;
        const listed = body[field] ?? (clearWhenMissing ? [] : undefined);
        if (!isValue(listed) || unmount.signal.aborted) return;
        const next = JSON.stringify(listed);
        setEntry((last) => last.key === storageKey && last.json === next ? last : { key: storageKey, json: next });
        defaultStore().setItem(storageKey, next);
      } catch {
        // Offline, aborted or unreadable: the last good list stands.
      }
    })();
    return () => unmount.abort();
  }, [storageKey, field, capabilities, clearWhenMissing, isValue]);
  return entry.key === storageKey ? entry.json : stored(storageKey);
}
