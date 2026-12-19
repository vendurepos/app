// @vitest-environment happy-dom
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createVendureConnector } from '@tallyui/connector-vendure';
import type { StoreSettings } from '@tallyui/core';
import { Window } from 'happy-dom';
import { act, createElement, Fragment } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { createPaymentDrivers, type PaymentDrivers } from './payment-drivers';
import { UNKNOWN_READER_ID } from '../lib/server-terminal-client';
import { parseTenderMethods } from './tender-methods';
import { terminalLegStore } from './terminal-legs';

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
let pos: Pos, ui: typeof import('@tallyui/components');
let ReaderUnknownNotice: typeof import('./reader-unknown-notice')['ReaderUnknownNotice'];
beforeAll(async () => {
  pos = await import('@tallyui/pos');
  ui = await import('@tallyui/components');
  ({ ReaderUnknownNotice } = await import('./reader-unknown-notice'));
});

const settings: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000, '1': 190_000 } };
const products = [{ id: 'mug', name: 'Mug', variants: [{ id: '11', name: 'Mug', sku: 'MUG', price: 800, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: '1' } }] }];
const methods = parseTenderMethods({ paymentMethods: [
  { code: 'cash', kind: 'cash', name: 'Cash' },
  { code: 'stripe-terminal', kind: 'card', name: 'Reader', capture: { mode: 'server', provider: 'stripe_terminal' } },
] }, 10)!;
let sale: ReturnType<Pos['useSale']>;
function Till({ drivers }: { drivers: PaymentDrivers }) {
  sale = pos.useSale(settings, { registerId: 'register-1', cashierRef: 'cashier', capabilities: { orderCreate: 10, register: 3 } });
  const { state, dispatch } = ui.useTender(sale, methods);
  return createElement(Fragment, null, createElement(ReaderUnknownNotice, { order: sale.order, drivers, t: englishT }),
    createElement(ui.TenderPane, { sale, state, dispatch, methods, drivers }));
}

const baseUrl = 'https://store.test';
async function connectedRegistry(readerId: string) {
  const drivers = createPaymentDrivers({ context: () => ({ connectorId: 'vendure', baseUrl, headers: {} }),
    liveOrder: () => sale.order, legs: terminalLegStore({ url: baseUrl }, new Window().localStorage) });
  await pos.driverForMethod(drivers, methods[1])!.connect!({ id: readerId, label: readerId, transport: 'network' }, null);
  return drivers;
}

const host = document.createElement('div');
const root = createRoot(host);
const render = (drivers: PaymentDrivers) => act(async () => root.render(createElement(pos.TaxProvider,
  pos.taxProviderProps(settings) as Parameters<Pos['TaxProvider']>[0], createElement(Till, { drivers }))));
const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (id: string) => {
  const button = byId(id);
  expect(button, id).not.toBeNull();
  expect(button!.getAttribute('aria-disabled')).not.toBe('true');
  await act(async () => button!.click());
};
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('u1: a held leg after the registry is rebuilt without its record: notice, Check sends nothing, Void cancels under UNKNOWN_READER_ID and the sale is payable again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/collect')) return Response.json({ paymentIntentId: 'pi_9', state: 'pending' });
    throw new TypeError('offline');
  });
  await render(await connectedRegistry('tmr_X'));
  const traits = createVendureConnector({ pricesIncludeTax: false }).traits.product;
  await act(async () => { sale.add(pos.catalogueEntries(products, traits)[0], traits); });
  await act(async () => { sale.startTender('cash'); });
  const total = sale.order.totalMinor;
  expect(total).toBe(952);
  await press('tender-method-stripe-terminal');
  await press('tender-take');
  await advance(5000);
  expect(sale.order.payments).toMatchObject([{ paymentIntentId: 'pi_9', amountMinor: total }]);
  const { id } = sale.order.payments[0];
  const heldVoid = `tender-leg-${id}-held-void`;
  expect(byId(heldVoid)).not.toBeNull();
  expect(byId('terminal-reader-unknown')).toBeNull();

  await render(await connectedRegistry('tmr_Y'));
  expect(byId('terminal-reader-unknown')?.textContent).toBe("We can't tell which reader took this payment. Void it here, or check it in Stripe.");
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  await press(`tender-leg-${id}-check`);
  await advance(5000);
  expect(fetch).not.toHaveBeenCalled();
  expect(byId(heldVoid)).not.toBeNull();

  fetch.mockImplementation(async url => {
    if (String(url).endsWith('/cancel')) return Response.json({ paymentIntentId: 'pi_9', state: 'cancelled' });
    throw new TypeError('offline');
  });
  await press(heldVoid);
  await advance(5000);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/cancel`);
  expect(JSON.parse(init!.body as string)).toStrictEqual({ methodId: 'stripe-terminal', readerId: UNKNOWN_READER_ID, paymentIntentId: 'pi_9', clientPaymentId: id });
  expect(init!.body).not.toMatch(/tmr_X|tmr_Y/);
  expect(pos.legStatus(sale.order.payments.find(leg => leg.id === id)!)).toBe('voided');
  expect(sale.order.balanceDueMinor).toBe(total);
  expect(byId('terminal-reader-unknown')).toBeNull();
  expect(byId('tender-take')).not.toBeNull();
  expect(byId('tender-take')!.getAttribute('aria-disabled')).not.toBe('true');
});
