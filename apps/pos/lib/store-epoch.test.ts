import type { VendureOrder } from '@tallyui/connector-vendure';
import { createTallyDatabase } from '@tallyui/database';
import { createOrderBuilder, finalizeOrder, openSession, reconcileRegisterCommands, type PosRefund } from '@tallyui/pos';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appStorage } from './app-storage';
import { CARD_READER_KEY } from './card-readers';
import { catalogueConnector, databaseName } from './catalogue';
import { displayStoreId } from './customer-display';
import { DEFAULT_CUSTOMER_KEY } from './default-customer';
import * as ordersDb from './orders-db';
import { loadSearchFields, saveSearchFields } from './search-fields';
import type { KeyValueStore, Session } from './session';
import { parseStoreEpoch, settleStoreEpoch, storeEpochChanged, storeEpochKey } from './store-epoch';
import { TERMINAL_LEGS_KEY } from './terminal-legs';
import { BOUND_REGISTER_ID_KEY, DEVICE_ID_KEY, DISPLAY_DEVICE_KEY_KEY, OWN_REGISTER_ID_KEY } from './till-ids';
import { buildRefundEnvelope } from './till-refund';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

const platform = 'web';
let session: Session;
let kv: KeyValueStore;
beforeEach(({ task }) => {
  session = {
    url: 'https://store.example', channelToken: task.name, email: 'cashier@example.com', token: 'token',
    settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
    stock: { trackInventory: true, outOfStockThreshold: 2 },
  };
  const records = new Map<string, string>();
  kv = {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => { records.set(key, value); },
    removeItem: key => { records.delete(key); },
  };
});
afterEach(() => { vi.restoreAllMocks(); });

const settle = (served?: string) => settleStoreEpoch(session, served, { kv, platform });
const open = (store = session) => ordersDb.openOrderStore(ordersDb.ordersDatabaseName(store), platform);

function cashSale() {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', sku: 'MUG', unitPrice: { amount: 800, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1000 });
  return finalizeOrder(builder.getSnapshot(), { registerId: 'register-1', cashierRef: session.email });
}

async function registerCommand(store: Awaited<ReturnType<typeof open>>) {
  const register = ordersDb.registerCollections(store.orders)!;
  const storeKey = ordersDb.ordersDatabaseName(session);
  await openSession(register.sessions, {
    registerId: 'drawer-1', expectedFloatMinor: null, countedFloatMinor: 10000, openedBy: session.email,
    businessDay: { year: 2026, month: 9, day: 30 }, storeKey,
  });
  const [key] = await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey, registerId: 'drawer-1' });
  return register.commands.findOne(key).exec(true);
}

function refund(status: PosRefund['status']): PosRefund {
  const order = {
    id: 'order-1', customFields: { tallyClientOrderId: 'client-1' }, shippingWithTax: 0, payments: [], surcharges: [],
    lines: [{ id: 'L1', quantity: 1, orderPlacedQuantity: 1, proratedUnitPriceWithTax: 952, proratedLinePriceWithTax: 952 }],
  } as unknown as VendureOrder;
  const envelope = buildRefundEnvelope(order, { quantities: { L1: 1 }, reason: 'Damaged', restock: true },
    { sessionId: 's1', registerId: 'drawer-1', deviceId: 'd1', cashierRef: session.email });
  return { id: envelope.payload.clientRefundId, commandId: envelope.id, orderId: 'order-1', sessionId: 's1', registerId: 'drawer-1',
    envelope, status, createdAt: envelope.createdAt, updatedAt: envelope.createdAt };
}

const uuid = '75e76eb1-af63-4bdb-914d-c9c0ffc15155';
it.each([
  [{ storeEpoch: uuid }, uuid], [{}, undefined], [null, undefined], [12, undefined], [{ storeEpoch: 12 }, undefined],
  [[], undefined], [{ storeEpoch: '' }, undefined], [{ storeEpoch: ' x' }, undefined], [{ storeEpoch: 'x'.repeat(201) }, undefined],
] as const)('parseStoreEpoch(%j)', (body, expected) => {
  expect(parseStoreEpoch(body)).toBe(expected);
});

it('does nothing when the store serves no epoch', async () => {
  const get = vi.spyOn(kv, 'getItem');
  const set = vi.spyOn(kv, 'setItem');
  expect(await settle()).toEqual({ kind: 'unchanged' });
  expect(get).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
});

it('records the first epoch it sees and clears nothing', async () => {
  const opened = vi.spyOn(ordersDb, 'openOrderStore');
  const removed = vi.spyOn(ordersDb, 'removeOrderStore');
  expect(storeEpochChanged(session, 'first', kv)).toBe(false);
  expect(await settle('first')).toEqual({ kind: 'unchanged' });
  expect(kv.getItem(storeEpochKey(session))).toBe('first');
  expect(opened).not.toHaveBeenCalled();
  expect(removed).not.toHaveBeenCalled();
});

it('does nothing when the epoch is unchanged', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const opened = vi.spyOn(ordersDb, 'openOrderStore');
  const set = vi.spyOn(kv, 'setItem');
  expect(storeEpochChanged(session, undefined, kv)).toBe(false);
  expect(storeEpochChanged(session, 'old', kv)).toBe(false);
  expect(storeEpochChanged(session, 'new', kv)).toBe(true);
  expect(await settle('old')).toEqual({ kind: 'unchanged' });
  expect(opened).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
});

it('waits while a sale is unsent, keeps it and the old epoch', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  const sale = await store.orders.insert(cashSale());
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
  const again = await open();
  expect((await again.orders.findOne(sale.id).exec())?.syncStatus).toBe('pending');
  await again.close();
});

it('waits while a register command is unsent', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  await registerCommand(store);
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});

it('waits while a refund is in flight', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  await ordersDb.registerCollections(store.orders)!.refunds.insert(refund('pending'));
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});

it.each([
  ['holds a captured payment', JSON.stringify({ payments: [{ method: 'cash', amountMinor: 500, status: 'captured' }] })],
  ['holds a payment in motion', JSON.stringify({ payments: [{ method: 'card', amountMinor: 500, status: 'authorized' }] })],
  ['cannot be read', '{not json'],
])('waits while a parked sale %s', async (_, data) => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  await store.orders.database.collections.order_drafts.insert({ id: 'draft-1', data });
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
  const again = await open();
  expect((await again.orders.database.collections.order_drafts.findOne('draft-1').exec())?.get('data')).toBe(data);
  await again.close();
});

it('clears parked sales that hold no payment', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  const drafts = store.orders.database.collections.order_drafts;
  await drafts.insert({ id: 'empty', data: JSON.stringify({ payments: [] }) });
  await drafts.insert({ id: 'locked', data: JSON.stringify({ payments: [{ method: 'card', amountMinor: 500, status: 'captured', locked: true }] }) });
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
  const again = await open();
  expect(await again.orders.database.collections.order_drafts.find().exec()).toEqual([]);
  await again.close();
});

it("clears this store's data and records the new epoch when nothing is unsent", async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const scope = `${session.url}|${session.channelToken}`;
  const stale = [`${DEFAULT_CUSTOMER_KEY}:${scope}`, `${TERMINAL_LEGS_KEY}:${scope}`, `${DISPLAY_DEVICE_KEY_KEY}:${displayStoreId(session)}`];
  const kept = [`${CARD_READER_KEY}:${scope}`, DEVICE_ID_KEY, BOUND_REGISTER_ID_KEY, OWN_REGISTER_ID_KEY];
  for (const key of [...stale, ...kept]) kv.setItem(key, 'saved');
  const searchFields = { product: ['material'], variant: [] };
  saveSearchFields(session, searchFields, kv);
  const catalogue = () => createTallyDatabase({ name: databaseName({ ...session, searchFields }), connector: catalogueConnector(session), storage: appStorage() });
  const before = await catalogue();
  await before.products.insertLocal('marker', { value: 'old' });
  await before.close();
  const store = await open();
  await store.orders.insert({ ...cashSale(), syncStatus: 'applied' });
  await store.orders.insert({ ...cashSale(), syncStatus: 'rejected' });
  await (await registerCommand(store)).incrementalPatch({ syncStatus: 'applied' });
  await ordersDb.registerCollections(store.orders)!.refunds.bulkInsert([refund('unsent'), refund('rejected')]);
  await store.close();
  const otherSession = { ...session, channelToken: 'other' };
  const other = await open(otherSession);
  const otherSale = await other.orders.insert(cashSale());
  await other.close();

  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
  for (const key of stale) expect(kv.getItem(key)).toBeNull();
  for (const key of kept) expect(kv.getItem(key)).toBe('saved');
  expect(loadSearchFields(session, kv)).toEqual(searchFields);
  const after = await catalogue();
  expect(await after.products.getLocal('marker')).toBeNull();
  await after.close();
  const cleared = await open();
  expect(await cleared.orders.find().exec()).toEqual([]);
  await cleared.close();
  const preserved = await open(otherSession);
  expect((await preserved.orders.findOne(otherSale.id).exec())?.syncStatus).toBe('pending');
  await preserved.close();
});

it('clears at the first settle after the unsent sale is sent', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  const sale = await store.orders.insert(cashSale());
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  const sending = await open();
  await (await sending.orders.findOne(sale.id).exec(true)).incrementalPatch({ syncStatus: 'applied' });
  await sending.close();
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
  const cleared = await open();
  expect(await cleared.orders.findOne(sale.id).exec()).toBeNull();
  await cleared.close();
});

it('a failed removal rejects and keeps the old epoch', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const failure = new Error('removal failed');
  vi.spyOn(ordersDb, 'removeOrderStore').mockRejectedValueOnce(failure);
  await expect(settle('new')).rejects.toBe(failure);
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});
