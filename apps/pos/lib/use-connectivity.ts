import type { ConnectivityState } from '@tallyui/core';
import type { ConnectivityTracker } from '@tallyui/database';
import { useSyncExternalStore } from 'react';

/** The browser's flag first, then what the store's pulls say; a held sync says nothing about the store. */
export function connectivityVerdict({ linkUp, held, tracked }: { linkUp: boolean; held: boolean; tracked: ConnectivityState }): ConnectivityState {
  if (!linkUp) return 'offline';
  return held ? 'online' : tracked;
}

let tracker: ConnectivityTracker | undefined;
let subscription: { unsubscribe(): void } | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const hasBrowser = () => typeof navigator !== 'undefined';

/** The catalogue sync names the tracker its pulls feed, at each start. */
export function setConnectivityTracker(next: ConnectivityTracker): void {
  if (tracker === next) return;
  subscription?.unsubscribe();
  tracker = next;
  subscription = next.snapshot$.subscribe(notify);
  if (hasBrowser() && navigator.onLine === false) next.linkDown();
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const target = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : undefined;
  const offline = () => { tracker?.linkDown(); notify(); };
  const online = () => { tracker?.linkUp(); notify(); };
  target?.addEventListener('offline', offline);
  target?.addEventListener('online', online);
  return () => {
    listeners.delete(listener);
    target?.removeEventListener('offline', offline);
    target?.removeEventListener('online', online);
  };
}

/** The till's live connectivity; also tells the tracker when the browser's link drops and returns. One caller: the till. */
export function useConnectivity(held: boolean): ConnectivityState {
  const getSnapshot = () => connectivityVerdict({
    linkUp: !hasBrowser() || navigator.onLine !== false, held, tracked: tracker?.current().state ?? 'online',
  });
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
