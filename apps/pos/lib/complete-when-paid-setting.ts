import { defaultStore, type KeyValueStore } from './session';

const COMPLETE_WHEN_PAID_KEY = 'vendurepos.till.completeWhenPaid';

/** v2's one-step checkout: a fully paid sale completes itself, on unless the till turned it off (H4, desk 2026-12-21). An upgrading till has no key, so it gets on. */
export function loadCompleteWhenPaid(store: KeyValueStore = defaultStore()): boolean {
  return store.getItem(COMPLETE_WHEN_PAID_KEY) !== '0';
}

export function saveCompleteWhenPaid(on: boolean, store: KeyValueStore = defaultStore()): void {
  store.setItem(COMPLETE_WHEN_PAID_KEY, on ? '1' : '0');
}
