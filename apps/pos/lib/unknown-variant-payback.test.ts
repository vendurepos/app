// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Catalogues } from '@tallyui/components';
import type { PaymentMethodDescriptor, ServerCapabilities, StoreSettings } from '@tallyui/core';
import type { AddLineInput, Payment, PosOrder, ReceiptData } from '@tallyui/pos';
import { act, createElement, type ReactElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import type { RxCollection } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { APP_CATALOGUES } from './app-strings';
import { feeCouponBlock } from './coupon-fee';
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
let ui: typeof import('@tallyui/components');
let pos: Pos, db: typeof import('./orders-db'), reopen: typeof import('./reopen-refused');
beforeAll(async () => {
  pos = await import('@tallyui/pos');
  ui = await import('@tallyui/components');
  db = await import('./orders-db');
  reopen = await import('./reopen-refused');
});

const settings: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000, '1': 190_000 } };
const capabilities = { orderCreate: 10, register: 3 };
const identity = { registerId: 'register-1', cashierRef: 'cashier' };
const taxContext = { getTaxRatePpm: () => 190_000, pricesIncludeTax: false };
const paymentMethods = parseTenderMethods(DEMO_INFO, 10)!;
const serverMethods = parseTenderMethods({ paymentMethods: [...DEMO_INFO.paymentMethods,
  { code: 'stripe-terminal', kind: 'card', name: 'Reader', capture: { mode: 'server', provider: 'stripe_terminal' } }] }, 10)!;
const products = [{ id: 'mug', variants: [{ id: '11', price: 800, enabled: true }] }];
const mug = { productId: 'mug', variantId: '11', name: 'Mug', unitPrice: { amount: 800, currency: 'EUR' } };
const tee = { productId: 'tee', variantId: '21', name: 'Tee', unitPrice: { amount: 1200, currency: 'EUR' } };
const hat = { productId: 'hat', variantId: '41', name: 'Hat', unitPrice: { amount: 800, currency: 'EUR' } };
const freeMug = { ...mug, unitPrice: { amount: 0, currency: 'EUR' } };
const freeTee = { ...tee, unitPrice: { amount: 0, currency: 'EUR' } };
const cash = (amountMinor: number) => ({ method: 'cash', amountMinor, tenderedMinor: amountMinor });
const card = (amountMinor: number) => ({ method: 'external', methodId: 'card-terminal', amountMinor });
const reader = (amountMinor: number) => ({ method: 'external', methodId: 'stripe-terminal', amountMinor, status: 'captured' as const,
  id: crypto.randomUUID(), captureMode: 'server', paymentIntentId: 'pi_1' });
const rejection = { syncStatus: 'rejected', error: { code: 'unknown_variant', message: 'Variant not found' } } as const;

let store: Awaited<ReturnType<typeof db.openOrderStore>>, register: NonNullable<ReturnType<typeof db.registerCollections>>;
let drafts: NonNullable<ReturnType<typeof db.orderDrafts>>, session: Awaited<ReturnType<Pos['openSession']>>;
let host: HTMLElement, root: ReturnType<typeof createRoot>, sale: ReturnType<Pos['useSale']>;
beforeEach(async () => {
  const name = `payback-${crypto.randomUUID()}`;
  store = await db.openOrderStore(name, 'web');
  register = db.registerCollections(store.orders)!;
  drafts = db.orderDrafts(store.orders)!;
  session = await pos.openSession(register.sessions, { registerId: identity.registerId, expectedFloatMinor: null, countedFloatMinor: 10000,
    openedBy: identity.cashierRef, businessDay: { year: 2026, month: 12, day: 6 }, storeKey: name });
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await store.close();
});

type TillProps = { paymentMethods?: readonly PaymentMethodDescriptor[]; orders?: RxCollection<PosOrder>; capabilities?: ServerCapabilities }
  & Pick<Parameters<Pos['useSale']>[1], 'discountCodes' | 'onSaleCompleted'>;
function Till({ renderSale, ...props }: TillProps & { renderSale?: (liveSale: typeof sale) => ReactElement }) {
  sale = pos.useSale(settings, { ...identity, capabilities, drafts, session: { id: session.id, sessions: register.sessions }, ...props });
  return renderSale?.(sale) ?? null;
}
async function refusedSale(lines: AddLineInput[], legs: Omit<Payment, 'id'>[], { taxExempt }: { taxExempt?: boolean } = {}) {
  const builder = pos.createOrderBuilder({ currency: 'EUR', taxContext });
  for (const line of lines) builder.addLine(line);
  if (taxExempt) builder.setTaxExempt(true);
  for (const leg of legs) builder.addPayment({ ...leg, sessionId: session.id });
  const options = taxExempt ? { ...identity, capabilities: { ...capabilities, taxExempt } } : identity;
  const order = await pos.stampSession(pos.finalizeOrder(builder.getSnapshot(), options), session.id, register.sessions);
  await store.orders.insert({ ...order, ...rejection });
  return order;
}
function reopenOrder(id: string, loaded: boolean, saleCapabilities: ServerCapabilities = capabilities) {
  return pos.reopenRefusedOrder(id, { orders: store.orders, drafts, sessions: register.sessions, closures: register.closures,
    taxContext, capabilities: saleCapabilities, variantGone: reopen.variantGoneLookup(products, loaded) });
}
async function resume(order: PosOrder, props: TillProps = { paymentMethods }, loaded = true) {
  await act(async () => root.render(createElement(pos.TaxProvider, pos.taxProviderProps(settings) as Parameters<Pos['TaxProvider']>[0], createElement(Till, props))));
  await reopenOrder(order.id, loaded, props.capabilities);
  await act(async () => { expect(await sale.resume(order.id)).toBeNull(); });
}
const findLine = (productId: string) => sale.order.lineItems.find(line => line.productId === productId);
async function remove(productId: string) {
  const line = findLine(productId);
  expect(line).toBeDefined();
  await act(async () => sale.remove(line!.id));
}
async function complete() {
  await act(async () => sale.complete());
  expect(sale.error).toBeNull();
  expect(sale.stage.kind).toBe('receipt');
  if (sale.stage.kind !== 'receipt') throw new Error('Expected receipt');
  return sale.stage;
}
async function expectPaidBackRow(receipt: ReceiptData, label: string, amount: string) {
  const { I18nProvider } = await import('@tallyui/components');
  const { ReceiptView } = await import('./receipt-view');
  await act(async () => root.render(createElement(I18nProvider, { locale: 'en', resources: APP_CATALOGUES } as Parameters<typeof I18nProvider>[0],
    createElement(pos.CurrencyProvider, { currencyCode: 'EUR', locale: 'en-IE' } as Parameters<Pos['CurrencyProvider']>[0],
      createElement(ReceiptView, { receipt, testID: 'receipt', lineDiscountLabel: () => '' })))));
  const cell = host.querySelector('[data-testid="receipt-paid-back-0"]');
  expect(cell?.textContent).toBe(amount);
  expect(cell?.parentElement?.textContent).toBe(label + amount);
}

it('P1 returns the removed gross in cash and refuses a second pay-back', async () => {
  const original = await refusedSale([mug, tee], [cash(2380)]);
  await resume(original);
  await remove('tee');
  const stage = await complete();
  const returned = original.totalMinor - stage.posOrder.totalMinor;
  expect(returned).toBeGreaterThan(0);
  expect(returned).toBe(1428);
  expect(stage.posOrder.payments).toMatchObject([{ method: 'cash', amountMinor: 952, paidBackKind: 'cash_returned', paidBackMinor: returned }]);
  const receipt = pos.buildReceiptData(stage.order, { storeName: 'S', paymentMethods }, stage.posOrder);
  expect(receipt.paidBack).toEqual([{ method: 'cash', kind: 'cash_returned', amountMinor: returned }]);
  await expectPaidBackRow(receipt, 'Cash returned', '€14.28');
  await store.orders.insert({ ...stage.posOrder, ...rejection });
  const again = reopenOrder(stage.posOrder.id, true);
  await expect(again).rejects.toBeInstanceOf(pos.ReopenRefusedOrderError);
  await expect(again).rejects.toMatchObject({ reason: 'paid_back' });
  expect(await again.catch(error => reopen.reopenRefusedText(error, englishT))).toBe("This sale already paid money back to the customer or cancelled a card payment, so it can't be reopened again. Ask a manager to settle it in the store.");
});

it('P2 owes the removed gross to the named manual card terminal', async () => {
  await resume(await refusedSale([mug, tee], [card(2380)]));
  await remove('tee');
  const stage = await complete();
  expect(stage.posOrder.payments).toMatchObject([{ methodId: 'card-terminal', amountMinor: 952, paidBackKind: 'terminal_refund_owed', paidBackMinor: 1428 }]);
  const receipt = pos.buildReceiptData(stage.order, { storeName: 'S', paymentMethods }, stage.posOrder);
  expect(receipt.paidBack).toEqual([{ method: 'external', kind: 'terminal_refund_owed', amountMinor: 1428, methodTitle: 'Card terminal' }]);
  await expectPaidBackRow(receipt, 'Refund owed to Card terminal', '€14.28');
});

it('P2b refuses removal without the store payment methods', async () => {
  await resume(await refusedSale([mug, tee], [card(2380)]), {});
  await remove('tee');
  expect(sale.error).toBe("This payment method can't give a part refund, so this item can't be removed. Ask a manager.");
  expect(findLine('tee')?.unavailable).toBe(true);
});

it('P3 cuts the cash first and leaves the manual card untouched', async () => {
  await resume(await refusedSale([mug, tee], [cash(1600), card(780)]));
  await remove('tee');
  const { posOrder } = await complete();
  expect(posOrder.payments).toMatchObject([{ method: 'cash', amountMinor: 172, paidBackKind: 'cash_returned', paidBackMinor: 1428 }, card(780)]);
  expect(posOrder.payments[1].paidBackMinor).toBeUndefined();
});

it('P4 cuts the cash and leaves the server leg and its intent untouched', async () => {
  const original = await refusedSale([mug, tee], [cash(1600), reader(780)]);
  await resume(original, { paymentMethods: serverMethods });
  await remove('tee');
  const { posOrder } = await complete();
  expect(posOrder.payments).toMatchObject([{ method: 'cash', amountMinor: 172, paidBackKind: 'cash_returned', paidBackMinor: 1428 }, original.payments[1]]);
  expect(posOrder.payments[1].paidBackMinor).toBeUndefined();
});

// TallyUI#1895, fixed in 6.17.0: row 13 of ~/agent/handoff/vendurepos-tallyui-1895-combinations.md
it('G1 discards a paid sale whose items are all gone with a full cash pay-back (TallyUI#1895)', async () => {
  const original = await refusedSale([tee, hat], [cash(2380)]);
  await resume(original, { orders: store.orders });
  await remove('tee');
  expect(sale.error).toBeNull();
  expect(findLine('tee')).toBeUndefined();
  await remove('hat');
  expect(sale.error).toBe(pos.REOPEN_LAST_LINE);
  expect(findLine('hat')?.unavailable).toBe(true);
  await act(async () => { expect(sale.closeSale()).toBe(pos.REOPEN_DISCARD_PAY_BACK); });
  const preview = sale.discardPayBack();
  expect(preview).toMatchObject({ cuts: [expect.objectContaining({ kind: 'cash_returned', minor: 2380 })], totalMinor: 2380 });
  await act(async () => { expect(await sale.discardAndPayBack()).toBeNull(); });
  const after = (await store.orders.findOne(original.id).exec())!.toJSON();
  expect(pos.discardedWithPayBack(after)).toBe(true);
  expect(after.payments).toMatchObject([{ method: 'cash', amountMinor: 0, paidBackMinor: 2380, paidBackKind: 'cash_returned' }]);
  expect(after.attentionHandledFor).toBe(after.commandId);
  expect(await drafts.findOne(original.id).exec()).toBeNull();
  expect(sale.paidBack).toMatchObject({ currency: 'EUR', totalMinor: 2380, refunds: [] });
  expect(sale.order.lineItems).toHaveLength(0);
});

it('G1b without the orders collection, discard and pay back is refused and changes nothing', async () => {
  const original = await refusedSale([tee, hat], [cash(2380)]);
  await resume(original);
  await remove('tee');
  await remove('hat');
  await act(async () => { expect(await sale.discardAndPayBack()).toBe(pos.DISCARD_PAY_BACK_FAILED); });
  const after = (await store.orders.findOne(original.id).exec())!.toJSON();
  expect(after.payments[0].amountMinor).toBe(2380);
  expect(after.payments[0].paidBackMinor).toBeUndefined();
  expect(findLine('hat')).toBeDefined();
});

it('G3 a paid sale whose only item is gone, paid on the reader, is refused a discard and changes nothing', async () => {
  const original = await refusedSale([tee], [reader(1428)]);
  await resume(original, { paymentMethods: serverMethods, orders: store.orders });
  expect(findLine('tee')?.unavailable).toBe(true);
  const plan = sale.discardPayBack();
  expect(plan && 'refusal' in plan).toBe(true);
  expect(plan && 'refusal' in plan && plan.refusal).toMatch(/\S/);
  expect(plan).toEqual({ refusal: pos.DISCARD_SERVER_LEG });
  await act(async () => { expect(await sale.discardAndPayBack()).toBe(pos.DISCARD_SERVER_LEG); });
  const after = (await store.orders.findOne(original.id).exec())!.toJSON();
  expect(after.payments[0].amountMinor).toBe(1428);
  expect(after.payments[0].paidBackMinor).toBeUndefined();
  expect(sale.paidBack).toBeNull();
  expect(findLine('tee')).toBeDefined();
});

it('G4 a paid sale whose only item is gone, paid by a card method no longer listed, is refused a discard', async () => {
  const original = await refusedSale([tee], [{ method: 'external', methodId: 'retired-card', amountMinor: 1428 }]);
  await resume(original, { paymentMethods, orders: store.orders });
  expect(findLine('tee')?.unavailable).toBe(true);
  const plan = sale.discardPayBack();
  const refusal = pos.discardLegNotRefundable();
  expect(plan && 'refusal' in plan).toBe(true);
  expect(plan && 'refusal' in plan && plan.refusal).toMatch(/\S/);
  expect(plan).toEqual({ refusal });
  await act(async () => { expect(await sale.discardAndPayBack()).toBe(refusal); });
  const after = (await store.orders.findOne(original.id).exec())!.toJSON();
  expect(after.payments[0].amountMinor).toBe(1428);
  expect(after.payments[0].paidBackMinor).toBeUndefined();
  expect(sale.paidBack).toBeNull();
  expect(findLine('tee')).toBeDefined();
});

// TallyUI gap, TallyUI/tallyui#1895; update when the fix is pinned
it('G2 refuses removal when the reader alone would have to pay back', async () => {
  await resume(await refusedSale([mug, tee], [reader(2380)]), { paymentMethods: serverMethods });
  await remove('tee');
  expect(sale.error).toBe(pos.REOPEN_SERVER_LEG);
  expect(findLine('tee')?.unavailable).toBe(true);
});

it('U1 removes the gone free item and completes without a payment or pay-back', async () => {
  await resume(await refusedSale([freeMug, freeTee], []));
  expect(findLine('tee')?.unavailable).toBe(true);
  const kept = findLine('mug');
  expect(kept).toBeDefined();
  expect(kept?.unavailable).toBeFalsy();
  await remove('tee');
  expect(sale.error).toBeNull();
  expect(findLine('tee')).toBeUndefined();
  const stage = await complete();
  expect(stage.posOrder.payments).toEqual([]);
  expect(stage.posOrder.totalMinor).toBe(0);
  const receipt = pos.buildReceiptData(stage.order, { storeName: 'S', paymentMethods }, stage.posOrder);
  expect(receipt.paidBack).toBeUndefined();
});

it('U2 closes the unpaid sale when every free item is gone', async () => {
  await resume(await refusedSale([freeTee], []));
  expect(findLine('tee')?.unavailable).toBe(true);
  await act(async () => { expect(sale.closeSale()).toBeNull(); });
  expect(sale.order.lineItems).toEqual([]);
});

it('N1 leaves all lines available before sync and completes without pay-back', async () => {
  const original = await refusedSale([mug, tee], [cash(2380)]);
  await resume(original, { paymentMethods }, false);
  expect(sale.order.lineItems.map(line => line.productId)).toEqual(['mug', 'tee']);
  expect(sale.order.lineItems.some(line => line.unavailable)).toBe(false);
  const { posOrder } = await complete();
  expect(posOrder.saleId).toBe(original.id);
  expect(posOrder.totalMinor).toBe(original.totalMinor);
  expect(posOrder.payments.every(leg => leg.paidBackMinor === undefined)).toBe(true);
});

const byId = (id: string) => host.querySelector(`[data-testid="${id}"]`);
const hint = () => byId('cart-discard-pay-back-hint');
const refusal = () => byId('cart-discard-pay-back-refused');

async function resumeCashDiscard() {
  const props = { orders: store.orders };
  await resume(await refusedSale([tee, hat], [cash(2380)]), props);
  await remove('tee');
  await remove('hat');
  await act(async () => { expect(sale.closeSale()).toBe(pos.REOPEN_DISCARD_PAY_BACK); });
  return props;
}

async function resumeReaderDiscard() {
  const props = { paymentMethods: serverMethods, orders: store.orders };
  await resume(await refusedSale([tee], [reader(1428)]), props);
  return props;
}

function Tender({ liveSale, methods }: { liveSale: typeof sale; methods: PaymentMethodDescriptor[] }) {
  const { state, dispatch } = ui.useTender(liveSale, methods);
  return createElement(ui.TenderPane, { sale: liveSale, state, dispatch, methods });
}

const GERMAN = { ...APP_CATALOGUES, de: {
  'pos_sale.discard_server_leg': 'Diese Zahlung lief über den Server.',
  'pos_sale.discard_leg_not_refundable': 'Diese Zahlungsart kann nicht erstatten.',
  'pos_sale.reopen_last_line': 'Der letzte zu bezahlende Artikel kann nicht entfernt werden. Bitte eine Führungskraft hinzuziehen.',
  'pos_sale.reopen_discard_pay_back': 'Dieser Verkauf wurde bezahlt. Zum Verwerfen den Betrag zurückzahlen.',
  'pos_sale.tax_exempt_payment_taken': 'Nach einer Zahlung kann der Verkauf nicht mehr steuerfrei werden.',
  'pos_sale.tax_exempt_reason_locked': 'Nach einer Zahlung kann der Befreiungsgrund nicht mehr geändert werden.',
  'pos_checkout.line_unavailable': 'Dieser Artikel ist nicht mehr erhältlich. Bitte entfernen.',
} };

async function renderCart(props: TillProps, { payGate, locked, tenderMethods, locale = 'en', resources = APP_CATALOGUES }: {
  payGate?: ReactElement; locked?: boolean; tenderMethods?: PaymentMethodDescriptor[];
  locale?: string; resources?: Catalogues;
} = {}) {
  const { SaleCart } = await import('./sale-cart');
  const { PortalHost } = await import('@tallyui/primitives');
  if (tenderMethods) await act(async () => { sale.startTender('cash'); });
  const renderSale = (liveSale: typeof sale) => createElement(ui.I18nProvider,
    { locale, resources } as Parameters<typeof ui.I18nProvider>[0],
    createElement(pos.CurrencyProvider, { currencyCode: 'EUR', locale: 'en-IE' } as Parameters<Pos['CurrencyProvider']>[0],
      createElement(ui.ShortcutProvider, null,
        createElement(SaleCart, { sale: liveSale, onCheckout: () => {}, canEditPrice: false, taxClasses: [], payGate, locked })),
      createElement(PortalHost),
      tenderMethods && createElement(Tender, { liveSale, methods: tenderMethods })));
  await act(async () => root.render(createElement(pos.TaxProvider, pos.taxProviderProps(settings) as Parameters<Pos['TaxProvider']>[0],
    createElement(Till, { ...props, renderSale }))));
}

it('R1 shows the server-leg refusal in the cart and offers no discard in tender', async () => {
  await renderCart(await resumeReaderDiscard(), { tenderMethods: serverMethods });
  expect(pos.DISCARD_SERVER_LEG).toMatch(/\S/);
  expect(refusal()?.textContent).toBe(pos.DISCARD_SERVER_LEG);
  expect(hint()).toBeNull();
  expect(byId('tender-discard-pay-back')).toBeNull();
  expect(byId('tender-discard-pay-back-refused')?.textContent).toBe(pos.DISCARD_SERVER_LEG);
});

it("R1de the cart's discard refusal is translated like the tender pane's (#1015)", async () => {
  await renderCart(await resumeReaderDiscard(), { tenderMethods: serverMethods, locale: 'de', resources: GERMAN });
  expect(refusal()?.textContent).toBe(GERMAN.de['pos_sale.discard_server_leg']);
  expect(byId('tender-discard-pay-back-refused')?.textContent).toBe(GERMAN.de['pos_sale.discard_server_leg']);
});

it('R2 shows the unlisted-method refusal instead of the checkout hint', async () => {
  const props = { paymentMethods, orders: store.orders };
  await resume(await refusedSale([tee], [{ method: 'external', methodId: 'retired-card', amountMinor: 1428 }]), props);
  await renderCart(props);
  expect(refusal()?.textContent).toBe(pos.discardLegNotRefundable());
  expect(hint()).toBeNull();
});

it('R2b shows the named-method refusal for a listed method that cannot refund (#1015)', async () => {
  const noRefundMethods = paymentMethods.map(method => method.id === 'card-terminal'
    ? { ...method, capabilities: { ...method.capabilities, refunds: { ...method.capabilities.refunds, via: 'none' as const } } }
    : method);
  const props = { paymentMethods: noRefundMethods, orders: store.orders };
  await resume(await refusedSale([tee], [card(1428)]), props);
  await renderCart(props);
  const text = refusal()?.textContent;
  expect(text).toBe(pos.discardLegNotRefundable(noRefundMethods.find(method => method.id === 'card-terminal')!.title));
  expect(text).not.toBe(pos.discardLegNotRefundable());
  expect(hint()).toBeNull();
});

it("R2de the cart's sale error is translated (#1015)", async () => {
  await renderCart(await resumeCashDiscard(), { locale: 'de', resources: GERMAN });
  expect(sale.error).toBe(pos.REOPEN_LAST_LINE);
  expect(byId('cart')?.querySelector('[role="alert"]')?.textContent).toBe(GERMAN.de['pos_sale.reopen_last_line']);
});

it('R3de the order-details Void refusal is translated (#1015)', async () => {
  await renderCart(await resumeCashDiscard(), { locale: 'de', resources: GERMAN });
  await act(async () => (byId('order-details-open') as HTMLElement).click());
  await act(async () => (byId('order-details-void') as HTMLElement).click());
  const text = byId('order-details-error')?.textContent;
  expect(text).toBe(GERMAN.de['pos_sale.reopen_discard_pay_back']);
  expect(text).not.toBe(pos.REOPEN_DISCARD_PAY_BACK);
});

it('R4de the cart.void and Remove refusals are translated (#1015, N1)', async () => {
  await renderCart(await resumeCashDiscard(), { locale: 'de', resources: GERMAN });
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', altKey: true })); });
  expect(byId('cart')?.querySelector('[role="alert"]')?.textContent).toBe(GERMAN.de['pos_sale.reopen_discard_pay_back']);
});

it('T1de the tax-exempt refusal on the order details sheet is translated (#1057)', async () => {
  const props = { paymentMethods, orders: store.orders, capabilities: { ...capabilities, taxExempt: true } };
  await resume(await refusedSale([mug], [cash(952)]), props);
  await renderCart(props, { locale: 'de', resources: GERMAN });
  await act(async () => (byId('order-details-open') as HTMLElement).click());
  await act(async () => (byId('order-tax-exempt-switch') as HTMLElement).click());
  expect(sale.error).toBe(pos.TAX_EXEMPT_PAYMENT_TAKEN);
  const text = byId('order-tax-exempt-error')?.textContent;
  expect(text).toBe(GERMAN.de['pos_sale.tax_exempt_payment_taken']);
  expect(text).not.toBe(pos.TAX_EXEMPT_PAYMENT_TAKEN);
});

it('T2de the tax-exempt reason refusal is translated (#1057)', async () => {
  const props: TillProps = { paymentMethods, orders: store.orders,
    capabilities: { ...capabilities, taxExempt: true, taxExemptReason: 'optional' } };
  await resume(await refusedSale([mug], [cash(800)], { taxExempt: true }), props);
  expect(sale.taxExempt).toBe(true);
  await renderCart(props, { locale: 'de', resources: GERMAN });
  await act(async () => (byId('order-details-open') as HTMLElement).click());
  const input = byId('order-tax-exempt-reason-input') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Reseller');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(sale.error).toBe(pos.TAX_EXEMPT_REASON_LOCKED);
  const text = byId('order-tax-exempt-reason-error')?.textContent;
  expect(text).toBe(GERMAN.de['pos_sale.tax_exempt_reason_locked']);
  expect(text).not.toBe(pos.TAX_EXEMPT_REASON_LOCKED);
});

it('T3de the reopened-line note is translated (#1150)', async () => {
  const props = { paymentMethods, orders: store.orders };
  await resume(await refusedSale([freeMug, freeTee], []), props);
  await renderCart(props, { locale: 'de', resources: GERMAN });
  const text = host.querySelector('[data-testid$="-unavailable"][data-testid^="cart-line-"]')?.textContent;
  expect(text).toBe(GERMAN.de['pos_checkout.line_unavailable']);
  expect(text).not.toBe(pos.REOPEN_LINE_UNAVAILABLE);
});

it('R3 directs the cashier to Checkout for a cash discard', async () => {
  await renderCart(await resumeCashDiscard());
  expect(hint()?.textContent).toBe('This sale was paid. Choose Checkout to discard it and pay the customer back.');
  expect(refusal()).toBeNull();
});

it('R4 offers discard and pay-back in tender for a cash sale', async () => {
  await renderCart(await resumeCashDiscard(), { tenderMethods: paymentMethods });
  expect(byId('tender-discard-pay-back')).not.toBeNull();
});

it('R5 hides the cash hint behind a pay gate and hides the reader refusal in a locked cart', async () => {
  const { Text } = await import('react-native');
  const cashProps = await resumeCashDiscard();
  await renderCart(cashProps);
  expect(hint()).not.toBeNull();
  await renderCart(cashProps, { payGate: createElement(Text, { testID: 'test-pay-gate' }, 'gate') });
  expect(byId('test-pay-gate')).not.toBeNull();
  expect(hint()).toBeNull();
  expect(refusal()).toBeNull();

  await act(async () => root.render(null));
  const readerProps = await resumeReaderDiscard();
  await renderCart(readerProps);
  expect(refusal()).not.toBeNull();
  await renderCart(readerProps, { locked: true });
  expect(byId('cart-subtotal')).not.toBeNull();
  expect(hint()).toBeNull();
  expect(refusal()).toBeNull();
});

async function resumeCouponDraft(kind: 'fee' | 'part-paid' | 'shipping' | 'carried') {
  const { createTillDiscountCodes } = await import('./coupon-pricing');
  const builder = pos.createOrderBuilder({ currency: 'EUR', taxContext });
  const lineId = builder.addLine(mug);
  if (kind === 'shipping') builder.addShipping({ name: 'Courier', amountMinor: 500 });
  else builder.addFee({ name: 'Gift wrap', amountMinor: 500 });
  const welcome10 = { couponId: 'promo', lines: [{ lineId, amountMinor: 80 }] };
  builder.setCoupons(['welcome10'], { kind: 'store-priced', carried: kind === 'carried' ? true : undefined,
    priced: new Map([['welcome10', welcome10]]), basis: pos.couponPricingBasis(builder.getSnapshot()) });
  if (kind === 'part-paid') builder.addPayment({ ...cash(500), sessionId: session.id });
  const parked = builder.getSnapshot();
  await drafts.insert({ id: parked.id, data: JSON.stringify(parked), customerName: '', itemCount: 1,
    total: parked.totalMinor, parkedAt: new Date().toISOString() });

  const fetch = vi.fn(async () => new Response(JSON.stringify({ priced: { welcome10 } })));
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const discountCodes = createTillDiscountCodes(() => ({
    context: { connectorId: 'vendure', baseUrl: 'https://store.test', headers: {} },
    units: { currency: 'EUR', precision: 2, capabilities: { moneyUnits: 'store' } }, t: englishT,
  }));
  const props: TillProps = { paymentMethods, capabilities: { ...capabilities, coupons: true }, discountCodes,
    onSaleCompleted: async order => { await store.orders.insert(order); } };
  await act(async () => root.render(createElement(pos.TaxProvider, pos.taxProviderProps(settings) as Parameters<Pos['TaxProvider']>[0],
    createElement(Till, props))));
  await act(async () => { expect(await sale.resume(parked.id)).toBeNull(); });
  return { fetch, props, parked };
}

it('FC1 removes the coupon without pricing it when an unpaid sale resumes with a fee', async () => {
  const { fetch } = await resumeCouponDraft('fee');
  expect(sale.order.fees).toMatchObject([{ amountMinor: 500 }]);
  expect(sale.order.coupons ?? []).toHaveLength(0);
  expect(sale.error).toContain('Coupon welcome10 was removed: Remove the fee from this sale to use a coupon.');
  expect(fetch).not.toHaveBeenCalled();
  expect(feeCouponBlock(sale.order, englishT)).toBeNull();
});

it('FC2 blocks checkout when a live payment keeps the parked coupon beside a fee', async () => {
  const { beginCheckout } = await import('./sale-address');
  const { FeeCouponGate } = await import('./coupon-rows');
  const { props, fetch } = await resumeCouponDraft('part-paid');
  expect(sale.order.fees).toMatchObject([{ amountMinor: 500 }]);
  expect(sale.order.coupons).toMatchObject([{ code: 'welcome10', discountMinor: 80 }]);
  expect(sale.order.payments).toMatchObject([{ method: 'cash', amountMinor: 500 }]);
  expect(fetch).not.toHaveBeenCalled();
  const blocked = feeCouponBlock(sale.order, englishT);
  const message = 'Remove the fee or the coupon from this sale to take payment.';
  const start = vi.fn(async () => { sale.startTender('cash'); return undefined; });
  const setError = vi.fn();
  await act(async () => beginCheckout({ settle: () => {}, blocked, start, setError }));
  expect(setError).toHaveBeenCalledWith(message);
  expect(start).not.toHaveBeenCalled();
  expect(sale.stage.kind).toBe('cart');
  await renderCart(props, { payGate: blocked !== null ? createElement(FeeCouponGate, { text: blocked }) : undefined });
  expect(byId('fee-coupon-block')?.textContent).toBe(message);
  expect(byId('checkout')).toBeNull();
});

it('FC3 prices the parked coupon again and keeps it with shipping', async () => {
  const { fetch } = await resumeCouponDraft('shipping');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(sale.order.shipping).toMatchObject([{ amountMinor: 500 }]);
  expect(sale.order.coupons).toMatchObject([{ code: 'welcome10', discountMinor: 80 }]);
  expect(feeCouponBlock(sale.order, englishT)).toBeNull();
});

it('FC4 completes a sale with a fee and a carried coupon at its parked total', async () => {
  const { parked, fetch } = await resumeCouponDraft('carried');
  expect(sale.order.fees).toMatchObject([{ amountMinor: 500 }]);
  expect(sale.order.coupons).toMatchObject([{ code: 'welcome10', discountMinor: 80, carried: true }]);
  expect(fetch).not.toHaveBeenCalled();
  expect(feeCouponBlock(sale.order, englishT)).toBeNull();
  await act(async () => { sale.startTender('cash'); });
  expect(sale.stage.kind).toBe('tender');
  await act(async () => { sale.setTender({ method: 'cash', amountMinor: sale.order.totalMinor }); });
  const { posOrder } = await complete();
  const stored = await store.orders.findOne(posOrder.id).exec();
  expect(stored?.totalMinor).toBe(parked.totalMinor);
  const { payload } = pos.toOrderCreateEnvelope(stored!.toMutableJSON(), 'device-1', 1, { maxVersion: 10 });
  expect(payload.totalMinor).toBe(1452);
  expect(payload.discountMinor).toBe(80);
  expect(payload.lines).toMatchObject([{ discountMinor: 80 }]);
  expect(payload.fees).toMatchObject([{ name: 'Gift wrap', amountMinor: 500 }]);
  expect(payload).not.toHaveProperty('coupons');
  expect(payload.display?.orderDiscountMinor).toBe(80);
  expect(payload.display).not.toHaveProperty('coupons');
});
