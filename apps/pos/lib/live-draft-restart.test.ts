// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { StoreSettings } from '@tallyui/core';
import type { EnteredPayment, Order, Payment, PosOrderPayment } from '@tallyui/pos';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { DEMO_INFO } from './demo/store';
import { usePublishLiveSale, type LiveSaleRef } from './live-sale';
import { parseTenderMethods } from './tender-methods';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));
vi.mock('react-native', () => createRequire(import.meta.url)('react-native-web'));
vi.mock('react-native-svg', () => ({ Line: () => null, Path: () => null, Rect: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const web = pathToFileURL(createRequire(import.meta.url).resolve('react-native-web')).href;
const svg = 'data:text/javascript,const n=()=>null;export default n;export const Circle=n,Defs=n,G=n,Line=n,Mask=n,Path=n,Polyline=n,Rect=n;';
const uniwind = 'data:text/javascript,export const useCSSVariable=()=>undefined,useResolveClassNames=()=>({});';
const hooks = registerHooks({
  resolve: (specifier, context, next) => specifier === 'react-native' ? { url: web, shortCircuit: true }
    : specifier === 'react-native-svg' ? { url: svg, shortCircuit: true }
    : specifier === 'uniwind' ? { url: uniwind, shortCircuit: true } : next(specifier, context),
});
afterAll(() => hooks.deregister());

type Pos = typeof import('@tallyui/pos');
let pos: Pos, db: typeof import('./orders-db'), useOwnedDrafts: typeof import('./use-owned-drafts').useOwnedDrafts;
beforeAll(async () => {
  pos = await import('@tallyui/pos');
  db = await import('./orders-db');
  ({ useOwnedDrafts } = await import('./use-owned-drafts'));
});

const settings: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000 } };
const capabilities = { orderCreate: 10, register: 3 };
const paymentMethods = parseTenderMethods(DEMO_INFO, 10)!;
const ann = 'ann@example.com', bob = 'bob@example.com', registerId = 'register-1';
const at = '2026-12-01T10:00:00.000Z';
let store: Awaited<ReturnType<typeof db.openOrderStore>>, register: NonNullable<ReturnType<typeof db.registerCollections>>;
let drafts: NonNullable<ReturnType<typeof db.orderDrafts>>, session: Awaited<ReturnType<Pos['openSession']>>;
let root: ReturnType<typeof createRoot>, sale: ReturnType<Pos['useSale']>;
const liveSale: LiveSaleRef = { current: null };

function Till({ owner }: { owner: string }) {
  sale = pos.useSale(settings, { registerId, cashierRef: owner, capabilities, drafts, orders: store.orders, paymentMethods,
    session: { id: session.id, sessions: register.sessions } });
  usePublishLiveSale(liveSale, sale);
  return null;
}

function OwnedTill({ owner }: { owner: string }) {
  const ready = useOwnedDrafts(drafts, store.orders, owner, liveSale);
  return ready ? createElement(Till, { owner }) : null;
}

async function mount(owner: string, owned: boolean) {
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(pos.TaxProvider, pos.taxProviderProps(settings) as Parameters<Pos['TaxProvider']>[0],
    createElement(owned ? OwnedTill : Till, { owner }))));
  await vi.waitFor(() => expect(liveSale.current).toBeTruthy());
}

async function restart(owner: string, owned = true) {
  await act(async () => root.unmount());
  await mount(owner, owned);
}

async function close() {
  await act(async () => root.unmount());
  await store.close();
}
afterEach(close);

const reopened = { id: 'original', method: 'cash', amountMinor: 500, reopened: true, takenAt: '2026-12-01T09:00:00.000Z' } as const;
const cash = { id: 'own', method: 'cash', amountMinor: 452, takenAt: at } as const;
const second = { ...cash, id: 'second', takenAt: '2026-12-01T10:01:00.000Z' };
const server = { id: crypto.randomUUID(), method: 'external', amountMinor: 452, captureMode: 'server', status: 'pending' } as const;
const held = { takenAt: cash.takenAt };
const entered: EnteredPayment = { paymentId: '1796119200000-1', registerId, method: 'cash', amountMinor: cash.amountMinor, at };
const sameAmount = { amountMinor: entered.amountMinor };
const copies: {
  row: string; payments: Payment[]; successors: Partial<PosOrderPayment>[]; storeOrder?: Order['storeOrder'];
  entered?: EnteredPayment; storedRegisterId?: string;
}[] = [
  { row: 'a', payments: [reopened, cash], successors: [{}] },
  { row: 'b', payments: [reopened, cash], successors: [held] },
  { row: 'c', payments: [reopened], successors: [{}] },
  { row: 'd', payments: [cash], successors: [{}] },
  { row: 'e voided', payments: [reopened, { ...cash, status: 'voided' }], successors: [{}] },
  { row: 'e failed', payments: [reopened, { ...cash, status: 'failed' }], successors: [{}] },
  { row: 'f', payments: [reopened, server], successors: [{}] },
  { row: 'g', payments: [reopened, server], successors: [{ id: server.id, method: 'external', captureMode: 'server' }] },
  { row: 'h', payments: [reopened, { ...cash, takenAt: undefined, status: 'captured' }], successors: [{}] },
  { row: 'i', payments: [reopened, cash], successors: [{}], storeOrder: { id: '1', revision: '1' } },
  { row: 'j', payments: [reopened, { ...cash, locked: true }], successors: [{}] },
  { row: 'k', payments: [reopened, cash, second], successors: [held, { takenAt: second.takenAt }] },
  { row: 'l', payments: [reopened, cash], successors: [{ ...held, method: 'external' }] },
  { row: 'm', payments: [reopened, cash], successors: [] },
  { row: 'n', payments: [], entered, successors: [{}] },
  { row: 'o', payments: [], entered, successors: [sameAmount] },
  { row: 'p', payments: [], entered, successors: [sameAmount], storedRegisterId: 'register-2' },
  { row: 'q', payments: [cash], entered, successors: [{ ...held, ...sameAmount }] },
  { row: 'r', payments: [reopened, { ...cash, takenAt: undefined, status: 'captured' }], successors: [sameAmount] },
  { row: 's', payments: [{ ...reopened, locked: true }], entered, successors: [{ takenAt: reopened.takenAt, ...sameAmount }] },
];

async function seed(owner: string, copy = copies[0]) {
  const name = `restart-${crypto.randomUUID()}`;
  store = await db.openOrderStore(name, 'web');
  register = db.registerCollections(store.orders)!;
  drafts = db.orderDrafts(store.orders)!;
  session = await pos.openSession(register.sessions, { registerId, expectedFloatMinor: null, countedFloatMinor: 10000,
    openedBy: owner, businessDay: { year: 2026, month: 12, day: 1 }, storeKey: name });
  await mount(owner, false);
  const builder = pos.createOrderBuilder({ id: sale.order.id, currency: 'EUR',
    taxContext: { getTaxRatePpm: () => 190_000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', unitPrice: { amount: 800, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 952, tenderedMinor: 952, sessionId: session.id });
  const order = builder.getSnapshot();
  for (const payment of copy.successors) {
    const stored = await pos.stampSession(pos.finalizeOrder(order, { registerId: copy.storedRegisterId ?? registerId, cashierRef: owner }), session.id, register.sessions);
    await store.orders.insert({ ...stored, payments: [{ ...stored.payments[0], ...payment }] });
  }
  const payments = copy.payments.map(leg => ({ ...leg, sessionId: session.id }));
  await pos.writeOrderDraft(drafts, { ...order, payments, storeOrder: copy.storeOrder }, undefined,
    { parkedBy: owner, live: { sessionId: session.id, registerId, at }, enteredPayment: copy.entered });
  return { id: order.id, payments };
}

async function saved(id: string) {
  const [row] = await pos.readFresh(drafts, { selector: { id } });
  return row && JSON.parse(row.data);
}

async function switchCashier(owner: string, other: string) {
  const { id, payments } = await seed(owner);
  await restart(other);
  const parked = await vi.waitFor(async () => {
    const data = await saved(id);
    expect(data).toMatchObject({ parkedBy: owner, payments, unfinished: { sessionId: session.id } });
    return data;
  });
  expect(parked).not.toHaveProperty('live');
  expect(sale.order).toMatchObject({ lineItems: [], payments: [] });
  await act(async () => { expect(sale.addCustomLine({ name: 'Cup', priceMinor: 500 })).toHaveProperty('id'); });
  await vi.waitFor(async () => expect(await saved(sale.order.id)).toMatchObject({
    live: { sessionId: session.id }, parkedBy: other, lineItems: [{ name: 'Cup' }],
  }));
  expect(await saved(id)).toEqual(parked);
  return id;
}

it.each([['r1', ann, bob], ['r2', bob, ann]])('%s parks the copy for %s through %s’s autosave', async (_, owner, other) => {
  await switchCashier(owner, other);
});

it('r3 lets Ann resume her parked copy once Bob has saved his own cart', async () => {
  const id = await switchCashier(ann, bob);
  await restart(ann);
  await act(async () => { expect(await sale.resume(id)).toBeNull(); });
  await vi.waitFor(() => expect(sale.order.id).toBe(id));
  expect(sale.order.payments.filter(leg => leg.id === cash.id)).toEqual([{ ...cash, sessionId: session.id }]);
});

it('r4 restores Ann’s own copy automatically with her cash leg once', async () => {
  const { id } = await seed(ann);
  await restart(ann);
  await vi.waitFor(() => expect(sale.order.id).toBe(id));
  expect(sale.order.payments.filter(leg => leg.id === cash.id)).toEqual([{ ...cash, sessionId: session.id }]);
  await vi.waitFor(async () => expect(await saved(id)).toMatchObject({ live: { sessionId: session.id }, parkedBy: ann }));
  expect(await saved(id)).not.toHaveProperty('unfinished');
});

it.each(copies)('r5 row $row parks for Ann exactly what TallyUI keeps at restart', async copy => {
  const { id } = await seed(ann, copy);
  let outcome: unknown;
  pos.registerFactsLogger.addSink({ id: 'restart', levels: ['info'], write(entry) {
    const context = entry.data?.context as Record<string, unknown> | undefined;
    if (context?.type === 'register.sale-restored' && context.orderId === id) outcome = context.outcome;
  } });
  try {
    await restart(ann, false);
    await vi.waitFor(() => expect(outcome).toBeDefined());
    // Resume removes the original row before autosaving the restored sale.
    if (outcome === 'restored') await vi.waitFor(async () => expect(await saved(id)).toBeDefined());
  } finally {
    pos.registerFactsLogger.removeSink('restart');
  }
  const kept = !!await saved(id);
  await close();

  const other = await seed(ann, copy);
  await restart(bob);
  const data = await saved(other.id);
  const parked = !!data?.unfinished && data.parkedBy === ann && !data.live;
  expect(parked).toBe(kept);
});
