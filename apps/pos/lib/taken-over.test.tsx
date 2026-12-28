// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import {
  createOrderBuilder, finalizeOrder, markTakenOverHandled, openSession, reconcileRegisterCommands, type PosOrder, type TakenOverSession,
} from '@tallyui/pos';
import { createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openOrderStore, registerCollections, type RegisterCollections } from './orders-db';
import { useTakenOverSessions, type TakeOverCollections } from './taken-over';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

const registerId = 'drawer-1', storeKey = 'store-1';
let store: Awaited<ReturnType<typeof openOrderStore>>, register: RegisterCollections, sessionId: string;
let root: ReturnType<typeof createRoot>;
/** What the hook gave on each render, newest last. */
let given: TakenOverSession[][];

type HostProps = TakeOverCollections & { discountsAreTaxedRows?: boolean };
function Host({ discountsAreTaxedRows = false, ...collections }: HostProps) {
  given.push(useTakenOverSessions({ ...collections, discountsAreTaxedRows }));
  return null;
}
const all = (): TakeOverCollections => ({ orders: store.orders, sessions: register.sessions, commands: register.commands });
const render = (props: HostProps = all()) => root.render(createElement(Host, props));
const latest = () => given.at(-1)!;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 100); });

/** A sale the store has: 8.00 and 19 % tax, 9.52. */
function sale(at = 0): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', sku: 'MUG', unitPrice: { amount: 800, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 952 });
  const createdAt = new Date(Date.UTC(2026, 11, 28, 9, at)).toISOString();
  return { ...finalizeOrder(builder.getSnapshot(), { registerId: 'till-1', cashierRef: 'cashier' }), sessionId, createdAt, syncStatus: 'applied' };
}
const takeOver = async () => { await (await register.sessions.findOne(sessionId).exec(true)).incrementalPatch({ status: 'superseded' }); };

beforeEach(async () => {
  store = await openOrderStore(`taken-over-${crypto.randomUUID()}`, 'web');
  register = registerCollections(store.orders)!;
  ({ id: sessionId } = await openSession(register.sessions, {
    registerId, expectedFloatMinor: null, countedFloatMinor: 10000, openedBy: 'cashier', businessDay: { year: 2026, month: 12, day: 28 }, storeKey,
  }));
  given = [];
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  root.unmount();
  vi.restoreAllMocks();
  await store.close();
});

it('T1 an open session gives nothing and no order is read', async () => {
  await store.orders.insert(sale());
  const sessionReads = vi.spyOn(register.sessions.storageInstance, 'query');
  const orderReads = vi.spyOn(store.orders.storageInstance, 'query');
  render();
  await vi.waitFor(() => expect(sessionReads).toHaveBeenCalled());
  await settle();
  expect(given.flat()).toEqual([]);
  expect(orderReads).not.toHaveBeenCalled();
});

it.each(['orders', 'sessions', 'commands'] as const)('T1 gives nothing while %s is null, and the entry once it is there', async (name) => {
  await store.orders.insert(sale());
  await takeOver();
  render({ ...all(), [name]: null });
  await settle();
  expect(given.length).toBeGreaterThan(0);
  expect(given.flat()).toEqual([]);
  render();
  await vi.waitFor(() => expect(latest()).toHaveLength(1));
  // Gone in the same render the collection goes, not one later.
  const before = given.length;
  render({ ...all(), [name]: null });
  await vi.waitFor(() => expect(given.length).toBeGreaterThan(before));
  expect(given.slice(before).flat()).toEqual([]);
});

it('T2 counts all 60 sales of a session another till took over', async () => {
  await store.orders.bulkInsert(Array.from({ length: 60 }, (_, at) => sale(at)));
  await takeOver();
  render();
  await vi.waitFor(() => expect(latest()).toHaveLength(1));
  expect(latest()[0]).toMatchObject({ sessionId, registerId, count: 60, totals: [{ currency: 'EUR', count: 60, totalMinor: 57120 }] });
});

it('T3 an entry marked as handled is gone', async () => {
  await store.orders.bulkInsert([sale(0), sale(1)]);
  await takeOver();
  render();
  await vi.waitFor(() => expect(latest()).toHaveLength(1));
  expect(latest()[0].markable).toHaveLength(2);
  await markTakenOverHandled(store.orders, latest()[0], { discountsAreTaxedRows: false });
  await vi.waitFor(() => expect(latest()).toEqual([]));
});

it('T4 says when and by which till, from the refused register command', async () => {
  await store.orders.insert(sale());
  const [key] = await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey, registerId });
  const supersededAt = '2026-12-28T10:00:00.000Z';
  await (await register.commands.findOne(key).exec(true)).incrementalPatch({ syncStatus: 'rejected', error: {
    code: 'register_session_superseded', message: 'Another till took this register over', data: { supersededAt, deviceName: 'Front till' },
  } });
  await takeOver();
  render();
  await vi.waitFor(() => expect(latest()).toHaveLength(1));
  expect(latest()[0]).toMatchObject({ sessionId, takenOverAt: supersededAt, deviceName: 'Front till' });
});

it('T5 a session taken over while Orders is open appears', async () => {
  await store.orders.insert(sale());
  render();
  await settle();
  expect(given.flat()).toEqual([]);
  await takeOver();
  await vi.waitFor(() => expect(latest()).toHaveLength(1));
  expect(latest()[0]).toMatchObject({ sessionId, count: 1 });
});

it('T6 judges a rounding difference by how the store keeps discounts', async () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190000, pricesIncludeTax: false } });
  for (const variantId of ['11', '12']) {
    const lineId = builder.addLine({ productId: 'mug', variantId, name: 'Mug', sku: 'MUG', unitPrice: { amount: 800, currency: 'EUR' } });
    builder.applyLineDiscount(lineId, { type: 'fixed', value: 100 });
  }
  const { totalMinor } = builder.getSnapshot();
  builder.addPayment({ method: 'cash', amountMinor: totalMinor });
  // 2 minor units off: two lines allow 1, and 2 once each line's discount is a row of its own.
  const order: PosOrder = {
    ...finalizeOrder(builder.getSnapshot(), { registerId: 'till-1', cashierRef: 'cashier', capabilities: { orderCreate: 2 } }),
    sessionId, syncStatus: 'applied',
    warnings: [{ code: 'total_mismatch', expectedMinor: totalMinor, serverMinor: totalMinor - 2, bridgeMinor: 2 }],
  };
  await store.orders.insert(order);
  await takeOver();
  render({ ...all(), discountsAreTaxedRows: true });
  await vi.waitFor(() => expect(latest()).toHaveLength(1));
  expect(latest()[0]).toMatchObject({ count: 1, markable: [{ orderId: order.id, commandId: order.commandId }] });
  // The sale has a row of its own in Needs attention, so the card counts it and does not mark it.
  render({ ...all(), discountsAreTaxedRows: false });
  await vi.waitFor(() => expect(latest()).toMatchObject([{ count: 1, markable: [] }]));
});
