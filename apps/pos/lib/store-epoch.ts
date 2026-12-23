import type { ServerCapabilities } from '@tallyui/core';
import { countFresh, discardedRecord, needsAttention, readFresh, reconcileRegisterCommands, REGISTER_COMMAND_DROPPED, type RegisterCommand } from '@tallyui/pos';
import { removeRxDatabase, type RxCollection } from 'rxdb';
import { appStorage } from './app-storage';
import { databaseName } from './catalogue';
import { displayStoreId } from './customer-display';
import { DEFAULT_CUSTOMER_KEY } from './default-customer';
import { draftHoldsMoney } from './discard-parked';
import { openOrderStore, ordersDatabaseName, registerCollections, removeOrderStore, type OrderStore } from './orders-db';
import { blindCloseKey } from './register-blind';
import { clearSavedCashiers } from './saved-cashiers';
import { loadSearchFields } from './search-fields';
import { defaultStore, type KeyValueStore, type Session } from './session';
import { readSessionEpochs, servedEpochKey, sessionEpochsKey } from './session-epochs';
import { TERMINAL_LEGS_KEY } from './terminal-legs';
import { BOUND_REGISTER_ID_KEY, DISPLAY_DEVICE_KEY_KEY, OWN_REGISTER_ID_KEY } from './till-ids';

export const STORE_EPOCH_KEY = 'vendurepos.store_epoch';
// The plugin mints a UUID; anything longer, padded or empty is treated as absent.
export const MAX_STORE_EPOCH_LENGTH = 200;
export type StoreEpochOutcome = { kind: 'unchanged' } | { kind: 'cleared' } | { kind: 'waiting'; unsent: number };
type EpochDeps = { platform: string; kv?: KeyValueStore; readCapabilities: (session: Session) => Promise<ServerCapabilities | undefined>; reconcile?: typeof reconcileRegisterCommands; epochs?: { stored: string; served: string } };
// Desk ruling 2026-12-11 (app#842): fail closed. A refused register command counts as unsent unless TallyUI never
// rewrites its code; a missing or unknown code waits, so a code added later is never cleared uncounted.
const FINAL_REFUSALS = new Set([
  'register_session_superseded', 'register_session_abandoned', 'register_session_already_open', 'register_closure_exists',
  'register_session_closed', 'register_supersede_forbidden', 'idempotency_mismatch',
  REGISTER_COMMAND_DROPPED, // #1102: a manager's drop recorded at the store
]);
// #1099 (desk ruling (a), table in the PR): a session no closure can ever be stored for, with nothing else counted for it.
const SETTLED_SESSION_STATUSES = new Set(['superseded', 'abandoned']);
// app#1104 review: an abandoned refusal alone never settles: TallyUI's finishAbandon writes it before the abandoned status, and in between Take over finishes the abandon (TallyUI 6.45.0, #2494). Status 'abandoned' settles it (rule (a)).
const SESSION_GONE_REFUSALS = new Set(['register_session_superseded']);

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

/**
 * U11: a parked sale discarded with a manager's approval keeps its legs in the tenders of the sessions that took them,
 * so its discard session and every session a leg names must settle: a superseded/abandoned status, a command refused as
 * superseded, or a closure submit applied/refused as already stored settles it; everything else keeps waiting (fail closed).
 * Any leg naming a session counts, a superset of TallyUI's sessionTakenLegs: waiting
 * longer is safe, clearing early loses money. Unreadable data or a `raw` stamp has no legs; only the discard session counts.
 */
export async function discardedDraftSettled(data: unknown, collections: { sessions: RxCollection; closures: RxCollection; commands: RxCollection }, forgotten: ReadonlySet<string> = new Set()): Promise<boolean> {
  const record = discardedRecord(data);
  if (!record) return false;
  const sessions = new Set([record.sessionId]);
  let parsed: unknown;
  try { parsed = JSON.parse(String(data)); } catch { parsed = undefined; }
  const payments = parsed !== null && typeof parsed === 'object' ? (parsed as { payments?: unknown }).payments : undefined;
  if (Array.isArray(payments)) {
    for (const leg of payments) {
      const sessionId = leg !== null && typeof leg === 'object' ? (leg as { sessionId?: unknown }).sessionId : undefined;
      if (typeof sessionId === 'string') sessions.add(sessionId);
    }
  }
  const { closures, commands } = collections;
  const rejected = await readFresh<RegisterCommand>(commands, { selector: { syncStatus: 'rejected' } });
  for (const sessionId of sessions) {
    if (forgotten.has(sessionId)) continue;
    const [session] = await readFresh<{ id: string; status: string }>(collections.sessions, { selector: { id: sessionId } });
    if (session && SETTLED_SESSION_STATUSES.has(session.status)) continue;
    if (rejected.some(row => row.payload.sessionId === sessionId && SESSION_GONE_REFUSALS.has(row.error?.code ?? ''))) continue;
    const rows = await readFresh<{ id: string; session_id: string }>(closures, { selector: { session_id: sessionId } });
    let stored = false;
    for (const closure of rows) {
      const [submit] = await readFresh<RegisterCommand>(commands, { selector: { key: `closure.submit:${closure.id}` } });
      if (submit?.syncStatus === 'applied' || (submit?.syncStatus === 'rejected' && submit.error?.code === 'register_closure_exists')) stored = true;
    }
    if (!stored) return false;
  }
  return true;
}

// Desk ruling 2026-12-17 (#1102 case 1): both a settled-epoch entry and an invalid_payload refusal are needed.
// An entry equal to or newer than the served epoch waits.
function forgottenSessions(entries: Record<string, string>, epochs: EpochDeps['epochs'], rejected: RegisterCommand[]): Set<string> {
  const forgotten = new Set<string>();
  if (!epochs || epochs.stored === epochs.served) return forgotten;
  for (const row of rejected) {
    const id = row.payload.sessionId;
    if (row.error?.code === 'invalid_payload' && typeof id === 'string' && entries[id] === epochs.stored) forgotten.add(id);
  }
  return forgotten;
}

/** Counts everything a cashier can still act on. Reconcile first because register facts can precede their command rows. */
export async function countUnsent(store: Session, { platform, kv = defaultStore(), readCapabilities, reconcile = reconcileRegisterCommands, epochs }: EpochDeps): Promise<number> {
  const registerId = kv.getItem(BOUND_REGISTER_ID_KEY);
  let capabilities: ServerCapabilities | undefined;
  if (registerId) {
    try { capabilities = await readCapabilities(store); } catch { capabilities = undefined; }
  }
  let unresolved = registerId && !capabilities ? 1 : 0;
  const { orders, close } = await openOrderStore(ordersDatabaseName(store), platform);
  try {
    const { register_sessions, register_commands, pos_refunds, order_drafts: drafts, closures } = orders.database.collections;
    if (registerId && capabilities?.register !== undefined && capabilities.register >= 1) {
      const register = registerCollections(orders)!;
      try {
        await reconcile({ ...register, host: register.sessions, storeKey: ordersDatabaseName(store), registerId, registerContract: capabilities.register,
          deviceName: store.kind === 'api-key' ? store.device ?? null : null, observed: undefined });
      } catch { unresolved++; }
    }
    const sales = await countFresh(orders, { syncStatus: 'pending' });
    const pending = await readFresh<RegisterCommand>(register_commands, { selector: { syncStatus: 'pending' } });
    const rejected = await readFresh<RegisterCommand>(register_commands, { selector: { syncStatus: 'rejected' } });
    const forgotten = forgottenSessions(readSessionEpochs(store, kv), epochs, rejected);
    const commands = pending.filter(row => !forgotten.has(row.payload.sessionId as string)).length;
    const refused = rejected.filter(row => !FINAL_REFUSALS.has(row.error?.code ?? '') && !forgotten.has(row.payload.sessionId as string)).length;
    const attention = needsAttention(await readFresh(orders, { selector: {} })).filter(row => row.syncStatus === 'rejected').length;
    // Use a find because no refund index answers this count.
    const refunds = await readFresh(pos_refunds, { selector: { status: { $in: ['pending', 'unsent'] } } }).then((found) => found.length);
    let parked = 0;
    for (const draft of await readFresh<{ data: string }>(drafts, { selector: {} })) {
      if (discardedRecord(draft.data) ? !await discardedDraftSettled(draft.data, { sessions: register_sessions, closures, commands: register_commands }, forgotten) : draftHoldsMoney(draft.data)) parked++;
    }
    return unresolved + sales + commands + refused + refunds + attention + parked;
  } finally {
    await close();
  }
}

/** Drops this store's old databases and server ids, not the merchant's till settings. */
export async function clearStoreData(session: Session, kv: KeyValueStore = defaultStore()): Promise<void> {
  await removeOrderStore(ordersDatabaseName(session));
  await removeRxDatabase(databaseName({ ...session, searchFields: loadSearchFields(session, kv) }), appStorage());
  // #1268: device storage cannot list its keys, so only the bound and own registers' blind-close records can be found.
  for (const idKey of [BOUND_REGISTER_ID_KEY, OWN_REGISTER_ID_KEY]) {
    const registerId = kv.getItem(idKey);
    if (registerId) kv.removeItem(blindCloseKey(ordersDatabaseName(session), registerId));
  }
  const scope = `${session.url}|${session.channelToken ?? ''}`;
  kv.removeItem(`${DEFAULT_CUSTOMER_KEY}:${scope}`);
  kv.removeItem(`${TERMINAL_LEGS_KEY}:${scope}`);
  kv.removeItem(`${DISPLAY_DEVICE_KEY_KEY}:${displayStoreId(session)}`);
  kv.removeItem(sessionEpochsKey(session));
  clearSavedCashiers({ url: session.url, channelToken: session.channelToken }, kv);
}

/** Records a reset only once no money is unsent and the store's stale data is gone. */
export async function settleStoreEpoch(session: Session, served: string | undefined, deps: EpochDeps): Promise<StoreEpochOutcome> {
  if (served === undefined) return { kind: 'unchanged' };
  const kv = deps.kv ?? defaultStore();
  try { if (kv.getItem(servedEpochKey(session)) !== served) kv.setItem(servedEpochKey(session), served); }
  catch { try { kv.removeItem(servedEpochKey(session)); } catch { /* the next open just records nothing */ } }
  const key = storeEpochKey(session);
  const stored = kv.getItem(key);
  if (stored === null) {
    kv.setItem(key, served);
    return { kind: 'unchanged' };
  }
  if (stored === served) return { kind: 'unchanged' };
  const unsent = await countUnsent(session, { ...deps, kv, epochs: { stored, served } });
  if (unsent > 0) return { kind: 'waiting', unsent };
  await clearStoreData(session, kv);
  kv.setItem(key, served);
  return { kind: 'cleared' };
}
