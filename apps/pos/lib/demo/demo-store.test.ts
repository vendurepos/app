import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createVendureConnector, createVendureVariantFeedReplication, getVendureOrder, listVendureOrders, vendureChannelCurrency, type VendureOrder } from '@tallyui/connector-vendure';
import { isCommandBatchResponse, type AnyCommandEnvelope, type CommandEnvelope, type OrderCreatePayload, type RegisterCommandEnvelope } from '@tallyui/core';
import { parseCommandResult } from '@tallyui/core/server';
import { englishT } from '../__fixtures__/app-t-en';
import { signIn } from '../sign-in';
import { readStoreMoney } from '../store-money';
import { sessionContext, type Session } from '../session';
import { orderTransport } from '../order-transport';
import { loadOrderHistory } from '../order-history';
import { loadOrderPage } from '../order-list';
import { loadCustomerPage } from '../customer-list';
import { readCustomerFields } from '../customer-fields';
import { readOrderFields } from '../order-fields';
import { addCustomerNote, listCustomerNotes } from '../customer-notes';
import { addressEditorValue, readCountries, readCustomerAddresses, saveCustomer } from '../customer-edit';
import { orderDetailView } from '../order-detail';
import { storedReceiptData } from '../stored-receipt';
import { readCapabilities } from '../use-sale-settings';
import { sendReceiptEmail } from '../receipt-email';
import { buildRefundEnvelope, type RefundTill } from '../till-refund';
import { logout } from '../logout';
import { readServerTotals } from '../store-health';
import { barcodeOf, CATALOGUE } from './catalogue';
import { CATALOGUE as DEV_CATALOGUE } from '../../../../dev/vendure-store/src/catalogue';
import { registerBlind } from '../register-blind';
import { fetchSalesReport } from '../sales-report';
import { catalogueJoin } from '../till-reports';
import { listCollectionImages } from '../collection-categories';
import { DEMO_CATALOGUE_READONLY_KEY, DEMO_CHANNEL_TOKEN, DEMO_CREDENTIALS, DEMO_CUSTOMER_NOTE_REFUSED_KEY, DEMO_REPORT_FORBIDDEN_KEY, DEMO_REPORT_VERSION_KEY, DEMO_STORE_ORIGIN, DEMO_TILL_ROLE_KEY, installDemoStore } from './fetch';
import { demoCategoryImage, demoProductImage } from './product-images';
import { DEMO_CUSTOMER_NOTE, DEMO_INFO, DEMO_INFO_NO_COUPONS_KEY, DEMO_INFO_NO_REFUND_KEY, DEMO_STORAGE_KEY, DemoStore, largestRemainder, type DemoStorage } from './store';

// A valid client timestamp shared by the test's order and register commands.
const TIME = '2026-10-01T10:00:00.000Z';
// Two tax-exclusive mugs: EUR 16.00 net plus EUR 3.04 German standard tax.
const ORDER: CommandEnvelope<OrderCreatePayload> = {
  id: 'order-command', type: 'order.create', version: 4, createdAt: TIME, deviceId: 'till', attempt: 1,
  payload: {
    clientOrderId: 'order', createdAt: TIME, currency: 'EUR', pricesIncludeTax: false, sessionId: 'session', registerId: 'register',
    lines: [{ clientLineId: 'line', variantId: '1', title: 'Tally Fixture Mug', quantity: 2, unitPriceMinor: 800 }],
    subtotalMinor: 1600, taxMinor: 304, totalMinor: 1904,
    payments: [{ clientPaymentId: 'payment', method: 'cash', amountMinor: 1904, tenderedMinor: 2000, changeMinor: 96 }],
    display: { currency: 'EUR', exponent: 2, taxInclusive: false, subtotalMinor: 1600, discountMinor: 0,
      taxMinor: 304, totalMinor: 1904, orderDiscountMinor: 0, lines: [{ clientLineId: 'line', amountMinor: 1600, discounts: [] }] },
    taxByRate: [{ ratePpm: 190000, code: 'Standard DE', netMinor: 1600, taxMinor: 304, grossMinor: 1904 }],
  },
};
const V5_ORDER: CommandEnvelope<OrderCreatePayload> = {
  ...ORDER, version: 5,
  payload: {
    ...ORDER.payload,
    lines: [...ORDER.payload.lines, { clientLineId: 'custom', custom: { name: 'Gift wrapping', taxStatus: 'taxable' }, quantity: 3, unitPriceMinor: 300 }],
    fees: [{ clientFeeId: 'fee', name: 'Handling', amountMinor: 100, taxStatus: 'taxable', taxMinor: 19 }],
    shipping: [{ clientShippingId: 'shipping', name: 'Delivery', amountMinor: 200, taxStatus: 'taxable', taxMinor: 38 }],
    subtotalMinor: 2800, taxMinor: 532, totalMinor: 3332,
    payments: [{ clientPaymentId: 'payment', method: 'cash', amountMinor: 3332 }],
    display: { ...ORDER.payload.display!, subtotalMinor: 2800, taxMinor: 532, totalMinor: 3332,
      lines: [...ORDER.payload.display!.lines, { clientLineId: 'custom', amountMinor: 900, discounts: [] }] },
    taxByRate: [{ ratePpm: 190000, code: 'Standard DE', netMinor: 2800, taxMinor: 532, grossMinor: 3332 }],
  },
};

let values: Map<string, string>;
let storage: DemoStorage;
let installed: ReturnType<typeof installDemoStore>;
let original: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
  values = new Map();
  storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }, removeItem: key => { values.delete(key); } };
  original = vi.fn<typeof fetch>(async () => new Response('outside'));
  vi.stubGlobal('fetch', original);
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
});
afterEach(() => { installed.uninstall(); vi.unstubAllGlobals(); });

async function signedIn(): Promise<Session> {
  const outcome = await signIn({ url: DEMO_STORE_ORIGIN, ...DEMO_CREDENTIALS, channel_token: DEMO_CHANNEL_TOKEN, barcode_field: 'barcode' }, { t: englishT });
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.session;
}

async function send(session: Session, ...batch: AnyCommandEnvelope[]) {
  const outcome = await orderTransport(session).send(batch);
  expect(outcome.kind).toBe('results');
  if (outcome.kind !== 'results') throw new Error(outcome.kind);
  expect(isCommandBatchResponse(outcome)).toBe(true);
  for (const result of outcome.results) expect(parseCommandResult(result)).toEqual(result);
  return outcome.results;
}

function register(type: RegisterCommandEnvelope['type'], id: string, payload: Record<string, unknown>): RegisterCommandEnvelope {
  return { id, type, version: 1, payload, createdAt: TIME, deviceId: 'till', attempt: 1 };
}

async function mugStock(session: Session) {
  for await (const page of createVendureConnector().reconcile!.stock!.fetchPages(sessionContext(session))) {
    const levels = page.get(ORDER.payload.lines[0].variantId!) as { stockOnHand: number }[] | undefined; // The fixture's mug line always has a variant.
    if (levels) return levels.reduce((sum, level) => sum + level.stockOnHand, 0);
  }
  throw new Error('Mug missing from stock query');
}

it('signs in the public demo cashier and rejects the old demo credentials', async () => {
  expect(await signIn({ url: DEMO_STORE_ORIGIN, email: 'cashier@demo.vendurepos.com', password: 'demo1234' }, { t: englishT }))
    .toMatchObject({ ok: true, session: { email: 'cashier@demo.vendurepos.com' } });
  expect(await signIn({ url: DEMO_STORE_ORIGIN, email: 'demo@vendurepos.com', password: 'demo' }, { t: englishT }))
    .toEqual({ ok: false, error: 'Email or password is incorrect.' });
});

it('signs in through the app, checks the barcode field and reads the seeded tax settings', async () => {
  const session = await signedIn();
  expect(session.token).toBeTruthy();
  expect(session.settings).toEqual({ currency: 'EUR', pricesIncludeTax: false,
    taxRatesPpm: { default: 190000, '1': 190000, '2': 70000 },
    taxRateCodes: { default: 'Standard DE', '1': 'Standard DE', '2': 'Reduced DE' } });
  expect(session.stock).toEqual({ trackInventory: true, outOfStockThreshold: 0 });
  expect(await signIn({ url: DEMO_STORE_ORIGIN, ...DEMO_CREDENTIALS, password: 'wrong' }, { t: englishT }))
    .toEqual({ ok: false, error: 'Email or password is incorrect.' });
  expect(await logout(session)).toBe('ok');
  expect(original).not.toHaveBeenCalled();
});

it('serves the channel currency and matching money precision', async () => {
  const context = sessionContext(await signedIn());
  await expect(vendureChannelCurrency(context)).resolves.toBe('EUR');
  await expect(readStoreMoney(context)).resolves.toEqual({ precision: 2, currency: 'EUR' });
});

it("answers /info's permissions with the approve permission, and without it for the e2e till role", async () => {
  const context = sessionContext(await signedIn());
  const permissions = async () => (await (await fetch(`${context.baseUrl}/tally/v1/info`, { headers: context.headers })).json()).permissions;
  const mePermissions = async () => (await (await fetch(`${context.baseUrl}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
    body: JSON.stringify({ query: 'query TillPermissions { me { channels { id permissions } } activeChannel { id } }' }) })).json()).data.me.channels[0].permissions;
  expect(await permissions()).toContain('ApproveTallyPosVariance');
  expect(await mePermissions()).toEqual(await permissions());
  expect(await registerBlind(context)).toBe(false);
  storage.setItem(DEMO_TILL_ROLE_KEY, '1');
  expect(await permissions()).not.toContain('ApproveTallyPosVariance');
  expect(await mePermissions()).toEqual(await permissions());
  expect(await registerBlind(context)).toBe(true);
});

it('10.2n: /info advertises productEdit v1', async () => {
  const context = sessionContext(await signedIn());
  const info = await fetch(`${context.baseUrl}/tally/v1/info`, { headers: context.headers });
  expect((await info.json()).productEdit).toEqual({ v: 1 });
});

it('10.2n: reads the mug as one product target with its only variant', async () => {
  const edit = createVendureConnector().productEdit!;
  const context = sessionContext(await signedIn());
  expect(await edit.read(context, { productId: '1' })).toEqual({
    name: { value: 'Tally Fixture Mug' },
    status: { value: 'enabled', options: [{ value: 'enabled', label: 'Enabled', leavesTill: false }, { value: 'disabled', label: 'Disabled', leavesTill: true }] },
    sku: { value: 'TALLY-MUG' }, basePrice: { amount: 800, currency: 'EUR', taxInclusive: false },
    stockOnHand: { quantity: 50, location: { id: '2', name: 'Shop floor' } }, manageStock: { value: 'on' },
    readOnly: { categories: { reason: "Vendure sets a product's collections by each collection's filters; change them in the Vendure Admin." },
      meta: { reason: 'Custom fields are edited in the Vendure Admin.' } },
  });
});

it('10.2n: saves a base price once, answers already on a resend and conflict on a stale from', async () => {
  const edit = createVendureConnector().productEdit!;
  const context = sessionContext(await signedIn()), target = { productId: '1' };
  const change = { field: 'basePrice', from: 800, to: 950, basis: { currency: 'EUR', taxInclusive: false } } as const;
  const variant = () => new DemoStore(storage).products()[0].variants[0];
  const before = variant();
  expect(await edit.update(context, target, change)).toMatchObject({ status: 'saved', snapshot: { basePrice: { amount: 950 } } });
  expect(variant().price).toBe(950);
  expect(Date.parse(variant().updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
  expect(await edit.update(context, target, change)).toMatchObject({ status: 'already' });
  expect(await edit.update(context, target, { ...change, to: 1000 })).toMatchObject({ status: 'conflict', snapshot: { basePrice: { amount: 950 } } });
  expect(variant().price).toBe(950);
});

it('10.2n: renames and disables a product, bumping its updatedAt, and keeps variant names', async () => {
  const edit = createVendureConnector().productEdit!;
  const context = sessionContext(await signedIn()), target = { productId: '1' };
  const product = () => new DemoStore(storage).products()[0];
  const before = product();
  expect(await edit.update(context, target, { field: 'name', from: 'Tally Fixture Mug', to: 'Big Mug' })).toMatchObject({ status: 'saved' });
  expect(product().name).toBe('Big Mug');
  expect(Date.parse(product().updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
  expect(product().variants[0].name).toBe(before.variants[0].name);
  expect(await edit.update(context, target, { field: 'status', from: 'enabled', to: 'disabled' })).toMatchObject({ status: 'saved' });
  expect(product().enabled).toBe(false);
  expect(await edit.update(context, target, { field: 'name', from: 'Big Mug', to: '  ' })).toEqual({ status: 'refused', code: 'invalid' });
});

it('#880: order.create refuses a line whose product the till disabled, and records nothing', async () => {
  const session = await signedIn();
  const edit = createVendureConnector().productEdit!;
  const context = sessionContext(session);
  expect(await edit.update(context, { productId: '1' }, { field: 'status', from: 'enabled', to: 'disabled' })).toMatchObject({ status: 'saved' });
  const before = await mugStock(session);
  expect((await send(session, ORDER))[0]).toMatchObject({ id: ORDER.id, status: 'rejected',
    error: { code: 'unknown_variant', message: 'Variant 1 is missing or disabled' } });
  expect(await mugStock(session)).toBe(before);
  expect((await send(session, ORDER))[0]).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant' } });
});

it('#880: order.create refuses a variant the store does not have', async () => {
  const command = { ...ORDER, id: 'missing-variant', payload: { ...ORDER.payload, lines: [{ ...ORDER.payload.lines[0], variantId: '999' }] } };
  expect((await send(await signedIn(), command))[0]).toMatchObject({ status: 'rejected',
    error: { code: 'unknown_variant', message: 'Variant 999 is missing or disabled' } });
});

it('10.2n: a multi-variant product splits product and variant keys', async () => {
  const edit = createVendureConnector().productEdit!;
  const context = sessionContext(await signedIn()), target = { productId: '2' };
  const product = await edit.read(context, target);
  expect(product).toMatchObject({ name: { value: 'Espresso Beans' }, status: { value: 'enabled' } });
  expect(product).not.toHaveProperty('basePrice');
  const first = new DemoStore(storage).products()[1].variants[0];
  const variant = await edit.read(context, { ...target, variantId: first.id });
  expect(variant).toMatchObject({ basePrice: { amount: first.price }, sku: { value: first.sku } });
  expect(variant).not.toHaveProperty('name');
  const change = { field: 'basePrice', from: first.price, to: 1000, basis: { currency: 'EUR', taxInclusive: false } } as const;
  expect(await edit.update(context, target, change)).toMatchObject({ status: 'conflict' });
  const wrongVariant = { ...target, variantId: '1' };
  expect(await edit.read(context, wrongVariant)).toBeNull();
  expect(await edit.update(context, wrongVariant, change)).toEqual({ status: 'refused', code: 'not_found' });
});

it('10.2n: sku, stock and manage stock write the variant', async () => {
  const edit = createVendureConnector().productEdit!;
  const context = sessionContext(await signedIn()), target = { productId: '1', variantId: '1' };
  expect(await edit.update(context, target, { field: 'sku', from: 'TALLY-MUG', to: null })).toMatchObject({ status: 'saved', snapshot: { sku: { value: null } } });
  const stock = { field: 'stockOnHand', from: 50, to: 7, locationId: '2' } as const;
  expect(await edit.update(context, target, stock)).toMatchObject({ status: 'saved' });
  expect(new DemoStore(storage).products()[0].variants[0].stockLevels[0].stockOnHand).toBe(7);
  expect(await edit.update(context, target, { ...stock, from: 7, to: -1 })).toEqual({ status: 'refused', code: 'invalid' });
  expect(await edit.update(context, target, { field: 'manageStock', from: 'on', to: 'off' })).toMatchObject({ status: 'saved', snapshot: { manageStock: { value: 'off' } } });
});

it('10.2n: without UpdateCatalog, reads null and refuses forbidden without writing', async () => {
  const edit = createVendureConnector().productEdit!;
  const context = sessionContext(await signedIn()), target = { productId: '1' };
  storage.setItem(DEMO_CATALOGUE_READONLY_KEY, '1');
  const info = await fetch(`${context.baseUrl}/tally/v1/info`, { headers: context.headers });
  expect((await info.json()).permissions).not.toContain('UpdateCatalog');
  expect(await edit.read(context, target)).toBeNull();
  expect(await edit.update(context, target, { field: 'basePrice', from: 800, to: 950, basis: { currency: 'EUR', taxInclusive: false } }))
    .toEqual({ status: 'refused', code: 'forbidden' });
  expect(new DemoStore(storage).products()[0].variants[0].price).toBe(800);
});

it('10.2n: unknown product reads null, and a POST of salePrice is refused invalid', async () => {
  const edit = createVendureConnector().productEdit!;
  const context = sessionContext(await signedIn());
  expect(await edit.read(context, { productId: '999' })).toBeNull();
  const response = await fetch(`${context.baseUrl}/tally/v1/products/1/edit`, { method: 'POST', headers: context.headers,
    body: JSON.stringify({ change: { field: 'salePrice', from: null, to: 100, basis: { currency: 'EUR', taxInclusive: false } } }) });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: 'refused', code: 'invalid', message: 'salePrice is not editable in Vendure' });
});

// The seeded till sales' days (seeds 2 and 3); the storefront order (seed 1) is on 2025-12-28.
const SEED_DAYS = { from: '2025-12-28T00:00:00.000Z', to: '2025-12-31T00:00:00.000Z', timezone: 'UTC' };

it('answers the v7 sales report from the seeded till sales in exact cents, with the storefront order only as online', async () => {
  const session = await signedIn();
  const outcome = await fetchSalesReport(session, SEED_DAYS, { precision: 2, currency: 'EUR', capabilities: undefined });
  expect(outcome.status).toBe('ok');
  if (outcome.status !== 'ok') throw new Error(outcome.status);
  const { report } = outcome;
  expect(report).toMatchObject({ version: 7, ...SEED_DAYS, currencyCode: 'EUR', registerId: null, cashierId: null, productsTruncated: false });
  // The storefront order (seed 1) is online, on the same per-order total as orders.salesMinor, and in no till figure below.
  const web = new DemoStore(storage).order('1') as unknown as VendureOrder;
  expect('online' in report ? report.online : undefined).toEqual({ orderCount: 1, salesMinor: web.subTotalWithTax + web.shippingWithTax });
  // ESP-250 €8.99 + FIL-500 €12.99 at 7% (tax 154, total 23.52), and TOTE €14.99 at 19% (tax 285, total 17.84).
  expect(report.orders).toEqual({ count: 2, salesMinor: 4136, taxMinor: 439, discountsMinor: 0, itemCount: 3, medianMinor: 2068, largestMinor: 2352 });
  expect(report.byMethod).toEqual([{ method: 'cash', salesMinor: 4136, refundsMinor: 0, orderCount: 2, refundCount: 0 }]);
  expect(report.byHour.map(row => row.hour)).toEqual(['2025-12-29T11', '2025-12-30T14']);
  expect(report.byHour.map(row => row.salesMinor)).toEqual([2352, 1784]);
  expect(report.byDay.map(row => [row.day, row.salesMinor])).toEqual([['2025-12-29', 2352], ['2025-12-30', 1784]]);
  // 2352 shared over 899 and 1299 by largest remainder: 962 and 1390.
  expect(report.products.map(row => row.sku)).toEqual(['TOTE', 'FIL-500', 'ESP-250']);
  expect(report.products.map(row => row.salesMinor)).toEqual([1784, 1390, 962]);
  expect('brands' in report ? report.brands : null).toEqual([{ facetValueId: '7', name: 'House', quantity: 3, salesMinor: 4136 }]);
  expect(report.taxes).toEqual([
    { description: '7%', ratePercent: 7, baseMinor: 2198, taxMinor: 154 },
    { description: '19%', ratePercent: 19, baseMinor: 1499, taxMinor: 285 },
  ]);
  expect(report.refunds).toEqual({ count: 0, totalMinor: 0, orderCount: 0 });
  // A sale by another cashier is its own row, as the plugin's salesV5 groups by cashierRef.
  await send(session, { ...ORDER, payload: { ...ORDER.payload, cashierRef: 'till-2@demo.vendurepos.com' } });
  // An empty cashierRef is the plugin's null cashier (NULLIF), sorted last on a tie.
  await send(session, { ...ORDER, id: 'no-cashier-command', payload: { ...ORDER.payload, clientOrderId: 'no-cashier', cashierRef: '' } });
  const both = await fetchSalesReport(session, { ...SEED_DAYS, to: '2026-10-02T00:00:00.000Z' }, { precision: 2, currency: 'EUR', capabilities: undefined });
  expect(both.status === 'ok' && 'cashiers' in both.report ? both.report.cashiers : null).toEqual([
    { cashierId: 'cashier@demo.vendurepos.com', orderCount: 2, salesMinor: 4136 },
    { cashierId: 'till-2@demo.vendurepos.com', orderCount: 1, salesMinor: 1904 },
    { cashierId: null, orderCount: 1, salesMinor: 1904 },
  ]);
  expect(both.status === 'ok' && 'brands' in both.report ? both.report.brands : null).toEqual([
    { facetValueId: '7', name: 'House', quantity: 3, salesMinor: 4136 },
    { facetValueId: '6', name: 'Tally', quantity: 4, salesMinor: 3808 },
  ]);
  // Tally now outsells House although House's lines are bucketed first, so the sort determines the row order.
  await send(session, { ...ORDER, id: 'third-mug-command', payload: { ...ORDER.payload, clientOrderId: 'third-mug' } });
  const third = await fetchSalesReport(session, { ...SEED_DAYS, to: '2026-10-02T00:00:00.000Z' }, { precision: 2, currency: 'EUR', capabilities: undefined });
  expect(third.status === 'ok' && 'brands' in third.report ? third.report.brands : null).toEqual([
    { facetValueId: '6', name: 'Tally', quantity: 6, salesMinor: 5712 },
    { facetValueId: '7', name: 'House', quantity: 3, salesMinor: 4136 },
  ]);
  expect(original).not.toHaveBeenCalled();
});

it("the till's catalogue join names the same category as the store's v7 report for each seeded till sale", async () => {
  const session = await signedIn();
  const context = sessionContext(session);
  const connector = createVendureConnector({ barcodeField: 'barcode' });
  const pull = connector.replication!.products!.pull;
  const products = [];
  let checkpoint;
  for (;;) {
    const result = await pull.handler(checkpoint, 3, context);
    products.push(...result.documents);
    if (result.documents.length < 3) break;
    checkpoint = result.checkpoint;
  }
  const traits = connector.traits.product!;
  const collections = await listCollectionImages(context);
  const join = catalogueJoin(products, traits, collections);
  const outcome = await fetchSalesReport(session, SEED_DAYS, { precision: 2, currency: 'EUR', capabilities: undefined });
  if (outcome.status !== 'ok' || outcome.report.version !== 7) throw new Error('Expected the v7 sales report');
  const { report } = outcome;
  const storeCategories = report.categories.map(({ collectionId, name }) => ({ id: collectionId, name }));
  const tillCategories = new Map<string, { id: string; name: string }>();
  for (const { sku } of report.products) {
    const product = products.find(doc => traits.getVariants!(doc).some(variant => variant.sku === sku))!;
    const variantId = traits.getVariants!(product).find(variant => variant.sku === sku)!.id;
    const category = join({ productId: traits.getId(product), variantId })!.category!;
    expect(storeCategories).toContainEqual(category);
    tillCategories.set(category.id, category);
  }
  expect(tillCategories.size).toBeGreaterThan(0);
  expect(tillCategories.size).toBe(report.categories.length);
  expect(new Set(tillCategories.values())).toEqual(new Set(storeCategories));
});

it('filters the v7 report by register and cashier, with no online figure, and answers 403 under the report_forbidden key', async () => {
  const session = await signedIn();
  const report = async (filter: { registerId?: string; cashierId?: string }) => {
    const outcome = await fetchSalesReport(session, { ...SEED_DAYS, ...filter }, { precision: 2, currency: 'EUR', capabilities: undefined });
    if (outcome.status !== 'ok') throw new Error(outcome.status);
    return outcome.report;
  };
  expect((await report({ cashierId: 'cashier@demo.vendurepos.com' })).orders.count).toBe(2);
  const nobody = await report({ cashierId: 'nobody' });
  expect(nobody.orders.count).toBe(0);
  expect(nobody.byHour).toEqual([]);
  expect(nobody.cashierId).toBe('nobody');
  const front = await report({ registerId: 'demo-front-counter' });
  expect(front.orders.count).toBe(0);
  expect(front.registerId).toBe('demo-front-counter');
  expect('online' in front ? front.online : undefined).toBeNull();
  expect('online' in nobody ? nobody.online : undefined).toBeNull();
  storage.setItem(DEMO_REPORT_FORBIDDEN_KEY, '1');
  expect(await fetchSalesReport(session, SEED_DAYS, { precision: 2, currency: 'EUR', capabilities: undefined })).toEqual({ status: 'forbidden' });
});

it('refuses a customer note only when the e2e refusal switch is set (#930)', async () => {
  const session = await signedIn();
  storage.setItem(DEMO_CUSTOMER_NOTE_REFUSED_KEY, '1');
  expect(await addCustomerNote(sessionContext(session), 'c1', 'x')).toEqual({ error: 'forbidden' });
  storage.removeItem(DEMO_CUSTOMER_NOTE_REFUSED_KEY);
  expect(await addCustomerNote(sessionContext(session), 'c1', 'x')).toEqual({ ok: true });
});

it('answers as a v4 plugin when the e2e report-version switch is 4 (#654)', async () => {
  const session = await signedIn();
  storage.setItem(DEMO_REPORT_VERSION_KEY, '4');
  for (const version of ['v7', 'v5']) {
    const newer = await fetch(`${session.url}/tally/v1/reports/sales/${version}?${new URLSearchParams(SEED_DAYS)}`, { headers: sessionContext(session).headers });
    expect(newer.status).toBe(404);
  }
  const outcome = await fetchSalesReport(session, SEED_DAYS, { precision: 2, currency: 'EUR', capabilities: undefined });
  if (outcome.status !== 'ok') throw new Error(outcome.status);
  expect(outcome.report).toMatchObject({ version: 4, cashRounding: expect.any(Object) });
  expect(outcome.report).not.toHaveProperty('cashiers');
  expect(outcome.report).not.toHaveProperty('brands');
  expect(outcome.report).not.toHaveProperty('refundRows');
});

it('P7: answers only the v7 report, with no cash rounding, and advertises no cashRounding', async () => {
  const session = await signedIn();
  for (const version of ['v6', 'v5', 'v4', 'v3']) {
    const older = await fetch(`${session.url}/tally/v1/reports/sales/${version}?${new URLSearchParams(SEED_DAYS)}`, { headers: sessionContext(session).headers });
    expect(older.status).toBe(404);
  }
  const outcome = await fetchSalesReport(session, SEED_DAYS, { precision: 2, currency: 'EUR', capabilities: undefined });
  expect(outcome).toMatchObject({ status: 'ok', report: { version: 7,
    cashRounding: { salesMinor: 0, orderCount: 0, unexplainedOrderCount: 0, refundedMinor: 0, refundCount: 0, netMinor: 0 } } });
  expect(DEMO_INFO).not.toHaveProperty('cashRounding');
  expect(original).not.toHaveBeenCalled();
});

it('reads the plugin versions and tax rounding through the app and real connector', async () => {
  expect(DEMO_INFO).toMatchObject({ contracts: { 'order.create': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'order.refund': [1] }, maxShippingLines: 1, lineTax: { none: true, classes: true }, receiptEmail: { v: 1 } });
  expect(await readCapabilities(await signedIn(), createVendureConnector())).toEqual({
    orderCreate: 10, orderRefund: 1, register: 1, taxRounding: { granularity: 'per_rate_group_items', mode: 'half_up' },
    lineTax: { none: true, classes: true }, receiptEmail: 1, coupons: true,
  });
});

it('keeps the demo catalogue equal to the dev catalogue with five stocked categories', () => {
  expect(CATALOGUE).toEqual(DEV_CATALOGUE);
  expect(CATALOGUE).toHaveLength(30);
  expect(new Set(CATALOGUE.map(product => product.slug)).size).toBe(30);
  const variants = CATALOGUE.flatMap(product => product.variants);
  expect(new Set(variants.map(variant => variant.sku)).size).toBe(variants.length);
  for (const category of ['Coffee', 'Drinkware', 'Apparel', 'Stationery', 'Gifts']) {
    expect(CATALOGUE.filter(product => product.category === category).length).toBeGreaterThanOrEqual(4);
  }
  const added = CATALOGUE.slice(10);
  expect(added.filter(product => product.variants.length > 1)).toHaveLength(4);
  expect(added.filter(product => !product.trackInventory)).toHaveLength(1);
  expect(added.filter(product => product.trackInventory && product.variants.every(variant => variant.shopFloorStock === 0))).toHaveLength(2);
});

// The SVG document inside a demo picture's data URI.
function svgOf(uri: string) {
  // react-native-web re-encodes a ";utf8," SVG payload, which breaks an already-encoded one.
  expect(uri.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
  return decodeURIComponent(uri.slice(uri.indexOf(',') + 1));
}

it('gives every product its own bundled SVG picture under 1.5 KB, and variants none of their own', () => {
  const products = new DemoStore(storage).products();
  const connector = createVendureConnector();
  for (const product of products) {
    const svg = svgOf(product.featuredAsset.preview);
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 160 160">.*<\/svg>$/);
    expect(new TextEncoder().encode(svg).length).toBeLessThan(1536);
    expect(svg).not.toMatch(/<text|Gradient|filter|https?:\/\/(?!www\.w3\.org\/2000\/svg")/);
    expect(product.assets).toEqual([product.featuredAsset]);
    expect(connector.traits.product!.getImageUrl(product)).toBe(product.featuredAsset.preview);
    expect(product.variants.every(variant => variant.featuredAsset === null)).toBe(true);
    const category = CATALOGUE.find(entry => entry.slug === product.slug)!.category;
    expect(product.featuredAsset.preview).not.toBe(demoCategoryImage(category));
  }
  expect(new Set(products.map(product => product.featuredAsset.preview)).size).toBe(products.length);
  expect(new Set(products.map(product => product.featuredAsset.id)).size).toBe(products.length);
});

it('falls back to a category picture for an unknown slug instead of throwing', () => {
  expect(demoProductImage('no-such-slug')).toBe(demoCategoryImage('Gifts'));
  expect(demoProductImage('no-such-slug', 'Coffee')).toBe(demoCategoryImage('Coffee'));
  for (const category of ['Coffee', 'Drinkware', 'Apparel', 'Stationery', 'Gifts'] as const) {
    expect(new TextEncoder().encode(svgOf(demoCategoryImage(category))).length).toBeLessThan(1536);
  }
});

it('seeds three historic server orders without changing the till stock baseline', () => {
  const store = new DemoStore(storage);
  expect(store.customers().totalItems).toBe(8);
  // Persist the initial history without applying an order or touching stock.
  store.createCustomer({ firstName: 'Test', lastName: 'Visitor', emailAddress: 'test@example.com' });
  const state = JSON.parse(values.get(DEMO_STORAGE_KEY)!);
  expect(state.orders).toHaveLength(3);
  expect(state.orders.map((order: OrderCreatePayload) => [order.subtotalMinor, order.taxMinor, order.totalMinor]))
    .toEqual([[800, 152, 952], [2198, 154, 2352], [1499, 285, 1784]]);
  expect(state.orders.map((order: OrderCreatePayload) => order.lines.map(line => line.variantId)))
    .toEqual([['1'], ['2', '4'], ['15']]);
  expect(state.orders[2].customer).toEqual({ customerId: 'c1', email: 'ada@demo.vendurepos.com' });
  for (const product of store.products()) for (const variant of product.variants) {
    const seeded = CATALOGUE.flatMap(product => product.variants).find(seeded => seeded.sku === variant.sku)!;
    expect(variant.stockLevels[0].stockOnHand).toBe(seeded.shopFloorStock);
  }
});

it('lists the seeded orders newest first through the real connector, then a sale, and the seeds again after Reset demo', async () => {
  const session = await signedIn();
  const seeded = await loadOrderHistory(session, englishT);
  expect(seeded).toHaveProperty('orders');
  if (!('orders' in seeded)) throw new Error(seeded.notice.text);
  expect(seeded.orders.map(order => order.id)).toEqual(['3', '2', '1']);
  expect(seeded.orders[0]).toMatchObject({
    code: 'DEMO-000003', state: 'PaymentSettled', orderPlacedAt: '2025-12-30T14:00:00.000Z',
    currencyCode: 'EUR', totalQuantity: 1,
    customer: { id: 'c1', firstName: 'Ada', lastName: 'Lovelace', emailAddress: 'ada@demo.vendurepos.com' },
    customFields: { tallyClientOrderId: 'seed-order-3' },
  });
  const limited = await listVendureOrders(sessionContext(session), { take: 2 });
  expect(limited.items).toHaveLength(2);
  expect(limited.totalItems).toBe(3);
  expect((await send(session, ORDER))[0].status).toBe('applied');
  expect(seeded.orders[0].totalWithTax).toBe(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders[2].totalMinor);
  const sold = await loadOrderHistory(session, englishT);
  expect(sold).toHaveProperty('orders');
  if (!('orders' in sold)) throw new Error(sold.notice.text);
  expect(sold.orders[0]).toMatchObject({
    id: '4', code: 'DEMO-000004', totalWithTax: 1904, total: 1600, totalQuantity: 2,
    customFields: { tallyClientOrderId: 'order' },
  });
  installed.reset();
  expect(await loadOrderHistory(session, englishT)).toEqual(seeded);
  expect(original).not.toHaveBeenCalled();
});

it('splits integer totals by largest remainder, with earlier lines winning ties', () => {
  expect(largestRemainder(100, [1, 1, 1])).toEqual([34, 33, 33]);
  expect(largestRemainder(10, [0, 0])).toEqual([5, 5]);
  expect(largestRemainder(1904, [1600])).toEqual([1904]);
  const weights = [3, 7, 11];
  const shares = largestRemainder(1001, weights);
  expect(shares.reduce((sum, share) => sum + share, 0)).toBe(1001);
  shares.forEach((share, index) => {
    expect(Number.isInteger(share)).toBe(true);
    expect(Math.abs(share - 1001 * weights[index] / 21)).toBeLessThan(1);
  });
});

it('reads a seeded order detail through sign-in and the real connector', async () => {
  const session = await signedIn();
  const order = await getVendureOrder(sessionContext(session), '1');
  expect(order).toMatchObject({ code: 'DEMO-000001', state: 'Shipped', totalWithTax: 952,
    customFields: { tallyClientOrderId: null } });
  expect(order!.lines).toHaveLength(1);
  expect(order!.lines[0]).toMatchObject({ productVariant: { sku: 'TALLY-MUG' }, quantity: 1,
    proratedLinePriceWithTax: 952, taxRate: 19 });
  expect(order!.payments![0]).toMatchObject({ amount: 952, state: 'Settled', method: 'cash', metadata: { tender: { method: 'cash' } } });
  const view = orderDetailView(order!, englishT);
  expect(view.total).toBe('€9.52');
  expect(view.lineItems[0].total).toBe('€9.52');
});

it('seeds order 1 as a shipped storefront order with its fulfilment, and the till orders with none', () => {
  const store = new DemoStore();
  expect(store.order('1')).toMatchObject({ state: 'Shipped', customFields: { tallyClientOrderId: null },
    fulfillments: [{ id: 'f1', state: 'Shipped', method: 'Courier', trackingCode: 'DEMO-TRACK-0001' }] });
  expect(store.order('2')).toMatchObject({ state: 'PaymentSettled', customFields: { tallyClientOrderId: 'seed-order-2' },
    fulfillments: [] });
});

it('a demo sale paid with change reprints with the charged total, the tendered cash and the change', async () => {
  const session = await signedIn();
  const [cash] = ORDER.payload.payments;
  expect(cash).toMatchObject({ method: 'cash', amountMinor: ORDER.payload.totalMinor, tenderedMinor: 2000 });
  expect(cash.changeMinor).toBe(cash.tenderedMinor! - ORDER.payload.totalMinor);
  const [applied] = await send(session, ORDER);
  expect(applied).toMatchObject({ status: 'applied', serverRefs: { orderId: '4' } });
  const detail = new DemoStore(storage).order('4') as unknown as VendureOrder;
  const receipt = storedReceiptData(detail, { storeName: 'x', moneyPrecision: 2, pricesIncludeTax: ORDER.payload.pricesIncludeTax });
  expect(receipt.totals.totalMinor).toBe(detail.totalWithTax);
  expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 2000 }]);
  expect(receipt.changeDueMinor).toBe(2000 - detail.totalWithTax);
  expect(receipt.payments[0].amountMinor - receipt.changeDueMinor).toBe(receipt.totals.totalMinor);
});

it('reads v5 detail with charges separate from the exact goods allocation and matching summary fields', async () => {
  const session = await signedIn();
  expect((await send(session, V5_ORDER))[0].status).toBe('applied');
  const context = sessionContext(session);
  const order = (await getVendureOrder(context, '4'))!;
  expect(order.lines).toHaveLength(2);
  expect(order.lines[1].customFields?.tallyCustomName).toBe('Gift wrapping');
  expect(order.surcharges[0].priceWithTax).toBe(119);
  expect(order.shippingLines[0].priceWithTax).toBe(238);
  expect(order.lines.reduce((sum, line) => sum + line.proratedLinePriceWithTax, 0)
    + order.surcharges.reduce((sum, charge) => sum + charge.priceWithTax, 0)).toBe(order.subTotalWithTax);
  expect(order.subTotalWithTax).toBe(3332 - 238);
  expect(order.subTotalWithTax + order.shippingWithTax).toBe(order.totalWithTax);
  expect(order.totalWithTax).toBe(3332);
  expect(order.total).toBe(3332 - 532);
  expect(order.taxSummary).toEqual([{ description: 'Standard DE', taxRate: 19, taxBase: 2800, taxTotal: 532 }]);
  expect(order.customFields?.tallySnapshot).toBe(JSON.stringify({ display: V5_ORDER.payload.display, taxByRate: V5_ORDER.payload.taxByRate }));
  const summary = (await listVendureOrders(context)).items.find(row => row.id === '4');
  expect(summary).toBeDefined();
  expect(order).toMatchObject(summary!);
});

const TWO_RATE_ORDERS = [
  ['tax-exclusive', { pricesIncludeTax: false, units: [900, 900], discountMinor: 0,
    taxMinor: 234, totalMinor: 2034, gross: [1071, 963], net: [900, 900] }],
  ['tax-exclusive with a line discount', { pricesIncludeTax: false, units: [900, 900], discountMinor: 100,
    taxMinor: 215, totalMinor: 1915, gross: [952, 963], net: [800, 900] }],
  ['tax-inclusive', { pricesIncludeTax: true, units: [1190, 1070], discountMinor: 0,
    taxMinor: 260, totalMinor: 2260, gross: [1190, 1070], net: [1000, 1000] }],
  ['tax-inclusive with a line discount', { pricesIncludeTax: true, units: [1190, 1070], discountMinor: 119,
    taxMinor: 241, totalMinor: 2141, gross: [1071, 1070], net: [900, 1000] }],
] as const;

function twoRateOrder(row: typeof TWO_RATE_ORDERS[number][1]): CommandEnvelope<OrderCreatePayload> {
  const { pricesIncludeTax, units, discountMinor, taxMinor, totalMinor, gross, net } = row;
  const discount = discountMinor ? { discountMinor } : {};
  return {
    ...ORDER, version: 5,
    payload: {
      ...ORDER.payload, pricesIncludeTax,
      lines: [
        { clientLineId: 'standard', custom: { name: 'Standard', taxStatus: 'taxable', taxClass: '1' },
          quantity: 1, unitPriceMinor: units[0], ...discount },
        { clientLineId: 'reduced', custom: { name: 'Reduced', taxStatus: 'taxable', taxClass: '2' },
          quantity: 1, unitPriceMinor: units[1] },
      ],
      subtotalMinor: totalMinor - taxMinor, ...discount, taxMinor, totalMinor,
      payments: [{ clientPaymentId: 'payment', method: 'cash', amountMinor: totalMinor }],
      display: { ...ORDER.payload.display!, taxInclusive: pricesIncludeTax, subtotalMinor: units[0] + units[1],
        discountMinor, taxMinor, totalMinor, lines: [
          { clientLineId: 'standard', amountMinor: units[0],
            discounts: discountMinor ? [{ discountId: 'discount', amountMinor: discountMinor }] : [] },
          { clientLineId: 'reduced', amountMinor: units[1], discounts: [] },
        ] },
      taxByRate: [
        { ratePpm: 190000, code: 'Standard DE', netMinor: net[0], taxMinor: gross[0] - net[0], grossMinor: gross[0] },
        { ratePpm: 70000, code: 'Reduced DE', netMinor: net[1], taxMinor: gross[1] - net[1], grossMinor: gross[1] },
      ],
    },
  };
}

it.each(TWO_RATE_ORDERS)("#1216: shares a two-rate order by each line's own tax rate: %s", async (_, row) => {
  const session = await signedIn();
  expect((await send(session, twoRateOrder(row)))[0].status).toBe('applied');
  const order = await detail(session, '4');
  const gross = order.lines.map(line => line.proratedLinePriceWithTax);
  const net = order.lines.map(line => line.proratedLinePrice);
  expect(gross).toEqual(row.gross);
  expect(net).toEqual(row.net);
  expect(order.lines.map(line => line.taxRate)).toEqual([19, 7]);
  expect(gross.reduce((sum, amount) => sum + amount, 0)).toBe(order.totalWithTax);
  expect(net.reduce((sum, amount) => sum + amount, 0)).toBe(order.total);
});

it("#1216: refunds one line of a two-rate sale at that line's own gross", async () => {
  const session = await signedIn();
  expect((await send(session, OPEN, twoRateOrder(TWO_RATE_ORDERS[0][1]))).map(result => result.status)).toEqual(['applied', 'applied']);
  const [result] = await send(session, refundEnvelope(await detail(session, '4'), 1, 'standard'));
  expect(result).toMatchObject({ status: 'applied', refund: { totalMinor: 1071 } });
});

it('returns null through the real connector for an order that does not exist', async () => {
  const session = await signedIn();
  expect(await getVendureOrder(sessionContext(session), '99')).toBeNull();
});

it('pulls the whole catalogue with paginated replication and honours its checkpoints', async () => {
  const context = sessionContext(await signedIn());
  const connector = createVendureConnector({ barcodeField: 'barcode' });
  const pull = connector.replication!.products!.pull;
  const products: any[] = [];
  let checkpoint;
  for (let pass = 0; pass < 10; pass++) {
    const result = await pull.handler(checkpoint, 3, context);
    products.push(...result.documents);
    checkpoint = result.checkpoint;
  }
  expect(products).toHaveLength(30);
  expect(new Set(products.flatMap(product => product.collections.map((collection: { name: string }) => collection.name))))
    .toEqual(new Set(['Coffee', 'Drinkware', 'Apparel', 'Stationery', 'Gifts']));
  expect(products.flatMap(product => product.variants)).toHaveLength(46);
  expect(new Set(products.map(product => product.id)).size).toBe(30);
  expect(products[0].variants[0]).toMatchObject({ sku: 'TALLY-MUG', price: 800, priceWithTax: 952, customFields: { barcode: barcodeOf(0) } });
  expect(connector.traits.product!.getVariants!(products[0])[0].barcode).toBe(barcodeOf(0));
  expect(connector.traits.product!.getStock(products[0]).quantity).toBe(CATALOGUE[0].variants[0].shopFloorStock);
  expect(connector.traits.product!.getStock(products.at(-1))).toEqual({ status: 'in_stock' });
  expect((await pull.handler(checkpoint, 3, context)).documents).toEqual([]);
  const ids = [];
  for await (const page of connector.reconcile!.ids!.fetchPages(context)) ids.push(...page);
  expect(ids).toEqual(products.map(product => ({ id: product.id, variantIds: product.variants.map((variant: any) => variant.id) })));
  for await (const page of connector.reconcile!.prices!.fetchPages(context)) {
    expect([...page]).toEqual(products.map(product => [product.id, connector.reconcile!.prices!.fingerprint(product)]));
  }
  const sync = connector.sync!.products!;
  expect(await sync.fetchAllIds(context)).toHaveLength(30);
  expect((await sync.fetchByIds(['1', '10'], context)).map(product => product.id)).toEqual(['1', '10']);
  expect(await sync.fetchModifiedAfter!('2000-01-01T00:00:00.000Z', context)).toHaveLength(30);
  expect(await sync.fetchModifiedAfter!('2099-01-01T00:00:00.000Z', context)).toEqual([]);
});

it('provides product materials and variant supplier codes for custom-field search', () => {
  const products = new DemoStore(storage).products();
  expect(products[0].customFields).toEqual({ material: 'stoneware', tags: [] });
  expect(products[1].variants[0].customFields).toEqual({ barcode: barcodeOf(1), supplierCode: 'SUP-0002' });
});

it('applies and replays v4 orders through orderTransport, persists them, and updates stock and variant reads', async () => {
  const session = await signedIn();
  const context = sessionContext(session);
  const feed = createVendureVariantFeedReplication('barcode', 0, 3).pull;
  const checkpoint = await feed.seedCheckpoint!(context);
  const before = await mugStock(session);
  const [applied] = await send(session, ORDER);
  expect(applied).toMatchObject({ status: 'applied', serverRefs: { orderId: expect.any(String), displayId: expect.any(String), totalMinor: 1904 } });
  expect(await send(session, ORDER)).toEqual([{ ...applied, status: 'duplicate' }]);
  expect((await send(session, { ...ORDER, payload: { ...ORDER.payload, totalMinor: 1905 } }))[0].error?.code).toBe('idempotency_mismatch');
  expect(await mugStock(session)).toBe(before - 2);
  const changed = await feed.handler(checkpoint, 100, context);
  expect(changed.documents.find(product => product.id === '1').variants[0].stockLevels[0].stockOnHand).toBe(before - 2);
  expect((await feed.handler(changed.checkpoint, 100, context)).documents).toEqual([]);
  // Three historic orders are seeded before this sale.
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders).toHaveLength(4);
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders.slice(3)).toEqual([ORDER.payload]);
  installed.uninstall();
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
  expect(await send(session, { ...ORDER, attempt: 2, payload: Object.fromEntries(Object.entries(ORDER.payload).reverse()) as unknown as OrderCreatePayload }))
    .toEqual([{ ...applied, status: 'duplicate' }]);
  expect(await mugStock(session)).toBe(before - 2);
  expect([...values.keys()]).toEqual([DEMO_STORAGE_KEY]);
});

it('applies v5 charges and custom lines once, decrementing only the mug stock', async () => {
  const session = await signedIn();
  const before = await mugStock(session);
  const [applied] = await send(session, V5_ORDER);
  expect(applied).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 3332 } });
  expect(await mugStock(session)).toBe(before - 2);
  expect(await send(session, V5_ORDER)).toEqual([{ ...applied, status: 'duplicate' }]);
  expect(await mugStock(session)).toBe(before - 2);
  const state = JSON.parse(values.get(DEMO_STORAGE_KEY)!);
  // Three historic orders are seeded before this sale.
  expect(state.orders).toHaveLength(4);
  expect(state.orders.slice(3)).toEqual([V5_ORDER.payload]);
  expect(state.stock).not.toHaveProperty('undefined');
});

it('keeps a v7 sale\'s note on the demo order', async () => {
  const command = { ...ORDER, version: 7, payload: { ...ORDER.payload, note: 'Gift wrap, please' } } as CommandEnvelope<OrderCreatePayload>;
  expect((await send(await signedIn(), command))[0].status).toBe('applied');
  const state = JSON.parse(values.get(DEMO_STORAGE_KEY)!);
  expect(state.orders.slice(3)).toEqual([command.payload]);
  expect(state.orders[3].note).toBe('Gift wrap, please');
});

it('refuses a second shipping charge before checking tax classes and records the refusal', async () => {
  const session = await signedIn();
  const command = { ...V5_ORDER, payload: { ...V5_ORDER.payload,
    shipping: [...V5_ORDER.payload.shipping!, { ...V5_ORDER.payload.shipping![0], clientShippingId: 'second' }],
    fees: [{ ...V5_ORDER.payload.fees![0], taxClass: 'Luxury' }],
  } };
  const [result] = await send(session, command);
  expect(result).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
    message: 'shipping[1]: shipping_single: this store takes one shipping charge per order' } });
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).ledger[command.id].result).toEqual(result);
  // Only the three seeded historic orders remain after rejection.
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders).toHaveLength(3);
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders.slice(3)).toEqual([]);
  expect(await mugStock(session)).toBe(CATALOGUE[0].variants[0].shopFloorStock);
  expect(await send(session, command)).toEqual([result]);
});

it.each(['fees', 'shipping', 'lines'] as const)('refuses unknown tax classes on %s with the path and replays the refusal', async field => {
  const session = await signedIn();
  const payload = { ...V5_ORDER.payload, [field]: field === 'lines'
    ? [{ ...V5_ORDER.payload.lines[1], custom: { ...V5_ORDER.payload.lines[1].custom!, taxClass: 'Luxury' } }]
    : V5_ORDER.payload[field]!.map(charge => ({ ...charge, taxClass: 'Luxury' })) };
  const command = { ...V5_ORDER, payload };
  const path = `${field}[0]${field === 'lines' ? '.custom' : ''}.taxClass`;
  const [result] = await send(session, command);
  expect(result).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
    message: `${path}: tax_class_unknown: no tax category "Luxury" in this store`, data: { reason: 'tax_class_unknown', path } } });
  // Only the three seeded historic orders remain after rejection.
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders).toHaveLength(3);
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders.slice(3)).toEqual([]);
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).ledger[command.id].result).toEqual(result);
  expect(await mugStock(session)).toBe(CATALOGUE[0].variants[0].shopFloorStock);
  installed.uninstall();
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
  expect(await send(session, command)).toEqual([result]);
});

it.each(['reduced', ' ReDuCeD ', '2'])('accepts a fee tax class by trimmed name or id: %s', async taxClass => {
  const command = { ...V5_ORDER, payload: { ...V5_ORDER.payload, fees: [{ ...V5_ORDER.payload.fees![0], taxClass }] } };
  expect((await send(await signedIn(), command))[0].status).toBe('applied');
});

it('applies register commands in array order, enforces one open session and closure numbering, and replays recorded results', async () => {
  const session = await signedIn();
  const open = register('register.session.open', 'open', { sessionId: 'session', registerId: 'register', openedAt: TIME, countedFloatMinor: 1000 });
  const another = register('register.session.open', 'another', { ...open.payload, sessionId: 'another-session' });
  const closure = register('register.closure.submit', 'closure', {
    closureId: 'closure', sessionId: 'session', registerId: 'register', number: 1, openedAt: TIME, closedAt: TIME,
    tillExpected: { cash: 2904 }, counted: { cash: 2900 }, periodSalesTotalMinor: 1904, periodRefundsTotalMinor: 0,
    perpetualSalesTotalMinor: 1904, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
    softwareVersion: 'demo-test', orderIds: ['order'], movementIds: ['movement', 'void'],
  });
  const results = await send(session, open, another, ORDER,
    register('register.session.transition', 'counting', { sessionId: 'session', status: 'counting', at: TIME }),
    register('register.movement.record', 'movement', { movementId: 'movement', sessionId: 'session', type: 'paid_in', amountMinor: 100, reason: 'Float', createdAt: TIME }),
    register('register.movement.void', 'void', { movementId: 'void', sessionId: 'session', voids: 'movement', createdAt: TIME }),
    { ...closure, id: 'wrong-number', payload: { ...closure.payload, number: 2 } }, closure);
  expect(results[0].register?.session).toEqual({ id: 'session', status: 'open', expected: { cash: 1000 }, salesCount: 0 });
  expect(results[1].error).toMatchObject({ code: 'register_session_already_open', data: { sessionId: 'session' } });
  expect(results[3].register?.session).toEqual({ id: 'session', status: 'counting', expected: { cash: 2904 }, salesCount: 1 });
  expect(results[4].register?.session?.expected).toEqual({ cash: 3004 });
  expect(results[5].register?.session?.expected).toEqual({ cash: 2904 });
  expect(results[6].error?.code).toBe('register_closure_number_invalid');
  expect(results[7]).toMatchObject({ status: 'applied', register: {
    closure: { serverClosureId: 'closure', number: 1, expected: { cash: 2904 }, variance: { cash: -4 } },
    counters: { lastClosureNumber: 1, perpetualSalesTotalMinor: 1904, perpetualRefundsTotalMinor: 0 },
  } });
  installed.uninstall();
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
  expect(await send(session, open, closure)).toEqual([{ ...results[0], status: 'duplicate' }, { ...results[7], status: 'duplicate' }]);
  expect(await send(session, another)).toEqual([results[1]]);
  expect((await send(session, { ...another, id: 'new-open' }))[0].status).toBe('applied');
});

it('GET /tally/v1/registers/:id sends the live session movements in the plugin shape, voids included', async () => {
  const createdAt = '2026-10-01T10:30:00.000Z';
  const voidedAt = '2026-10-01T10:35:00.000Z';
  await send(await signedIn(),
    register('register.session.open', 'open', { sessionId: 'session', registerId: 'register', openedAt: TIME, countedFloatMinor: 5000 }),
    register('register.movement.record', 'movement', { movementId: 'movement', sessionId: 'session', type: 'paid_in', amountMinor: 1000,
      reason: 'Float top-up', createdAt, createdBy: 'cashier' }),
    register('register.movement.void', 'void', { movementId: 'void', sessionId: 'session', voids: 'movement', createdAt: voidedAt }));
  const store = new DemoStore(storage);
  expect(store.register('register', 0, 10)?.session?.movements).toEqual([
    { id: 'movement', type: 'paid_in', amountMinor: 1000, reason: 'Float top-up', voids: null, createdAt, createdBy: 'cashier' },
    { id: 'void', type: 'void', amountMinor: 0, reason: null, voids: 'movement', createdAt: voidedAt, createdBy: null },
  ]);
});

it('supports all order versions and refuses unsupported versions without claiming their ids', async () => {
  const session = await signedIn();
  const unsupported = { ...ORDER, version: 11 } as unknown as AnyCommandEnvelope;
  expect((await send(session, unsupported))[0].error).toMatchObject({ code: 'unsupported_version', data: { orderCreate: 10 } });
  expect((await send(session, ORDER))[0].status).toBe('applied');
  for (const version of [1, 2, 3] as const) {
    const payload = { ...ORDER.payload, clientOrderId: `order-${version}` };
    if (version < 3) { delete payload.display; delete payload.taxByRate; delete payload.sessionId; }
    expect((await send(session, { ...ORDER, id: `v${version}`, version, payload }))[0].status).toBe('applied');
  }
  const open = register('register.session.open', 'open', { sessionId: 'session', registerId: 'register', openedAt: TIME, countedFloatMinor: 0 });
  expect((await send(session, { ...open, version: 2 }))[0].error).toMatchObject({ code: 'unsupported_version', data: { register: 1 } });
  expect((await send(session, open))[0].status).toBe('applied');
});

it('passes other origins through unchanged and restores the exact original fetch', async () => {
  const request = new Request('https://another.invalid/resource', { method: 'POST', body: 'unchanged' });
  const init = { headers: { 'X-Test': 'untouched' } };
  expect(await (await fetch(request, init)).text()).toBe('outside');
  expect(original.mock.calls[0][0]).toBe(request);
  expect(original.mock.calls[0][1]).toBe(init);
  expect(await request.text()).toBe('unchanged');
  installed.uninstall();
  expect(globalThis.fetch).toBe(original);
});

it('resets stock and the ledger back to the seed and removes the storage key', async () => {
  const session = await signedIn();
  await send(session, ORDER);
  installed.reset();
  expect(values.has(DEMO_STORAGE_KEY)).toBe(false);
  expect(await mugStock(session)).toBe(CATALOGUE[0].variants[0].shopFloorStock);
  expect((await send(session, ORDER))[0].status).toBe('applied');
});

it('names an unknown GraphQL operation in a status-200 error', async () => {
  const response = await fetch(`${DEMO_STORE_ORIGIN}/admin-api`, {
    method: 'POST', body: JSON.stringify({ query: 'query MissingDemoOperation { unknown }' }),
  });
  expect(response).toBeInstanceOf(Response);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ errors: [{ message: 'Unknown operation: MissingDemoOperation' }] });
});

it('a saved demo state from before customers still searches the seeded customers', () => {
  storage.setItem(DEMO_STORAGE_KEY, JSON.stringify({ stock: {}, ledger: {}, orders: [], sessions: {}, movements: [], closures: [] }));
  const store = new DemoStore(storage);
  expect(store.customers({ q: 'ada' }).items[0].emailAddress).toBe('ada@demo.vendurepos.com');
});

it('searches demo customers by email or name, case-insensitively', async () => {
  const session = await signedIn();
  const context = sessionContext(session);
  const connector = createVendureConnector();
  const ada = { id: 'c1', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@demo.vendurepos.com' };
  for (const query of ['ADA@DEMO.VENDUREPOS.COM', 'aDa', 'LOVElaCE']) {
    expect(await connector.searchCustomers!(context, query)).toEqual([ada]);
  }
  expect((await connector.searchCustomers!(context, 'demo.vendurepos.com')).map(customer => customer.name))
    .toEqual(['Grace Hopper', 'Katherine Johnson', 'Donald Knuth', 'Barbara Liskov', 'Ada Lovelace', 'Margaret Mead', 'Alan Turing', 'Dorothy Vaughan']);
  expect((await connector.searchCustomers!(context, 'demo.vendurepos.com', { limit: 1 })).map(customer => customer.id)).toEqual(['c2']);
  expect(await connector.searchCustomers!(context, 'nobody')).toEqual([]);
  expect(await connector.getCustomer!(context, 'c1')).toEqual(ada);
  expect(await connector.getCustomer!(context, 'unknown')).toBeNull();
  const response = await fetch(`${DEMO_STORE_ORIGIN}/admin-api`, {
    method: 'POST', body: JSON.stringify({ query: 'query { customers { totalItems items { id } } }', variables: { take: 1 } }),
  });
  expect(await response.json()).toEqual({ data: { customers: { totalItems: 8, items: [{ id: 'c2' }] } } });
  const payload = { ...ORDER.payload, customer: { customerId: ada.id } };
  expect((await send(session, { ...ORDER, payload }))[0].status).toBe('applied');
  // Three historic orders are seeded before this customer sale.
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders[3].customer).toEqual(payload.customer);
});

it('creates a demo customer and refuses its email twice, as Vendure does', async () => {
  const session = await signedIn();
  const context = sessionContext(session);
  const connector = createVendureConnector();
  const input = { email: 'empty-names@demo.vendurepos.com', firstName: '', lastName: '', phone: '+44 20 7946 0001' };
  const customer = await connector.createCustomer!(context, input);
  expect(customer).toEqual({ id: 'c9', name: input.email, email: input.email, phone: input.phone });
  installed.uninstall();
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
  expect(await connector.getCustomer!(context, customer.id)).toEqual(customer);
  expect(await connector.searchCustomers!(context, input.email)).toEqual([customer]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(`${DEMO_STORE_ORIGIN}/admin-api`, {
      method: 'POST', body: JSON.stringify({
        query: 'mutation($input: CreateCustomerInput!) { createCustomer(input: $input) { __typename ... on Customer { id } ... on ErrorResult { errorCode message } } }',
        variables: { input: { emailAddress: input.email, firstName: '', lastName: '' } },
      }),
    });
    expect(await response.json()).toEqual({ data: { createCustomer: {
      __typename: 'EmailAddressConflictError', errorCode: 'EMAIL_ADDRESS_CONFLICT_ERROR', message: 'The email address is not available.',
    } } });
  }
  expect(await connector.searchCustomers!(context, input.email)).toEqual([customer]);
  const payload = { ...ORDER.payload, customer: { customerId: customer.id } };
  expect((await send(session, { ...ORDER, payload }))[0].status).toBe('applied');
  // Three historic orders are seeded before this customer sale.
  expect(JSON.parse(values.get(DEMO_STORAGE_KEY)!).orders[3].customer).toEqual(payload.customer);
});

it('updates only the given customer fields and persists them', () => {
  const store = new DemoStore(storage);
  const before = structuredClone(store.customer('c1'));
  expect(store.updateCustomer({ id: 'c1', lastName: 'King', phoneNumber: '' })).toEqual({ ...before, lastName: 'King', phoneNumber: '' });
  expect(new DemoStore(storage).customer('c1')).toEqual({ ...before, lastName: 'King', phoneNumber: '' });
  expect(store.updateCustomer({ id: 'unknown', lastName: 'Nobody' })).toBeNull();
});

it('refuses another customer email without changing either customer, but accepts its own', () => {
  const store = new DemoStore(storage);
  const ada = structuredClone(store.customer('c1'))!;
  const other = structuredClone(store.customer('c2'))!;
  expect(store.updateCustomer({ id: ada.id, emailAddress: other.emailAddress, lastName: 'Wrong' }))
    .toEqual({ __typename: 'EmailAddressConflictError', errorCode: 'EMAIL_ADDRESS_CONFLICT_ERROR', message: 'The email address is not available.' });
  for (const customer of [ada, other]) {
    expect(store.customer(customer.id)).toEqual(customer);
    expect(new DemoStore(storage).customer(customer.id)).toEqual(customer);
  }
  expect(store.updateCustomer({ id: ada.id, emailAddress: ada.emailAddress })).toEqual(ada);
});

it('deletes one saved address, and the first remaining address by id takes over the defaults, as Vendure', () => {
  const store = new DemoStore(storage);
  const second = store.saveAddress({ streetLine1: '1 Second St', city: 'Leeds', countryCode: 'GB' }, 'c1')!;
  expect(second).toMatchObject({ defaultBillingAddress: false, defaultShippingAddress: false });
  expect(store.deleteAddress('a1')).toBe(true);
  expect(store.customer('c1')!.addresses).toEqual([{ ...second, defaultBillingAddress: true, defaultShippingAddress: true }]);
  expect(new DemoStore(storage).customer('c1')!.addresses).toEqual(store.customer('c1')!.addresses);
  expect(store.deleteAddress('a1')).toBe(false);
  expect(store.deleteAddress(second.id)).toBe(true);
  expect(store.customer('c1')!.addresses).toEqual([]);
});

it('keeps Ada’s seeded order linked by id after her email changes', () => {
  const store = new DemoStore(storage);
  store.updateCustomer({ id: 'c1', emailAddress: 'new@x.test' });
  expect(store.orderSummaries().find(order => order.id === '3')).toMatchObject({ customer: { id: 'c1' } });
});

it('keeps Ada’s seeded order when another customer takes her old email', () => {
  const store = new DemoStore(storage);
  store.updateCustomer({ id: 'c1', emailAddress: 'new@x.test' });
  expect(store.createCustomer({ firstName: 'New', lastName: 'Customer', emailAddress: 'ada@demo.vendurepos.com' }))
    .toMatchObject({ __typename: 'Customer', id: 'c9' });
  // Put the email match first so an id-or-email lookup cannot pass by array order.
  store.customerList().reverse();
  expect(store.orderSummaries().find(order => order.id === '3')).toMatchObject({ customer: { id: 'c1' } });
});

it('refuses customer email conflicts regardless of case and surrounding spaces', () => {
  const store = new DemoStore(storage);
  const emailAddress = '  ADA@DEMO.VENDUREPOS.COM  ';
  expect(store.createCustomer({ firstName: '', lastName: '', emailAddress })).toMatchObject({ __typename: 'EmailAddressConflictError' });
  expect(store.updateCustomer({ id: 'c2', emailAddress })).toMatchObject({ __typename: 'EmailAddressConflictError' });
});

it('Reset demo removes created customers', async () => {
  const context = sessionContext(await signedIn());
  const connector = createVendureConnector();
  const customer = await connector.createCustomer!(context, { email: 'new@demo.vendurepos.com', firstName: 'New', lastName: 'Visitor' });
  installed.reset();
  expect(values.has(DEMO_STORAGE_KEY)).toBe(false);
  expect(await connector.searchCustomers!(context, customer.email!)).toEqual([]);
  expect(await connector.getCustomer!(context, customer.id)).toBeNull();
  installed.uninstall();
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
  expect((await connector.searchCustomers!(context, 'demo.vendurepos.com')).map(customer => customer.id))
    .toEqual(['c2', 'c4', 'c6', 'c5', 'c1', 'c7', 'c3', 'c8']);
});

it('reads and writes customer addresses through the app and real connector: a billing edit keeps every other field, and persists', async () => {
  const session = await signedIn(), context = sessionContext(session);
  expect((await readCountries(context)).map(country => country.value)).toEqual(['DE', 'GB', 'US']);
  const stored = (await readCustomerAddresses(context, 'c3'))!;
  expect(stored.billing).toEqual({ firstName: 'Alan Turing', company: 'Bombe Works', address1: '7 Enigma Lane', city: 'Wilmslow', postcode: 'SK9 1AA', country: 'GB' });
  const page = await loadCustomerPage(session, 'alan@', 0, englishT);
  if (!('customers' in page)) throw new Error('customers not listed');
  const row = page.customers[0]!;
  const billing = { ...stored.billing, city: 'Manchester' };
  await expect(saveCustomer(context, row, { firstName: 'Alan', lastName: 'Turing', email: row.email, phone: '', address: '' }, englishT,
    { stored, edited: { ...addressEditorValue(stored), billing } })).resolves.toMatchObject({ customer: { id: 'c3' } });
  installed.uninstall();
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
  // The seeded address was both defaults and shown as Same as billing, so shipping follows billing.
  expect(await readCustomerAddresses(context, 'c3')).toEqual({ billing, shipping: billing });
});

// The till the refund tests open: register 'register', session 'session', float EUR 10.00.
const OPEN = register('register.session.open', 'open', { sessionId: 'session', registerId: 'register', openedAt: TIME, countedFloatMinor: 1000 });
const TILL: RefundTill = { sessionId: 'session', registerId: 'register', deviceId: 'till', cashierRef: 'cashier@demo.vendurepos.com' };
// Three mugs paid unevenly by cash and card (a till card payment is method 'external'), with ORDER's tax shape.
const SPLIT: CommandEnvelope<OrderCreatePayload> = { ...ORDER, id: 'split-command', payload: { ...ORDER.payload, clientOrderId: 'split',
  lines: [{ ...ORDER.payload.lines[0], quantity: 3 }], subtotalMinor: 2400, taxMinor: 456, totalMinor: 2856,
  payments: [{ clientPaymentId: 'cash', method: 'cash', amountMinor: 2000 }, { clientPaymentId: 'card', method: 'external', amountMinor: 856 }],
  display: { ...ORDER.payload.display!, subtotalMinor: 2400, taxMinor: 456, totalMinor: 2856, lines: [{ clientLineId: 'line', amountMinor: 2400, discounts: [] }] },
  taxByRate: [{ ratePpm: 190000, code: 'Standard DE', netMinor: 2400, taxMinor: 456, grossMinor: 2856 }] } };

async function detail(session: Session, id: string) {
  const order = await getVendureOrder(sessionContext(session), id);
  if (!order) throw new Error(`No order ${id}`);
  return order;
}

/** The app's own envelope refunding `quantity` of the order's first line, with restock, under ids named after `name`. */
function refundEnvelope(order: Awaited<ReturnType<typeof detail>>, quantity: number, name: string, till = TILL) {
  return buildRefundEnvelope(order, { quantities: { [order.lines[0].id]: quantity }, reason: 'Damaged', restock: true }, till, 2,
    { id: `${name}-command`, clientRefundId: name, now: TIME });
}

/** The live session's expected cash, read from a register command's result. */
async function expectedCash(session: Session, id: string) {
  const [result] = await send(session, register('register.session.transition', id, { sessionId: 'session', status: 'open', at: TIME }));
  return result.register!.session!.expected!.cash;
}

it('answers one refund row for each refund it counts, oldest first, with the order code, reason and time', async () => {
  const session = await signedIn();
  await send(session, OPEN, ORDER, SPLIT);
  // The later refund is made first and has no reason; the earlier one goes back on two payments, so it is two refunds.
  const later = refundEnvelope(await detail(session, '4'), 1, 'later');
  const { reason: _none, ...payload } = later.payload;
  expect((await send(session, { ...later, payload: { ...payload, createdAt: '2026-10-01T11:00:00.000Z' } },
    refundEnvelope(await detail(session, '5'), 3, 'both'))).map(result => result.status)).toEqual(['applied', 'applied']);
  const outcome = await fetchSalesReport(session, { from: '2026-10-01T00:00:00.000Z', to: '2026-10-02T00:00:00.000Z', timezone: 'UTC' },
    { precision: 2, currency: 'EUR', capabilities: undefined });
  if (outcome.status !== 'ok' || outcome.report.version !== 7) throw new Error('Expected the v7 sales report');
  const [first, split] = [(await detail(session, '4')).code, (await detail(session, '5')).code];
  expect(outcome.report.refunds).toEqual({ count: 3, totalMinor: 952 + 2856, orderCount: 2 });
  expect(outcome.report.refundRows).toEqual([
    { kind: 'refund', id: '2', orderId: '5', orderCode: split, reason: 'Damaged', amountMinor: 2000, at: TIME },
    { kind: 'refund', id: '3', orderId: '5', orderCode: split, reason: 'Damaged', amountMinor: 856, at: TIME },
    { kind: 'refund', id: '1', orderId: '4', orderCode: first, reason: null, amountMinor: 952, at: '2026-10-01T11:00:00.000Z' },
  ]);
});

it('refunds a till sale a mug at a time: on the order, back in stock, out of expected cash, then nothing left', async () => {
  const session = await signedIn();
  expect((await send(session, OPEN, ORDER)).map(result => result.status)).toEqual(['applied', 'applied']);
  const sold = await mugStock(session);
  const before = await detail(session, '4');
  expect(await expectedCash(session, 'cash-sold')).toBe(2904);
  const [first] = await send(session, refundEnvelope(before, 1, 'first'));
  expect(first).toMatchObject({ status: 'applied', refund: { totalMinor: 952, byMethod: { cash: 952 } } });
  expect(first.refund!.refunds).toEqual([{ id: '1', paymentId: '4-p1', totalMinor: 952, state: 'Settled' }]);
  expect(await mugStock(session)).toBe(sold + 1);
  expect((await detail(session, '4')).payments![0].refunds)
    .toEqual([expect.objectContaining({ total: 952, state: 'Settled', lines: [{ orderLineId: '4-1', quantity: 1 }] })]);
  expect(await expectedCash(session, 'cash-first')).toBe(1952);
  const [second] = await send(session, refundEnvelope(await detail(session, '4'), 1, 'second'));
  expect(second).toMatchObject({ status: 'applied', refund: { totalMinor: 952 } });
  const [third] = await send(session, refundEnvelope(before, 1, 'third'));
  expect(third).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  expect((third.error!.data as { lines: { refundableQuantity: number }[] }).lines[0].refundableQuantity).toBe(0);
});

it('replays an applied refund as a duplicate and refuses its refund id under a new command id', async () => {
  const session = await signedIn();
  await send(session, OPEN, ORDER);
  const envelope = refundEnvelope(await detail(session, '4'), 1, 'once');
  const [applied] = await send(session, envelope);
  expect(applied.status).toBe('applied');
  expect(await send(session, envelope)).toEqual([{ ...applied, status: 'duplicate' }]);
  expect((await send(session, { ...envelope, id: 'another-command' }))[0])
    .toMatchObject({ status: 'rejected', error: { code: 'invalid_payload', message: 'clientRefundId: once is already refund 1' } });
});

it('refuses a total a cent off without recording it, so the right total under the same id applies', async () => {
  const session = await signedIn();
  await send(session, OPEN, ORDER);
  const envelope = refundEnvelope(await detail(session, '4'), 1, 'cent');
  expect((await send(session, { ...envelope, payload: { ...envelope.payload, totalMinor: 951 } }))[0]).toMatchObject({ status: 'rejected',
    error: { code: 'amount_mismatch', message: "Refund total 951 does not match the server's 952", data: { expectedMinor: 951, serverMinor: 952 } } });
  expect((await send(session, envelope))[0].status).toBe('applied');
});

it('refuses an unsupported version and a session that is not open, recording neither', async () => {
  const session = await signedIn();
  await send(session, OPEN, ORDER);
  const envelope = refundEnvelope(await detail(session, '4'), 1, 'nope', { ...TILL, sessionId: 'nope' });
  expect((await send(session, { ...envelope, version: 2 } as unknown as AnyCommandEnvelope))[0].error)
    .toMatchObject({ code: 'unsupported_version', data: { orderRefund: 1 } });
  expect((await send(session, envelope))[0].error).toEqual({ code: 'no_open_session',
    message: 'Session nope is not open on register register', data: { sessionId: 'nope' } });
});

it('splits a refund over cash then card, with the lines on the first refund only', async () => {
  const session = await signedIn();
  await send(session, OPEN, SPLIT);
  const [applied] = await send(session, refundEnvelope(await detail(session, '4'), 3, 'uneven'));
  expect(applied).toMatchObject({ status: 'applied', refund: { totalMinor: 2856, byMethod: { cash: 2000, external: 856 } } });
  expect(applied.refund!.refunds.map(refund => [refund.paymentId, refund.totalMinor])).toEqual([['4-p1', 2000], ['4-p2', 856]]);
  const { payments } = await detail(session, '4');
  expect(payments![0].refunds[0].lines).toEqual([{ orderLineId: '4-1', quantity: 3 }]);
  expect(payments![1].refunds[0].lines).toEqual([]);
});

it('a saved demo state from before refunds loads, reads the seeded orders and takes a refund', async () => {
  const session = await signedIn();
  await send(session, OPEN, ORDER);
  const saved = JSON.parse(values.get(DEMO_STORAGE_KEY)!);
  delete saved.refunds;
  values.set(DEMO_STORAGE_KEY, JSON.stringify(saved));
  installed.uninstall();
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
  expect((await detail(session, '2')).customFields?.tallyClientOrderId).toBe('seed-order-2');
  expect((await send(session, refundEnvelope(await detail(session, '4'), 1, 'old')))[0].status).toBe('applied');
});

it('counts a refund of a seeded order in the session that made it', async () => {
  const session = await signedIn();
  await send(session, OPEN);
  const [applied] = await send(session, refundEnvelope(await detail(session, '3'), 1, 'seeded'));
  expect(applied).toMatchObject({ status: 'applied', refund: { totalMinor: 1784, byMethod: { cash: 1784 } } });
  expect(await expectedCash(session, 'cash-seeded')).toBe(1000 - 1784);
});

// 3 mugs less EUR 1.00 is 2300 net, 2737 with tax: 2737 does not divide by 3.
const UNEVEN: CommandEnvelope<OrderCreatePayload> = { ...ORDER, id: 'uneven-order-command', payload: { ...ORDER.payload, clientOrderId: 'uneven-order',
  lines: [{ ...ORDER.payload.lines[0], quantity: 3, discountMinor: 100 }], subtotalMinor: 2300, discountMinor: 100, taxMinor: 437, totalMinor: 2737,
  payments: [{ clientPaymentId: 'cash', method: 'cash', amountMinor: 2737 }],
  display: { ...ORDER.payload.display!, subtotalMinor: 2300, discountMinor: 100, taxMinor: 437, totalMinor: 2737,
    lines: [{ clientLineId: 'line', amountMinor: 2300, discounts: [{ discountId: 'discount', amountMinor: 100 }] }] },
  taxByRate: [{ ratePpm: 190000, code: 'Standard DE', netMinor: 2300, taxMinor: 437, grossMinor: 2737 }] } };

it('refunds an uneven line a unit at a time in shares that add up to the line total', async () => {
  const session = await signedIn();
  expect((await send(session, OPEN, UNEVEN)).map(result => result.status)).toEqual(['applied', 'applied']);
  expect((await detail(session, '4')).lines[0].proratedLinePriceWithTax).toBe(2737);
  const totals: number[] = [];
  for (const name of ['u1', 'u2', 'u3']) {
    const [result] = await send(session, refundEnvelope(await detail(session, '4'), 1, name));
    expect(result.status).toBe('applied');
    totals.push(result.refund!.totalMinor);
  }
  expect(totals).toEqual([912, 913, 912]);
  expect(totals.reduce((sum, total) => sum + total, 0)).toBe(2737);
});

it('lists full order details newest first through the real connector', async () => {
  const session = await signedIn();
  const result = await loadOrderPage(session, { search: '', filters: {} }, 'UTC', 0, englishT);
  expect('orders' in result).toBe(true);
  if (!('orders' in result)) throw new Error(result.notice.text);
  expect(result.orders.map(order => order.id)).toEqual(['3', '2', '1']);
  expect(result.totalItems).toBe(3);
  expect(result.orders.find(order => order.id === '2')).toEqual(await getVendureOrder(sessionContext(session), '2'));
});

it('seeds every till order with the demo cashier; the storefront order has none', async () => {
  const session = await signedIn();
  const result = await loadOrderPage(session, { search: '', filters: {} }, 'UTC', 0, englishT);
  expect('orders' in result).toBe(true);
  if (!('orders' in result)) throw new Error(result.notice.text);
  for (const order of result.orders) {
    expect(order.customFields?.tallyCashierRef).toBe(order.id === '1' ? null : DEMO_CREDENTIALS.email);
  }
});

it("the demo store answers Store health's server totals", async () => {
  const session = await signedIn();
  expect(await readServerTotals(sessionContext(session))).toEqual({
    products: CATALOGUE.length, variants: CATALOGUE.flatMap(product => product.variants).length, orders: new DemoStore().orderSummaries().length,
  });
});

it('lists, searches and pages the store\'s customers through the demo', async () => {
  const session = await signedIn();
  const result = await loadCustomerPage(session, '', 0, englishT);
  if (!('customers' in result)) throw new Error(result.notice.text);
  expect(result.totalItems).toBe(8);
  expect(result.customers.map(customer => customer.lastName)).toEqual(['Hopper', 'Johnson', 'Knuth', 'Liskov', 'Lovelace', 'Mead', 'Turing', 'Vaughan']);
  expect(result.customers.find(customer => customer.lastName === 'Lovelace')?.billingAddress).toEqual(['12 Engine Row', 'London N1 9GU, GB']);
  expect(result.customers.find(customer => customer.lastName === 'Hopper')?.billingAddress).toEqual(['40 Compiler Court', 'Arlington VA 22202, US']);
  expect(result.customers.find(customer => customer.lastName === 'Mead')?.billingAddress).toEqual([]);
  expect(result.customers.find(customer => customer.lastName === 'Turing')?.groups).toEqual(['Coffee club', 'Trade']);
  expect(result.customers.find(customer => customer.lastName === 'Lovelace')?.groups).toEqual(['Coffee club']);
  expect(result.customers.find(customer => customer.lastName === 'Hopper')?.groups).toEqual([]);
  const searched = await loadCustomerPage(session, 'MEAD', 0, englishT);
  if (!('customers' in searched)) throw new Error(searched.notice.text);
  expect(searched.totalItems).toBe(1);
  expect(searched.customers.map(customer => customer.lastName)).toEqual(['Mead']);
  const later = await loadCustomerPage(session, '', 5, englishT);
  if (!('customers' in later)) throw new Error(later.notice.text);
  expect(later.totalItems).toBe(8);
  expect(later.customers.map(customer => customer.lastName)).toEqual(['Mead', 'Turing', 'Vaughan']);
});

it.each([['demo-000002', ['2']], ['LOVELACE', ['3']], ['zzz', []]] as const)('searches order codes and customer names: %s', async (search, ids) => {
  const result = await loadOrderPage(await signedIn(), { search, filters: {} }, 'UTC', 0, englishT);
  expect('orders' in result).toBe(true);
  if (!('orders' in result)) throw new Error(result.notice.text);
  expect(result.orders.map(order => order.id)).toEqual(ids);
  expect(result.totalItems).toBe(ids.length);
});

it.each([['PaymentSettled', 2], ['Shipped', 1], ['Cancelled', 0]] as const)('filters orders by status: %s', async (status, count) => {
  const result = await loadOrderPage(await signedIn(), { search: '', filters: { status } }, 'UTC', 0, englishT);
  expect(result).toMatchObject({ orders: expect.any(Array), totalItems: count });
  if (!('orders' in result)) throw new Error(result.notice.text);
  expect(result.orders).toHaveLength(count);
});

it.each([['c1', ['3']], ['c999', []]] as const)('lists orders for customer: %s', async (customerId, ids) => {
  const result = await loadOrderPage(await signedIn(), { search: '', filters: { customerId } }, 'UTC', 0, englishT);
  expect('orders' in result).toBe(true);
  if (!('orders' in result)) throw new Error(result.notice.text);
  expect(result.orders.map(order => order.id)).toEqual(ids);
  expect(result.totalItems).toBe(ids.length);
});

it('filters orders by the inclusive store date range', async () => {
  const result = await loadOrderPage(await signedIn(), { search: '', filters: { dateRange: { from: '2025-12-29', to: '2025-12-29' } } }, 'UTC', 0, englishT);
  expect('orders' in result).toBe(true);
  if (!('orders' in result)) throw new Error(result.notice.text);
  expect(result.orders.map(order => order.id)).toEqual(['2']);
});

it('pages orders with the total count before slicing', async () => {
  const result = await loadOrderPage(await signedIn(), { search: '', filters: {} }, 'UTC', 2, englishT);
  expect('orders' in result).toBe(true);
  if (!('orders' in result)) throw new Error(result.notice.text);
  expect(result.orders.map(order => order.id)).toEqual(['1']);
  expect(result.totalItems).toBe(3);
});

it('filters a posted sale by register and cashier custom fields', async () => {
  const session = await signedIn();
  expect((await send(session, { ...ORDER, payload: { ...ORDER.payload, cashierRef: 'cashier-1' } }))[0].status).toBe('applied');
  for (const [filters, ids] of [
    [{ registerId: 'register' }, ['4']], [{ registerId: 'other' }, []],
    [{ cashierId: 'cashier-1' }, ['4']], [{ cashierId: 'other' }, []],
  ] as const) {
    const result = await loadOrderPage(session, { search: '', filters }, 'UTC', 0, englishT);
    expect('orders' in result).toBe(true);
    if (!('orders' in result)) throw new Error(result.notice.text);
    expect(result.orders.map(order => order.id)).toEqual(ids);
    expect(result.totalItems).toBe(ids.length);
  }
});

it("keeps a customer's staff notes as CUSTOMER_NOTE history, adds one as given and keeps it, and refuses an unknown customer", () => {
  const store = new DemoStore(storage);
  expect(store.customerHistory('c1')).toEqual([
    { id: 'cn1', type: 'CUSTOMER_NOTE', createdAt: '2026-02-03T10:05:00.000Z', isPublic: false, data: { note: DEMO_CUSTOMER_NOTE } },
  ]);
  expect(store.customerHistory('c2')).toEqual([]);
  expect(store.addCustomerNote({ id: 'c1', note: 'Ask about the grinder service', isPublic: false })).toEqual(store.customer('c1'));
  expect(store.addCustomerNote({ id: 'c2', note: 'Public one', isPublic: true })?.id).toBe('c2');
  const reopened = new DemoStore(storage);
  expect(reopened.customerHistory('c1').map(({ id, isPublic, data }) => ({ id, isPublic, note: data.note }))).toEqual([
    { id: 'cn1', isPublic: false, note: DEMO_CUSTOMER_NOTE }, { id: 'cn2', isPublic: false, note: 'Ask about the grinder service' },
  ]);
  expect(reopened.customerHistory('c2').map(({ id, isPublic, type }) => ({ id, isPublic, type }))).toEqual([{ id: 'cn3', isPublic: true, type: 'CUSTOMER_NOTE' }]);
  expect(reopened.addCustomerNote({ id: 'nobody', note: 'Lost', isPublic: false })).toBeNull();
  expect(new DemoStore(storage).customerHistory('nobody')).toEqual([]);
});

it("answers CustomerAccount with each customer's Vendure User: verified, a guest's none, unverified, a till-made one unverified, and an unknown id null", async () => {
  const account = async (id: string) => (await (await fetch(`${DEMO_STORE_ORIGIN}/admin-api`, {
    method: 'POST', body: JSON.stringify({ query: 'query CustomerAccount($id: ID!) { customer(id: $id) { id user { id verified } } }', variables: { id } }),
  })).json()).data.customer;
  expect((await account('c3')).user.verified).toBe(true);
  expect(await account('c7')).toEqual({ id: 'c7', user: null });
  expect((await account('c8')).user.verified).toBe(false);
  const created = await createVendureConnector().createCustomer!(sessionContext(await signedIn()), { email: 'till@example.com', firstName: 'Till', lastName: 'Made' });
  expect((await account(created.id)).user).toEqual({ id: expect.any(String), verified: false });
  expect(await account('unknown')).toBeNull();
});

it("answers CustomerCustomFieldConfig and CustomerCustomFields with each customer's read-only fields, empty values, an unknown id null, and a field gated by a permission the till lacks left out", async () => {
  const context = sessionContext(await signedIn());
  expect(await readCustomerFields(context, 'c1', 'en-GB')).toEqual([
    { name: 'taxId', label: 'Tax ID', value: 'GB123456789' }, { name: 'wholesale', label: 'Wholesale', value: 'Yes' },
  ]);
  expect(await readCustomerFields(context, 'c3', 'en-GB')).toEqual([
    { name: 'taxId', label: 'Tax ID', value: '—' }, { name: 'wholesale', label: 'Wholesale', value: 'No' },
  ]);
  expect(await readCustomerFields(context, 'unknown', 'en-GB')).toBeNull();
});

it('returns only the PO number for DEMO-000002 and no fields for DEMO-000001 or a missing order', async () => {
  const context = sessionContext(await signedIn());
  expect(await readOrderFields(context, '2', 'en-GB')).toEqual([{ name: 'poNumber', label: 'PO number', value: 'PO-2041' }]);
  expect(await readOrderFields(context, '1', 'en-GB')).toEqual([]);
  expect(await readOrderFields(context, 'unknown', 'en-GB')).toEqual([]);
});

it("the customer notes read returns the newest 100 of more than 100 notes, oldest first", async () => {
  const session = await signedIn();
  new DemoStore(storage).addCustomerNote({ id: 'c1', note: 'seed', isPublic: false });
  const saved = JSON.parse(values.get(DEMO_STORAGE_KEY)!);
  saved.customerNotes.c1 = Array.from({ length: 105 }, (_, index) => ({
    id: `n${index + 1}`, type: 'CUSTOMER_NOTE', createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(), isPublic: false, data: { note: `note ${index + 1}` },
  }));
  values.set(DEMO_STORAGE_KEY, JSON.stringify(saved));
  installed.uninstall();
  installed = installDemoStore(DEMO_STORE_ORIGIN, { storage });
  const notes = await listCustomerNotes(sessionContext(session), 'c1');
  expect(notes).toHaveLength(100);
  expect(notes[0].text).toBe('note 6');
  expect(notes[99].text).toBe('note 105');
});

it("answers /info without the order.refund contract only while the e2e switch is set, and never mutates DEMO_INFO", () => {
  const items = new Map<string, string>();
  const storage: DemoStorage = { getItem: key => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value), removeItem: key => void items.delete(key) };
  const store = new DemoStore(storage);
  expect(store.info()).toBe(DEMO_INFO);
  storage.setItem(DEMO_INFO_NO_REFUND_KEY, '1');
  expect(Object.keys(store.info().contracts)).not.toContain('order.refund');
  expect(Object.keys(DEMO_INFO.contracts)).toContain('order.refund');
});

it('omits coupons from /info only while the e2e switch is set', async () => {
  const info = async () => (await fetch(`${DEMO_STORE_ORIGIN}/tally/v1/info`)).json();
  storage.setItem(DEMO_INFO_NO_COUPONS_KEY, '1');
  expect(await info()).not.toHaveProperty('coupons');
  storage.removeItem(DEMO_INFO_NO_COUPONS_KEY);
  expect(await info()).toHaveProperty('coupons', true);
  expect(new DemoStore(storage).info()).toBe(DEMO_INFO);
});

it('prices welcome10 before till discounts, skips zero amounts and stores nothing', async () => {
  const post = async (body: unknown) => {
    const response = await fetch(`${DEMO_STORE_ORIGIN}/tally/v1/coupons/price`, {
      method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return [response.status, await response.json()];
  };
  const before = storage.getItem(DEMO_STORAGE_KEY);
  const line = { clientLineId: 'mug', unitPriceMinor: 335, quantity: 3, discountMinor: 100 };
  const zero = { clientLineId: 'free', unitPriceMinor: 0, quantity: 1 };
  const sale = { currency: 'EUR', codes: ['Welcome10'], lines: [line, zero] };
  expect(await post(sale)).toEqual([200, { priced: { Welcome10: {
    couponId: 'demo-welcome10', code: 'welcome10', lines: [{ lineId: 'mug', amountMinor: 101 }],
  } } }]);
  expect(await post({ ...sale, codes: ['welcome10', 'Unknown', 'other'] }))
    .toEqual([200, { refusal: "Coupon Unknown isn't valid" }]);
  expect(await post({ ...sale, lines: [zero] }))
    .toEqual([200, { refusal: "Coupon Welcome10 doesn't apply to this sale" }]);
  expect(await post({ ...sale, lines: [{ ...line, discountMinor: 905 }] }))
    .toEqual([200, { refusal: "Coupon Welcome10 and the line's discount together exceed its price" }]);
  for (const bad of ['{', null, {}, { ...sale, currency: 'USD' }, { ...sale, codes: [] }, { ...sale, codes: [''] },
    { ...sale, codes: [1] }, { ...sale, codes: Array(11).fill('welcome10') }, { ...sale, lines: [] },
    { ...sale, lines: Array(101).fill(line) }, { ...sale, lines: [null] },
    ...[{ clientLineId: '' }, { quantity: 0 }, { quantity: 1.5 }, { unitPriceMinor: -1 }, { unitPriceMinor: 1.5 },
      { discountMinor: -1 }, { discountMinor: 0.5 }].map(change => ({ ...sale, lines: [{ ...line, ...change }] }))]) {
    expect(await post(bad)).toEqual([400, { code: 'invalid_payload', message: 'Expected a sale to price' }]);
  }
  expect(storage.getItem(DEMO_STORAGE_KEY)).toBe(before);
});

it('applies a v9 coupon to the order detail and refuses an unknown code', async () => {
  const session = await signedIn();
  const coupon = { code: 'welcome10', couponId: 'demo-welcome10', discountMinor: 200, discountTaxMinor: 19, lines: [
    { clientLineId: 'line', discountMinor: 100, discountTaxMinor: 19 },
    { clientLineId: 'custom', discountMinor: 100, discountTaxMinor: 0 },
  ] };
  const command: CommandEnvelope<OrderCreatePayload> = { ...ORDER, version: 9, payload: {
    ...ORDER.payload, pricesIncludeTax: true, coupons: [coupon],
    lines: [{ ...ORDER.payload.lines[0], quantity: 1, unitPriceMinor: 1190 },
      { clientLineId: 'custom', custom: { name: 'Gift', taxStatus: 'none' }, quantity: 1, unitPriceMinor: 1000, discountMinor: 100 }],
    subtotalMinor: 1700, discountMinor: 100, taxMinor: 171, totalMinor: 1871,
    payments: [{ clientPaymentId: 'payment', method: 'cash', amountMinor: 1871 }],
    display: { ...ORDER.payload.display!, taxInclusive: true, subtotalMinor: 2190, discountMinor: 319, taxMinor: 171, totalMinor: 1871,
      coupons: [{ code: 'welcome10', amountMinor: 219 }], lines: [{ clientLineId: 'line', amountMinor: 1190, discounts: [] },
        { clientLineId: 'custom', amountMinor: 1000, discounts: [{ discountId: 'till', amountMinor: 100 }] }] },
    taxByRate: [{ ratePpm: 190000, netMinor: 900, taxMinor: 171, grossMinor: 1071 },
      { ratePpm: 0, netMinor: 800, taxMinor: 0, grossMinor: 800 }],
  } };
  const [applied] = await send(session, command);
  expect(applied.status).toBe('applied');
  const order = await detail(session, applied.serverRefs!.orderId);
  expect(order.couponCodes).toEqual(['welcome10']);
  const amounts = order.lines.map(line => line.proratedLinePriceWithTax);
  expect(amounts).toEqual([1071, 800]);
  expect(amounts.reduce((sum, amount) => sum + amount, 0)).toBe(order.totalWithTax);
  const [invalid] = await send(session, { ...command, id: 'invalid', payload: {
    ...command.payload, coupons: [{ ...coupon, code: 'Other' }],
  } });
  expect(invalid).toMatchObject({ status: 'rejected', error: {
    code: 'coupon_invalid', message: "Coupon Other isn't valid", data: { couponCode: 'Other' },
  } });
});

it.each([
  ['tax-inclusive, one short', true, 199, 19, 'total_mismatch', 218],
  ['tax-exclusive, right', false, 219, 19, 'applied', 219],
  ['tax-exclusive, one over', false, 220, 19, 'total_mismatch', 220],
  ['worth nothing', false, 0, 0, 'coupon_invalid', 0],
] as const)('#1219: checks the coupon amount the till sends: %s', async (_, pricesIncludeTax, discountMinor, discountTaxMinor, expected, tillMinor) => {
  const session = await signedIn();
  const before = new DemoStore(storage).orderSummaries().length;
  const variantPrice = discountMinor ? 1190 : 4;
  const customPrice = discountMinor ? 1000 : 4;
  const customDiscount = discountMinor ? 100 : 0;
  const coupon = { code: 'welcome10', couponId: 'demo-welcome10', discountMinor, discountTaxMinor, lines: [
    { clientLineId: 'line', discountMinor: discountMinor - customDiscount, discountTaxMinor },
    { clientLineId: 'custom', discountMinor: customDiscount, discountTaxMinor: 0 },
  ] };
  const variantNet = (pricesIncludeTax ? 1000 : variantPrice) - coupon.lines[0].discountMinor;
  const customNet = customPrice - customDiscount - coupon.lines[1].discountMinor;
  const taxMinor = Math.round(variantNet * 0.19);
  const subtotalMinor = variantNet + customNet;
  const totalMinor = subtotalMinor + taxMinor;
  const command: CommandEnvelope<OrderCreatePayload> = { ...ORDER, version: 9, payload: {
    ...ORDER.payload, pricesIncludeTax, coupons: [coupon],
    lines: [{ ...ORDER.payload.lines[0], quantity: 1, unitPriceMinor: variantPrice },
      { clientLineId: 'custom', custom: { name: 'Gift', taxStatus: 'none' }, quantity: 1, unitPriceMinor: customPrice, discountMinor: customDiscount }],
    subtotalMinor, discountMinor: customDiscount, taxMinor, totalMinor,
    payments: [{ clientPaymentId: 'payment', method: 'cash', amountMinor: totalMinor }],
    display: { ...ORDER.payload.display!, taxInclusive: pricesIncludeTax, subtotalMinor: variantPrice + customPrice,
      discountMinor: customDiscount + tillMinor, taxMinor, totalMinor, coupons: [{ code: 'welcome10', amountMinor: tillMinor }],
      lines: [{ clientLineId: 'line', amountMinor: variantPrice, discounts: [] }, { clientLineId: 'custom', amountMinor: customPrice,
        discounts: customDiscount ? [{ discountId: 'till', amountMinor: customDiscount }] : [] }] },
    taxByRate: [{ ratePpm: 190000, netMinor: variantNet, taxMinor, grossMinor: variantNet + taxMinor },
      { ratePpm: 0, netMinor: customNet, taxMinor: 0, grossMinor: customNet }],
  } };
  const [result] = await send(session, command);
  expect(result.status).toBe(expected === 'applied' ? 'applied' : 'rejected');
  if (expected === 'total_mismatch') {
    expect(result.error).toEqual({ code: 'total_mismatch', message: "The POS coupon amounts differ from the server's",
      data: { fields: [{ field: 'coupon:welcome10', tillMinor, serverMinor: 219 }] } });
  } else if (expected === 'coupon_invalid') {
    expect(result.error).toEqual({ code: 'coupon_invalid', message: "Coupon welcome10 doesn't apply to this sale",
      data: { couponCode: 'welcome10' } });
  }
  expect(new DemoStore(storage).orderSummaries()).toHaveLength(before + (expected === 'applied' ? 1 : 0));
});

it('answers the receipt-email route for a known order and a plain address, keeping nothing', async () => {
  const summaries = new DemoStore().orderSummaries() as { code: string; customFields: { tallyClientOrderId: string | null } }[];
  const code = summaries.find(summary => summary.customFields.tallyClientOrderId)!.code;
  const web = summaries.find(summary => !summary.customFields.tallyClientOrderId)!.code;
  const post = (orderCode: string, body: unknown) => fetch(`${DEMO_STORE_ORIGIN}/tally/v1/orders/${encodeURIComponent(orderCode)}/receipt-email`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const before = storage.getItem(DEMO_STORAGE_KEY);
  const queued = await post(code, { emailAddress: ' a@b.co ' });
  expect([queued.status, await queued.json()]).toEqual([202, { queued: true, emailAddress: 'a@b.co' }]);
  const unknown = await post('NOPE-1', { emailAddress: 'a@b.co' });
  expect([unknown.status, (await unknown.json()).code]).toEqual([404, 'order_not_found']);
  const list = await post(code, { emailAddress: 'a@b.co, c@d.co' });
  expect([list.status, (await list.json()).code]).toEqual([400, 'invalid_payload']);
  const first = await post('NOPE-1', { emailAddress: 'a@b.co, c@d.co' });
  expect([first.status, (await first.json()).code]).toEqual([400, 'invalid_payload']);
  const storefront = await post(web, { emailAddress: 'a@b.co' });
  expect([storefront.status, (await storefront.json()).code]).toEqual([409, 'not_till_order']);
  expect(storage.getItem(DEMO_STORAGE_KEY)).toBe(before);
  expect(await sendReceiptEmail(sessionContext(await signedIn()), code, 'a@b.co')).toBeNull();
});
