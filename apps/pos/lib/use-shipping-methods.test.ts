// @vitest-environment happy-dom
import type { ServerCapabilities } from '@tallyui/core';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_INFO } from './demo/store';
import { defaultStore, sessionKey, type Session } from './session';
import { SHIPPING_METHODS_KEY, useShippingMethods } from './use-shipping-methods';
import { TENDER_METHODS_KEY, useTenderMethods } from './use-tender-methods';

vi.mock('./use-app-t', () => ({ useAppT: () => (key: string) => key }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session: Session = {
  url: 'http://127.0.0.1:1', email: 'cashier@example.com', token: 'test-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
  stock: { trackInventory: true, outOfStockThreshold: 2 },
};
const shippingKey = `${SHIPPING_METHODS_KEY}:${sessionKey(session)}`;
const tenderKey = `${TENDER_METHODS_KEY}:${sessionKey(session)}`;
const methods = [
  { id: 'standard-shipping', label: 'Standard shipping' },
  { id: 'express-shipping', label: 'Express shipping' },
];
const fetchMock = vi.fn<typeof fetch>();
const answer = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
let root: { render(node: unknown): void; unmount(): void } | undefined;
let results: ReturnType<typeof useShippingMethods>[];

function ShippingProbe({ capabilities }: { capabilities: ServerCapabilities }) {
  results.push(useShippingMethods(session, capabilities));
  return null;
}
function TenderProbe({ capabilities }: { capabilities: ServerCapabilities }) {
  useTenderMethods(session, capabilities);
  return null;
}
async function render(Probe = ShippingProbe) {
  root ??= createRoot(document.createElement('div'));
  const capabilities = { orderCreate: 10, register: 1 };
  await act(async () => root!.render(createElement(Probe, { capabilities })));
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
  defaultStore().removeItem(shippingKey);
  defaultStore().removeItem(tenderKey);
  fetchMock.mockReset().mockImplementation(() => answer(DEMO_INFO));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

describe('useShippingMethods', () => {
  it('M1 returns the demo shipping methods as ids and labels', async () => {
    expect(await render()).toEqual(methods);
  });

  it('M2 clears stored methods when shippingMethods is missing, including on a later offline mount', async () => {
    expect(await render()).toEqual(methods);
    fetchMock.mockImplementation(() => answer({ paymentMethods: DEMO_INFO.paymentMethods }));
    expect(await render()).toBeUndefined();
    unmount();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await render()).toBeUndefined();
    expect(results[0]).toBeUndefined();
  });

  it('M3 drops invalid entries and keeps the first name for a repeated id', async () => {
    fetchMock.mockImplementation(() => answer({ shippingMethods: [
      { name: 'Missing' }, { id: '', name: 'Empty' }, { id: 'x'.repeat(65), name: 'Long' },
      { id: 1, name: 'Number' }, { id: 'blank', name: '' },
      { id: 'post', name: 'Post' }, { id: 'post', name: 'Duplicate' },
    ] }));
    expect(await render()).toEqual([{ id: 'post', label: 'Post' }]);
  });

  it('M4 starts a fresh offline mount with the stored list', async () => {
    expect(await render()).toEqual(methods);
    unmount();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await render()).toEqual(methods);
    expect(results[0]).toEqual(methods);
  });

  it('M5 replaces the stored list with an empty list, including on a later offline mount', async () => {
    expect(await render()).toEqual(methods);
    fetchMock.mockImplementation(() => answer({ shippingMethods: [] }));
    expect(await render()).toBeUndefined();
    unmount();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await render()).toBeUndefined();
    expect(results[0]).toBeUndefined();
  });

  it('M6 returns the same array on an identical second read', async () => {
    const first = await render();
    expect(first).toEqual(methods);
    expect(await render()).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("M7 keeps each hook's stored list intact when reading the other", async () => {
    await render(TenderProbe);
    const tender = JSON.stringify(DEMO_INFO.paymentMethods);
    expect(defaultStore().getItem(tenderKey)).toBe(tender);
    fetchMock.mockImplementation(() => answer({ shippingMethods: DEMO_INFO.shippingMethods, paymentMethods: [] }));
    expect(await render()).toEqual(methods);
    expect(defaultStore().getItem(tenderKey)).toBe(tender);
    const shipping = JSON.stringify(DEMO_INFO.shippingMethods);
    expect(defaultStore().getItem(shippingKey)).toBe(shipping);
    fetchMock.mockImplementation(() => answer({ shippingMethods: [], paymentMethods: [] }));
    await render(TenderProbe);
    expect(defaultStore().getItem(tenderKey)).toBe('[]');
    expect(defaultStore().getItem(shippingKey)).toBe(shipping);
  });

  it('M8 keeps the stored tender list when a body has no paymentMethods', async () => {
    await render(TenderProbe);
    fetchMock.mockImplementation(() => answer({ shippingMethods: DEMO_INFO.shippingMethods }));
    await render(TenderProbe);
    expect(defaultStore().getItem(tenderKey)).toBe(JSON.stringify(DEMO_INFO.paymentMethods));
  });

  it('M9 keeps the list when shippingMethods is not an array', async () => {
    expect(await render()).toEqual(methods);
    fetchMock.mockImplementation(() => answer({ shippingMethods: 'none' }));
    expect(await render()).toEqual(methods);
  });
});
