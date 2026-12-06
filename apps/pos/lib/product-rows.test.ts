import { describe, expect, it } from 'vitest';
import { createVendureConnector, vendureProductTraits } from '@tallyui/connector-vendure';
import { filterProductRows, groupProductRows, productCategories, productRows, productRowSortValue, sortProductRows, STOCK_STATUS_LABELS, type ProductRow } from './product-rows';

const variant = (id: string, sku: string, price: number, name: string, stockOnHand?: number) =>
  ({ id, name, sku, price, currencyCode: 'EUR', enabled: true, trackInventory: stockOnHand === undefined ? 'FALSE' : 'TRUE', stockOnHand });
const products = [
  { id: '1', name: 'Tally Fixture Mug', variants: [variant('11', 'TALLY-MUG', 800, 'Tally Fixture Mug', 50)] },
  { id: '2', name: 'Espresso Beans', variants: [variant('21', 'ESP-250', 899, 'Espresso Beans 250 g', 20), variant('22', 'ESP-1000', 2999, 'Espresso Beans 1 kg', 0)] },
  { id: '3', name: 'Gift Wrapping', variants: [variant('31', 'GFT-WRAP', 300, 'Gift Wrapping')] },
];

describe('productRows', () => {
  it('matches a supplier code by word search, listing all variants of its product', () => {
    const docs = products.map(product => ({ ...product, variants: product.variants.map(item => ({
      ...item, customFields: { supplierCode: `SUP-${item.id}` },
    })) }));
    const searchText = (doc: typeof docs[number]) => doc.variants.map(item => item.customFields.supplierCode);
    expect(productRows(docs, 'SUP-21', vendureProductTraits, 'EUR', 0, searchText).map(row => row.id)).toEqual(['21', '22']);
    expect(productRows(docs, 'SUP-21', vendureProductTraits, 'EUR', 0)).toEqual([]);
  });

  it('lists each variant in catalogue order with its name, SKU, price and tracked stock', () => {
    const rows = productRows(products, '', vendureProductTraits, 'EUR', 0);
    expect(rows.map(row => row.id)).toEqual(['11', '21', '22', '31']);
    expect(rows[0]).toEqual({ id: '11', productId: '1', productName: 'Tally Fixture Mug', name: 'Tally Fixture Mug', sku: 'TALLY-MUG', price: expect.stringContaining('8.00'), stock: '50',
      imageUrl: null, stockStatus: 'in_stock', categories: '—', categoryIds: [], facetValueIds: [],
      priceText: '8.00', stockText: '50', managed: true, stockTarget: null, optionSummary: [] });
    expect([rows[3].managed, rows[3].stockText]).toEqual([false, '']);
    expect(rows[1].name).toBe('Espresso Beans · 250 g');
    expect(rows[1].stock).toBe('20');
    expect(rows[2].stock).toBe('0');
    expect(rows[3].stock).toBe('—');
  });

  it("carries each product's own facet value ids on every variant row", () => {
    const rows = productRows([{ ...products[1], facetValues: [
      { id: '6', name: 'Tally', code: 'tally', facet: { id: '2', name: 'Brand' } },
    ] }], '', vendureProductTraits, 'EUR', 0);
    expect(rows.map(row => row.facetValueIds)).toEqual([['6'], ['6']]);
  });

  it('includes the product image and categories and each variant\'s stock status', () => {
    const rows = productRows([
      { ...products[0], featuredAsset: { preview: 'https://example.test/mug.jpg' },
        collections: [{ id: '1', name: 'Kitchen' }, { id: '2', name: 'Gifts' }] },
      products[1],
    ], '', vendureProductTraits, 'EUR', 0);
    expect(rows[0].imageUrl).toBe('https://example.test/mug.jpg');
    expect(rows[1].imageUrl).toBeNull();
    expect(rows[0].categories).toBe('Kitchen, Gifts');
    expect(rows[1].categories).toBe('—');
    expect(rows[0].categoryIds).toEqual(['1', '2']);
    expect(rows[1].categoryIds).toEqual([]);
    expect(rows[0].stockStatus).toBe('in_stock');
    expect(rows[2].stockStatus).toBe('out_of_stock');
  });

  it('labels all four stock statuses as in v2', () => {
    expect(STOCK_STATUS_LABELS).toEqual({
      in_stock: 'In stock', out_of_stock: 'Out of stock', backorder: 'On backorder', unknown: '—',
    });
  });

  it('keeps each Espresso Beans variant\'s own id, price and stock edit values', () => {
    const rows = productRows(products, 'Espresso Beans', vendureProductTraits, 'EUR', 0);
    expect(rows.map(({ id, priceText, stockText }) => ({ id, priceText, stockText }))).toEqual([
      { id: '21', priceText: '8.99', stockText: '20' },
      { id: '22', priceText: '29.99', stockText: '0' },
    ]);
  });

  it('builds each row\'s stock target from its own variant\'s stock level', () => {
    const stocked = products.map(product => ({ ...product, variants: product.variants.map((v, index) => ({ ...v,
      stockLevels: [{ stockLocationId: `location-${v.id}`, stockOnHand: v.stockOnHand ?? 0, stockAllocated: index + 1 }],
    })) }));
    const rows = productRows(stocked, 'Espresso Beans', vendureProductTraits, 'EUR', 3);
    expect(rows.map(({ id, stockTarget }) => ({ id, stockTarget }))).toEqual([
      { id: '21', stockTarget: { stockLocationId: 'location-21', stockAllocated: 1, threshold: 3 } },
      { id: '22', stockTarget: { stockLocationId: 'location-22', stockAllocated: 2, threshold: 3 } },
    ]);
  });

  it.each([
    ['esp-1000', ['22']],
    ['beans', ['21', '22']],
    ['mug tally', ['11']],
    ['nothing', []],
  ])('filters by %s, keeping an exact SKU alone', (term, ids) => {
    expect(productRows(products, term, vendureProductTraits, 'EUR', 0).map(row => row.id)).toEqual(ids);
  });

  it("shows Manage from the effective setting: a variant on INHERIT follows the store's Track inventory", () => {
    const inherit = [{ id: '4', name: 'House Blend', variants: [{ ...variant('41', 'HSE-BLEND', 1200, 'House Blend', 5), trackInventory: 'INHERIT' }] }];
    const row = (globalTrackInventory: boolean) => productRows(inherit, '',
      createVendureConnector({ pricesIncludeTax: false, globalTrackInventory, globalOutOfStockThreshold: 0 }).traits.product, 'EUR', 0)[0];
    expect([row(true).managed, row(true).stockText]).toEqual([true, '5']);
    expect([row(false).managed, row(false).stock]).toEqual([false, '—']);
  });
});

describe('productRows option summary (10.2m)', () => {
  const group = (id: string, name: string, values: string[]) =>
    ({ id, code: name.toLowerCase(), name, options: values.map(value => ({ id: `${id}-${value}`, code: value.toLowerCase(), name: value })) });
  const options = (...pairs: [string, string][]) => pairs.map(([groupId, name]) => ({ id: `${groupId}-${name}`, code: name.toLowerCase(), name, groupId }));
  const tee = { id: '4', name: 'Tally Tee', optionGroups: [group('size', 'Size', ['S', 'M', 'L']), group('colour', 'Colour', ['Black', 'White'])],
    variants: [
      { ...variant('41', 'TEE-S-BLK', 1999, 'Tally Tee S Black'), options: options(['size', 'S'], ['colour', 'Black']) },
      { ...variant('42', 'TEE-M-BLK', 1999, 'Tally Tee M Black'), options: options(['size', 'M'], ['colour', 'Black']) },
      { ...variant('43', 'TEE-S-WHT', 1999, 'Tally Tee S White'), options: options(['size', 'S'], ['colour', 'White']) },
    ] };
  const summary = [{ name: 'Size', values: ['S', 'M'] }, { name: 'Colour', values: ['Black', 'White'] }];

  it("gives every row its product's groups in order, each kept to the values a live variant carries", () => {
    const rows = productRows([tee], '', vendureProductTraits, 'EUR', 0);
    expect(rows.map(row => row.optionSummary)).toEqual([summary, summary, summary]);
  });

  it('drops a group whose values no live variant carries', () => {
    const withFit = { ...tee, optionGroups: [...tee.optionGroups, group('fit', 'Fit', ['Slim'])],
      variants: [...tee.variants, { ...variant('44', 'TEE-SLIM', 1999, 'Tally Tee Slim'), enabled: false, options: options(['size', 'L'], ['fit', 'Slim']) }] };
    expect(productRows([withFit], '', vendureProductTraits, 'EUR', 0)[0].optionSummary).toEqual(summary);
  });

  it('is empty for traits without getVariantOptions', () => {
    const { getVariantOptions: _, ...traits } = vendureProductTraits;
    expect(productRows([tee], '', traits, 'EUR', 0).map(row => row.optionSummary)).toEqual([[], [], []]);
  });

  it("keeps the whole product's summary on a row a search leaves alone", () => {
    const rows = productRows([tee], 'TEE-M-BLK', vendureProductTraits, 'EUR', 0);
    expect(rows.map(row => ({ id: row.id, optionSummary: row.optionSummary }))).toEqual([{ id: '42', optionSummary: summary }]);
  });
});

describe('filterProductRows', () => {
  const base = productRows(products, '', vendureProductTraits, 'EUR', 0);
  const rows: ProductRow[] = [
    { ...base[0], stockStatus: 'in_stock', categoryIds: ['kitchen'] },
    { ...base[2], stockStatus: 'out_of_stock', categoryIds: ['kitchen'] },
    { ...base[1], stockStatus: 'backorder', categoryIds: ['coffee'] },
    { ...base[3], stockStatus: 'unknown', categoryIds: [] },
  ];

  it('drops only out-of-stock rows when In Stock is on', () => {
    expect(filterProductRows(rows, { inStock: true, categoryId: null })).toEqual([rows[0], rows[2], rows[3]]);
  });

  it('keeps only rows with the selected category id', () => {
    expect(filterProductRows(rows, { inStock: false, categoryId: 'kitchen' })).toEqual([rows[0], rows[1]]);
  });

  it('applies In Stock and category together', () => {
    expect(filterProductRows(rows, { inStock: true, categoryId: 'kitchen' })).toEqual([rows[0]]);
  });

  it('keeps every row in order when neither filter is set', () => {
    expect(filterProductRows(rows, { inStock: false, categoryId: null })).toEqual(rows);
  });

  it('keeps only the rows carrying every chosen facet value', () => {
    const facetRows = rows.map((row, index) => ({ ...row, facetValueIds: [['6'], ['6', '9'], ['7'], []][index] }));
    expect(filterProductRows(facetRows, { inStock: false, categoryId: null, facets: { '2': '6' } })).toEqual(facetRows.slice(0, 2));
    expect(filterProductRows(facetRows, { inStock: false, categoryId: null, facets: { '2': '6', '4': '9' } })).toEqual([facetRows[1]]);
    expect(filterProductRows(facetRows, { inStock: false, categoryId: null, facets: {} })).toEqual(facetRows);
  });
});

describe('Products panel header sorting', () => {
  const row = (values: Partial<ProductRow> = {}): ProductRow => ({
    id: '1', productId: '1', productName: 'Mug', name: 'Mug', sku: '—', price: '—', stock: '—', imageUrl: null,
    stockStatus: 'unknown', categories: '—', categoryIds: [], facetValueIds: [], priceText: '', stockText: '',
    managed: false, stockTarget: null, optionSummary: [], ...values,
  });

  it('extracts header values, leaving missing and unsortable values undefined', () => {
    expect(productRowSortValue(row(), 'name')).toBe('Mug');
    expect(productRowSortValue(row(), 'sku')).toBeUndefined();
    expect(productRowSortValue(row({ stockText: '12' }), 'stock')).toBe(12);
    expect(productRowSortValue(row(), 'stock')).toBeUndefined();
    expect(productRowSortValue(row({ priceText: '8.50' }), 'price')).toBe(8.5);
    expect(productRowSortValue(row(), 'price')).toBeUndefined();
    expect(productRowSortValue(row(), 'categories')).toBeUndefined();
  });

  it('keeps the same catalogue array when no sort is selected', () => {
    const rows = [row(), row({ id: '2' })];
    expect(sortProductRows(rows, null)).toBe(rows);
  });

  it('sorts prices numerically and keeps missing prices last in either direction', () => {
    const rows = [row({ id: '10', priceText: '10.00' }), row(), row({ id: '9', priceText: '9.00' })];
    expect(sortProductRows(rows, { field: 'price', dir: 'asc' })).toEqual([rows[2], rows[0], rows[1]]);
    expect(sortProductRows(rows, { field: 'price', dir: 'desc' })).toEqual([rows[0], rows[2], rows[1]]);
  });

  it('sorts names descending and keeps equal names in input order', () => {
    const rows = [row({ id: 'a', name: 'a' }), row({ id: 'b1', name: 'b' }), row({ id: 'b2', name: 'b' })];
    expect(sortProductRows(rows, { field: 'name', dir: 'desc' })).toEqual([rows[1], rows[2], rows[0]]);
  });

  it('brings the cheapest row from beyond the first page to the front', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row({ id: String(i), priceText: i === 29 ? '1.00' : '10.00' }));
    expect(sortProductRows(rows, { field: 'price', dir: 'asc' })[0]).toBe(rows[29]);
  });
});

describe('groupProductRows', () => {
  const row = (id: string, productId: string, values: Partial<ProductRow> = {}): ProductRow => ({
    id, productId, productName: `Product ${productId}`, name: `Product ${productId} · ${id}`, sku: `SKU-${id}`, price: '—', stock: '5', imageUrl: null,
    stockStatus: 'in_stock', categories: 'Coffee', categoryIds: ['c'], facetValueIds: [], priceText: '', stockText: '5',
    managed: true, stockTarget: null, optionSummary: [], ...values,
  });
  const ids = (rows: { id: string }[]) => rows.map(r => r.id);

  it("draws two rows of one product as one group row at the first row's place", () => {
    const { shown } = groupProductRows([row('a', '1'), row('b1', '2'), row('c', '3'), row('b2', '2')], new Set(), 25);
    expect(ids(shown)).toEqual(['a', 'group-2', 'c']);
    expect(shown[1]).toMatchObject({ name: 'Product 2', sku: '—', stock: '—', stockText: '', managed: false, stockTarget: null,
      categories: 'Coffee', group: { productId: '2', count: 2, open: false } });
  });

  it('keeps a product with one row left a plain variant row', () => {
    const plain = row('b2', '2');
    const { shown } = groupProductRows([row('a', '1'), plain], new Set(['2']), 25);
    expect(shown).toEqual([row('a', '1'), plain]);
    expect(shown.some(r => 'group' in r || 'childOf' in r)).toBe(false);
  });

  it('prices a group as the range of its rows, one price when all match, leaving out a row with no price', () => {
    const price = (priceText: string) => ({ priceText, price: priceText ? `€${priceText}` : '—' });
    const range = (...texts: string[]) => groupProductRows(texts.map((t, i) => row(String(i), '1', price(t))), new Set(), 25).shown[0].price;
    expect(range('29.99', '8.99', '10.00')).toBe('€8.99 – €29.99');
    expect(range('19.99', '19.99')).toBe('€19.99');
    expect(range('', '12.00', '4.50')).toBe('€4.50 – €12.00');
    expect(range('', '')).toBe('—');
  });

  it('takes the group stock status as in stock, then on backorder, then out of stock, then unknown', () => {
    const status = (...statuses: ProductRow['stockStatus'][]) =>
      groupProductRows(statuses.map((s, i) => row(String(i), '1', { stockStatus: s })), new Set(), 25).shown[0].stockStatus;
    expect(status('out_of_stock', 'backorder', 'in_stock')).toBe('in_stock');
    expect(status('unknown', 'out_of_stock', 'backorder')).toBe('backorder');
    expect(status('unknown', 'out_of_stock')).toBe('out_of_stock');
    expect(status('unknown', 'unknown')).toBe('unknown');
  });

  it("pages and counts top-level rows only; an open group's children follow it and never use up the page", () => {
    const rows = [row('a1', '1'), row('a2', '1'), row('a3', '1'), row('b', '2'), row('c', '3'), row('d', '4')];
    const result = groupProductRows(rows, new Set(['1']), 2);
    expect(ids(result.shown)).toEqual(['group-1', 'a1', 'a2', 'a3', 'b']);
    expect(result.shown.slice(1, 4).map(r => r.childOf)).toEqual(['1', '1', '1']);
    expect(result.shown[0].group?.open).toBe(true);
    expect([result.shownTop, result.totalTop]).toEqual([2, 4]);
    expect(groupProductRows(rows, new Set(['1']), 25)).toMatchObject({ shownTop: 4, totalTop: 4 });
  });

  it('shows no children for a closed group', () => {
    const { shown } = groupProductRows([row('a1', '1'), row('a2', '1'), row('b', '2')], new Set(['2']), 25);
    expect(ids(shown)).toEqual(['group-1', 'b']);
  });
});

describe('productCategories', () => {
  it('dedupes collections by id and sorts them by name', () => {
    const kitchen = { id: '1', name: 'Kitchen' };
    const coffee = { id: '2', name: 'Coffee' };
    expect(productCategories([
      { ...products[0], collections: [kitchen] },
      { ...products[1], collections: [kitchen, coffee] },
    ], vendureProductTraits)).toEqual([coffee, kitchen]);
  });
});
