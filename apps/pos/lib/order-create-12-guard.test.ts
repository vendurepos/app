// vendurepos/app#563: packages/vendure-plugin/test/order-create-v13.e2e.ts row V1 refuses the three v12 fields.
// Before relaxing a guard, the plugin must accept that field and its refusal test must be updated.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVendureConnector } from '@tallyui/connector-vendure';
import type { StoreSettings } from '@tallyui/core';
import { addEntryToCart, catalogueEntries, createOrderBuilder, finalizeOrder, TaxProvider, taxProviderProps, toOrderCreateEnvelope, useTax, type TaxContext, type TaxProviderProps } from '@tallyui/pos';
import { createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import { loadDefaultCustomer, saveDefaultCustomer } from './default-customer';
import type { KeyValueStore } from './session';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? sources(join(dir, entry.name))
    : /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [join(dir, entry.name)] : []);
}

it('G1: no till source reaches an editor for a refused v12 field', () => {
  const root = fileURLToPath(new URL('..', import.meta.url).href);
  const dirs = ['app', 'lib'];
  if (existsSync(join(root, 'components'))) dirs.push('components');
  const files = dirs.flatMap((dir) => sources(join(root, dir))).map((file) => ({ path: relative(root, file), text: readFileSync(file, 'utf8') }));
  expect(files.map((file) => file.path)).toEqual(expect.arrayContaining([join('app', 'index.tsx'), join('lib', 'sale-cart.tsx')]));
  for (const pattern of [
    /\bsetTaxIds\b/, /\bsetMeta\b/, /\btaxIds\b/, /\bLineRecordEditor\b/,
    /\bimport\s*(?:[\w$]+\s*,\s*)?\{(?:[^}]*,)?\s*Cart\b[^}]*\}\s*from\s*['"]@tallyui\/components['"]/,
    /updateLine\([^)]*sku/s,
  ]) {
    expect(files.filter((file) => pattern.test(file.text)).map((file) => file.path), `#563: ${pattern}`).toEqual([]);
  }
});

const settings: StoreSettings = {
  currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190_000, '1': 190_000 },
  taxRounding: { granularity: 'per_rate_group_items', mode: 'half_up' }, taxRateCodes: { default: 'Standard DE', '1': 'Standard DE' },
};
const products = [{ id: 'mug', name: 'Mug', variants: [{ id: '11', name: 'Mug', sku: 'MUG', price: 800, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: '1' } }] }];

function saleTaxContext(): TaxContext {
  let context: TaxContext | undefined;
  const Probe = () => { context = useTax(); return null; };
  renderToString(createElement(TaxProvider, taxProviderProps(settings) as TaxProviderProps, createElement(Probe)));
  return context!;
}

function envelope(editSku = false) {
  const items = new Map<string, string>();
  const store: KeyValueStore = { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: (key) => { items.delete(key); } };
  const session = { url: 'https://store.example', channelToken: 'default' };
  saveDefaultCustomer(session, { id: 'C1', name: 'Ada Lovelace', email: 'ada@example.com' }, store);
  const traits = createVendureConnector({ pricesIncludeTax: false }).traits.product;
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: saleTaxContext() });
  const lineId = addEntryToCart(builder, catalogueEntries(products, traits)[0], traits, 'EUR');
  builder.setCustomer(loadDefaultCustomer(session, store));
  if (editSku) builder.updateLine(lineId, { sku: 'EDITED' });
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = finalizeOrder(builder.getSnapshot(), { registerId: 'register-1', cashierRef: 'cashier', capabilities: { orderCreate: 15, register: 3 } });
  return toOrderCreateEnvelope(order, 'device-1', 1, { maxVersion: 15 });
}

it('G2: a till sale at cap 15 sends none of the refused v12 fields', () => {
  const { payload } = envelope();
  expect(payload).not.toHaveProperty('meta');
  expect(payload.customer).toMatchObject({ customerId: 'C1' });
  expect(payload.customer).not.toHaveProperty('taxIds');
  expect(payload.lines).toHaveLength(1);
  for (const line of payload.lines) expect(line).not.toHaveProperty('sku');
});

it('G3: editing the catalogue SKU puts it on the wire at cap 15', () => {
  expect(envelope(true).payload.lines[0].sku).toBe('EDITED');
});
