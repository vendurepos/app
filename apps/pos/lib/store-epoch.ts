import { countFresh, readFresh } from '@tallyui/pos';
import { removeRxDatabase } from 'rxdb';
import { appStorage } from './app-storage';
import { databaseName } from './catalogue';
import { displayStoreId } from './customer-display';
import { DEFAULT_CUSTOMER_KEY } from './default-customer';
import { draftHoldsMoney } from './discard-parked';
import { openOrderStore, ordersDatabaseName, removeOrderStore, type OrderStore } from './orders-db';
import { loadSearchFields } from './search-fields';
import { defaultStore, type KeyValueStore, type Session } from './session';
import { TERMINAL_LEGS_KEY } from './terminal-legs';
import { DISPLAY_DEVICE_KEY_KEY } from './till-ids';

export const STORE_EPOCH_KEY = 'vendurepos.store_epoch';
// The plugin mints a UUID; anything longer, padded or empty is treated as absent.
export const MAX_STORE_EPOCH_LENGTH = 200;
export type StoreEpochOutcome = { kind: 'unchanged' } | { kind: 'cleared' } | { kind: 'waiting'; unsent: number };

/** Keeps the last settled epoch beside the identity of this store's orders database. */
export function storeEpochKey(store: OrderStore): string {
  return `${STORE_EPOCH_KEY}:${ordersDatabaseName(store)}`;
}

/** Treats a missing or malformed /info epoch as absent, as for an older plugin. */
export function parseStoreEpoch(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('storeEpoch' in body)) return undefined;
  const epoch = body.storeEpoch;
  return typeof epoch === 'string' && epoch.length > 0 && epoch.length <= MAX_STORE_EPOCH_LENGTH && epoch === epoch.trim() ? epoch : undefined;
}

/** Only a different known epoch signals that this store's data needs checking. */
export function storeEpochChanged(store: OrderStore, served: string | undefined, kv: KeyValueStore = defaultStore()): boolean {
  if (served === undefined) return false;
  const stored = kv.getItem(storeEpochKey(store));
  return stored !== null && stored !== served;
}

/** Counts unsettled sales, register commands and refunds, and parked sales holding a payment or unreadable. */
export async function countUnsent(store: OrderStore, platform: string): Promise<number> {
  const { orders, close } = await openOrderStore(ordersDatabaseName(store), platform);
  try {
    const { register_commands, pos_refunds, order_drafts: drafts } = orders.database.collections;
    const sales = await countFresh(orders, { syncStatus: 'pending' });
    const commands = await countFresh(register_commands, { syncStatus: 'pending' });
    // Use a find because no refund index answers this count.
    const refunds = await readFresh(pos_refunds, { selector: { status: 'pending' } }).then((found) => found.length);
    const parked = (await readFresh<{ data: string }>(drafts, { selector: {} })).filter((draft) => draftHoldsMoney(draft.data)).length;
    return sales + commands + refunds + parked;
  } finally {
    await close();
  }
}

/** Drops this store's old databases and server ids, not the merchant's till settings. */
export async function clearStoreData(session: Session, kv: KeyValueStore = defaultStore()): Promise<void> {
  await removeOrderStore(ordersDatabaseName(session));
  await removeRxDatabase(databaseName({ ...session, searchFields: loadSearchFields(session, kv) }), appStorage());
  const scope = `${session.url}|${session.channelToken ?? ''}`;
  kv.removeItem(`${DEFAULT_CUSTOMER_KEY}:${scope}`);
  kv.removeItem(`${TERMINAL_LEGS_KEY}:${scope}`);
  kv.removeItem(`${DISPLAY_DEVICE_KEY_KEY}:${displayStoreId(session)}`);
}

/** Records a reset only once no money is unsent and the store's stale data is gone. */
export async function settleStoreEpoch(session: Session, served: string | undefined, deps: { platform: string; kv?: KeyValueStore }): Promise<StoreEpochOutcome> {
  if (served === undefined) return { kind: 'unchanged' };
  const kv = deps.kv ?? defaultStore();
  const key = storeEpochKey(session);
  const stored = kv.getItem(key);
  if (stored === null) {
    kv.setItem(key, served);
    return { kind: 'unchanged' };
  }
  if (stored === served) return { kind: 'unchanged' };
  const unsent = await countUnsent(session, deps.platform);
  if (unsent > 0) return { kind: 'waiting', unsent };
  await clearStoreData(session, kv);
  kv.setItem(key, served);
  return { kind: 'cleared' };
}
