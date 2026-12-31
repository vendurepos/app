import { useSyncExternalStore } from 'react';

/** `open`: refund sends of the order that have not ended; `changed`: how many sends changed the order since the till started, counted when no send is open. */
export type RefundSends = { open: number; changed: number };

const NONE = { open: 0, changed: 0, uncounted: 0 };
// Outlives the order's sheet, which can be closed and opened again while its refund goes on (#1471). In memory only.
const sends = new Map<string, typeof NONE>();
const listeners = new Set<() => void>();
const sendsKey = (url: string, orderId: string) => JSON.stringify([url, orderId]);

function add(key: string, open: number, changed: number) {
  const now = sends.get(key) ?? NONE, left = now.open + open, uncounted = now.uncounted + changed;
  // Send again waits for the first send, and both end with the same refund: one new read of the order, after the last.
  sends.set(key, left > 0 ? { ...now, open: left, uncounted } : { open: 0, changed: now.changed + uncounted, uncounted: 0 });
  listeners.forEach(listener => listener());
}

/** Counts a refund send as open; the returned function ends it, once, and says whether the send changed the order. */
export function beginRefundSend(url: string, orderId: string): (changed: boolean) => void {
  const key = sendsKey(url, orderId);
  let ended = false;
  add(key, 1, 0);
  return (changed) => {
    if (!ended) add(key, -1, changed ? 1 : 0);
    ended = true;
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useRefundSends(url: string, orderId: string | null): RefundSends {
  return useSyncExternalStore(subscribe, () => (orderId !== null && sends.get(sendsKey(url, orderId))) || NONE);
}
