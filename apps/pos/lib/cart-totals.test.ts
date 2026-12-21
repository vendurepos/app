import { createVendureConnector } from '@tallyui/connector-vendure';
import type { StoreSettings } from '@tallyui/core';
import {
  addEntryToCart, buildReceiptData, catalogueEntries, createOrderBuilder, TaxProvider, taxFiguresForBasket, taxProviderProps, useTax, type TaxContext, type TaxProviderProps,
} from '@tallyui/pos';
import { createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { cartItemCount, cartTabLabel, cartTotals, chargeTaxClasses, discountRows, taxRateName, taxRowKey } from './cart-totals';

const keyT = ((key: string) => key) as AppT;

describe('discountRows', () => {
  const a = { code: 'A', amountMinor: 90 };
  const b = { code: 'B', amountMinor: 10 };
  const zero = { code: 'A', amountMinor: 0 };
  it.each([
    ['no discounts', { discountMinor: 0 }, [], 0],
    ['order discount only', { discountMinor: 333 }, [], 333],
    ['coupon only', { discountMinor: 90, coupons: [a] }, [a], 0],
    ['order discount and coupon', { discountMinor: 423, coupons: [a] }, [a], 333],
    ['order and line discounts and two coupons', { discountMinor: 483, coupons: [a, b] }, [a, b], 383],
    ['zero-value coupon', { discountMinor: 0, coupons: [zero] }, [zero], 0],
  ])('%s', (_, display, coupons, discountMinor) => {
    expect(discountRows(display)).toEqual({ coupons, discountMinor });
  });
});

// The dev store (dev/vendure-store/src/seed.ts): Germany, Standard 19 % (category 1, the default) and Reduced 7 %
// (category 2), prices excluding tax, and /info's per_rate_group_items / half_up (vendurepos #60).
const ROUNDING = { granularity: 'per_rate_group_items', mode: 'half_up' } as const;
// The rate names as vendureStoreSettings gives them (TallyUI #334; lib/store-settings.test.ts checks its keys).
const settings: StoreSettings = {
  currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000, '1': 190_000, '2': 70_000 }, taxRounding: ROUNDING,
  taxRateCodes: { default: 'Standard DE', '1': 'Standard DE', '2': 'Reduced DE' },
};

const variant = (id: string, sku: string, price: number, category: string, name = sku) =>
  ({ id, name, sku, price, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: category } });
const products = [
  { id: 'mug', name: 'Tally Fixture Mug', variants: [variant('11', 'TALLY-MUG', 800, '1')] },
  { id: 'beans', name: 'Espresso Beans', variants: [variant('21', 'ESP-250', 899, '2', '250 g'), variant('22', 'ESP-1000', 2999, '2', '1 kg')] },
  { id: 'cards', name: 'Postcard Set', variants: [variant('31', 'POST-SET', 599, '1')] },
];
const traits = createVendureConnector({ pricesIncludeTax: false }).traits.product;
const entry = (sku: string) => catalogueEntries(products, traits).find((item) => item.variant.sku === sku)!;

/** The context the app's `<TaxProvider {...taxProviderProps(settings)}>` gives the sale. */
function saleTaxContext(store = settings): TaxContext {
  let context: TaxContext | undefined;
  const Probe = () => { context = useTax(); return null; };
  renderToString(createElement(TaxProvider, taxProviderProps(store) as TaxProviderProps, createElement(Probe)));
  return context!;
}

const standard = { code: 'Standard DE', ratePpm: 190_000 };
const reduced = { code: 'Reduced DE', ratePpm: 70_000 };
const basketLine = (unitPriceMinor: number, quantity: number, tax: typeof standard) =>
  ({ unitPriceMinor, quantity, taxInclusive: false, taxLines: [tax] });

describe('the cart under the store tax settings', () => {
  it('includes a Reduced-class fee and shipping in the tax rows, matching the receipt by rate', () => {
    const builder = createOrderBuilder({ currency: settings.currency, taxContext: saleTaxContext() });
    addEntryToCart(builder, entry('TALLY-MUG'), traits, 'EUR');
    builder.addFee({ name: 'Gift wrap', amountMinor: 200, taxClass: '2' });
    builder.addShipping({ name: 'Courier', amountMinor: 500 });
    const order = builder.getSnapshot();
    const totals = cartTotals(order, englishT);
    expect(totals.taxRows).toEqual([
      { label: 'Standard DE 19%', name: 'Standard DE 19%', amountMinor: 247 },
      { label: 'Reduced DE 7%', name: 'Reduced DE 7%', amountMinor: 14 },
    ]);
    expect(totals).toMatchObject({ subtotalMinor: 800, totalMinor: 1761 });
    expect(totals.taxRows.map(({ name, amountMinor }) => [name, amountMinor])).toEqual(
      buildReceiptData(order, { storeName: '' }).totals.taxLines.map(({ code, ratePpm, amountMinor }) => [`${code} ${ratePpm / 10_000}%`, amountMinor]),
    );
  });

  it("splits a fee entered without tax in a tax-inclusive store in the fee's own mode, so the rows sum to the order's tax", () => {
    const inclusive = { ...settings, pricesIncludeTax: true, taxRounding: { granularity: 'per_line_items', mode: 'half_up' } as const };
    const inclusiveTraits = createVendureConnector({ pricesIncludeTax: true }).traits.product;
    const builder = createOrderBuilder({ currency: settings.currency, taxContext: saleTaxContext(inclusive) });
    const mug = { id: 'mug', name: 'Tally Fixture Mug', variants: [{ ...variant('11', 'TALLY-MUG', 672, '1'), priceWithTax: 800 }] };
    addEntryToCart(builder, catalogueEntries([mug], inclusiveTraits)[0], inclusiveTraits, 'EUR');
    builder.addFee({ name: 'Service', amountMinor: 99, taxClass: '2', amountIncludesTax: false });
    const totals = cartTotals(builder.getSnapshot(), englishT);
    // Vendure's default per_line_items (per_rate_group_items splits any order with an inclusive line per_order, by exact tax,
    // TallyUI #310). Mug 800 incl. 19 %: net 672, tax 128; Service 99 excl. 7 % = 6.93 -> 7 (as gross: 99 - 93 net = 6).
    expect(totals.taxRows.map(({ name, amountMinor }) => [name, amountMinor])).toEqual([['Standard DE 19%', 128], ['Reduced DE 7%', 7]]);
    expect(totals.taxRows.reduce((sum, row) => sum + row.amountMinor, 0)).toBe(totals.taxMinor);
    // An inclusive store reads "incl." before the tax label and keys each row's testID with it; the name under Tax has none.
    expect(totals.taxLabel).toBe('incl. Tax');
    expect(totals.taxRows.map(({ label }) => label)).toEqual(['incl. Standard DE 19%', 'incl. Reduced DE 7%']);
  });

  it("splits a fee entered without a mode in the store's mode", () => {
    const perLine = { ...settings, taxRounding: { granularity: 'per_line_items', mode: 'half_up' } as const };
    const builder = createOrderBuilder({ currency: settings.currency, taxContext: saleTaxContext(perLine) });
    addEntryToCart(builder, entry('TALLY-MUG'), traits, 'EUR');
    builder.addFee({ name: 'Service', amountMinor: 99, taxClass: '2' });
    // Service 99 excl. 7 % = 6.93 -> 7 (in the inclusive mode it would be 99 - 93 net = 6).
    expect(cartTotals(builder.getSnapshot(), englishT).taxRows.map(({ name, amountMinor }) => [name, amountMinor])).toEqual([['Standard DE 19%', 152], ['Reduced DE 7%', 7]]);
  });

  it('offers category ids as tax classes in key order, excluding the default', () => {
    expect(chargeTaxClasses({ default: 'Standard DE', '1': 'Standard DE', '2': 'Reduced DE' })).toEqual([
      { id: '1', label: 'Standard DE' }, { id: '2', label: 'Reduced DE' },
    ]);
    expect(chargeTaxClasses(undefined)).toEqual([]);
  });

  it('adds lines, changes a quantity and removes a line, with the figures taxFiguresForBasket gives', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: saleTaxContext() });
    const mug = addEntryToCart(builder, entry('TALLY-MUG'), traits, 'EUR');
    const beans = addEntryToCart(builder, entry('ESP-250'), traits, 'EUR');
    builder.updateQuantity(beans, 3);
    let order = builder.getSnapshot();
    expect(order.lineItems.map((line) => [line.name, line.quantity])).toEqual([['Tally Fixture Mug', 1], ['Espresso Beans · 250 g', 3]]);
    let expected = taxFiguresForBasket('EUR', false, [basketLine(800, 1, standard), basketLine(899, 3, reduced)], ROUNDING);
    // 152 + 188.79 -> 189: per_order would give 340.79 -> 341 too.
    expect(cartTotals(order, englishT)).toEqual({
      subtotalMinor: 3497, taxMinor: 341, totalMinor: 3838, taxLabel: 'Tax',
      taxRows: [
        { label: 'Standard DE 19%', name: 'Standard DE 19%', amountMinor: 152 }, { label: 'Reduced DE 7%', name: 'Reduced DE 7%', amountMinor: 189 },
      ],
    });
    expect([expected.subtotalMinor, expected.taxMinor, expected.totalMinor]).toEqual([3497, 341, 3838]);

    // Two postcard sets: Standard 1998 x 19 % = 379.62 -> 380 and Reduced 189, so 569; per_order: 568.41 -> 568.
    addEntryToCart(builder, entry('POST-SET'), traits, 'EUR');
    addEntryToCart(builder, entry('POST-SET'), traits, 'EUR');
    order = builder.getSnapshot();
    expected = taxFiguresForBasket('EUR', false,
      [basketLine(800, 1, standard), basketLine(899, 3, reduced), basketLine(599, 2, standard)], ROUNDING);
    expect(cartTotals(order, englishT)).toMatchObject({ subtotalMinor: expected.subtotalMinor, taxMinor: expected.taxMinor, totalMinor: expected.totalMinor });
    expect([expected.subtotalMinor, expected.taxMinor, expected.totalMinor]).toEqual([4695, 569, 5264]);
    expect(taxFiguresForBasket('EUR', false,
      [basketLine(800, 1, standard), basketLine(899, 3, reduced), basketLine(599, 2, standard)]).taxMinor).toBe(568);
    expect(cartTotals(order, englishT).taxRows).toEqual(expected.taxByRate.map(({ code, ratePpm, amountMinor }) =>
      ({ label: `${code} ${ratePpm / 10_000}%`, name: `${code} ${ratePpm / 10_000}%`, amountMinor })));

    // The cart's − at quantity 1 sets 0, which takes the line off.
    builder.updateQuantity(mug, 0);
    order = builder.getSnapshot();
    expected = taxFiguresForBasket('EUR', false, [basketLine(899, 3, reduced), basketLine(599, 2, standard)], ROUNDING);
    expect(order.lineItems.map((line) => line.name)).toEqual(['Espresso Beans · 250 g', 'Postcard Set']);
    // Standard 1198 x 19 % = 227.62 -> 228, Reduced 189: 417; per_order 416.41 -> 416.
    expect([expected.subtotalMinor, expected.taxMinor, expected.totalMinor]).toEqual([3895, 417, 4312]);
    expect(cartTotals(order, englishT)).toEqual({
      subtotalMinor: 3895, taxMinor: 417, totalMinor: 4312, taxLabel: 'Tax',
      taxRows: [
        { label: 'Reduced DE 7%', name: 'Reduced DE 7%', amountMinor: 189 }, { label: 'Standard DE 19%', name: 'Standard DE 19%', amountMinor: 228 },
      ],
    });
  });

  it('a catalogue key changes only the words of the cart totals, never a figure or a testID key', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: saleTaxContext() });
    addEntryToCart(builder, entry('TALLY-MUG'), traits, 'EUR');
    builder.updateQuantity(addEntryToCart(builder, entry('ESP-250'), traits, 'EUR'), 3);
    const order = builder.getSnapshot();
    const en = cartTotals(order, englishT);
    const keys = cartTotals(order, keyT);
    expect(keys.taxLabel).toBe('vendurepos.cart_totals.tax');
    expect({ ...keys, taxLabel: en.taxLabel }).toEqual(en);
  });

  it('keys a tax rate by its code and names a rate with no code from the catalogue', () => {
    expect(taxRowKey(true, 'Standard DE', 190000)).toBe('incl. Standard DE 19%');
    expect(taxRowKey(false, 'Reduced DE', 70000)).toBe('Reduced DE 7%');
    expect(taxRowKey(false, undefined, 70000)).toBe('rate 7%');
    expect(taxRateName('Standard DE', 190000, keyT)).toBe('Standard DE 19%');
    expect(taxRateName(undefined, 70000, englishT)).toBe('Tax 7%');
    expect(taxRateName(undefined, 70000, keyT)).toBe('vendurepos.cart_totals.unnamed_rate');
  });

  it('shows a single Tax exempt row and no tax on an exempt mug', () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: saleTaxContext() });
    addEntryToCart(builder, entry('TALLY-MUG'), traits, 'EUR');
    builder.setTaxExempt(true);
    expect(cartTotals(builder.getSnapshot(), englishT)).toMatchObject({ taxLabel: 'Tax exempt', taxRows: [], taxMinor: 0, subtotalMinor: 800, totalMinor: 800 });
    expect(cartTotals(builder.getSnapshot(), keyT).taxLabel).toBe('vendurepos.cart_totals.tax_exempt');
  });

  it("gives each line's tax the store's rate name, which per_rate_group_items groups by", () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: saleTaxContext() });
    addEntryToCart(builder, entry('TALLY-MUG'), traits, 'EUR');
    addEntryToCart(builder, entry('ESP-250'), traits, 'EUR');
    expect(builder.getSnapshot().lineItems.map((line) => line.taxLines.map((tax) => tax.code))).toEqual([['Standard DE'], ['Reduced DE']]);
  });

  it("labels the narrow layout's Cart tab with the item count, the sum of quantities, and the total", () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: saleTaxContext() });
    const format = ({ amount, currency }: { amount: number; currency: string }) => `${currency} ${amount}`;
    expect(cartItemCount(builder.getSnapshot())).toBe(0);
    expect(cartTabLabel(builder.getSnapshot(), format, englishT)).toBe('Cart (0) · EUR 0');
    addEntryToCart(builder, entry('TALLY-MUG'), traits, 'EUR');
    builder.updateQuantity(addEntryToCart(builder, entry('ESP-250'), traits, 'EUR'), 3);
    // Four items: 800 + 3 x 899 = 3497, plus 341 tax (above) = 3838.
    expect(cartItemCount(builder.getSnapshot())).toBe(4);
    expect(cartTabLabel(builder.getSnapshot(), format, englishT)).toBe('Cart (4) · EUR 3838');
    expect(cartTabLabel(builder.getSnapshot(), format, keyT)).toBe('vendurepos.cart_totals.tab');
  });
});
