// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { StoreSettings } from '@tallyui/core';
import { act } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { APP_CATALOGUES } from './app-strings';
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

const settings: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000 } };
const paymentMethods = parseTenderMethods(DEMO_INFO, 10)!;
const cashierRef = 'cashier', registerId = 'register-1', at = '2026-12-01T10:00:00.000Z';
const enteredPayment = { paymentId: '1796119200000-1', registerId, method: 'external', methodId: 'card-terminal', amountMinor: 452, at } as const;
let store: Awaited<ReturnType<typeof db.openOrderStore>>, register: NonNullable<ReturnType<typeof db.registerCollections>>;
let drafts: NonNullable<ReturnType<typeof db.orderDrafts>>, session: Awaited<ReturnType<Pos['openSession']>>;
let host: HTMLElement, root: ReturnType<typeof createRoot>, sale: ReturnType<Pos['useSale']>;
const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (id: string) => act(async () => byId(id)!.click());
const alertId = 'cart-entered-payment', taken = `${alertId}-taken`, notTaken = `${alertId}-not-taken`;

function Till({ seed, overrides, locked }: { seed: boolean; overrides?: Partial<typeof sale>; locked?: boolean }) {
  sale = pos.useSale(settings, { registerId, cashierRef, capabilities: { orderCreate: 10, register: 3 }, drafts,
    orders: store.orders, paymentMethods, session: { id: session.id, sessions: register.sessions } });
  if (seed) return null;
  return <ui.ShortcutProvider>
    <SaleCart sale={overrides ? { ...sale, ...overrides } : sale} locked={locked} canEditPrice={false} taxClasses={[]}
      onCheckout={() => sale.startTender('cash')} />
    <PortalHost />
  </ui.ShortcutProvider>;
}

async function renderCart(overrides?: Partial<typeof sale>, locked = false, seed = false) {
  await act(async () => root.render(
    <pos.TaxProvider {...pos.taxProviderProps(settings)}>
      <ui.I18nProvider locale="en" resources={APP_CATALOGUES}>
        <pos.CurrencyProvider currencyCode="EUR" locale="en-IE">
          <Till key={seed ? 'first' : 'restart'} seed={seed} overrides={overrides} locked={locked} />
        </pos.CurrencyProvider>
      </ui.I18nProvider>
    </pos.TaxProvider>,
  ));
}

beforeEach(async () => {
  const name = `entered-${crypto.randomUUID()}`;
  store = await db.openOrderStore(name, 'web');
  register = db.registerCollections(store.orders)!;
  drafts = db.orderDrafts(store.orders)!;
  session = await pos.openSession(register.sessions, { registerId, expectedFloatMinor: null, countedFloatMinor: 10000,
    openedBy: cashierRef, businessDay: { year: 2026, month: 12, day: 1 }, storeKey: name });
  host = document.createElement('div');
  root = createRoot(host);
  await renderCart(undefined, false, true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await store.close();
});

async function restore(empty = false) {
  const builder = pos.createOrderBuilder({ id: sale.order.id, currency: 'EUR',
    taxContext: { getTaxRatePpm: () => 190_000, pricesIncludeTax: false } });
  if (!empty) builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', unitPrice: { amount: 800, currency: 'EUR' } });
  const id = await pos.writeOrderDraft(drafts, builder.getSnapshot(), undefined, {
    parkedBy: cashierRef, live: { sessionId: session.id, registerId, at }, enteredPayment,
  });
  await renderCart();
  await vi.waitFor(() => expect(sale.order.id).toBe(id));
  expect(sale.enteredPayment).toMatchObject({ methodId: 'card-terminal', amountMinor: 452 });
  return sale.enteredPayment!.sentence;
}

it('n1 shows the restored card amount once and offers both answers', async () => {
  const sentence = await restore();
  expect(sentence).toBe(pos.enteredNotCompleted('€4.52'));
  expect(byId(alertId)?.querySelector('[role="alert"]')?.textContent).toBe(sentence);
  expect(host.textContent?.split(sentence)).toHaveLength(2);
  expect(byId(taken)?.textContent).toBe('It was taken');
  expect(byId(notTaken)?.textContent).toBe('It was not taken');
});

it('n2 counts the payment when the cashier confirms it was taken', async () => {
  const sentence = await restore();
  await press(taken);
  expect(sale.order.payments).toMatchObject([{ id: enteredPayment.paymentId, methodId: 'card-terminal', amountMinor: 452 }]);
  expect(sale.order.balanceDueMinor).toBe(500);
  expect(byId(alertId)).toBeNull();
  expect(host.textContent).not.toContain(sentence);
});

it('n3 leaves the full balance due when the payment was not taken', async () => {
  const sentence = await restore();
  await press(notTaken);
  expect(sale.order.payments).toEqual([]);
  expect(sale.order.balanceDueMinor).toBe(952);
  expect(byId(alertId)).toBeNull();
  expect(host.textContent).not.toContain(sentence);
});

it('n4 refuses checkout and both void paths without repeating the question', async () => {
  const sentence = await restore();
  const id = sale.order.id;
  await press('checkout');
  expect(sale.stage.kind).toBe('cart');
  expect(sale.error).toBe(sentence);
  expect(host.textContent?.split(sentence)).toHaveLength(2);
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', altKey: true })); });
  expect(sale.order.id).toBe(id);
  expect(host.textContent?.split(sentence)).toHaveLength(2);
  await press('order-details-open');
  await press('order-details-void');
  expect(byId('order-details-error')?.textContent).toBe(sentence);
  expect(sale.order.id).toBe(id);
  expect(sale.order.lineItems).toHaveLength(1);
  await press('order-details-close');
  await press(notTaken);
  expect(host.textContent).not.toContain(sentence);
});

it('n5 keeps the other error in the error line with or without the note', async () => {
  const sentence = await restore();
  const other = pos.PARTIAL_UNRESOLVED;
  await renderCart({ error: `${sentence}  ${other}  ${sentence}`, discardPayBack: () => ({ refusal: sentence }) });
  expect(byId('cart-discard-pay-back-refused')).toBeNull();
  expect(host.textContent?.split(sentence)).toHaveLength(2);
  expect(byId(alertId)?.nextElementSibling?.textContent).toBe(other);
  await renderCart({ enteredPayment: null, error: other });
  expect(byId(alertId)).toBeNull();
  expect(Array.from(host.querySelectorAll('[role="alert"]'), el => el.textContent)).toContain(other);
});

it('n6 hides the question on the receipt', async () => {
  const sentence = await restore();
  await renderCart({ stage: { kind: 'receipt' } as typeof sale.stage });
  expect(byId(alertId)).toBeNull();
  expect(host.textContent).not.toContain(sentence);
});

it('n7 disables both answers while saving', async () => {
  await restore();
  await renderCart({ saving: true });
  for (const id of [taken, notTaken]) expect(byId(id)?.getAttribute('aria-disabled')).toBe('true');
});

it('n8 shows the question even with no lines', async () => {
  const sentence = await restore(true);
  expect(sale.order.lineItems).toEqual([]);
  expect(byId(alertId)?.textContent).toContain(sentence);
});

it('n9 shows the question in the locked cart beside tender', async () => {
  const sentence = await restore();
  await renderCart({ stage: { kind: 'tender', method: 'cash' } }, true);
  expect(byId(alertId)?.textContent).toContain(sentence);
});
