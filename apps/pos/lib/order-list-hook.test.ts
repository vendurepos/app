// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { VendureOrder } from '@tallyui/connector-vendure';
import { englishT } from './__fixtures__/app-t-en';
import { useOrderList, type OrderListQuery } from './order-list';
import type { Session } from './session';

// app#1496, app#1497: the hook rendered for real, against a store that answers only when told to.
type Call = { signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void> };
let calls: Call[];
let root: { render(node: unknown): void; unmount(): void } | undefined;
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const wait = (ms: number) => step(() => {}, ms);
/** The requests that are neither answered nor ended. */
const stillOpen = () => calls.filter(call => !call.answered && !call.signal?.aborted);
/** `deaf`: requests ignore their signal, so an answer can still arrive after the abort. */
function startSilentStore(deaf = false) {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (!deaf && signal?.aborted) stop();
    else if (!deaf) signal?.addEventListener('abort', stop);
    const call: Call = { signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }) };
    calls.push(call);
  }));
  root = createRoot(document.createElement('div'));
}
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

const order: VendureOrder = {
  id: 'o1', code: 'AB12', state: 'PaymentSettled', active: false, orderPlacedAt: '2026-11-17T03:00:00.000Z',
  updatedAt: '2026-11-18T03:00:00.000Z', currencyCode: 'EUR', totalQuantity: 1, total: 800, totalWithTax: 952,
  customer: null, lines: [], shippingLines: [], surcharges: [], subTotal: 800, subTotalWithTax: 952, shipping: 0, shippingWithTax: 0,
  taxSummary: [], discounts: [], couponCodes: [], payments: [],
};
const session = { url: 'https://a.test', token: 'a', moneyPrecision: 2, settings: { currency: 'EUR' } } as Session;
const failed = { text: "Can't load the store's orders.", retry: true };
let list: ReturnType<typeof useOrderList>;
function ListProbe({ query, open }: { query: OrderListQuery; open: boolean }) { list = useOrderList(session, open, query, 'UTC', englishT); return null; }
const show = (search = '', open = true) => step(() => root!.render(createElement(ListProbe, { query: { search, filters: {} }, open })));
const page = (ids: string[], totalItems = ids.length) => ({ data: { orders: { totalItems, items: ids.map(id => ({ ...order, id })) } } });
const ids = () => list.orders.map(row => row.id);

it('a first page the store never answers ends in the notice at 10 seconds, and the retry reads again', async () => {
  startSilentStore();
  await show();
  await wait(9_999);
  expect(list).toMatchObject({ loading: true, notice: null });
  await wait(1);
  expect(list).toMatchObject({ loading: false, notice: failed });
  expect(stillOpen()).toHaveLength(0);
  await step(() => list.reload());
  expect(calls).toHaveLength(2);
  await calls[1].answer(page(['o1']));
  expect(ids()).toEqual(['o1']);
  expect(list).toMatchObject({ loading: false, notice: null });
});

it('a later page the store never answers ends in the notice at 10 seconds, keeps the rows, and can be read again', async () => {
  startSilentStore();
  await show();
  await calls[0].answer(page(['o1'], 2));
  await step(() => list.loadMore());
  await wait(9_999);
  expect(list).toMatchObject({ loading: true, notice: null });
  await wait(1);
  expect(list).toMatchObject({ loading: false, notice: failed, hasMore: true });
  expect(ids()).toEqual(['o1']);
  await step(() => list.loadMore());
  expect(calls).toHaveLength(3);
  await calls[2].answer(page(['o2'], 2));
  expect(ids()).toEqual(['o1', 'o2']);
  expect(list).toMatchObject({ loading: false, notice: null, hasMore: false });
});

it('after a search whose first page fails, Load more is not offered and asks for nothing; Retry reads the first page (#1496)', async () => {
  startSilentStore();
  await show();
  await calls[0].answer(page(['o1'], 100));
  expect(list.hasMore).toBe(true);
  await show('ann');
  await wait(300);
  await wait(10_000);
  expect(list).toMatchObject({ loading: false, notice: failed, hasMore: false });
  expect(ids()).toEqual(['o1']);
  expect(calls).toHaveLength(2);
  await step(() => list.loadMore());
  expect(calls).toHaveLength(2);
  await step(() => list.reload());
  expect(calls).toHaveLength(3);
  await calls[2].answer(page(['a1', 'a2'], 3));
  expect(ids()).toEqual(['a1', 'a2']);
  expect(list).toMatchObject({ loading: false, notice: null, hasMore: true });
});

it('a new search ends the older request, and a late answer to it changes nothing', async () => {
  startSilentStore(true);
  await show();
  await calls[0].answer(page(['o1']));
  await show('a');
  await wait(300);
  expect(calls).toHaveLength(2);
  expect(calls[1].signal?.aborted).toBe(false);
  await show('ab');
  expect(calls[1].signal?.aborted).toBe(true);
  await wait(300);
  expect(calls).toHaveLength(3);
  expect(calls[2].signal?.aborted).toBe(false);
  await calls[1].answer(page(['old']));
  expect(list).toMatchObject({ loading: true, notice: null });
  expect(ids()).toEqual(['o1']);
  await calls[2].answer(page(['new']));
  expect(ids()).toEqual(['new']);
  expect(list).toMatchObject({ loading: false, notice: null });
});

it('a second request for the next page ends the first, so one is open at a time', async () => {
  startSilentStore();
  await show();
  await calls[0].answer(page(['o1'], 2));
  const { loadMore } = list;
  await step(() => { loadMore(); loadMore(); });
  expect(calls.slice(1).map(call => call.signal?.aborted)).toEqual([true, false]);
  expect(list).toMatchObject({ loading: true, notice: null });
});

it('the list read ends when the panel closes and on unmount', async () => {
  startSilentStore();
  await show();
  expect(stillOpen()).toHaveLength(1);
  await show('', false);
  expect(stillOpen()).toHaveLength(0);
  await show();
  expect(stillOpen()).toHaveLength(1);
  await step(() => root!.unmount());
  expect(stillOpen()).toHaveLength(0);
});
