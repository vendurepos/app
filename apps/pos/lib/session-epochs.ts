import { ordersDatabaseName, type OrderStore } from './orders-db';
import { defaultStore, type KeyValueStore } from './session';

export const SESSION_EPOCHS_KEY = 'vendurepos.session_epochs';
export const SERVED_EPOCH_KEY = 'vendurepos.store_epoch_served';

export function sessionEpochsKey(store: OrderStore): string {
  return `${SESSION_EPOCHS_KEY}:${ordersDatabaseName(store)}`;
}

export function servedEpochKey(store: OrderStore): string {
  return `${SERVED_EPOCH_KEY}:${ordersDatabaseName(store)}`;
}

export function readSessionEpochs(store: OrderStore, kv: KeyValueStore = defaultStore()): Record<string, string> {
  try {
    const entries: unknown = JSON.parse(kv.getItem(sessionEpochsKey(store)) ?? '{}');
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {};
    return Object.fromEntries(Object.entries(entries).filter(([, epoch]) => typeof epoch === 'string'));
  } catch { return {}; }
}

export function recordSessionEpoch(store: OrderStore, sessionId: string, kv: KeyValueStore = defaultStore()): void {
  try {
    const served = kv.getItem(servedEpochKey(store));
    if (served === null) return;
    const key = sessionEpochsKey(store);
    const entries: unknown = JSON.parse(kv.getItem(key) ?? '{}');
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.hasOwn(entries, sessionId)) return;
    kv.setItem(key, JSON.stringify({ ...entries, [sessionId]: served }));
  } catch { /* the session just waits at a reset */ }
}

export function withSessionEpoch<R extends { actions: { openSession: (input: never) => Promise<{ id: string }> } }>(register: R, store: OrderStore, kv?: KeyValueStore): R {
  return { ...register, actions: { ...register.actions, openSession: async (input: never) => {
    const row = await register.actions.openSession(input);
    recordSessionEpoch(store, row.id, kv);
    return row;
  } } };
}
