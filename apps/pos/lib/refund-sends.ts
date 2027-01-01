import type { PosRefundCollection } from '@tallyui/pos';
import { useSyncExternalStore } from 'react';

/** `open`: refund sends of the order that have not ended, those with a lost answer included; `changed`: how many sends changed the order since the till started, counted when no send is open. */
export type RefundSends = { open: number; changed: number };

const NONE = { open: 0, changed: 0, uncounted: 0 };
// Outlives the order's sheet, which can be closed and opened again while its refund goes on (#1471).
const sends = new Map<string, typeof NONE>();
const listeners = new Set<() => void>();
const sendsKey = (url: string, orderId: string) => JSON.stringify([url, orderId]);
/** The time in ms of each open refund send, kept over a reload, which must not turn Refund on (#1482). It names the refund, so that refund's answer can end the hold (#1514). */
const OPEN_KEY = 'vendurepos.refund_open.';
const openByRefund = new Map<string, number>();
/** Without storage (the native app), or when a call throws, sends are in memory only. */
const withStorage = (run: (store: Storage) => void) => { try { run(globalThis.localStorage); } catch { /* In memory only. */ } };
const remember = (key: string) => withStorage(store => store.setItem(OPEN_KEY + key, String(Date.now())));

function add(key: string, open: number, changed: number) {
  const now = sends.get(key) ?? NONE, left = now.open + open, uncounted = now.uncounted + changed;
  // Send again waits for the first send, and both end with the same refund: one new read of the order, after the last.
  sends.set(key, left > 0 ? { ...now, open: left, uncounted } : { open: 0, changed: now.changed + uncounted, uncounted: 0 });
  listeners.forEach(listener => listener());
}

/** How long a send may stay open after its refunds collection closed: a write stuck in the till's storage never ends it (#1474).
 * Also how long it stays open when its answer was lost, did not settle the refund (it needs a manager) or could not be stored by the till: the store may have saved the refund, or may still save it (#1482, #1504).
 * Not zero: a request can still be out when the till signs out, and signing in to the same store with another channel opens another database,
 * without the pending record that would block a second refund. The longest send takes 170 s: 4 POSTs of 30 s, 3 version reads between them,
 * then an order read and a last version read, 10 s each. Another retry or a longer limit must raise this number.
 * The write of the answer (`REFUND_WRITE_TIMEOUT_MS`) is not counted, because the store is done by then. */
export const SEND_END_AFTER_CLOSE_MS = 3 * 60_000;

/** The refunds whose answer was lost, did not settle them (needs a manager) or could not be stored by the till, by address, order and refund; each ends its send, which is still open. */
const holds = new Map<string, (changed: number) => void>();

/** The refund has a definite end, from the store or a manager: a send of it that is held open ends at once. */
export function endRefundHold(url: string, orderId: string, clientRefundId: string) {
  holds.get(JSON.stringify([url, orderId, clientRefundId]))?.(1);
}

/** `changed`: read the order again. `unchanged`: this send changed nothing. `unknown`: its answer was lost, did not settle the refund (it needs a manager) or could not be stored by the till, so it stays open until the limit or `endRefundHold`. */
export type RefundSendEnding = 'changed' | 'unchanged' | 'unknown';

/** Counts a refund send as open; the returned function says, once, how it ended. After `changed` the store's answer is known, so an earlier send of the same refund is not held any more. */
export function beginRefundSend(url: string, orderId: string, clientRefundId: string, refunds: Pick<PosRefundCollection, 'onClose'>): (ending: RefundSendEnding) => void {
  return track(sendsKey(url, orderId), JSON.stringify([url, orderId, clientRefundId]), refunds);
}

function track(key: string, refund: string, refunds?: Pick<PosRefundCollection, 'onClose'>, limit = SEND_END_AFTER_CLOSE_MS) {
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The store may have paid a send cut off here, so it counts as changed.
  const startTimer = () => setTimeout(() => end(1), limit);
  // Returns nothing, because RxDB's close waits for what it returns.
  const onClose = () => { timer ??= startTimer(); };
  refunds?.onClose.push(onClose);
  if (refunds) remember(refund);
  openByRefund.set(refund, (openByRefund.get(refund) ?? 0) + 1);
  add(key, 1, 0);
  const end = (changed: number) => {
    clearTimeout(timer);
    if (ended) return;
    ended = true;
    if (refunds) refunds.onClose = refunds.onClose.filter(listener => listener !== onClose);
    if (holds.get(refund) === end) holds.delete(refund);
    const left = openByRefund.get(refund)! - 1;
    if (left) openByRefund.set(refund, left);
    else openByRefund.delete(refund);
    if (!left) withStorage(store => store.removeItem(OPEN_KEY + refund));
    add(key, -1, changed);
  };
  if (!refunds) {
    timer = startTimer();
    if (refund !== key) holds.set(refund, end);
  }
  return (ending: RefundSendEnding) => {
    if (ending === 'changed') holds.get(refund)?.(1);
    if (ending !== 'unknown') return end(ending === 'changed' ? 1 : 0);
    if (ended) return;
    // Send again was lost too: one hold, from the last loss.
    holds.get(refund)?.(0);
    holds.set(refund, end);
    remember(refund);
    clearTimeout(timer);
    timer = startTimer();
  };
}

// Only time can end older entries without a refund id. A future time counts as the full limit.
withStorage(store => Array.from({ length: store.length }, (_, index) => store.key(index)!).filter(name => name.startsWith(OPEN_KEY)).forEach(name => {
  const key = name.slice(OPEN_KEY.length), left = Math.min(Number(store.getItem(name)) + SEND_END_AFTER_CLOSE_MS - Date.now(), SEND_END_AFTER_CLOSE_MS);
  if (!(left > 0)) return withStorage(() => store.removeItem(name));
  let parts: unknown;
  try { parts = JSON.parse(key); } catch { return withStorage(() => store.removeItem(name)); }
  if (!Array.isArray(parts) || ![2, 3].includes(parts.length) || !parts.every(part => typeof part === 'string')) return withStorage(() => store.removeItem(name));
  if (key !== JSON.stringify(parts)) return withStorage(() => store.removeItem(name));
  track(sendsKey(parts[0], parts[1]), key, undefined, left);
}));

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useRefundSends(url: string, orderId: string | null): RefundSends {
  return useSyncExternalStore(subscribe, () => (orderId !== null && sends.get(sendsKey(url, orderId))) || NONE);
}
