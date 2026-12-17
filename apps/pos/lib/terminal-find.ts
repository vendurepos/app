import type { ServerCapabilities } from '@tallyui/core';
import { useEffect, useRef, useState } from 'react';
import { defaultStore, sessionContext, sessionKey, type Session } from './session';

export function terminalFindAdvertised(info: unknown): boolean {
  const flag = info && typeof info === 'object' && !Array.isArray(info) && 'terminalFind' in info && info.terminalFind;
  return !!flag && typeof flag === 'object' && !Array.isArray(flag) && 'v' in flag &&
    typeof flag.v === 'number' && Number.isInteger(flag.v) && flag.v >= 1;
}

function stored(key: string): boolean {
  try { return defaultStore().getItem(key) === '1'; } catch { return false; }
}

export function useTerminalFind(session: Session, capabilities?: ServerCapabilities): boolean {
  const sessionRef = useRef(session); sessionRef.current = session;
  const key = `tally.terminalFind:${sessionKey(session)}`;
  const [entry, setEntry] = useState(() => ({ key, value: stored(key) }));
  useEffect(() => {
    const unmount = new AbortController();
    void (async () => {
      const current = sessionRef.current;
      const response = await fetch(`${current.url}/tally/v1/info`, { headers: sessionContext(current).headers, signal: unmount.signal });
      if (!response.ok) return;
      const value = terminalFindAdvertised(await response.json());
      if (unmount.signal.aborted) return;
      setEntry({ key, value });
      defaultStore().setItem(key, value ? '1' : '0');
    })().catch(() => undefined);
    return () => unmount.abort();
  }, [key, capabilities]);
  return entry.key === key ? entry.value : stored(key);
}
