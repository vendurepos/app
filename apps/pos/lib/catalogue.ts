import { createVendureConnector } from '@tallyui/connector-vendure';
import type { ServerCapabilities, TallyConnector } from '@tallyui/core';
import type { ConnectivityTracker, TallyDatabase, TallyReplicationState, STOCK_LEVELS_COLLECTION, getStorageHealth } from '@tallyui/database';
import { setConnectivityTracker } from './use-connectivity';
import { sessionContext, storeKeyHash, type Session } from './session';
import { sessionMoneyPrecision } from './store-money';
import { appStorage } from './app-storage';
import { loadSyncCadence, onSyncCadenceChange } from './sync-cadence';
import { hasSearchFields, isValidSearchFields, type SearchFields } from './search-fields';

// One database per store, channel and barcode field so rows and checkpoints cannot be reused across settings.
export function databaseName({ url, channelToken, barcodeField, searchFields }: Pick<Session, 'url' | 'channelToken' | 'barcodeField'> & { searchFields?: SearchFields }): string {
  let key = `${url}\n${channelToken ?? ''}${barcodeField ? `\n${barcodeField}` : ''}`;
  if (hasSearchFields(searchFields)) key += `\nsearch:${[...searchFields.product].sort().join(',')}|${[...searchFields.variant].sort().join(',')}`;
  return `vendurepos_${storeKeyHash(key)}`;
}
// The default skips the start pass and restarts a 24 h wait on every start, so a till reloaded daily would never run one.
export const PRICE_RECONCILE_START_DELAY_MS = 60_000;
// A hung storage worker must not prevent the cashier from signing out.
const SIGN_OUT_WAIT_MS = 5_000;

let database: Promise<TallyDatabase> | undefined;
let databaseBase: string | undefined;
let connectivity: { key: string; tracker: ConnectivityTracker } | undefined;
let sync: { replication: TallyReplicationState<any, any>; controller: AbortController; timer: ReturnType<typeof setInterval>; runners: { stop(): void; runNow(): Promise<unknown> }[]; unlisten: () => void; refresh: () => void } | undefined;
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = queue.then(operation, operation);
  queue = result;
  return result;
}

// #542 (front desk): a till offers tax exemption only when the store requires a reason; plugin 0.7.0 answered taxExempt without one. connector-vendure already drops taxExempt when a required reason meets order.create below 13.
function withReasonedTaxExempt(capabilities: ServerCapabilities | undefined): ServerCapabilities | undefined {
  if (!capabilities) return capabilities;
  if (capabilities.taxExempt === true && capabilities.taxExemptReason === 'required') return capabilities;
  const { taxExempt: _taxExempt, taxExemptCoupons: _taxExemptCoupons, taxExemptReason: _taxExemptReason, ...rest } = capabilities;
  return rest;
}

export function catalogueConnector(session: Session, searchFields?: SearchFields): TallyConnector {
  if (hasSearchFields(searchFields) && !isValidSearchFields(searchFields)) throw new Error('Invalid search field names');
  const connector = createVendureConnector({
    ...(hasSearchFields(searchFields) && { customFields: { product: [...searchFields.product], variant: [...searchFields.variant] } }),
    barcodeField: session.barcodeField,
    pricesIncludeTax: session.settings.pricesIncludeTax,
    moneyPrecision: sessionMoneyPrecision(session),
    globalTrackInventory: session.stock.trackInventory,
    globalOutOfStockThreshold: session.stock.outOfStockThreshold,
  });
  const original = connector.capabilities;
  if (!original) return connector;
  // This wrapper limits exemption to stores that require the reason.
  // The connector is a plain object of closures (none reads `this`), so a spread keeps every other method as it is.
  return {
    ...connector,
    capabilities: async (context) => withReasonedTaxExempt(await original(context)),
  };
}

export async function startCatalogueSync(session: Session, connector: TallyConnector, searchFields?: SearchFields): Promise<{
  db: TallyDatabase; replication: TallyReplicationState<any, any>; stockLevels: TallyDatabase[typeof STOCK_LEVELS_COLLECTION];
  health: ReturnType<typeof getStorageHealth>;
}> {
  return enqueue(() => startUnqueued(session, connector, searchFields));
}

// Reads that Sync now repeats with the catalogue (the collection images, CHECKLIST 1.5b).
const refreshListeners = new Set<() => void>();
export function onCatalogueRefresh(listener: () => void): () => void {
  refreshListeners.add(listener);
  return () => { refreshListeners.delete(listener); };
}

/** Sync now: re-pulls the catalogue and re-reads stock at once, as on focus or coming online; false while no sync runs. */
export function refreshCatalogue(): boolean {
  if (!sync) return false;
  sync.refresh();
  refreshListeners.forEach(listener => listener());
  return true;
}

async function startUnqueued(session: Session, connector: TallyConnector, searchFields?: SearchFields) {
  await stopUnqueued();
  const { createConnectivityTracker, createTallyDatabase, startReplication, startStockReconcile, startIdReconcile, startFingerprintReconcile, STOCK_LEVELS_COLLECTION, getStorageHealth } = await import('@tallyui/database');
  const name = databaseName({ ...session, searchFields });
  if (database) {
    const db = await database;
    if (db.name !== name) {
      // A changed Product search (1.11) replaces this store's copy; a different store's copy is only closed.
      if (databaseBase === databaseName(session)) {
        await db.remove().catch((error) => console.warn('Failed to remove the previous catalogue database', error));
      } else {
        await db.close().catch(() => {});
      }
      database = undefined;
      databaseBase = undefined;
    }
  }
  database ??= createTallyDatabase({ connector, name, storage: appStorage() });
  databaseBase ??= databaseName(session);
  const current = database;
  const db = await current.catch((error) => {
    if (database === current) {
      database = undefined;
      databaseBase = undefined;
    }
    throw error;
  });
  const controller = new AbortController();
  const context = { ...sessionContext(session), signal: controller.signal };
  const cadence = loadSyncCadence();
  const key = databaseName(session);
  if (connectivity?.key !== key) connectivity = { key, tracker: createConnectivityTracker() };
  setConnectivityTracker(connectivity.tracker);
  const replication = startReplication({
    connectivity: connectivity.tracker,
    collection: db.products,
    adapter: connector.replication!.products!,
    context,
    live: true,
    pullBatchSize: cadence.pullBatchSize,
  });
  const stockLevels = db[STOCK_LEVELS_COLLECTION];
  sync = { replication, controller, runners: [], timer: setInterval(() => replication.reSync(), cadence.checkIntervalMs), unlisten: () => {}, refresh: () => {} };
  const currentSync = sync;
  // RxDB fixes the page size at start; a changed page size applies only at the next start.
  const unlistenCadence = onSyncCadenceChange(next => {
    if (sync !== currentSync) return;
    clearInterval(sync.timer);
    sync.timer = setInterval(() => replication.reSync(), next.checkIntervalMs);
  });
  const stock = startStockReconcile({ collection: stockLevels, adapter: connector.reconcile!.stock!, context });
  sync.runners.push({ stop: stock.stop, runNow: stock.reconcileStock });
  const ids = startIdReconcile({ collection: db.products, adapter: connector.reconcile!.ids!, context, reSync: () => replication.reSync() });
  sync.runners.push({ stop: ids.stop, runNow: ids.reconcileIds });
  const prices = startFingerprintReconcile({ collection: db.products, adapter: connector.reconcile!.prices!, context, reSync: () => replication.reSync(), startDelayMs: PRICE_RECONCILE_START_DELAY_MS });
  sync.runners.push({ stop: prices.stop, runNow: prices.reconcile });
  stock.reconcileStock().catch(error => { if (!controller.signal.aborted) console.warn('Stock reconcile failed:', error); });
  // TallyUI calls for a stock reconcile "on foreground or resume", shortcutting the 5-minute interval.
  const refresh = () => {
    replication.reSync();
    stock.reconcileStock().catch(error => { if (!controller.signal.aborted) console.warn('Stock reconcile failed:', error); });
  };
  sync.refresh = refresh;
  const onVisibilityChange = () => { if (document.visibilityState === 'visible') refresh(); };
  const visibility = typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : undefined;
  const network = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : undefined;
  visibility?.addEventListener('visibilitychange', onVisibilityChange);
  network?.addEventListener('online', refresh);
  sync.unlisten = () => {
    unlistenCadence();
    visibility?.removeEventListener('visibilitychange', onVisibilityChange);
    network?.removeEventListener('online', refresh);
  };
  const health = getStorageHealth(db);
  return { db, replication, stockLevels, health };
}

export async function stopCatalogueSync(): Promise<void> {
  return enqueue(stopUnqueued);
}

async function stopUnqueued(): Promise<void> {
  if (!sync) return;
  const current = sync;
  current.unlisten();
  clearInterval(current.timer);
  current.runners.forEach(({ stop }) => stop());
  current.controller.abort();
  await Promise.allSettled(current.runners.map(({ runNow }) => runNow()));
  await current.replication.cancel();
  if (sync === current) sync = undefined;
}

export async function removeCatalogueDatabase(): Promise<void> {
  return enqueue(removeUnqueued);
}

export async function removeCatalogueDatabaseWithin(ms = SIGN_OUT_WAIT_MS): Promise<'removed' | 'timed_out' | 'failed'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      removeCatalogueDatabase().then(() => 'removed' as const, (error) => {
        console.warn('Failed to remove catalogue database', error);
        return 'failed' as const;
      }),
      new Promise<'timed_out'>((resolve) => { timer = setTimeout(() => resolve('timed_out'), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function removeUnqueued(): Promise<void> {
  await stopUnqueued();
  if (!database) return;
  const current = database;
  database = undefined;
  databaseBase = undefined;
  const db = await current.catch(() => undefined);
  if (db) await db.remove();
}
