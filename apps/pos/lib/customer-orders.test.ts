// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CUSTOMER_ORDERS_TAKE, loadCustomerOrders, useCustomerOrders } from './customer-orders';
import { englishT } from './__fixtures__/app-t-en';
import type { Session } from './session';

const session = { url: 'https://shop.example.com', email: 'till@example.com', token: 'test-token', moneyPrecision: 2, settings: { currency: 'JPY' }, stock: { trackInventory: true, outOfStockThreshold: 0 } } as Session;
afterEach(() => vi.unstubAllGlobals());

it.each([2, 9])('loadCustomerOrders converts JPY or reports unreadable amounts at precision %i', async moneyPrecision => {
  const items = [{ id: '7', code: 'ABC7', currencyCode: 'JPY', totalWithTax: 123400 }];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ data: { customer: { orders: { items, totalItems: 1 } } } })));
  const result = await loadCustomerOrders({ ...session, moneyPrecision }, 'c1', englishT);
  if (moneyPrecision === 2) expect(result).toEqual({ orders: [{ ...items[0], totalWithTax: 1234 }] });
  else expect(result).toEqual({ notice: { text: "This store's order amounts can't be read, so they aren't shown.", retry: false } });
});

it("loadCustomerOrders reads that customer's 5 newest orders and returns the items", async () => {
  const items = [{ id: '7', code: 'ABC7' }, { id: '3', code: 'ABC3' }];
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { customer: { orders: { items, totalItems: 2 } } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await loadCustomerOrders(session, 'c1', englishT)).toEqual({ orders: items });
  expect(CUSTOMER_ORDERS_TAKE).toBe(5);
  expect(fetch).toHaveBeenCalledOnce();
  const { variables } = JSON.parse(fetch.mock.calls[0][1].body);
  expect(variables.customerId).toBe('c1');
  expect(variables.options).toMatchObject({ skip: 0, take: 5, sort: { orderPlacedAt: 'DESC', id: 'DESC' } });
});

it('loadCustomerOrders answers a 403 with the forbidden notice', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({}, { status: 403 })));
  expect(await loadCustomerOrders(session, 'c1', englishT)).toEqual({ notice: { text: "This till can't read the store's orders: its role lacks the Read order permission. Ask the store's admin to add it.", retry: false } });
});

it('loadCustomerOrders answers a network error with the failed notice and a retry', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
  expect(await loadCustomerOrders(session, 'c1', englishT)).toEqual({ notice: { text: "Can't load the store's orders.", retry: true } });
});

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void> };
let calls: Call[];
let root: { render(node: unknown): void; unmount(): void } | undefined;
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const wait = (ms: number) => step(() => {}, ms);
const leave = () => step(() => root!.unmount());
/** The requests to that store that are neither answered nor ended. */
const stillOpen = (store: { url: string }) => calls.filter(call => call.url.startsWith(store.url) && !call.answered && !call.signal?.aborted);
function startSilentStore() {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', (url: string, { signal }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
    const call: Call = { url, signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }) };
    calls.push(call);
  }));
  root = createRoot(document.createElement('div'));
}
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; vi.useRealTimers(); });
const storeA = { url: 'https://a.test', token: 'a' } as Session, storeB = { url: 'https://b.test', token: 'b' } as Session;
let shown: ReturnType<typeof useCustomerOrders>;
function Probe({ session, id }: { session: Session; id: string | null }) { shown = useCustomerOrders(session, id, englishT); return null; }
const show = (session: Session, id: string | null) => step(() => root!.render(createElement(Probe, { session, id })));

it('orders the store never answers end in the notice at 10 seconds, never in "no orders"', async () => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    startSilentStore();
    await show(storeA, 'c1');
    await wait(9_999);
    expect(shown).toEqual({});
    expect(stillOpen(storeA)).toHaveLength(1);
    await wait(1);
    // The sheet says "no orders" only when `orders` is set.
    expect(shown).toEqual({ notice: { text: "Can't load the store's orders.", retry: true } });
    expect(stillOpen(storeA)).toHaveLength(0);
    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  } finally { process.off('unhandledRejection', unhandled); }
});

it('the orders read ends with its customer, its session and the sheet, and shows nothing for it', async () => {
  startSilentStore();
  await show(storeA, 'c1');
  await show(storeA, 'c2');
  expect(calls.map(call => call.signal?.aborted)).toEqual([true, false]);
  expect(shown).toEqual({});
  await show(storeB, 'c2');
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await calls[2].answer({ data: { customer: { orders: { items: [], totalItems: 0 } } } });
  expect(shown).toEqual({ orders: [] });
  await show(storeB, 'c3');
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});
