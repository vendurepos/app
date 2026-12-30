import type { VendureOrder } from '@tallyui/connector-vendure';
import { createTallyDatabase } from '@tallyui/database';
import { closeSession, closureCommand, createOrderBuilder, finalizeOrder, markAttentionHandled, openSession, reconcileRegisterCommands, sessionOpenCommand, stampDiscarded, writeClosure, type PosRefund } from '@tallyui/pos';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appStorage } from './app-storage';
import { CARD_READER_KEY } from './card-readers';
import { catalogueConnector, databaseName } from './catalogue';
import { displayStoreId } from './customer-display';
import { DEFAULT_CUSTOMER_KEY } from './default-customer';
import * as ordersDb from './orders-db';
import { recordCheckedCashier, savedCashiers } from './saved-cashiers';
import { loadSearchFields, saveSearchFields } from './search-fields';
import type { KeyValueStore, Session } from './session';
import { servedEpochKey, sessionEpochsKey } from './session-epochs';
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

const settle = (served?: string, overrides: Partial<Pick<Parameters<typeof settleStoreEpoch>[2], 'readCapabilities' | 'reconcile'>> = {}) =>
  settleStoreEpoch(session, served, { kv, platform, readCapabilities: vi.fn().mockResolvedValue({ register: 0 }), ...overrides });
const open = (store = session) => ordersDb.openOrderStore(ordersDb.ordersDatabaseName(store), platform);
// #1268: written out, not built with the app's function, so a changed key format fails here.
const blindRecord = (registerId: string, store = session) => `vendurepos.register.blindClose.${ordersDb.ordersDatabaseName(store)}.${registerId}`;

function cashSale() {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', sku: 'MUG', unitPrice: { amount: 800, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1000 });
  return finalizeOrder(builder.getSnapshot(), { registerId: 'register-1', cashierRef: session.email });
}

function registerSession(store: Awaited<ReturnType<typeof open>>) {
  const register = ordersDb.registerCollections(store.orders)!;
  return openSession(register.sessions, {
    registerId: 'drawer-1', expectedFloatMinor: null, countedFloatMinor: 10000, openedBy: session.email,
    businessDay: { year: 2026, month: 9, day: 30 }, storeKey: ordersDb.ordersDatabaseName(session),
  });
}

async function registerCommand(store: Awaited<ReturnType<typeof open>>) {
  const register = ordersDb.registerCollections(store.orders)!;
  const storeKey = ordersDb.ordersDatabaseName(session);
  await registerSession(store);
  const [key] = await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey, registerId: 'drawer-1' });
  return register.commands.findOne(key).exec(true);
}

function refund(status: PosRefund['status']): PosRefund {
  const order = {
    id: 'order-1', customFields: { tallyClientOrderId: 'client-1' }, shippingWithTax: 0, payments: [], surcharges: [],
    orderPlacedAt: '2026-11-10T09:00:00.000Z', currencyCode: 'EUR', customer: null, total: 952, totalWithTax: 952,
    shippingLines: [], taxSummary: [], discounts: [],
    lines: [{ id: 'L1', quantity: 1, orderPlacedQuantity: 1, proratedUnitPriceWithTax: 952, proratedLinePriceWithTax: 952,
      productVariant: { id: 'v1', name: 'Item', sku: 'SKU' }, linePrice: 952, linePriceWithTax: 952, proratedLinePrice: 952 }],
  } as unknown as VendureOrder;
  const envelope = buildRefundEnvelope(order, { quantities: { L1: 1 }, reason: 'Damaged', restock: true },
    { sessionId: 's1', registerId: 'drawer-1', deviceId: 'd1', cashierRef: session.email }, 2);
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
  kv.setItem(servedEpochKey(session), 'old');
  const opened = vi.spyOn(ordersDb, 'openOrderStore');
  const set = vi.spyOn(kv, 'setItem');
  expect(storeEpochChanged(session, undefined, kv)).toBe(false);
  expect(storeEpochChanged(session, 'old', kv)).toBe(false);
  expect(storeEpochChanged(session, 'new', kv)).toBe(true);
  expect(await settle('old')).toEqual({ kind: 'unchanged' });
  expect(opened).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
});

it('S-5: a till with no served key records it on an unchanged epoch and clears nothing', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const opened = vi.spyOn(ordersDb, 'openOrderStore');
  expect(await settle('old')).toEqual({ kind: 'unchanged' });
  expect(kv.getItem(servedEpochKey(session))).toBe('old');
  expect(opened).not.toHaveBeenCalled();
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});

it('waits while a sale is unsent, keeps it and the old epoch', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  kv.setItem(BOUND_REGISTER_ID_KEY, 'drawer-1');
  kv.setItem(blindRecord('drawer-1'), '1');
  const store = await open();
  const sale = await store.orders.insert(cashSale());
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
  expect(kv.getItem(blindRecord('drawer-1'))).toBe('1');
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

it.each([
  ['Z1c-1', 'old', 'invalid_payload', 0],
  ['Z1c-2', null, 'invalid_payload', 2],
  ['Z1c-3', 'new', 'invalid_payload', 2],
  ['Z1c-4', 'other', 'invalid_payload', 2],
  ['Z1c-5', 'old', null, 2],
  ['Z1c-6', 'old', 'register_approval_required', 2],
  ['Z1c-7', 'not json', 'invalid_payload', 2],
  ['Z1c-8', 'old', 'register_session_unknown', 2],
  ['Z1c-9', 'old', 'invalid_payload', 1],
] as const)('%s', async (name, epoch, code, unsent) => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  const register = ordersDb.registerCollections(store.orders)!;
  const command = await registerCommand(store);
  const id = command.payload.sessionId as string;
  await closeSession(register.sessions, id, { counted: { cash: 10000 }, closedBy: session.email });
  await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey: ordersDb.ordersDatabaseName(session), registerId: 'drawer-1' });
  const pending = await register.commands.find({ selector: { syncStatus: 'pending' } }).exec();
  expect(pending.map(row => row.payload.sessionId)).toEqual([id, id]);
  if (code) await command.incrementalPatch({ syncStatus: 'rejected', error: { code, message: 'sessionId: unknown session' } });
  if (epoch !== null) kv.setItem(sessionEpochsKey(session), epoch === 'not json' ? epoch : JSON.stringify({ [id]: epoch }));
  if (name === 'Z1c-9') await store.orders.insert(cashSale());
  await store.close();
  expect(await settle('new')).toEqual(unsent === 0 ? { kind: 'cleared' } : { kind: 'waiting', unsent });
  expect(kv.getItem(storeEpochKey(session))).toBe(unsent === 0 ? 'new' : 'old');
  if (unsent === 0) expect(kv.getItem(sessionEpochsKey(session))).toBeNull();
});

it.each([
  ['Z1c-10', 'pending'],
  ['Z1c-11', 'rejected'],
] as const)('%s', async (_name, status) => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  const register = ordersDb.registerCollections(store.orders)!;
  const command = await registerCommand(store);
  const id = command.payload.sessionId as string;
  await closeSession(register.sessions, id, { counted: { cash: 10000 }, closedBy: session.email });
  await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey: ordersDb.ordersDatabaseName(session), registerId: 'drawer-1' });
  const pending = await register.commands.find({ selector: { syncStatus: 'pending' } }).exec();
  expect(pending.map(row => row.payload.sessionId)).toEqual([id, id]);
  await command.incrementalPatch({ syncStatus: 'rejected', error: { code: 'invalid_payload', message: 'sessionId: unknown session' } });
  kv.setItem(sessionEpochsKey(session), JSON.stringify({ [id]: 'old' }));
  const second = await registerCommand(store);
  const secondId = second.payload.sessionId as string;
  expect(secondId).not.toBe(id);
  const nowPending = await register.commands.find({ selector: { syncStatus: 'pending' } }).exec();
  expect(nowPending.map(row => row.payload.sessionId)).toContain(secondId);
  if (status === 'rejected') await second.incrementalPatch({ syncStatus: 'rejected', error: { code: 'register_approval_required', message: 'approval' } });
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});

it('S-1', async () => {
  await settle('e1');
  expect(kv.getItem(servedEpochKey(session))).toBe('e1');
});

it('S-2', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  await store.orders.insert(cashSale());
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(servedEpochKey(session))).toBe('new');
});

it('S-3', async () => {
  kv.setItem(servedEpochKey(session), 'x');
  expect(await settle(undefined)).toEqual({ kind: 'unchanged' });
  expect(kv.getItem(servedEpochKey(session))).toBe('x');
});

it('S-4', async () => {
  const key = servedEpochKey(session);
  kv.setItem(key, 'old');
  const { setItem } = kv;
  kv.setItem = (name, value) => {
    if (name === key) throw new Error('write failed');
    setItem(name, value);
  };
  expect(await settle('e1')).toEqual({ kind: 'unchanged' });
  expect(kv.getItem(key)).toBeNull();
});

it('reconciles register facts before counting', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  kv.setItem(BOUND_REGISTER_ID_KEY, 'drawer-1');
  const store = await open();
  const row = await registerSession(store);
  await store.close();
  const readCapabilities = vi.fn().mockResolvedValue({ register: 1 });
  expect(await settle('new', { readCapabilities })).toEqual({ kind: 'waiting', unsent: 1 });
  expect(readCapabilities).toHaveBeenCalledExactlyOnceWith(session);
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
  const again = await open();
  const command = await ordersDb.registerCollections(again.orders)!.commands.findOne(`session.open:${row.id}`).exec(true);
  expect(command.syncStatus).toBe('pending');
  await again.close();
});

it("never writes a command below the store's contract", async () => {
  const deviceName = 'Front till';
  const approval = 'store-approval';
  session = { ...session, kind: 'api-key', device: deviceName };
  kv.setItem(storeEpochKey(session), 'old');
  kv.setItem(BOUND_REGISTER_ID_KEY, 'drawer-1');
  const store = await open();
  const register = ordersDb.registerCollections(store.orders)!;
  const storeKey = ordersDb.ordersDatabaseName(session);
  await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey, registerId: 'drawer-1', registerContract: 3 });
  const row = await registerSession(store);
  const closed = await closeSession(register.sessions, row.id, { counted: { cash: 10000 }, closedBy: session.email, approval });
  const closure = await writeClosure({ closures: register.closures, register: register.sessions, storeKey, session: closed,
    counted: 10000, otherTenders: {}, movements: [], orders: [], softwareVersion: 'test' });
  const openCommand = sessionOpenCommand(row, { deviceName, registerContract: 3 });
  const submit = closureCommand(closure, { registerContract: 3, approval });
  expect(openCommand.version).not.toBe(sessionOpenCommand(row).version);
  await store.close();
  expect(await settle('new', { readCapabilities: vi.fn().mockResolvedValue({ register: 3 }) })).toEqual({ kind: 'waiting', unsent: 3 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
  const again = await open();
  const { commands } = ordersDb.registerCollections(again.orders)!;
  expect(await commands.findOne(openCommand.key).exec(true)).toMatchObject({ version: openCommand.version, payload: { deviceName } });
  expect((await commands.findOne(submit.key).exec(true)).version).toBe(submit.version);
  await again.close();
});

it.each([
  ['rejects', vi.fn().mockRejectedValue(new Error('offline'))],
  ['is inconclusive', vi.fn().mockResolvedValue(undefined)],
])('waits when the capabilities read fails: %s', async (_, readCapabilities) => {
  kv.setItem(storeEpochKey(session), 'old');
  kv.setItem(BOUND_REGISTER_ID_KEY, 'drawer-1');
  const store = await open();
  await registerSession(store);
  await store.close();
  expect(await settle('new', { readCapabilities })).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
  const again = await open();
  expect(await ordersDb.registerCollections(again.orders)!.commands.find().exec()).toEqual([]);
  await again.close();
});

it('waits when the reconcile throws', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  kv.setItem(BOUND_REGISTER_ID_KEY, 'drawer-1');
  const reconcile = vi.fn().mockRejectedValue(new Error('failed to append'));
  expect(await settle('new', { reconcile, readCapabilities: vi.fn().mockResolvedValue({ register: 1 }) })).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});

it('skips the reconcile when no register is bound', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const readCapabilities = vi.fn().mockResolvedValue({ register: 1 });
  const reconcile = vi.fn(reconcileRegisterCommands);
  expect(await settle('new', { readCapabilities, reconcile })).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
  expect(readCapabilities).not.toHaveBeenCalled();
  expect(reconcile).not.toHaveBeenCalled();
  expect(kv.getItem(BOUND_REGISTER_ID_KEY)).toBeNull();
  expect(kv.getItem(OWN_REGISTER_ID_KEY)).toBeNull();
});

it('skips the reconcile below register 1', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  kv.setItem(BOUND_REGISTER_ID_KEY, 'drawer-1');
  const store = await open();
  await registerSession(store);
  await store.close();
  const reconcile = vi.fn(reconcileRegisterCommands);
  expect(await settle('new', { reconcile })).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
  expect(reconcile).not.toHaveBeenCalled();
});

it.each([
  'register_session_unknown', undefined, 'register_approval_required', 'register_approval_invalid', 'register_closure_number_invalid',
])('waits while a register command is refused: %s', async code => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  await (await registerCommand(store)).incrementalPatch({ syncStatus: 'rejected', ...(code === undefined ? {} : { error: { code, message: code } }) });
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});

it('an unknown refusal code waits', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  const code = 'register_refusal_added_later';
  await (await registerCommand(store)).incrementalPatch({ syncStatus: 'rejected', error: { code, message: code } });
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});

it.each([
  'register_session_superseded', 'register_session_abandoned', 'register_session_already_open', 'register_closure_exists',
  'register_session_closed', 'register_supersede_forbidden', 'idempotency_mismatch',
  'register_command_dropped',
])('clears a register command refused for good: %s', async code => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  await (await registerCommand(store)).incrementalPatch({ syncStatus: 'rejected', error: { code, message: code } });
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
});

it('waits while a refused sale needs attention', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  await store.orders.insert({ ...cashSale(), syncStatus: 'rejected' });
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
});

it('clears a refused sale marked handled', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  const sale = await store.orders.insert({ ...cashSale(), syncStatus: 'rejected' });
  await markAttentionHandled(store.orders, sale.id);
  await store.close();
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
});

it('waits while a refund is unsent', async () => {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  await ordersDb.registerCollections(store.orders)!.refunds.insert(refund('unsent'));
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
  await drafts.insert({ id: 'locked', data: JSON.stringify({ payments: [{ method: 'card', amountMinor: 500, status: 'captured', locked: true, storePaymentId: 'payment-1' }] }) });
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
  const handled = await store.orders.insert({ ...cashSale(), syncStatus: 'rejected' });
  await markAttentionHandled(store.orders, handled.id);
  await (await registerCommand(store)).incrementalPatch({ syncStatus: 'applied' });
  await ordersDb.registerCollections(store.orders)!.refunds.bulkInsert([refund('rejected')]);
  await store.close();
  const otherSession = { ...session, channelToken: 'other' };
  const now = new Date();
  recordCheckedCashier(session, session.email, 'Ann', now, kv);
  recordCheckedCashier(otherSession, otherSession.email, 'Bo', now, kv);
  const other = await open(otherSession);
  const otherSale = await other.orders.insert(cashSale());
  await other.close();

  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
  for (const key of stale) expect(kv.getItem(key)).toBeNull();
  expect(savedCashiers(session, kv)).toEqual([]);
  expect(savedCashiers(otherSession, kv)).toEqual([{ email: otherSession.email, name: 'Bo', lastSignedInAt: now.toISOString() }]);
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

it("clears the blind-close records of this store's bound and own registers, not another channel's", async () => {
  kv.setItem(storeEpochKey(session), 'old');
  kv.setItem(BOUND_REGISTER_ID_KEY, 'drawer-1');
  kv.setItem(OWN_REGISTER_ID_KEY, 'drawer-2');
  const otherChannel = blindRecord('drawer-1', { ...session, channelToken: 'other' });
  for (const key of [blindRecord('drawer-1'), blindRecord('drawer-2'), otherChannel]) kv.setItem(key, '1');
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(kv.getItem(blindRecord('drawer-1'))).toBeNull();
  expect(kv.getItem(blindRecord('drawer-2'))).toBeNull();
  expect(kv.getItem(otherChannel)).toBe('1');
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
  kv.setItem(BOUND_REGISTER_ID_KEY, 'drawer-1');
  kv.setItem(blindRecord('drawer-1'), '1');
  const failure = new Error('removal failed');
  vi.spyOn(ordersDb, 'removeOrderStore').mockRejectedValueOnce(failure);
  await expect(settle('new')).rejects.toBe(failure);
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
  expect(kv.getItem(blindRecord('drawer-1'))).toBe('1');
});

// U11 (desk condition 4): a discarded parked sale is kept until the closures of its discard session and of every session
// holding its legs are stored at the store. Session A took the leg, session B recorded the discard, both on drawer-1.
async function discardedFixture(stored: { a: boolean | 'open' | 'unwritten'; b: boolean;
  shape?: (register: ordersDb.RegisterCollections, sessionId: string) => Promise<void> }, data = (a: string) => JSON.stringify({ parkedBy: 'ann@example.com',
  payments: [{ method: 'cash', amountMinor: 500, status: 'captured', takenAt: '2026-09-30T10:00:00.000Z', sessionId: a }] })) {
  kv.setItem(storeEpochKey(session), 'old');
  const store = await open();
  const register = ordersDb.registerCollections(store.orders)!;
  const storeKey = ordersDb.ordersDatabaseName(session);
  // As in the contract test above: a first reconcile marks where this register's commands start.
  await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey, registerId: 'drawer-1' });
  const closureOf = async () => {
    const row = await registerSession(store);
    const closed = await closeSession(register.sessions, row.id, { counted: { cash: 10000 }, closedBy: session.email });
    return writeClosure({ closures: register.closures, register: register.sessions, storeKey, session: closed,
      counted: 10000, otherTenders: {}, movements: [], orders: [], softwareVersion: 'test' });
  };
  const a = typeof stored.a === 'boolean' ? await closureOf() : undefined;
  const b = await closureOf();
  const legSession = a?.session_id ?? (await registerSession(store)).id;
  if (stored.a === 'unwritten') await closeSession(register.sessions, legSession, { counted: { cash: 10000 }, closedBy: session.email });
  await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey, registerId: 'drawer-1' });
  // Every command is applied except a submit whose closure the case leaves unsent.
  const pending = new Set([...(a && !stored.a ? [closureCommand(a).key] : []), ...(stored.b ? [] : [closureCommand(b).key])]);
  for (const command of await register.commands.find().exec()) {
    if (!pending.has(command.key)) await command.incrementalPatch({ syncStatus: 'applied' });
  }
  await stored.shape?.(register, legSession);
  const record = { at: '2026-09-30T12:00:00.000Z', sessionId: b.session_id, approvedBy: 'manager-1', approvedByName: 'Mia Manager' };
  await store.orders.database.collections.order_drafts.insert({ id: 'draft-1', data: stampDiscarded(data(legSession), record) });
  await store.close();
  return { a, b };
}
async function draftKept() {
  const again = await open();
  const found = await again.orders.database.collections.order_drafts.findOne('draft-1').exec();
  await again.close();
  return found !== null;
}

it('E1: waits while the closure of the session holding the leg is not stored, and keeps the draft', async () => {
  await discardedFixture({ a: false, b: true });
  // The draft and A's pending submit command.
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 2 });
  expect(kv.getItem(storeEpochKey(session))).toBe('old');
  expect(await draftKept()).toBe(true);
});

it('E2: waits while the closure of the discard session is not stored, and keeps the draft', async () => {
  await discardedFixture({ a: true, b: false });
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 2 });
  expect(await draftKept()).toBe(true);
});

it('E3: clears once every closure is stored', async () => {
  await discardedFixture({ a: true, b: true });
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(kv.getItem(storeEpochKey(session))).toBe('new');
  expect(await draftKept()).toBe(false);
});

it('E4: waits for the discard session of a stamped unreadable draft', async () => {
  // A raw stamp has no legs: only B, the discard session, is needed, and its submit is pending.
  await discardedFixture({ a: true, b: false }, () => '{not json');
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 2 });
  expect(await draftKept()).toBe(true);
});

it('Z-1: waits for an open session without a closure', async () => {
  await discardedFixture({ a: 'open', b: true });
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(await draftKept()).toBe(true);
});

it('Z-2: waits for a counting session without a closure', async () => {
  await discardedFixture({ a: 'open', b: true, shape: async ({ sessions }, sessionId) => {
    await (await sessions.findOne(sessionId).exec(true)).incrementalPatch({ status: 'counting' });
  } });
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(await draftKept()).toBe(true);
});

it('Z-3: waits for a closed session with an unwritten closure', async () => {
  await discardedFixture({ a: 'unwritten', b: true });
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(await draftKept()).toBe(true);
});

it('Z-4: waits for a written closure without a submit command', async () => {
  await discardedFixture({ a: true, b: true, shape: async ({ commands }, sessionId) => {
    await (await commands.findOne(`closure.submit:${sessionId}`).exec(true)).remove();
  } });
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(await draftKept()).toBe(true);
});

it.each([
  ['Z-7', 'register_session_superseded', 0],
  ['Z-11', 'register_closure_exists', 0],
  ['Z-12', 'register_session_closed', 1],
  ['Z-13', 'register_supersede_forbidden', 1],
  ['Z-14', 'idempotency_mismatch', 1],
  ['Z-15', 'register_closure_number_invalid', 2],
  ['Z-16a', 'register_approval_required', 2],
  ['Z-16b', 'register_approval_invalid', 2],
  ['Z-17', 'invalid_payload', 2],
] as const)('%s: submit rejected with %s leaves %i unsent', async (_row, code, unsent) => {
  await discardedFixture({ a: true, b: true, shape: async ({ commands }, sessionId) => {
    const refusal = { syncStatus: 'rejected' as const, error: { code, message: code } };
    if (code === 'register_session_superseded') {
      const transitions = await commands.find({ selector: { type: 'register.session.transition' } }).exec();
      await transitions.find(command => command.payload.sessionId === sessionId)!.incrementalPatch(refusal);
    }
    await (await commands.findOne(`closure.submit:${sessionId}`).exec(true)).incrementalPatch(refusal);
  } });
  expect(await settle('new')).toEqual(unsent === 0 ? { kind: 'cleared' } : { kind: 'waiting', unsent });
  expect(await draftKept()).toBe(unsent !== 0);
});

it.each([['Z-17c', 'old', 0], ['Z-17d', 'new', 2]] as const)('%s', async (_name, epoch, unsent) => {
  await discardedFixture({ a: true, b: true, shape: async ({ commands }, sessionId) => {
    const code = 'invalid_payload';
    await (await commands.findOne(`closure.submit:${sessionId}`).exec(true)).incrementalPatch({ syncStatus: 'rejected', error: { code, message: code } });
    kv.setItem(sessionEpochsKey(session), JSON.stringify({ [sessionId]: epoch }));
  } });
  expect(await settle('new')).toEqual(unsent === 0 ? { kind: 'cleared' } : { kind: 'waiting', unsent });
  expect(await draftKept()).toBe(unsent !== 0);
});

it('Z-8: clears a superseded session without a closure', async () => {
  await discardedFixture({ a: 'open', b: true, shape: async ({ sessions }, sessionId) => {
    await (await sessions.findOne(sessionId).exec(true)).incrementalPatch({ status: 'superseded' });
  } });
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(await draftKept()).toBe(false);
});

it('Z-9: clears an abandoned session whose open was refused as abandoned', async () => {
  await discardedFixture({ a: 'open', b: true, shape: async ({ sessions, commands }, sessionId) => {
    await (await sessions.findOne(sessionId).exec(true)).incrementalPatch({ status: 'abandoned' });
    const code = 'register_session_abandoned';
    await (await commands.findOne(`session.open:${sessionId}`).exec(true)).incrementalPatch({ syncStatus: 'rejected', error: { code, message: code } });
  } });
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(await draftKept()).toBe(false);
});

it('Z-9a: clears an abandoned session with no refusal', async () => {
  await discardedFixture({ a: 'open', b: true, shape: async ({ sessions }, sessionId) => {
    await (await sessions.findOne(sessionId).exec(true)).incrementalPatch({ status: 'abandoned' });
  } });
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(await draftKept()).toBe(false);
});

it('Z-9b: waits for a conflicting session whose open was refused as abandoned (abandon not finished)', async () => {
  await discardedFixture({ a: 'open', b: true, shape: async ({ sessions, commands }, sessionId) => {
    await (await sessions.findOne(sessionId).exec(true)).incrementalPatch({ status: 'conflict' });
    const code = 'register_session_abandoned';
    await (await commands.findOne(`session.open:${sessionId}`).exec(true)).incrementalPatch({ syncStatus: 'rejected', error: { code, message: code } });
  } });
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(await draftKept()).toBe(true);
});

it('Z-7b: clears an open session whose open command was refused as superseded', async () => {
  await discardedFixture({ a: 'open', b: true, shape: async ({ commands }, sessionId) => {
    const code = 'register_session_superseded';
    await (await commands.findOne(`session.open:${sessionId}`).exec(true)).incrementalPatch({ syncStatus: 'rejected', error: { code, message: code } });
  } });
  expect(await settle('new')).toEqual({ kind: 'cleared' });
  expect(await draftKept()).toBe(false);
});

it('Z-10: waits for a conflicting session whose open was refused as already open', async () => {
  await discardedFixture({ a: 'open', b: true, shape: async ({ sessions, commands }, sessionId) => {
    await (await sessions.findOne(sessionId).exec(true)).incrementalPatch({ status: 'conflict' });
    const code = 'register_session_already_open';
    await (await commands.findOne(`session.open:${sessionId}`).exec(true)).incrementalPatch({ syncStatus: 'rejected', error: { code, message: code } });
  } });
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(await draftKept()).toBe(true);
});

it('Z-18: waits for an unknown session status', async () => {
  await discardedFixture({ a: 'open', b: true, shape: async ({ sessions }, sessionId) => {
    await (await sessions.database.collections.register_sessions.findOne(sessionId).exec(true)).incrementalPatch({ status: 'paused' });
  } });
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(await draftKept()).toBe(true);
});

it('Z-19: waits for a leg naming a session with no local row', async () => {
  await discardedFixture({ a: true, b: true }, () => JSON.stringify({ payments: [{ sessionId: 'other-device-session' }] }));
  expect(await settle('new')).toEqual({ kind: 'waiting', unsent: 1 });
  expect(await draftKept()).toBe(true);
});
