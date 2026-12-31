// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createVendureConnector } from '@tallyui/connector-vendure';
import type { StoreSettings } from '@tallyui/core';
import { act, useState } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { APP_CATALOGUES } from './app-strings';
import { saveCartColumns } from './cart-columns-setting';
import { DEMO_INFO } from './demo/store';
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
let pos: Pos, ui: typeof import('@tallyui/components'), db: typeof import('./orders-db');
let SaleCart: typeof import('./sale-cart').SaleCart, PortalHost: typeof import('@tallyui/primitives').PortalHost;
beforeAll(async () => {
  pos = await import('@tallyui/pos');
  ui = await import('@tallyui/components');
  db = await import('./orders-db');
  ({ SaleCart } = await import('./sale-cart'));
  ({ PortalHost } = await import('@tallyui/primitives'));
});

const settings: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000, '1': 190_000 } };
const paymentMethods = parseTenderMethods(DEMO_INFO, 10)!;
const cashierRef = 'cashier', registerId = 'register-1';
const traits = createVendureConnector({ pricesIncludeTax: false }).traits.product;
const products = [['mug', '11', 'Mug'], ['apron', '12', 'Apron']].map(([id, variantId, name]) => ({ id, name, variants: [
  { id: variantId, name, sku: name.toUpperCase(), price: 800, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: '1' } },
] }));
const splitRefused = 'Remove the line’s fixed discount before splitting it';
let store: Awaited<ReturnType<typeof db.openOrderStore>>, register: NonNullable<ReturnType<typeof db.registerCollections>>;
let drafts: NonNullable<ReturnType<typeof db.orderDrafts>>, session: Awaited<ReturnType<Pos['openSession']>>;
let host: HTMLElement, root: ReturnType<typeof createRoot>, sale: ReturnType<Pos['useSale']>;
let checkoutRefused: string;
const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (id: string) => act(async () => byId(id)!.click());
const alerts = () => Array.from(host.querySelectorAll('[role="alert"]'), el => el.textContent);
const addProduct = (index: number) => sale.add(pos.catalogueEntries(products, traits)[index], traits);

function Till({ overrides }: { overrides?: Partial<typeof sale> }) {
  sale = pos.useSale(settings, { registerId, cashierRef, capabilities: { orderCreate: 10, register: 3 }, drafts,
    orders: store.orders, paymentMethods, session: { id: session.id, sessions: register.sessions } });
  const [payError, setPayError] = useState<string>();
  return <ui.ShortcutProvider>
    <SaleCart sale={overrides ? { ...sale, ...overrides } : sale} canEditPrice={false} taxClasses={[]}
      onCheckout={() => setPayError(checkoutRefused)} payError={payError} />
    <PortalHost />
  </ui.ShortcutProvider>;
}

async function renderCart(overrides?: Partial<typeof sale>) {
  await act(async () => root.render(
    <pos.TaxProvider {...pos.taxProviderProps(settings)}>
      <ui.I18nProvider locale="en" resources={APP_CATALOGUES}>
        <pos.CurrencyProvider currencyCode="EUR" locale="en-IE">
          <Till overrides={overrides} />
        </pos.CurrencyProvider>
      </ui.I18nProvider>
    </pos.TaxProvider>,
  ));
}

beforeEach(async () => {
  const name = `refusal-${crypto.randomUUID()}`;
  store = await db.openOrderStore(name, 'web');
  register = db.registerCollections(store.orders)!;
  drafts = db.orderDrafts(store.orders)!;
  session = await pos.openSession(register.sessions, { registerId, expectedFloatMinor: null, countedFloatMinor: 10000,
    openedBy: cashierRef, businessDay: { year: 2026, month: 12, day: 1 }, storeKey: name });
  saveCartColumns({ quantity: { split: true } });
  checkoutRefused = 'Checkout was refused';
  host = document.createElement('div');
  root = createRoot(host);
  await renderCart();
  await act(async () => { addProduct(0); });
  await act(async () => { sale.setQuantity(sale.order.lineItems[0].id, 2); });
  await act(async () => { sale.applyDiscount(sale.order.lineItems[0].id, { type: 'fixed', value: 100 }); });
  expect(sale.order.lineItems).toMatchObject([{ quantity: 2, discounts: [{ type: 'fixed' }] }]);
  expect(alerts()).toEqual([]);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await store.close();
});

async function refuseSplit() {
  await press('cart-line-split');
  expect(alerts()).toEqual([splitRefused]);
}

it('r1 shows only why checkout was refused after a refused split', async () => {
  await refuseSplit();
  await press('checkout');
  expect(alerts()).toEqual([checkoutRefused]);
});

it('r2 shows the sale error and the checkout refusal, and the same words once', async () => {
  const other = pos.PARTIAL_UNRESOLVED;
  await renderCart({ error: other });
  await press('checkout');
  expect(alerts()).toEqual([other, checkoutRefused]);
  checkoutRefused = other;
  await press('checkout');
  expect(alerts()).toEqual([other]);
});

it('r3 drops the refusal when a new sale starts', async () => {
  await refuseSplit();
  const { id } = sale.order;
  await act(async () => { expect(sale.newSale()).toBeNull(); });
  expect(sale.order.id).not.toBe(id);
  expect(alerts()).toEqual([]);
});

it('r4 drops the refusal when a product is added', async () => {
  await refuseSplit();
  const { id } = sale.order;
  await act(async () => { addProduct(1); });
  expect(sale.order).toMatchObject({ id, lineItems: [{ name: 'Mug' }, { name: 'Apron' }] });
  expect(alerts()).toEqual([]);
});

it('r5 keeps a refusal that lands together with a change of the cart', async () => {
  await refuseSplit();
  await act(async () => {
    sale.setQuantity(sale.order.lineItems[0].id, 3);
    byId('cart-line-split')!.click();
  });
  expect(sale.order.lineItems).toMatchObject([{ quantity: 3 }]);
  expect(alerts()).toEqual([splitRefused]);
});

it('r6 keeps the refusal when the cart is only rendered again', async () => {
  await refuseSplit();
  const { order } = sale;
  await renderCart();
  expect(sale.order).toBe(order);
  expect(alerts()).toEqual([splitRefused]);
});
