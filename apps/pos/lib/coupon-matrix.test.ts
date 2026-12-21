import { createVendureConnector } from '@tallyui/connector-vendure';
import type { StoreSettings } from '@tallyui/core';
import {
  addEntryToCart, catalogueEntries, createOrderBuilder, finalizeOrder, TaxProvider, taxProviderProps,
  toOrderCreateEnvelope, useTax, type StorePricedAccepted, type TaxContext, type TaxProviderProps,
} from '@tallyui/pos';
import { createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { fiscalFiguresErrors } from '../../../packages/vendure-plugin/src/vendored/fiscal-figures';
import { englishT } from './__fixtures__/app-t-en';
import { createTillDiscountCodes, type CouponPricingRequest } from './coupon-pricing';

const cells = [
  'coupon', 'line+coupon', 'order+coupon', 'line+order+coupon',
  'custom+line+order+coupon', 'mixed+line+order+coupon',
];
const matrix = (['per_line_items', 'per_rate_group_items'] as const).flatMap(granularity =>
  ['exclusive', 'inclusive'].flatMap(mode => cells.map(cell => ({ granularity, mode, cell }))));

const variant = (id: string, sku: string, price: number, priceWithTax: number, category: string) =>
  ({ id, name: sku, sku, price, priceWithTax, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: category } });
const products = [
  { id: 'standard', name: 'Standard', variants: [variant('VARIANT_STANDARD', 'STANDARD', 1000, 1190, '1')] },
  { id: 'reduced', name: 'Reduced', variants: [variant('VARIANT_REDUCED', 'REDUCED', 500, 535, '2')] },
];

function saleTaxContext(settings: StoreSettings): TaxContext {
  let context: TaxContext | undefined;
  const Probe = () => { context = useTax(); return null; };
  renderToString(createElement(TaxProvider, taxProviderProps(settings) as TaxProviderProps, createElement(Probe)));
  return context!;
}

afterEach(() => { vi.unstubAllGlobals(); });

it.each(matrix)('$granularity/$mode/$cell prices the same lines the till sends', async ({ granularity, mode, cell }) => {
  const pricesIncludeTax = mode === 'inclusive';
  const settings: StoreSettings = {
    currency: 'EUR', pricesIncludeTax,
    taxRatesPpm: { default: 190_000, '1': 190_000, '2': 70_000 },
    taxRateCodes: { default: 'Standard DE', '1': 'Standard DE', '2': 'Reduced DE' },
    taxRounding: { granularity, mode: 'half_up' },
  };
  const traits = createVendureConnector({ pricesIncludeTax }).traits.product;
  const entries = catalogueEntries(products, traits);
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: saleTaxContext(settings) });
  const mixed = cell.startsWith('mixed+');
  const product = products[0], item = product.variants[0];
  const standard = mixed ? builder.addLine({
    productId: product.id, variantId: item.id, name: product.name, sku: item.sku, taxClass: item.taxCategory.id,
    unitPrice: { amount: pricesIncludeTax ? item.price : item.priceWithTax, currency: 'EUR', taxInclusive: !pricesIncludeTax },
  }) : addEntryToCart(builder, entries[0], traits, 'EUR');
  addEntryToCart(builder, entries[1], traits, 'EUR');
  addEntryToCart(builder, entries[1], traits, 'EUR');
  if (cell.startsWith('custom+')) {
    builder.addLine({
      custom: true, productId: 'custom', name: 'Gift wrapping', taxStatus: 'taxable', taxClass: '2',
      unitPrice: { amount: 333, currency: 'EUR' }, quantity: 3,
    });
  }
  if (cell.includes('line+')) builder.applyLineDiscount(standard, { type: 'percentage', value: 10 });
  if (cell.includes('order+')) builder.applyOrderDiscount({ type: 'fixed', value: 333 });
  const order = builder.getSnapshot();
  expect(order.lineItems[0].taxInclusive).toBe(mixed ? !pricesIncludeTax : pricesIncludeTax);

  const code = 'welcome10', couponId = 'promo';
  let request!: CouponPricingRequest;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    request = JSON.parse(String(init.body));
    const lines = request.lines.map(({ clientLineId, unitPriceMinor, quantity }) => ({
      lineId: clientLineId, amountMinor: Math.round(unitPriceMinor * quantity / 10),
    }));
    return Response.json({ priced: { [code]: { couponId, lines } } });
  });
  const codes = createTillDiscountCodes(() => ({
    context: { connectorId: 'vendure', baseUrl: 'https://store.test', headers: {} },
    units: { currency: 'EUR', precision: 2, capabilities: { moneyUnits: 'store' } }, t: englishT,
  }));
  const sale = { order, accepted: new Map<string, StorePricedAccepted>(), categories: new Map(), settings };
  const result = await codes.find(code, sale);
  if (!('found' in result)) throw new Error(result.refusal);
  sale.accepted.set(code, result.found);
  codes.apply(builder, sale);

  const totalMinor = builder.getSnapshot().totalMinor;
  builder.addPayment({ method: 'cash', amountMinor: totalMinor });
  let nextId = 0;
  const finalized = finalizeOrder(builder.getSnapshot(), {
    now: new Date('2026-11-12T10:00:00.000Z'), newId: () => `019a793a-2100-7000-8000-${(++nextId).toString(16).padStart(12, '0')}`,
    registerId: 'register-1', cashierRef: 'cashier@example.com',
    capabilities: { orderCreate: 9, register: 2, coupons: true },
  });
  const { payload } = toOrderCreateEnvelope(finalized, 'device_matrix', 1, { maxVersion: 9 });
  expect(payload.totalMinor).toBe(payload.payments.reduce((sum, payment) => sum + payment.amountMinor, 0));
  expect(payload.totalMinor).toBe(totalMinor);
  expect(payload.totalMinor).toBeLessThan(order.totalMinor);
  // The plugin takes display.coupons off before its fiscal check (withoutCoupons, coupon-order.ts).
  const { coupons: displayCoupons, ...display } = payload.display!;
  expect(fiscalFiguresErrors({ ...payload, display })).toEqual([]);
  expect(displayCoupons).toEqual([{ code, amountMinor: expect.any(Number) }]);

  expect(request.codes).toEqual([code]);
  expect(request.lines.map(line => line.clientLineId)).toEqual(order.lineItems.map(line => line.id));
  expect(payload.lines).toHaveLength(request.lines.length);
  expect(payload.coupons).toHaveLength(1);
  const coupon = payload.coupons![0];
  expect(coupon).toMatchObject({ code, couponId });
  expect(coupon.lines).toHaveLength(request.lines.length);
  expect(coupon.lines!.reduce((sum, line) => sum + line.discountMinor, 0)).toBe(coupon.discountMinor);
  expect(coupon.lines!.reduce((sum, line) => sum + line.discountTaxMinor, 0)).toBe(coupon.discountTaxMinor);

  // Finalization assigns new line ids, preserving the positions of the lines the store priced.
  for (const [index, priced] of request.lines.entries()) {
    const sent = payload.lines[index];
    expect(coupon.lines![index].clientLineId).toBe(sent.clientLineId);
    expect(priced.variantId).toBe(sent.variantId);
    expect(priced.custom).toStrictEqual(sent.custom);
    expect(priced.quantity).toBe(sent.quantity);
    expect(priced.unitPriceMinor).toBe(sent.unitPriceMinor);
    expect(priced.taxInclusive ?? request.pricesIncludeTax).toBe(sent.taxInclusive ?? payload.pricesIncludeTax);
    expect(priced.discountMinor ?? 0).toBe(sent.discountMinor ?? 0);
  }
});
