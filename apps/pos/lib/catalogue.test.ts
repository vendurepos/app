import type { SyncNotice } from '@tallyui/core';
import { createTallyDatabase, getStorageHealth, startReplication, startStockReconcile, startIdReconcile, startFingerprintReconcile, STOCK_LEVELS_COLLECTION, STOCK_LEVELS_LAST_PASS } from '@tallyui/database';
import { useEffect, useMemo, useState } from 'react';
import type { RxCollection, RxDocument } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Session } from './session';

vi.mock('@tallyui/connector-vendure', async (importActual) => {
  const actual = await importActual<typeof import('@tallyui/connector-vendure')>();
  return { ...actual, createVendureConnector: vi.fn(actual.createVendureConnector) };
});
vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));
vi.mock('./use-app-t', () => ({ useAppT: () => (key: string) => 't:' + key }));
vi.mock('./use-connectivity', () => ({ setConnectivityTracker: vi.fn() }));
vi.mock('react', async (importActual) => ({
  ...await importActual<typeof import('react')>(),
  useEffect: vi.fn(), useMemo: vi.fn((create) => create()), useState: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock('@tallyui/database', async (importActual) => {
  const actual = await importActual<typeof import('@tallyui/database')>();
  return {
    ...actual,
    createTallyDatabase: vi.fn(actual.createTallyDatabase),
    getStorageHealth: vi.fn(actual.getStorageHealth),
    startStockReconcile: vi.fn(() => ({ reconcileStock: vi.fn(async () => ({})), stop: vi.fn() })),
    startIdReconcile: vi.fn(() => ({ reconcileIds: vi.fn(async () => ({})), stop: vi.fn() })),
    startFingerprintReconcile: vi.fn(() => ({ reconcile: vi.fn(async () => ({})), stop: vi.fn() })),
    startReplication: vi.fn(() => ({
      cancel: vi.fn(async () => {}), reSync: vi.fn(),
      active$: new Subject<boolean>(), error$: new Subject<Error>(), received$: new Subject(),
      notice$: new Subject<SyncNotice | undefined>(), resume: vi.fn(async () => {}),
    })),
  };
});

const session: Session = {
  url: 'http://127.0.0.1:1', email: 'cashier@example.com', token: 'test-token',
  settings: { currency: 'GBP', pricesIncludeTax: true, taxRatesPpm: { default: 200000 } },
  stock: { trackInventory: true, outOfStockThreshold: 2 },
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  // A state a test does not queue reads its initial value.
  vi.mocked(useState).mockImplementation((initial?: unknown) => [initial, vi.fn()] as any);
});

// React's semantics for useCatalogue: a setter's value is read on the next render; a memo or effect reruns only when a dependency changes.
// State slots: 0 products, 1 lastSyncedAt, 2 error, 3 stockOverlay, 4 stockOverlayAsOf, 5 generation, 6 redownloading, 7 productsCollection, 8 loadedProducts.
function statefulRender(catalogueHook: (session: Session) => ReturnType<typeof import('./use-catalogue').useCatalogue>) {
  const same = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((dep, i) => Object.is(dep, b[i]));
  const states: unknown[] = [];
  const setters: Mock[] = [];
  const memos: { deps: readonly unknown[]; value: unknown }[] = [];
  let stateSlot = 0;
  let memoSlot = 0;
  vi.mocked(useState).mockImplementation(((initial?: unknown) => {
    const index = stateSlot++;
    if (!setters[index]) {
      states[index] = initial;
      setters[index] = vi.fn((next: unknown) => { states[index] = typeof next === 'function' ? next(states[index]) : next; });
    }
    return [states[index], setters[index]];
  }) as any);
  vi.mocked(useMemo).mockImplementation((create, deps) => {
    const index = memoSlot++;
    if (memos[index] && same(deps!, memos[index].deps)) return memos[index].value;
    memos[index] = { deps: deps!, value: create() };
    return memos[index].value;
  });
  let effectDeps: readonly unknown[] | undefined;
  let cleanup: (() => void) | void = undefined;
  vi.mocked(useEffect).mockImplementation((effect, deps) => {
    if (effectDeps && same(deps!, effectDeps)) return;
    (cleanup as (() => void) | undefined)?.();
    effectDeps = deps;
    cleanup = effect();
  });
  const render = () => { stateSlot = 0; memoSlot = 0; return catalogueHook(session); };
  return { render, states, setters, cleanup: () => (cleanup as (() => void) | undefined)?.() };
}

it('uses distinct database names for different barcode fields', async () => {
  const { databaseName } = await import('./catalogue');
  const barcode = databaseName({ ...session, barcodeField: 'barcode' });
  expect(barcode).not.toBe(databaseName(session));
  expect(barcode).not.toBe(databaseName({ ...session, barcodeField: 'ean_13' }));
});

it('keeps the original database name when no barcode field is set', async () => {
  const { databaseName } = await import('./catalogue');
  let hash = 0x811c9dc5;
  for (const char of 'https://shop.example.com\npos') hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  expect(databaseName({ url: 'https://shop.example.com', channelToken: 'pos' }))
    .toBe(`vendurepos_${(hash >>> 0).toString(16).padStart(8, '0')}`);
});

it('keys the database on non-empty search field selections, not their order', async () => {
  const { databaseName } = await import('./catalogue');
  const { NO_SEARCH_FIELDS } = await import('./search-fields');
  const original = databaseName(session);
  expect(databaseName({ ...session, searchFields: undefined })).toBe(original);
  expect(databaseName({ ...session, searchFields: NO_SEARCH_FIELDS })).toBe(original);
  expect(databaseName({ ...session, searchFields: { product: ['material'], variant: [] } })).not.toBe(original);
  expect(databaseName({ ...session, searchFields: { product: ['material', 'style'], variant: ['size', 'code'] } }))
    .toBe(databaseName({ ...session, searchFields: { product: ['style', 'material'], variant: ['code', 'size'] } }));
});

it('only passes customFields to the connector when fields are configured', async () => {
  const { catalogueConnector } = await import('./catalogue');
  const { createVendureConnector } = await import('@tallyui/connector-vendure');
  const fields = { product: ['material'], variant: ['supplierCode'] };
  catalogueConnector(session);
  expect(vi.mocked(createVendureConnector).mock.calls[0][0]).not.toHaveProperty('customFields');
  catalogueConnector(session, fields);
  expect(createVendureConnector).toHaveBeenLastCalledWith(expect.objectContaining({ customFields: fields }));
});

it('passes the effective session money precision to the connector', async () => {
  const { catalogueConnector } = await import('./catalogue');
  const { createVendureConnector } = await import('@tallyui/connector-vendure');
  catalogueConnector(session);
  expect(createVendureConnector).toHaveBeenLastCalledWith(expect.objectContaining({ moneyPrecision: 2 }));
  catalogueConnector({ ...session, moneyPrecision: 0 });
  expect(createVendureConnector).toHaveBeenLastCalledWith(expect.objectContaining({ moneyPrecision: 0 }));
});

it('rejects invalid field names before constructing a connector', async () => {
  const { catalogueConnector } = await import('./catalogue');
  const { createVendureConnector } = await import('@tallyui/connector-vendure');
  expect(() => catalogueConnector(session, { product: ['__typename'], variant: [] })).toThrow('Invalid search field names');
  expect(createVendureConnector).not.toHaveBeenCalled();
});

afterEach(async () => {
  const { removeCatalogueDatabase } = await import('./catalogue');
  await removeCatalogueDatabase();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('catalogue sync lifecycle', () => {
  afterEach(() => vi.useRealTimers());

  it('passes the same connectivity tracker on restart and a fresh one for a different store', async () => {
    const { catalogueConnector, startCatalogueSync } = await import('./catalogue');
    const { setConnectivityTracker } = await import('./use-connectivity');
    const other = { ...session, url: 'http://127.0.0.1:2' };
    await startCatalogueSync(session, catalogueConnector(session));
    await startCatalogueSync(session, catalogueConnector(session));
    await startCatalogueSync(other, catalogueConnector(other));
    const [first, restarted, changed] = vi.mocked(startReplication).mock.calls.map(([options]) => options.connectivity);
    expect(first).toBeDefined();
    expect(restarted).toBe(first);
    expect(changed).toBeDefined();
    expect(changed).not.toBe(first);
    const calls = vi.mocked(setConnectivityTracker).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls[0][0]).toBe(first);
    expect(calls[1][0]).toBe(restarted);
    expect(calls[2][0]).toBe(changed);
  });

  it('with no stored cadence, starts the replication with no page size and re-pulls every 60 s', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { catalogueConnector, startCatalogueSync } = await import('./catalogue');
    const { replication } = await startCatalogueSync(session, catalogueConnector(session));
    expect(vi.mocked(startReplication).mock.calls[0][0].pullBatchSize).toBeUndefined();
    const calls = vi.mocked(replication.reSync).mock.calls.length;
    vi.advanceTimersByTime(59_999);
    expect(replication.reSync).toHaveBeenCalledTimes(calls);
    vi.advanceTimersByTime(1);
    expect(replication.reSync).toHaveBeenCalledTimes(calls + 1);
  });

  it('follows a stored Eco cadence: page size 25, a re-pull every 5 minutes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { catalogueConnector, startCatalogueSync } = await import('./catalogue');
    const { saveSyncCadence } = await import('./sync-cadence');
    const { defaultStore } = await import('./session');
    saveSyncCadence(defaultStore(), 'eco');
    const { replication } = await startCatalogueSync(session, catalogueConnector(session));
    expect(vi.mocked(startReplication).mock.calls[0][0].pullBatchSize).toBe(25);
    const calls = vi.mocked(replication.reSync).mock.calls.length;
    vi.advanceTimersByTime(60_000);
    expect(replication.reSync).toHaveBeenCalledTimes(calls);
    vi.advanceTimersByTime(240_000);
    expect(replication.reSync).toHaveBeenCalledTimes(calls + 1);
  });

  it('re-arms the timer when the cadence changes, and not after the sync stops', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const cadence = await import('./sync-cadence');
    const subscribe = cadence.onSyncCadenceChange;
    const unlisten = vi.fn();
    vi.spyOn(cadence, 'onSyncCadenceChange').mockImplementation(listener => {
      const unsubscribe = subscribe(listener);
      return () => { unlisten(); unsubscribe(); };
    });
    const { defaultStore } = await import('./session');
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync } = await import('./catalogue');
    const { replication } = await startCatalogueSync(session, catalogueConnector(session));
    const calls = vi.mocked(replication.reSync).mock.calls.length;
    cadence.saveSyncCadence(defaultStore(), 'realtime');
    vi.advanceTimersByTime(10_000);
    expect(replication.reSync).toHaveBeenCalledTimes(calls + 1);
    await stopCatalogueSync();
    expect(unlisten).toHaveBeenCalledTimes(1);
    cadence.saveSyncCadence(defaultStore(), 'eco');
    vi.advanceTimersByTime(600_000);
    expect(replication.reSync).toHaveBeenCalledTimes(calls + 1);
  });

  it('starts without listeners where window has no addEventListener (React Native)', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', undefined);
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync } = await import('./catalogue');
    await expect(startCatalogueSync(session, catalogueConnector(session))).resolves.toHaveProperty('db');
    const stock = vi.mocked(startStockReconcile).mock.results[0].value;
    expect(stock.reconcileStock).toHaveBeenCalledTimes(1);
    await expect(stopCatalogueSync()).resolves.toBeUndefined();
  });

  it('re-reads stock and re-pulls when the till comes back to the foreground, not when it is hidden', async () => {
    const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', new EventTarget());
    const { catalogueConnector, startCatalogueSync } = await import('./catalogue');
    const { replication } = await startCatalogueSync(session, catalogueConnector(session));
    const stock = vi.mocked(startStockReconcile).mock.results[0].value;
    vi.mocked(stock.reconcileStock).mockClear();
    vi.mocked(replication.reSync).mockClear();
    document.visibilityState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(stock.reconcileStock).not.toHaveBeenCalled();
    expect(replication.reSync).not.toHaveBeenCalled();
    document.visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(stock.reconcileStock).toHaveBeenCalledTimes(1);
    expect(replication.reSync).toHaveBeenCalledTimes(1);
  });

  it('re-reads stock and re-pulls when the browser comes back online', async () => {
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    const window = new EventTarget();
    vi.stubGlobal('window', window);
    const { catalogueConnector, startCatalogueSync } = await import('./catalogue');
    const { replication } = await startCatalogueSync(session, catalogueConnector(session));
    const stock = vi.mocked(startStockReconcile).mock.results[0].value;
    vi.mocked(stock.reconcileStock).mockClear();
    vi.mocked(replication.reSync).mockClear();
    window.dispatchEvent(new Event('online'));
    expect(stock.reconcileStock).toHaveBeenCalledTimes(1);
    expect(replication.reSync).toHaveBeenCalledTimes(1);
  });

  it('Sync now re-pulls and re-reads stock while a sync runs, and does nothing once it stops', async () => {
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync, refreshCatalogue } = await import('./catalogue');
    const { replication } = await startCatalogueSync(session, catalogueConnector(session));
    const stock = vi.mocked(startStockReconcile).mock.results[0].value;
    vi.mocked(stock.reconcileStock).mockClear();
    vi.mocked(replication.reSync).mockClear();
    expect(refreshCatalogue()).toBe(true);
    expect(replication.reSync).toHaveBeenCalledTimes(1);
    expect(stock.reconcileStock).toHaveBeenCalledTimes(1);
    await stopCatalogueSync();
    vi.mocked(stock.reconcileStock).mockClear();
    vi.mocked(replication.reSync).mockClear();
    expect(refreshCatalogue()).toBe(false);
    expect(replication.reSync).not.toHaveBeenCalled();
    expect(stock.reconcileStock).not.toHaveBeenCalled();
  });

  it('stops listening when the sync stops or restarts', async () => {
    const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const window = new EventTarget();
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync } = await import('./catalogue');
    const connector = catalogueConnector(session);
    const first = await startCatalogueSync(session, connector);
    const firstStock = vi.mocked(startStockReconcile).mock.results[0].value;
    await stopCatalogueSync();
    vi.mocked(firstStock.reconcileStock).mockClear();
    vi.mocked(first.replication.reSync).mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    expect(firstStock.reconcileStock).not.toHaveBeenCalled();
    expect(first.replication.reSync).not.toHaveBeenCalled();
    const second = await startCatalogueSync(session, connector);
    const secondStock = vi.mocked(startStockReconcile).mock.results[1].value;
    vi.mocked(secondStock.reconcileStock).mockClear();
    vi.mocked(second.replication.reSync).mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(secondStock.reconcileStock).toHaveBeenCalledTimes(1);
    expect(second.replication.reSync).toHaveBeenCalledTimes(1);
    expect(firstStock.reconcileStock).not.toHaveBeenCalled();
    expect(first.replication.reSync).not.toHaveBeenCalled();
  });

  it('starts each reconcile runner with the replication context and runs stock immediately', async () => {
    const { catalogueConnector, startCatalogueSync } = await import('./catalogue');
    const connector = catalogueConnector(session);
    const { db, replication, stockLevels } = await startCatalogueSync(session, connector);
    const { context } = vi.mocked(startReplication).mock.calls[0][0];
    expect(context.signal).toBeInstanceOf(AbortSignal);
    expect(stockLevels).toBe(db[STOCK_LEVELS_COLLECTION]);
    for (const [start, collection, adapter] of [
      [startStockReconcile, stockLevels, connector.reconcile!.stock!],
      [startIdReconcile, db.products, connector.reconcile!.ids!],
      [startFingerprintReconcile, db.products, connector.reconcile!.prices!],
    ] as const) {
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith({
        collection, adapter, context,
        ...(start === startStockReconcile ? {} : { reSync: expect.any(Function) }),
        ...(start === startFingerprintReconcile ? { startDelayMs: 60_000 } : {}),
      });
      expect(vi.mocked(start).mock.calls[0][0].context.signal).toBe(context.signal);
    }
    expect(vi.mocked(startStockReconcile).mock.results[0].value.reconcileStock).toHaveBeenCalledTimes(1);
    vi.mocked(startIdReconcile).mock.calls[0][0].reSync();
    vi.mocked(startFingerprintReconcile).mock.calls[0][0].reSync();
    expect(replication.reSync).toHaveBeenCalledTimes(2);
  });

  it('names each store and channel deterministically with a valid RxDB name', async () => {
    const { databaseName } = await import('./catalogue');
    const name = databaseName(session);
    expect(databaseName({ ...session })).toBe(name);
    expect(name).toMatch(/^vendurepos_[0-9a-f]{8}$/);
    expect(name).toMatch(/^[a-z][a-z0-9_$-]*$/);
    expect(databaseName({ ...session, url: 'https://another-store.example' })).not.toBe(name);
    expect(databaseName({ ...session, channelToken: 'another-channel' })).not.toBe(name);
  });

  it('closes the previous store database and opens a different name', async () => {
    const { catalogueConnector, databaseName, startCatalogueSync } = await import('./catalogue');
    const first = await startCatalogueSync(session, catalogueConnector(session));
    const close = vi.spyOn(first.db, 'close');
    const other = { ...session, url: 'https://another-store.example' };
    const second = await startCatalogueSync(other, catalogueConnector(other));
    expect(createTallyDatabase).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createTallyDatabase).mock.calls.map(([options]) => options.name))
      .toEqual([databaseName(session), databaseName(other)]);
    expect(first.db.name).not.toBe(second.db.name);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("removes this store's previous database when only the search fields change", async () => {
    const { catalogueConnector, databaseName, startCatalogueSync } = await import('./catalogue');
    const first = await startCatalogueSync(session, catalogueConnector(session));
    const remove = vi.spyOn(first.db, 'remove');
    const fields = { product: ['material'], variant: [] };
    const second = await startCatalogueSync(session, catalogueConnector(session, fields), fields);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(second.db.name).toBe(databaseName({ ...session, searchFields: fields }));
  });

  it.each([0, 1, 2])('awaits runner %i after stopping before cancelling replication', async (pendingRunner) => {
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync } = await import('./catalogue');
    const { replication } = await startCatalogueSync(session, catalogueConnector(session));
    const signal = vi.mocked(startReplication).mock.calls[0][0].context.signal;
    expect(signal?.aborted).toBe(false);
    const stops = [startStockReconcile, startIdReconcile, startFingerprintReconcile]
      .map((start) => vi.mocked(start).mock.results[0].value.stop);
    stops.forEach((stop) => vi.mocked(stop).mockImplementation(() => {
      expect(signal?.aborted).toBe(false);
    }));
    const runs = [
      vi.mocked(startStockReconcile).mock.results[0].value.reconcileStock,
      vi.mocked(startIdReconcile).mock.results[0].value.reconcileIds,
      vi.mocked(startFingerprintReconcile).mock.results[0].value.reconcile,
    ];
    let finish!: () => void;
    const pass = new Promise<void>((resolve) => { finish = resolve; });
    runs.forEach((run, index) => vi.mocked(run).mockClear().mockImplementationOnce(() => {
      stops.forEach((stop) => expect(stop).toHaveBeenCalledTimes(1));
      expect(signal?.aborted).toBe(true);
      return index === pendingRunner ? pass : Promise.reject(new Error('Stopped'));
    }));
    vi.mocked(replication.cancel).mockImplementationOnce(async () => {
      expect(signal?.aborted).toBe(true);
      stops.forEach((stop) => expect(stop).toHaveBeenCalledTimes(1));
    });
    let stopped = false;
    const stopping = stopCatalogueSync().then(() => { stopped = true; });
    await vi.waitFor(() => runs.forEach((run) => expect(run).toHaveBeenCalledTimes(1)));
    expect(stopped).toBe(false);
    expect(replication.cancel).not.toHaveBeenCalled();
    finish();
    await stopping;
    expect(signal?.aborted).toBe(true);
    expect(replication.cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels a replication when stop is called before start resolves', async () => {
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync } = await import('./catalogue');
    const a = startCatalogueSync(session, catalogueConnector(session));
    const b = stopCatalogueSync();
    const [{ replication }] = await Promise.all([a, b]);
    expect(replication.cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels the first replication when two starts overlap', async () => {
    const { catalogueConnector, startCatalogueSync } = await import('./catalogue');
    const connector = catalogueConnector(session);
    const a = startCatalogueSync(session, connector);
    const b = startCatalogueSync(session, connector);
    const [first, second] = await Promise.all([a, b]);
    expect(startReplication).toHaveBeenCalledTimes(2);
    expect(first.replication.cancel).toHaveBeenCalledTimes(1);
    expect(second.replication.cancel).not.toHaveBeenCalled();
    for (const start of [startStockReconcile, startIdReconcile, startFingerprintReconcile]) {
      expect(start).toHaveBeenCalledTimes(2);
      const [previous, current] = vi.mocked(start).mock.results.map((result) => result.value);
      expect(previous.stop).toHaveBeenCalledTimes(1);
      expect(vi.mocked(previous.stop).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(first.replication.cancel).mock.invocationCallOrder[0]);
      expect(current.stop).not.toHaveBeenCalled();
    }
  });

  it('cancels and removes the database so a later start creates it again', async () => {
    const { catalogueConnector, startCatalogueSync, removeCatalogueDatabase } = await import('./catalogue');
    const connector = catalogueConnector(session);
    const first = await startCatalogueSync(session, connector);
    await removeCatalogueDatabase();
    expect(first.replication.cancel).toHaveBeenCalledTimes(1);
    const second = await startCatalogueSync(session, connector);
    expect(createTallyDatabase).toHaveBeenCalledTimes(2);
    expect(second.db).not.toBe(first.db);
  });

  it('allows removal and a fresh start after opening the database rejects', async () => {
    const { catalogueConnector, startCatalogueSync, removeCatalogueDatabase } = await import('./catalogue');
    const connector = catalogueConnector(session);
    const error = new Error('Database failed to open');
    vi.mocked(createTallyDatabase).mockRejectedValueOnce(error);
    await expect(startCatalogueSync(session, connector)).rejects.toBe(error);
    expect(createTallyDatabase).toHaveBeenCalledTimes(1);
    await expect(removeCatalogueDatabase()).resolves.toBeUndefined();
    await expect(startCatalogueSync(session, connector)).resolves.toHaveProperty('db');
    expect(createTallyDatabase).toHaveBeenCalledTimes(2);
  });

  it('lets a following stop resolve after a start rejects', async () => {
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync } = await import('./catalogue');
    const error = new Error('Replication failed');
    vi.mocked(startReplication).mockImplementationOnce(() => { throw error; });
    const a = startCatalogueSync(session, catalogueConnector(session));
    const b = stopCatalogueSync();
    await Promise.all([
      expect(a).rejects.toBe(error),
      expect(b).resolves.toBeUndefined(),
    ]);
  });

  it.each([startStockReconcile, startIdReconcile, startFingerprintReconcile])('cancels replication when %s throws at start', async (start) => {
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync } = await import('./catalogue');
    const error = new Error('Runner failed to start');
    vi.mocked(start).mockImplementationOnce(() => { throw error; });
    await expect(startCatalogueSync(session, catalogueConnector(session))).rejects.toBe(error);
    await stopCatalogueSync();
    const replication = vi.mocked(startReplication).mock.results[0].value;
    expect(replication.cancel).toHaveBeenCalledTimes(1);
    for (const runner of [startStockReconcile, startIdReconcile, startFingerprintReconcile]) {
      const result = vi.mocked(runner).mock.results[0];
      if (result?.type === 'return') expect(result.value.stop).toHaveBeenCalledTimes(1);
    }
  });

  it('does not warn when the initial stock pass rejects after a stop', async () => {
    const { catalogueConnector, startCatalogueSync, stopCatalogueSync } = await import('./catalogue');
    let rejectPass!: (error: Error) => void;
    const reconcileStock = vi.fn<ReturnType<typeof startStockReconcile>['reconcileStock']>()
      .mockRejectedValue(new Error('Stopped'))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectPass = reject; }));
    vi.mocked(startStockReconcile).mockReturnValueOnce({
      reconcileStock, refreshStock: vi.fn(), stop: vi.fn(() => rejectPass(new Error('Aborted'))), state$: new Subject(),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startCatalogueSync(session, catalogueConnector(session));
    await stopCatalogueSync();
    expect(warn).not.toHaveBeenCalled();
  });

  it('times out a removal that never settles', async () => {
    const { catalogueConnector, startCatalogueSync, removeCatalogueDatabaseWithin } = await import('./catalogue');
    const { db } = await startCatalogueSync(session, catalogueConnector(session));
    const remove = vi.spyOn(db, 'remove').mockImplementationOnce(() => new Promise(() => {}));
    await expect(removeCatalogueDatabaseWithin(50)).resolves.toBe('timed_out');
    expect(remove).toHaveBeenCalledTimes(1);
    remove.mockRestore();
    await db.remove();
    // The intentionally hung removal owns the old queue; discard it for cleanup.
    vi.resetModules();
  });

  it('reports removal failures without rejecting', async () => {
    const { catalogueConnector, startCatalogueSync, removeCatalogueDatabaseWithin } = await import('./catalogue');
    const { db } = await startCatalogueSync(session, catalogueConnector(session));
    const error = new Error('Removal failed');
    vi.spyOn(db, 'remove').mockRejectedValueOnce(error);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(removeCatalogueDatabaseWithin()).resolves.toBe('failed');
    expect(warn).toHaveBeenCalledWith('Failed to remove catalogue database', error);
    await db.remove();
  });

  it('reports successful removal', async () => {
    const { catalogueConnector, startCatalogueSync, removeCatalogueDatabaseWithin } = await import('./catalogue');
    await startCatalogueSync(session, catalogueConnector(session));
    await expect(removeCatalogueDatabaseWithin()).resolves.toBe('removed');
  });

  it('clears a pull error on receipt and keeps a dead storage error over later sync events', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    const setError = vi.fn();
    vi.mocked(useMemo).mockImplementation((create) => create());
    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()])
      .mockReturnValueOnce([null, vi.fn()]).mockReturnValueOnce([null, setError])
      .mockReturnValueOnce([undefined, vi.fn()]).mockReturnValueOnce([undefined, vi.fn()]);
    let cleanup: (() => void) | void = undefined;
    vi.mocked(useEffect).mockImplementationOnce((effect) => { cleanup = effect(); });
    const health = new Subject<{ status: 'ok' | 'stalled' | 'dead'; stalledWrites: number }>();
    vi.mocked(getStorageHealth).mockReturnValueOnce(health);
    catalogueHook(session);
    // Joining the lifecycle queue waits for the hook's start and subscriptions.
    await stopCatalogueSync();
    const replication = vi.mocked(startReplication).mock.results[0].value;
    replication.active$.next(true);
    replication.error$.next(new Error('Pull failed'));
    expect(setError).toHaveBeenLastCalledWith({ text: 'Pull failed', refusal: null });
    replication.active$.next(false);
    replication.active$.next(true);
    replication.received$.next({});
    expect(setError).toHaveBeenLastCalledWith(null);
    health.next({ status: 'dead', stalledWrites: 0 });
    replication.error$.next(new Error('Later pull failed'));
    replication.received$.next({});
    replication.active$.next(false);
    expect(setError).toHaveBeenLastCalledWith({ code: 'storage_stopped', refusal: null });
    (cleanup as (() => void) | undefined)?.();
  });

  it('shows a session the store refused from notice$ and keeps it over later sync events', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    const setLastSyncedAt = vi.fn();
    const setError = vi.fn();
    vi.mocked(useMemo).mockImplementation((create) => create());
    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()])
      .mockReturnValueOnce([null, setLastSyncedAt]).mockReturnValueOnce([null, setError])
      .mockReturnValueOnce([undefined, vi.fn()]).mockReturnValueOnce([undefined, vi.fn()]);
    let cleanup: (() => void) | void = undefined;
    vi.mocked(useEffect).mockImplementationOnce((effect) => { cleanup = effect(); });
    catalogueHook(session);
    await stopCatalogueSync();
    const replication = vi.mocked(startReplication).mock.results[0].value;
    // TallyUI 3.0 (#261): a refused session emits a till notice and ends the run with an empty page, never error$.
    const notice: SyncNotice = { code: 'unauthorized', since: Date.now(), fixedBy: 'till' };
    replication.active$.next(true);
    replication.notice$.next(notice);
    replication.active$.next(false);
    expect(setError).toHaveBeenLastCalledWith({ code: 'session_ended', refusal: 'session_ended' });
    // A later reSync run returns the paused empty page: the catalogue must not report itself synced.
    replication.active$.next(true);
    replication.received$.next({});
    replication.error$.next(new Error('Later pull failed'));
    replication.active$.next(false);
    expect(setError).toHaveBeenLastCalledWith({ code: 'session_ended', refusal: 'session_ended' });
    expect(setLastSyncedAt).not.toHaveBeenCalled();
    (cleanup as (() => void) | undefined)?.();
  });

  it('asks a forbidden account to sign in again with the sign-in words, never the session-ended ones, until the store answers again', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    const setLastSyncedAt = vi.fn();
    const setError = vi.fn();
    vi.mocked(useMemo).mockImplementation((create) => create());
    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()])
      .mockReturnValueOnce([null, setLastSyncedAt]).mockReturnValueOnce([null, setError])
      .mockReturnValueOnce([undefined, vi.fn()]).mockReturnValueOnce([undefined, vi.fn()]);
    let cleanup: (() => void) | void = undefined;
    vi.mocked(useEffect).mockImplementationOnce((effect) => { cleanup = effect(); });
    catalogueHook(session);
    await stopCatalogueSync();
    const replication = vi.mocked(startReplication).mock.results[0].value;
    // TallyUI #342: the pull rethrows a 403 on the store's schedule; the app asks to sign in again (ADR 0023).
    replication.active$.next(true);
    replication.notice$.next({ code: 'forbidden', since: Date.now(), fixedBy: 'store' } satisfies SyncNotice);
    replication.error$.next(new Error('Vendure API error: 403'));
    replication.active$.next(false);
    expect(setError).toHaveBeenLastCalledWith({ code: 'access_refused', refusal: 'access_refused' });
    expect(setError).not.toHaveBeenCalledWith(expect.objectContaining({ refusal: 'session_ended' }));
    expect(setLastSyncedAt).not.toHaveBeenCalled();
    // The store lets the account in again: the next pull clears the notice and the catalogue is synced.
    replication.active$.next(true);
    replication.notice$.next(undefined);
    replication.received$.next({});
    replication.active$.next(false);
    expect(setError).toHaveBeenLastCalledWith(null);
    expect(setLastSyncedAt).toHaveBeenCalledTimes(1);
    (cleanup as (() => void) | undefined)?.();
  });

  it('builds a new connector, and so new reconcile feeds, when the session moves to another store', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    // React's semantics: a memo or effect runs again only when one of its dependencies changes.
    const same = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((dep, i) => Object.is(dep, b[i]));
    const memos: { deps: readonly unknown[]; value: unknown }[] = [];
    let slot = 0;
    vi.mocked(useMemo).mockImplementation((create, deps) => {
      const index = slot++;
      if (memos[index] && same(deps!, memos[index].deps)) return memos[index].value;
      memos[index] = { deps: deps!, value: create() };
      return memos[index].value;
    });
    vi.mocked(useState).mockImplementation((initial?: unknown) => [initial, vi.fn()] as any);
    let effectDeps: readonly unknown[] | undefined;
    let cleanup: (() => void) | void = undefined;
    vi.mocked(useEffect).mockImplementation((effect, deps) => {
      if (effectDeps && same(deps!, effectDeps)) return;
      (cleanup as (() => void) | undefined)?.();
      effectDeps = deps;
      cleanup = effect();
    });
    const render = (current: Session) => { slot = 0; return catalogueHook(current); };
    const first = render(session);
    expect(render(session).connector).toBe(first.connector);
    const other: Session = { ...session, url: 'https://another-store.example', token: 'other-token' };
    const second = render(other);
    await stopCatalogueSync();
    expect(second.connector).not.toBe(first.connector);
    // The connector's reconcile feed (TallyUI #307) is reached through the id and price enqueues and the product pull.
    // reconcile.stock is a stateless module constant in connector-vendure, shared by design.
    for (const feed of ['ids', 'prices'] as const) {
      expect(second.connector.reconcile![feed]!.enqueue).not.toBe(first.connector.reconcile![feed]!.enqueue);
    }
    expect(second.connector.replication!.products).not.toBe(first.connector.replication!.products);
    for (const start of [startReplication, startIdReconcile, startFingerprintReconcile]) {
      const [a, b] = vi.mocked(start).mock.calls.map(([options]) => options.adapter);
      expect(b).toBeDefined();
      expect(b).not.toBe(a);
    }
    (cleanup as (() => void) | undefined)?.();
  });

  it('returns reconciled stock for the chooser without mutating raw products', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const raw = { id: 'product-1', variants: [{ id: 'variant-1', stockOnHand: 3 }] };
    const overlay = new Map([['variant-1', [{ stockLocationId: '1', stockOnHand: 9, stockAllocated: 0 }]]]);
    vi.mocked(useMemo).mockImplementation((create) => create());
    vi.mocked(useState).mockReturnValueOnce([[raw], vi.fn()])
      .mockReturnValueOnce([null, vi.fn()]).mockReturnValueOnce([null, vi.fn()])
      .mockReturnValueOnce([overlay, vi.fn()]).mockReturnValueOnce([undefined, vi.fn()]);
    const { products, connector, stockOverlay } = catalogueHook(session);
    expect(connector.traits.product.getVariants!(products[0])[0].stock?.quantity).toBe(7);
    expect(connector.traits.product.getVariants!(raw)[0].stock?.quantity).toBe(1);
    expect(products[0]).not.toBe(raw);
    expect(raw).toEqual({ id: 'product-1', variants: [{ id: 'variant-1', stockOnHand: 3 }] });
    expect(stockOverlay).toBe(overlay);
  });

  it('words the shown notice at render and keeps its refusal kind', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const overlay = new Map();
    vi.mocked(useMemo).mockImplementation((create) => create());
    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()])
      .mockReturnValueOnce([null, vi.fn()]).mockReturnValueOnce([{ code: 'access_refused', refusal: 'access_refused' }, vi.fn()])
      .mockReturnValueOnce([overlay, vi.fn()]).mockReturnValueOnce([undefined, vi.fn()]);
    const refused = catalogueHook(session);
    expect(refused.error).toBe('t:vendurepos.sign_in_error.access_refused');
    expect(refused.refusal).toBe('access_refused');

    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()])
      .mockReturnValueOnce([null, vi.fn()]).mockReturnValueOnce([{ text: 'Pull failed', refusal: null }, vi.fn()])
      .mockReturnValueOnce([overlay, vi.fn()]).mockReturnValueOnce([undefined, vi.fn()]);
    const failed = catalogueHook(session);
    expect(failed.error).toBe('Pull failed');
    expect(failed.refusal).toBeNull();

    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()])
      .mockReturnValueOnce([null, vi.fn()]).mockReturnValueOnce([null, vi.fn()])
      .mockReturnValueOnce([overlay, vi.fn()]).mockReturnValueOnce([undefined, vi.fn()]);
    const clear = catalogueHook(session);
    expect(clear.error).toBeNull();
    expect(clear.refusal).toBeNull();
  });

  it('reads the catalogue snapshot only after the running sync has synced, and not again until a restarted sync has (search fields)', async () => {
    const { useCatalogue } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    const { saveSearchFields, NO_SEARCH_FIELDS } = await import('./search-fields');
    const hook = statefulRender(useCatalogue);
    expect(hook.render().loadedProducts).toBeNull();
    await stopCatalogueSync();
    const first = vi.mocked(startReplication).mock.results[0].value;
    first.active$.next(true);
    first.received$.next({});
    first.active$.next(false);
    let result = hook.render();
    await vi.waitFor(() => expect(hook.render().loadedProducts).not.toBeNull());
    expect(result.lastSyncedAt).not.toBeNull();

    saveSearchFields(session, { product: ['material'], variant: [] });
    hook.render();
    await stopCatalogueSync();
    result = hook.render();
    expect(result.loadedProducts).toBeNull();
    expect(result.lastSyncedAt).not.toBeNull();
    const restarted = vi.mocked(startReplication).mock.results[1].value;
    restarted.active$.next(true);
    restarted.received$.next({});
    restarted.active$.next(false);
    await vi.waitFor(() => expect(hook.render().loadedProducts).not.toBeNull());
    const removal = hook.render().redownload();
    await removal;
    expect(hook.states[8]).toBeNull();
    hook.render();
    await stopCatalogueSync();
    hook.cleanup();
    saveSearchFields(session, NO_SEARCH_FIELDS);
  });

  it('keeps the snapshot null until the awaited catalogue read resolves', async () => {
    const { useCatalogue } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    const hook = statefulRender(useCatalogue);
    hook.render();
    await stopCatalogueSync();
    const collection = hook.states[7] as RxCollection;
    await collection.insert({ id: 'p-1', slug: 'p-1', variants: [], updatedAt: new Date().toISOString() });
    const deferred = Promise.withResolvers<RxDocument[]>();
    const find = vi.spyOn(collection, 'find').mockReturnValueOnce({ exec: () => deferred.promise } as ReturnType<typeof collection.find>);
    const replication = vi.mocked(startReplication).mock.results[0].value;
    replication.active$.next(true);
    replication.received$.next({});
    replication.active$.next(false);
    expect(find).toHaveBeenCalledTimes(1);
    expect(hook.render().loadedProducts).toBeNull();
    deferred.resolve(await collection.find().exec());
    await vi.waitFor(() => expect(hook.render().loadedProducts?.map(product => product.id)).toEqual(['p-1']));
    find.mockRestore();
    hook.cleanup();
  });

  it('drops a catalogue read that resolves after a newer one', async () => {
    const { useCatalogue } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    const hook = statefulRender(useCatalogue);
    hook.render();
    await stopCatalogueSync();
    const collection = hook.states[7] as RxCollection;
    await collection.insert({ id: 'p-1', slug: 'p-1', variants: [], updatedAt: new Date().toISOString() });
    const older = Promise.withResolvers<RxDocument[]>();
    const newer = Promise.withResolvers<RxDocument[]>();
    const find = vi.spyOn(collection, 'find')
      .mockReturnValueOnce({ exec: () => older.promise } as ReturnType<typeof collection.find>)
      .mockReturnValueOnce({ exec: () => newer.promise } as ReturnType<typeof collection.find>);
    const replication = vi.mocked(startReplication).mock.results[0].value;
    for (let run = 0; run < 2; run++) {
      replication.active$.next(true);
      replication.received$.next({});
      replication.active$.next(false);
    }
    expect(find).toHaveBeenCalledTimes(2);
    newer.resolve(await collection.find().exec());
    await vi.waitFor(() => expect(hook.render().loadedProducts).toHaveLength(1));
    older.resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(hook.render().loadedProducts?.map(product => product.id)).toEqual(['p-1']);
    find.mockRestore();
    hook.cleanup();
  });

  it('Clear & re-download removes the catalogue database, empties the products and starts a fresh sync', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const { databaseName, stopCatalogueSync } = await import('./catalogue');
    const hook = statefulRender(catalogueHook);
    let result = hook.render();
    // Joining the lifecycle queue waits for the hook's start and subscriptions.
    await stopCatalogueSync();
    const [setProducts, setLastSyncedAt, , , , , setRedownloading] = hook.setters;
    const firstDb = await vi.mocked(createTallyDatabase).mock.results[0].value;
    const remove = vi.spyOn(firstDb, 'remove');
    await vi.waitFor(() => expect(setProducts).toHaveBeenCalled());
    setProducts.mockClear();
    const removal = result.redownload();
    expect(setRedownloading).toHaveBeenLastCalledWith(true);
    await expect(removal).resolves.toBe('removed');
    // (a) the first database was removed, after redownloading was set (d).
    expect(remove).toHaveBeenCalledTimes(1);
    expect(setRedownloading.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]);
    // (b) the products and the last sync are emptied.
    expect(setProducts).toHaveBeenCalledWith([]);
    expect(setLastSyncedAt).toHaveBeenLastCalledWith(null);
    // (c) the generation was bumped, so the effect reruns and a fresh database is created under the same name.
    expect(hook.states[5]).toBe(1);
    result = hook.render();
    expect(result.redownloading).toBe(true);
    await stopCatalogueSync();
    expect(createTallyDatabase).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createTallyDatabase).mock.calls[1][0].name).toBe(databaseName(session));
    // (d) the restarted sync's first synced event ends the re-download.
    const replication = vi.mocked(startReplication).mock.results[1].value;
    replication.active$.next(true);
    replication.received$.next({});
    replication.active$.next(false);
    expect(setRedownloading).toHaveBeenLastCalledWith(false);
    expect(hook.render().redownloading).toBe(false);
    hook.cleanup();
  });

  it('Clear & re-download pressed again while one runs does not remove twice', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    const hook = statefulRender(catalogueHook);
    const first = hook.render().redownload();
    await expect(hook.render().redownload()).resolves.toBe('removed');
    await expect(first).resolves.toBe('removed');
    expect(hook.setters[6]).toHaveBeenCalledTimes(1);
    expect(hook.states[5]).toBe(1);
    await stopCatalogueSync();
    hook.cleanup();
  });

  it('subscribes to reconciled stock and its last successful pass until cleanup', async () => {
    const { useCatalogue: catalogueHook } = await import('./use-catalogue');
    const { stopCatalogueSync } = await import('./catalogue');
    const setOverlay = vi.fn();
    const setAsOf = vi.fn();
    vi.mocked(useMemo).mockImplementation((create) => create());
    vi.mocked(useState).mockReturnValueOnce([[], vi.fn()])
      .mockReturnValueOnce([null, vi.fn()]).mockReturnValueOnce([null, vi.fn()])
      .mockReturnValueOnce([undefined, setOverlay]).mockReturnValueOnce([undefined, setAsOf]);
    let cleanup: (() => void) | void = undefined;
    vi.mocked(useEffect).mockImplementationOnce((effect) => { cleanup = effect(); });
    catalogueHook(session);
    await stopCatalogueSync();
    const stockLevels = vi.mocked(startStockReconcile).mock.lastCall![0].collection;
    await vi.waitFor(() => expect(setOverlay).toHaveBeenLastCalledWith(new Map()));
    const completedAt = '2026-09-29T12:00:00.000Z';
    await stockLevels.insert({ id: 'variant-1', value: { stockOnHand: 7 }, updatedAt: completedAt });
    await stockLevels.upsertLocal(STOCK_LEVELS_LAST_PASS, { completedAt });
    await vi.waitFor(() => {
      expect(setOverlay).toHaveBeenLastCalledWith(new Map([['variant-1', { stockOnHand: 7 }]]));
      expect(setAsOf).toHaveBeenLastCalledWith(completedAt);
    });
    (cleanup as (() => void) | undefined)?.();
    setOverlay.mockClear();
    setAsOf.mockClear();
    const liveRows = vi.fn();
    const liveAsOf = vi.fn();
    const rowsSubscription = stockLevels.find().$.subscribe(liveRows);
    const asOfSubscription = stockLevels.getLocal$(STOCK_LEVELS_LAST_PASS).subscribe(liveAsOf);
    await stockLevels.upsert({ id: 'variant-1', value: { stockOnHand: 3 }, updatedAt: completedAt });
    await stockLevels.upsertLocal(STOCK_LEVELS_LAST_PASS, { completedAt: '2026-09-29T12:05:00.000Z' });
    await vi.waitFor(() => {
      expect(liveRows.mock.lastCall?.[0][0].toJSON().value).toEqual({ stockOnHand: 3 });
      expect(liveAsOf.mock.lastCall?.[0].get('completedAt')).toBe('2026-09-29T12:05:00.000Z');
    });
    expect(setOverlay).not.toHaveBeenCalled();
    expect(setAsOf).not.toHaveBeenCalled();
    rowsSubscription.unsubscribe();
    asOfSubscription.unsubscribe();
  });
});
