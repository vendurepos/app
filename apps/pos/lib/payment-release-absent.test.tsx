// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createVendureConnector } from '@tallyui/connector-vendure';
import type { StoreSettings } from '@tallyui/core';
import { Window } from 'happy-dom';
import { act } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createPaymentDrivers, type PaymentDrivers } from './payment-drivers';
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
let PortalHost: typeof import('@tallyui/primitives').PortalHost;
beforeAll(async () => {
  pos = await import('@tallyui/pos');
  ui = await import('@tallyui/components');
  ({ PortalHost } = await import('@tallyui/primitives'));
});

const settings: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000, '1': 190_000 } };
const products = [{ id: 'mug', name: 'Mug', variants: [{ id: '11', name: 'Mug', sku: 'MUG', price: 800, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: '1' } }] }];
const methods = parseTenderMethods({ paymentMethods: [
  { code: 'cash', kind: 'cash', name: 'Cash' },
  { code: 'stripe-terminal', kind: 'card', name: 'Reader', capture: { mode: 'server', provider: 'stripe_terminal' } },
] }, 10)!;
let sale: ReturnType<Pos['useSale']>;
let root: ReturnType<typeof createRoot>, host: HTMLElement;
const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function Till({ drivers, control }: { drivers?: PaymentDrivers; control: boolean }) {
  sale = pos.useSale(settings, { registerId: 'register-1', cashierRef: 'cashier', paymentMethods: methods,
    capabilities: { orderCreate: 10, register: 3 } });
  const { state, dispatch } = ui.useTender(sale, methods);
  if (!drivers) return null;
  return <>
    <ui.TenderPane sale={sale} state={state} dispatch={dispatch} methods={methods} drivers={drivers}
      percentSplit completeOnPaid onOpenReaderSettings={() => {}} {...(control ? { approveRelease: async () => null } : {})} />
    <PortalHost />
  </>;
}

async function tender(mode: 'authorized' | 'control' | 'held') {
  host = document.createElement('div');
  root = createRoot(host);
  const baseUrl = 'https://store.test';
  const drivers = createPaymentDrivers({ context: () => ({ connectorId: 'vendure', baseUrl, headers: {} }),
    liveOrder: () => sale.order, legs: terminalLegStore({ url: baseUrl }, new Window().localStorage) });
  await pos.driverForMethod(drivers, methods[1])!.connect!({ id: 'tmr_X', label: 'Reader', transport: 'network' }, null);
  const render = (registry?: PaymentDrivers) => act(async () => root.render(
    <pos.TaxProvider {...pos.taxProviderProps(settings)}>
      <Till drivers={registry} control={mode === 'control'} />
    </pos.TaxProvider>,
  ));
  await render();
  const traits = createVendureConnector({ pricesIncludeTax: false }).traits.product;
  await act(async () => { sale.add(pos.catalogueEntries(products, traits)[0], traits); });
  await act(async () => { sale.startTender('cash'); });
  if (mode !== 'held') await act(async () => {
    sale.addTender({ method: 'external', methodId: 'stripe-terminal', amountMinor: 952, captureMode: 'server', status: 'authorized' });
  });
  const before = structuredClone(sale.order.payments);
  await render(drivers);
  return before;
}

afterEach(() => {
  if (root) act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('p1 tells the cashier only a manager can release an authorization and leaves it alone', async () => {
  const request = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', request);
  const before = await tender('authorized');
  expect(before).toMatchObject([{ methodId: 'stripe-terminal', status: 'authorized', amountMinor: 952 }]);
  const leg = `tender-leg-${before[0].id}`;
  expect(byId(`${leg}-release-needs-manager`)?.textContent).toContain('Only a manager can release this payment');
  expect(byId(`${leg}-manager-release`)).toBeNull();
  expect(host.querySelector('[data-testid^="payment-release-dialog"]')).toBeNull();
  expect(sale.order.payments).toStrictEqual(before);
  expect(request).not.toHaveBeenCalled();
});

// The store has no approval for a payment release yet. Remove this test when it does.
it('p2 renders TenderPane without approveRelease at the till', () => {
  const index = readFileSync(resolve(__dirname, '../components/till-screen.tsx'), 'utf8');
  const panes = index.match(/<TenderPane\b[\s\S]*?\/>/g);
  expect(panes).toBeTruthy();
  for (const pane of panes!) expect(pane).not.toContain('approveRelease');
});

it('p3 offers release on the same authorization when approval is supplied', async () => {
  vi.stubGlobal('fetch', vi.fn());
  const [leg] = await tender('control');
  expect(byId(`tender-leg-${leg.id}-manager-release`)).not.toBeNull();
});

it('p4 keeps Void on a held Stripe payment without the manager notice', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/collect')) return Response.json({ paymentIntentId: 'pi_9', state: 'pending' });
    throw new TypeError('offline');
  });
  await tender('held');
  await act(async () => byId('tender-method-stripe-terminal')!.click());
  await act(async () => byId('tender-take')!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(sale.order.payments).toMatchObject([{ paymentIntentId: 'pi_9', amountMinor: 952 }]);
  const leg = `tender-leg-${sale.order.payments[0].id}`;
  expect(byId(`${leg}-held-void`)).not.toBeNull();
  expect(byId(`${leg}-release-needs-manager`)).toBeNull();
});
