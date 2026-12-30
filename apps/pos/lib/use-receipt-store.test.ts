// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultStore, sessionKey, type Session } from './session';
import { RECEIPT_STORE_KEY, useReceiptStore, type ReceiptStore } from './use-receipt-store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session: Session = {
  url: 'http://127.0.0.1:1', email: 'cashier@example.com', token: 'test-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
  stock: { trackInventory: true, outOfStockThreshold: 2 },
};
const full = { v: 1, name: 'Corner Shop', address: '1 High Street\nLondon', phone: '020 7946 0000' };
const shop: ReceiptStore = { storeName: 'Corner Shop', storeAddress: '1 High Street\nLondon\n020 7946 0000' };
const nothing: ReceiptStore = { storeName: session.url };
const fetchMock = vi.fn<typeof fetch>();
const answer = (body: unknown) => fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(body))));
const offline = () => fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
let root: { render(node: unknown): void; unmount(): void } | undefined;
let results: ReceiptStore[];

function Probe({ capabilities }: { capabilities: { orderCreate: number; register: number } }) {
  results.push(useReceiptStore(session, capabilities));
  return null;
}
async function render() {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe, { capabilities: { orderCreate: 10, register: 1 } })));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return results.at(-1);
}
function unmount() {
  act(() => root?.unmount());
  root = undefined;
  results = [];
}

beforeEach(() => {
  results = [];
  defaultStore().removeItem(`${RECEIPT_STORE_KEY}:${sessionKey(session)}`);
  fetchMock.mockReset();
  answer({ receiptStore: full });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

describe('useReceiptStore', () => {
  it('S1 returns the name, and the address with the phone under it', async () => {
    expect(await render()).toStrictEqual(shop);
  });

  it.each([
    ['address only', { v: 1, name: '', address: '1 High Street', phone: '' }, { ...nothing, storeAddress: '1 High Street' }],
    ['phone only', { v: 1, name: '', address: '', phone: '020 7946 0000' }, { ...nothing, storeAddress: '020 7946 0000' }],
    ['name only', { v: 1, name: ' Corner Shop ', address: '', phone: '' }, { storeName: 'Corner Shop' }],
    ['all empty', { v: 1, name: '', address: '', phone: '' }, nothing],
    ['all missing', { v: 1 }, nothing],
  ])('S2 %s', async (_, receiptStore, expected) => {
    answer({ receiptStore });
    expect(await render()).toStrictEqual(expected);
  });

  it('S3 trims the lines and drops blank ones', async () => {
    answer({ receiptStore: { ...full, address: '  1 High Street \r\n \r\n\n London\n', phone: ' 020 7946 0000 ' } });
    expect(await render()).toStrictEqual(shop);
  });

  it('S4 shows the last value kept on an offline start', async () => {
    await render();
    unmount();
    offline();
    expect(await render()).toStrictEqual(shop);
    expect(results[0]).toStrictEqual(shop);
  });

  it.each([
    ['S5 an answer with every field empty', { receiptStore: { v: 1, name: '', address: '', phone: '' } }],
    ['S6 an answer without receiptStore (an older plugin)', { coupons: true }],
  ])('%s clears the kept value, also for the next offline start', async (_, body) => {
    expect(await render()).toStrictEqual(shop);
    answer(body);
    expect(await render()).toStrictEqual(nothing);
    unmount();
    offline();
    expect(await render()).toStrictEqual(nothing);
    expect(results[0]).toStrictEqual(nothing);
  });

  it.each([
    ['v: 2', { ...full, v: 2 }], ['an array', [full]], ['non-string fields', { v: 1, name: 1, address: ['1 High Street'], phone: 20 }],
  ])("S7 %s gives the store's url and no address", async (_, receiptStore) => {
    expect(await render()).toStrictEqual(shop);
    answer({ receiptStore });
    expect(await render()).toStrictEqual(nothing);
  });

  it('S8 returns the same object on the same answer', async () => {
    const first = await render();
    expect(first).toStrictEqual(shop);
    expect(await render()).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
