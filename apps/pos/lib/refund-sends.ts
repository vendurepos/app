import type { PosRefundCollection } from '@tallyui/pos';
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

/** How long a send may stay open after its refunds collection closed: a write stuck in the till's storage never ends it (#1474).
 * Not zero: a request can still be out when the till signs out, and signing in to the same store with another channel opens another database,
 * without the pending record that would block a second refund. The longest send takes 170 s: 4 POSTs of 30 s, 3 version reads between them,
 * then an order read and a last version read, 10 s each. Another retry or a longer limit must raise this number. */
export const SEND_END_AFTER_CLOSE_MS = 3 * 60_000;

/** Counts a refund send as open; the returned function ends it, once, and says whether the send changed the order (see `end` for a closed collection). */
export function beginRefundSend(url: string, orderId: string, refunds: Pick<PosRefundCollection, 'onClose'>): (changed: boolean) => void {
  const key = sendsKey(url, orderId);
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Returns nothing, because RxDB's close waits for what it returns. The store may have paid a send cut off here, so it counts as changed.
  const onClose = () => { timer ??= setTimeout(() => end(true), SEND_END_AFTER_CLOSE_MS); };
  refunds.onClose.push(onClose);
  add(key, 1, 0);
  const end = (changed: boolean) => {
    // Closed, and no change known, such as a lost answer: the store may still save the refund, so only the timer ends this send.
    if (timer && !changed) return;
    clearTimeout(timer);
    refunds.onClose = refunds.onClose.filter(listener => listener !== onClose);
    if (!ended) add(key, -1, changed ? 1 : 0);
    ended = true;
  };
  return end;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useRefundSends(url: string, orderId: string | null): RefundSends {
  return useSyncExternalStore(subscribe, () => (orderId !== null && sends.get(sendsKey(url, orderId))) || NONE);
}
