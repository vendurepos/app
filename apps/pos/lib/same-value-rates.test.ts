// app#25: two same-value rates under different names. Vendure groups order-level tax by rate name and value:
// packages/vendure-plugin/node_modules/@vendure/core/dist/config/tax/order-level-tax-calculation-strategy.js:103.
// The dev store's Germany zone has no such pair, so the store is stubbed.
import { createVendureConnector, vendureStoreSettings } from '@tallyui/connector-vendure';
import type { StoreSettings } from '@tallyui/core';
import {
  addEntryToCart, catalogueEntries, createOrderBuilder, TaxProvider, taxProviderProps, useTax, type TaxContext, type TaxProviderProps,
} from '@tallyui/pos';
import { createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { cartTotals } from './cart-totals';

const ROUNDING = { granularity: 'per_rate_group_items', mode: 'half_up' } as const;
const context = { connectorId: 'vendure', baseUrl: 'http://store.test', headers: { Authorization: 'Bearer t' } };
const categories = [{ id: '1', isDefault: true }, { id: '2', isDefault: false }];
const rate = (name: string, category: string) => ({ name, enabled: true, value: 25, category: { id: category }, zone: { id: 'DK' }, customerGroup: null });
const rates = [rate('Standard DK', '1'), rate('Reduced DK', '2')];

async function storeSettings() {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    const data = query.includes('StoreSettingsTaxRates')
      ? { taxRates: { items: rates.filter((item) => item.zone.id === variables.zoneId) } }
      : { activeChannel: { defaultCurrencyCode: 'EUR', pricesIncludeTax: false, defaultTaxZone: { id: 'DK' } }, taxCategories: { items: categories } };
    return new Response(JSON.stringify({ data }), { status: 200 });
  }));
  return { ...await vendureStoreSettings(context), taxRounding: ROUNDING };
}

const variant = (id: string, sku: string, category: string) =>
  ({ id, name: sku, sku, price: 102, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: category } });
const products = [
  { id: 'mug', name: 'Mug', variants: [variant('11', 'MUG-DK', '1')] },
  { id: 'beans', name: 'Beans', variants: [variant('21', 'BEANS-DK', '2')] },
];
const traits = createVendureConnector({ pricesIncludeTax: false }).traits.product;

function basket(settings: StoreSettings) {
  let taxContext: TaxContext | undefined;
  const Probe = () => { taxContext = useTax(); return null; };
  renderToString(createElement(TaxProvider, taxProviderProps(settings) as TaxProviderProps, createElement(Probe)));
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: taxContext! });
  for (const entry of catalogueEntries(products, traits)) addEntryToCart(builder, entry, traits, 'EUR');
  return builder.getSnapshot();
}

const lines = [
  { description: 'Standard DK', ratePercent: 25, netMinor: 102 },
  { description: 'Reduced DK', ratePercent: 25, netMinor: 102 },
];
// Vendure rounds once on the combined net base of each name-and-rate group.
function vendureOrderLevelTax(lines: { description: string; ratePercent: number; netMinor: number }[]) {
  const groups = new Map<string, { net: number; ratePercent: number }>();
  for (const { description, ratePercent, netMinor } of lines) {
    const key = `${description}:${ratePercent}`;
    groups.set(key, { net: (groups.get(key)?.net ?? 0) + netMinor, ratePercent });
  }
  return [...groups.values()].reduce((sum, { net, ratePercent }) => sum + Math.round(net * ratePercent / 100), 0);
}

afterEach(() => vi.unstubAllGlobals());

describe('two same-value tax rates under different names', () => {
  it('taxes each rate name on its own, as Vendure does, so the till matches the store', async () => {
    const settings = await storeSettings();
    expect(settings.taxRateCodes).toEqual({ '1': 'Standard DK', '2': 'Reduced DK', default: 'Standard DK' });
    const order = basket(settings);
    expect(cartTotals(order, englishT)).toEqual({
      subtotalMinor: 204, taxMinor: 52, totalMinor: 256, taxLabel: 'Tax',
      taxRows: [
        { label: 'Standard DK 25%', name: 'Standard DK 25%', amountMinor: 26 },
        { label: 'Reduced DK 25%', name: 'Reduced DK 25%', amountMinor: 26 },
      ],
    });
    expect(cartTotals(order, englishT).taxMinor).toBe(vendureOrderLevelTax(lines));
    expect(order.lineItems.map((item) => item.taxLines.map(({ code }) => code))).toEqual([['Standard DK'], ['Reduced DK']]);
  });

  it('without the rate names the till merges the two rates and is a cent off Vendure', async () => {
    const order = basket({ ...await storeSettings(), taxRateCodes: undefined });
    expect(cartTotals(order, englishT).taxMinor).toBe(51);
    expect(vendureOrderLevelTax(lines)).toBe(52);
  });
});
