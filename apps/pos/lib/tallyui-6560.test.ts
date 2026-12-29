// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { StoreSettings } from '@tallyui/core';
import type { PosOrder } from '@tallyui/pos';
import { act, createElement, type ReactElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_CATALOGUES } from './app-strings';
import { DEMO_INFO } from './demo/store';
import { parseTenderMethods } from './tender-methods';

const index = readFileSync(resolve(__dirname, '../components/till-screen.tsx'), 'utf8');
it('w1 passes the till methods to reopenRefusedOrder for cash rounding', () => {
  const deps = index.match(/reopenRefusedOrder\(orderId,\s*\{([^}]*)\}, options\)/)?.[1];
  expect(deps).toMatch(/\bpaymentMethods:\s*tenderMethods\b/);
});

it('w2 passes the till methods through OrdersPanel to OrdersList for terminal refunds owed', () => {
  const panel = readFileSync(resolve(__dirname, 'orders-panel.tsx'), 'utf8');
  expect(index.match(/<OrdersPanel\b[\s\S]*?\/>/)?.[0]).toContain('paymentMethods={tenderMethods}');
  expect(panel.match(/<OrdersList\b[\s\S]*?\/>/)?.[0]).toContain('paymentMethods={paymentMethods}');
});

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

describe('SaleCart', () => {
  type Pos = typeof import('@tallyui/pos');
  let pos: Pos, ui: typeof import('@tallyui/components'), db: typeof import('./orders-db');
  beforeAll(async () => {
    pos = await import('@tallyui/pos');
    ui = await import('@tallyui/components');
    db = await import('./orders-db');
  });

  const settings: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000 } };
  const capabilities = { orderCreate: 10, register: 3 };
  const identity = { registerId: 'register-1', cashierRef: 'cashier' };
  const paymentMethods = parseTenderMethods(DEMO_INFO, 10)!;
  let order: PosOrder;
  let store: Awaited<ReturnType<typeof db.openOrderStore>>, register: NonNullable<ReturnType<typeof db.registerCollections>>;
  let drafts: NonNullable<ReturnType<typeof db.orderDrafts>>, session: Awaited<ReturnType<Pos['openSession']>>;
  let host: HTMLElement, root: ReturnType<typeof createRoot>, sale: ReturnType<Pos['useSale']>;
  const byId = (id: string) => host.querySelector(`[data-testid="${id}"]`);

  function Till({ renderSale }: { renderSale?: (live: typeof sale) => ReactElement }) {
    sale = pos.useSale(settings, { ...identity, capabilities, drafts, orders: store.orders, paymentMethods,
      session: { id: session.id, sessions: register.sessions } });
    return renderSale?.(sale) ?? null;
  }
  async function renderCart(overrides: Partial<typeof sale> = {}, locked = false) {
    const { SaleCart } = await import('./sale-cart');
    const { PortalHost } = await import('@tallyui/primitives');
    const renderSale = (live: typeof sale) => createElement(ui.I18nProvider,
      { locale: 'en', resources: APP_CATALOGUES } as Parameters<typeof ui.I18nProvider>[0],
      createElement(pos.CurrencyProvider, { currencyCode: 'EUR', locale: 'en-IE' } as Parameters<Pos['CurrencyProvider']>[0],
        createElement(ui.ShortcutProvider, null, createElement(SaleCart, {
          sale: { ...live, ...overrides }, onCheckout: () => {}, canEditPrice: false, taxClasses: [], locked,
        })), createElement(PortalHost)));
    await act(async () => root.render(createElement(pos.TaxProvider, pos.taxProviderProps(settings) as Parameters<Pos['TaxProvider']>[0],
      createElement(Till, { renderSale }))));
  }

  beforeEach(async () => {
    const name = `cart-${crypto.randomUUID()}`;
    store = await db.openOrderStore(name, 'web');
    register = db.registerCollections(store.orders)!;
    drafts = db.orderDrafts(store.orders)!;
    session = await pos.openSession(register.sessions, { registerId: identity.registerId, expectedFloatMinor: null, countedFloatMinor: 10000,
      openedBy: identity.cashierRef, businessDay: { year: 2026, month: 12, day: 6 }, storeKey: name });
    host = document.createElement('div');
    root = createRoot(host);
    const taxContext = { getTaxRatePpm: () => 190_000, pricesIncludeTax: false };
    const builder = pos.createOrderBuilder({ currency: 'EUR', taxContext });
    builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', unitPrice: { amount: 800, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 952, tenderedMinor: 952, sessionId: session.id });
    order = await pos.stampSession(pos.finalizeOrder(builder.getSnapshot(), identity), session.id, register.sessions);
    await store.orders.insert({ ...order, syncStatus: 'rejected', error: { code: 'unknown_variant', message: 'Variant not found' } });
    await renderCart();
    await pos.reopenRefusedOrder(order.id, { orders: store.orders, drafts, sessions: register.sessions, closures: register.closures,
      taxContext, capabilities, paymentMethods, variantGone: () => true });
    await act(async () => { expect(await sale.resume(order.id)).toBeNull(); });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    await store.close();
  });

  it('s1 shows the successor warning once and hides the unavailable line note', async () => {
    const note = `cart-line-${sale.order.lineItems[0].id}-unavailable`;
    expect(byId(note)).not.toBeNull();
    await act(async () => {
      await store.orders.insert({ ...order, id: crypto.randomUUID(), commandId: crypto.randomUUID(), saleId: order.id });
    });
    expect(sale.finishedElsewhere).toBe(pos.SALE_FINISHED_ELSEWHERE_OPEN);
    expect(byId(note)).toBeNull();
    expect(byId('cart-finished-elsewhere')?.textContent).toBe(pos.SALE_FINISHED_ELSEWHERE_OPEN);
    await act(async () => sale.complete());
    expect(sale.error).toBe(pos.SALE_FINISHED_ELSEWHERE_OPEN);
    expect(host.textContent?.split(pos.SALE_FINISHED_ELSEWHERE_OPEN)).toHaveLength(2);
  });

  it('s2 shows the settle only sentence for the order now, once, whatever settle only error is left', async () => {
    const pending = { ...sale.order.payments[0], id: 'payment-in-motion', method: 'card', methodId: 'card', status: 'pending' as const };
    const inMotion = { ...sale.order, payments: [...sale.order.payments, pending] };
    for (const [order, shown, other] of [
      [inMotion, pos.SALE_SETTLE_ONLY, pos.SALE_SETTLE_ONLY_PARK], [sale.order, pos.SALE_SETTLE_ONLY_PARK, pos.SALE_SETTLE_ONLY],
    ] as const) {
      for (const error of [pos.SALE_SETTLE_ONLY, pos.SALE_SETTLE_ONLY_PARK, null]) {
        await renderCart({ order, settleOnly: true, error });
        expect(byId('cart-settle-only')?.textContent).toBe(shown);
        expect(host.textContent?.split(shown)).toHaveLength(2);
        expect(host.textContent).not.toContain(other);
      }
    }
  });

  it('s3 gives finished elsewhere precedence over settle only', async () => {
    await renderCart({ settleOnly: true, finishedElsewhere: pos.SALE_FINISHED_ELSEWHERE_OPEN, error: null });
    expect(byId('cart-finished-elsewhere')?.textContent).toBe(pos.SALE_FINISHED_ELSEWHERE_OPEN);
    expect(byId('cart-settle-only')).toBeNull();
    expect(host.textContent).not.toContain(pos.SALE_SETTLE_ONLY_PARK);
  });

  it('s4 leaves both warnings to the tender pane', async () => {
    for (const finishedElsewhere of [pos.SALE_FINISHED_ELSEWHERE_OPEN, null]) {
      await renderCart({ stage: { kind: 'tender', method: 'cash' }, settleOnly: true, finishedElsewhere, error: null }, true);
      expect(byId('cart-finished-elsewhere')).toBeNull();
      expect(byId('cart-settle-only')).toBeNull();
    }
  });

  it('s5 shows a different error beside settle only', async () => {
    await renderCart({ settleOnly: true, error: pos.PARTIAL_UNRESOLVED });
    expect(byId('cart-settle-only')?.textContent).toBe(pos.SALE_SETTLE_ONLY_PARK);
    expect(host.textContent).toContain(pos.PARTIAL_UNRESOLVED);
  });
});
