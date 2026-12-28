// @vitest-environment happy-dom
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createVendureConnector } from '@tallyui/connector-vendure';
import type { StoreSettings } from '@tallyui/core';
import { Window } from 'happy-dom';
import { act } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createPaymentDrivers, type PaymentDrivers } from './payment-drivers';
import { parseTenderMethods, settlesLater } from './tender-methods';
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
beforeAll(async () => {
  pos = await import('@tallyui/pos');
  ui = await import('@tallyui/components');
});

const settings: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000, '1': 190_000 } };
const products = [{ id: 'mug', name: 'Mug', variants: [{ id: '11', name: 'Mug', sku: 'MUG', price: 800, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: '1' } }] }];
const methods = parseTenderMethods({ paymentMethods: [
  { code: 'cash', kind: 'cash', name: 'Cash' },
  { code: 'stripe-terminal', kind: 'card', name: 'Reader', capture: { mode: 'server', provider: 'stripe_terminal' } },
] }, 10)!;
let sale: ReturnType<Pos['useSale']>;
let drivers: PaymentDrivers;
let root: ReturnType<typeof createRoot>, host: HTMLElement;
const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (id: string) => act(async () => byId(id)!.click());
const LINES = '[data-testid$="-sent-later"], [data-testid$="-needs-connection"], [data-testid$="-offline"]';

function Till({ offline }: { offline?: boolean }) {
  sale = pos.useSale(settings, { registerId: 'register-1', cashierRef: 'cashier', paymentMethods: methods,
    capabilities: { orderCreate: 10, register: 3 } });
  const { state, dispatch } = ui.useTender(sale, methods);
  return <ui.TenderPane sale={sale} state={state} dispatch={dispatch} methods={methods} drivers={drivers}
    offline={offline} settlesLater={settlesLater} />;
}

const render = (offline?: boolean) => act(async () => root.render(
  <pos.TaxProvider {...pos.taxProviderProps(settings)}><Till offline={offline} /></pos.TaxProvider>,
));

const request = vi.fn(() => { throw new Error('the tender pane made a request'); });

/** The pane open on one mug, €9.52, with a reader chosen. */
async function tender(offline?: boolean) {
  await render(offline);
  const traits = createVendureConnector({ pricesIncludeTax: false }).traits.product;
  await act(async () => { sale.add(pos.catalogueEntries(products, traits)[0], traits); });
  await act(async () => { sale.startTender('cash'); });
}

beforeEach(async () => {
  request.mockClear();
  vi.stubGlobal('fetch', request);
  host = document.createElement('div');
  root = createRoot(host);
  const baseUrl = 'https://store.test';
  drivers = createPaymentDrivers({ context: () => ({ connectorId: 'vendure', baseUrl, headers: {} }),
    liveOrder: () => sale.order, legs: terminalLegStore({ url: baseUrl }, new Window().localStorage) });
  await pos.driverForMethod(drivers, methods[1])!.connect!({ id: 'tmr_X', label: 'Reader', transport: 'network' }, null);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  expect(request).not.toHaveBeenCalled();
});

it('C1 offline: the card reader needs a connection and stays pressable, cash is sent later', async () => {
  await tender(true);
  expect(byId('tender-offline')?.textContent).toBe('Offline');
  expect(byId('tender-method-stripe-terminal-needs-connection')?.textContent).toBe('Needs a connection');
  expect(byId('tender-method-stripe-terminal-sent-later')).toBeNull();
  expect(byId('tender-method-cash-sent-later')?.textContent).toBe('Sent when back onlineStore may refuse');
  expect(byId('tender-method-cash-needs-connection')).toBeNull();
  expect(byId('tender-method-stripe-terminal')!.getAttribute('aria-selected')).toBe('false');
  await press('tender-method-stripe-terminal');
  expect(byId('tender-method-stripe-terminal')!.getAttribute('aria-selected')).toBe('true');
});

it('C2 online: no tile and no heading says offline', async () => {
  await tender();
  expect(byId('tender-method-stripe-terminal')).not.toBeNull();
  expect(byId('tender-offline')).toBeNull();
  expect(host.querySelectorAll(LINES)).toHaveLength(0);
});

it('C3 coming back online takes the lines away and keeps the typed amount', async () => {
  await tender(true);
  for (const key of ['5', '0', '0']) await press(`tender-keypad-key-${key}`);
  expect(byId('tender-entry-amount')?.textContent).toBe('€5.00');
  expect(host.querySelectorAll(LINES)).toHaveLength(3);
  await render(false);
  expect(byId('tender-entry-amount')?.textContent).toBe('€5.00');
  expect(host.querySelectorAll(LINES)).toHaveLength(0);
});
