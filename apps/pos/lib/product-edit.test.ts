import { afterEach, expect, it, vi } from 'vitest';
import type { ProductEdit, SyncContext } from '@tallyui/core';
import { englishT } from './__fixtures__/app-t-en';
import type { PanelRow } from './product-rows';
import type { Session } from './session';
import { canEditCatalogue, catalogueEditable, checkStockEdit, productEditAdvertised, productEditCashier, productEditSheetAllowed, productEditTarget, productLevelTarget, refreshingProductEdit, saveStock, saveVariantUpdate,
  productEditText, stockTarget, variantUpdateInput } from './product-edit';

afterEach(() => vi.unstubAllGlobals());
const context = { baseUrl: 'https://store.test', headers: {} } as SyncContext;
const respond = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));

it.each([
  [respond({ productEdit: { v: 1 } }), true], [respond({}), false], [respond({ productEdit: { v: 2 } }), false],
  [vi.fn(async () => new Response('{"productEdit":{"v":1}}', { status: 404 })), false],
  [vi.fn(async () => new Response('<html/>')), false], [vi.fn(async () => { throw new Error('offline'); }), false],
] as const)('checks the store for product edit v1 (%#)', async (reply, advertised) => {
  vi.stubGlobal('fetch', reply);
  expect(await productEditAdvertised(context)).toBe(advertised);
  expect(reply).toHaveBeenCalledWith('https://store.test/tally/v1/info', { headers: context.headers, signal: context.signal });
});

it.each([
  [{ editable: true, priceEditable: true }, true, true], [{ editable: true, priceEditable: true }, false, false],
  // #881: a till whose currency or tax mode differs from the channel's still opens the sheet.
  [{ editable: true, priceEditable: false }, true, true], [{ editable: true, priceEditable: false }, false, false],
  [{ editable: false, priceEditable: false }, true, false],
] as const)('gates the sheet for access %j and advertisement %s', (access, advertised, allowed) => {
  expect(productEditSheetAllowed(access, advertised)).toBe(allowed);
});

it('gives only the allowed session a product edit cashier', () => {
  const session = { email: 'till@shop.test' } as Session;
  expect(productEditCashier(session, true)).toEqual({ id: session.email, name: session.email, permissions: ['editProducts'] });
  expect(productEditCashier(session, false)).toBeNull();
});

it.each([
  [{ id: 'group-2', group: { productId: '2', count: 2, open: false } }, [{}, {}], { productId: '2' }],
  [{ id: '4', productId: '1' }, [{}], { productId: '1' }],
  [{ id: '5', productId: '2' }, [{}, {}], { productId: '2', variantId: '5' }],
  [{ id: '5', productId: '2', childOf: '2' }, [{}, {}], { productId: '2', variantId: '5' }],
] as const)('targets row %j using the stored variants', (row, variants, expected) => {
  expect(productEditTarget(row as PanelRow, { variants })).toEqual(expected);
});

it.each([
  [{ id: 'group-2', group: { productId: '2', count: 2, open: false } }, { variants: [{}, {}] }, null],
  [{ id: '5', productId: '2', childOf: '2' }, { variants: [{}, {}] }, null],
  [{ id: '4', productId: '1' }, { variants: [{}] }, null],
  [{ id: '5', productId: '2' }, { variants: [{}, { enabled: false }] }, { productId: '2' }],
  [{ id: '5', productId: '2' }, {}, null],
] as const)('offers a separate product target for row %j with document %j', (row, doc, expected) => {
  expect(productLevelTarget(row as PanelRow, doc)).toEqual(expected);
});

const editTarget = { productId: '2', variantId: '5' };
const change = { field: 'basePrice', from: 950, to: 990, basis: { currency: 'EUR', taxInclusive: false } } as const;
it.each(['saved', 'already', 'conflict'] as const)('refreshes once after %s without changing the request or answer', async status => {
  const result = { status, snapshot: {} };
  const update = vi.fn<ProductEdit['update']>().mockResolvedValue(result);
  const refresh = vi.fn();
  const edit = refreshingProductEdit({ read: vi.fn(), update }, refresh);
  expect(await edit.update(context, editTarget, change)).toBe(result);
  expect(update).toHaveBeenCalledTimes(1);
  const [sentContext, sentTarget, sentChange] = update.mock.calls[0];
  expect(sentContext).toBe(context);
  expect(sentTarget).toBe(editTarget);
  expect(sentChange).toBe(change);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('returns a refusal without refreshing', async () => {
  const result = { status: 'refused', code: 'forbidden' } as const;
  const refresh = vi.fn();
  const edit = refreshingProductEdit({ read: vi.fn(), update: vi.fn().mockResolvedValue(result) }, refresh);
  expect(await edit.update(context, editTarget, change)).toBe(result);
  expect(refresh).not.toHaveBeenCalled();
});

it('propagates an update error without refreshing', async () => {
  const error = new Error('offline');
  const refresh = vi.fn();
  const edit = refreshingProductEdit({ read: vi.fn(), update: vi.fn().mockRejectedValue(error) }, refresh);
  await expect(edit.update(context, editTarget, change)).rejects.toBe(error);
  expect(refresh).not.toHaveBeenCalled();
});

it('passes read through unchanged', () => {
  const read = vi.fn<ProductEdit['read']>();
  expect(refreshingProductEdit({ read, update: vi.fn() }, vi.fn()).read).toBe(read);
});

it.each([
  ['EUR', '9.50', 950], ['EUR', '9.5', 950], ['EUR', ' 12 ', 1200], ['EUR', '0.29', 29], ['JPY', '950', 950],
  ['EUR', '1.005', null], ['EUR', '-1', null], ['EUR', '', null], ['EUR', 'abc', null], ['EUR', '9,50', null], ['JPY', '9.5', null],
])('reads the price %s %j as %j minor units', (currency, text, price) => {
  expect(variantUpdateInput('7', { field: 'price', text }, currency)).toEqual(price === null ? null : { id: '7', price });
});

const target = { stockLocationId: '3', stockAllocated: 2, threshold: 1 };
it.each([['10', 13], ['0', 3], ['-1', null], ['1.5', null], ['', null], ['x', null]])('writes saleable stock %j as on hand %j', (text, stockOnHand) => {
  expect(variantUpdateInput('7', { field: 'stock', text, target }, 'EUR'))
    .toEqual(stockOnHand === null ? null : { id: '7', stockLevels: [{ stockLocationId: '3', stockOnHand }] });
});

const level = { stockLocationId: '3', stockAllocated: 2 };
it.each([
  [{ stockLevels: [level] }, { stockLocationId: '3', stockAllocated: 2, threshold: 5 }],
  [{ stockLevels: [level], useGlobalOutOfStockThreshold: false, outOfStockThreshold: 4 }, { stockLocationId: '3', stockAllocated: 2, threshold: 4 }],
  [{ stockLevels: [level, { stockLocationId: '4', stockAllocated: 0 }] }, null],
  [{}, null],
  [undefined, null],
])('finds the stock target of %j', (variant, expected) => {
  expect(stockTarget(variant, 5)).toEqual(expected);
});

it('maps the manage-stock switch to trackInventory', () => {
  expect(variantUpdateInput('7', { field: 'manage', on: true }, 'EUR')).toEqual({ id: '7', trackInventory: 'TRUE' });
  expect(variantUpdateInput('7', { field: 'manage', on: false }, 'EUR')).toEqual({ id: '7', trackInventory: 'FALSE' });
});

it.each([[['ReadCatalog', 'UpdateCatalog'], true], [['UpdateProduct'], true], [['ReadCatalog'], false], [[], false]])(
  'lets %j edit the catalogue: %j', (permissions, expected) => { expect(canEditCatalogue(permissions)).toBe(expected); });

const till = { currency: 'EUR', pricesIncludeTax: false };
it("reads the active channel's permissions", async () => {
  const channels = [{ id: '1', permissions: ['ReadCatalog'] }, { id: '2', permissions: ['UpdateCatalog'] }];
  vi.stubGlobal('fetch', respond({ data: { me: { channels }, activeChannel: { id: '1' } } }));
  expect((await catalogueEditable(context, till)).editable).toBe(false);
  vi.stubGlobal('fetch', respond({ data: { me: { channels }, activeChannel: { id: '2' } } }));
  expect((await catalogueEditable(context, till)).editable).toBe(true);
});

const editor = (activeChannel: object) => respond({ data: { me: { channels: [{ id: '2', permissions: ['UpdateCatalog'] }] }, activeChannel: { id: '2', ...activeChannel } } });
it('withholds both catalogue edits when the cashier lacks UpdateCatalog', async () => {
  vi.stubGlobal('fetch', editor({ defaultCurrencyCode: 'EUR', pricesIncludeTax: false }));
  expect(await catalogueEditable(context, till, ['TallyPosSell'])).toEqual({ editable: false, priceEditable: false });
});

it("offers the price edit only when the till's currency is the channel's default currency", async () => {
  vi.stubGlobal('fetch', editor({ defaultCurrencyCode: 'EUR', pricesIncludeTax: false }));
  expect(await catalogueEditable(context, till)).toEqual({ editable: true, priceEditable: true });
  vi.stubGlobal('fetch', editor({ defaultCurrencyCode: 'USD', pricesIncludeTax: false }));
  expect(await catalogueEditable(context, till)).toEqual({ editable: true, priceEditable: false });
  expect(JSON.parse((vi.mocked(fetch).mock.calls.at(-1) as unknown as [string, RequestInit])[1].body as string).query)
    .toBe('query CatalogueChannel { activeChannel { id defaultCurrencyCode pricesIncludeTax } }');
});

it.each([
  ['JPY', false], ['KWD', false], ['GBP', true],
] as const)('offers the price edit only for currencies with two minor digits (#884)', async (currency, priceEditable) => {
  vi.stubGlobal('fetch', editor({ defaultCurrencyCode: currency, pricesIncludeTax: false }));
  expect(await catalogueEditable(context, { currency, pricesIncludeTax: false })).toEqual({ editable: true, priceEditable });
});

// #487: a device-key till's permissions come from /tally/v1/info; its Admin read asks only for the active channel.
const keyTill = (permissions: unknown, channelAnswer: unknown = { data: { activeChannel: { id: '2', defaultCurrencyCode: 'EUR', pricesIncludeTax: false } } }) =>
  vi.fn(async (input: unknown) => new Response(JSON.stringify(String(input).endsWith('/tally/v1/info') ? { permissions } : channelAnswer), { status: 200 }));
it("reads a device-key till's permissions from /tally/v1/info and the channel from the Admin API, without me", async () => {
  const fetch = keyTill(['UpdateCatalog']);
  vi.stubGlobal('fetch', fetch);
  expect(await catalogueEditable(context, till)).toEqual({ editable: true, priceEditable: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body).not.toContain('me ');
  vi.stubGlobal('fetch', keyTill(['ReadCatalog']));
  expect(await catalogueEditable(context, till)).toEqual({ editable: false, priceEditable: false });
});
it('grants no edit when the permissions are unknown or the channel read fails', async () => {
  vi.stubGlobal('fetch', keyTill('UpdateCatalog', { data: { me: null }, errors: [{ message: 'Forbidden' }] }));
  expect(await catalogueEditable(context, till)).toEqual({ editable: false, priceEditable: false });
  vi.stubGlobal('fetch', keyTill(['UpdateCatalog'], { data: { activeChannel: null }, errors: [{ message: 'Forbidden' }] }));
  expect(await catalogueEditable(context, till)).toEqual({ editable: false, priceEditable: false });
  vi.stubGlobal('fetch', keyTill(['UpdateCatalog'], { data: {} }));
  expect(await catalogueEditable(context, till)).toEqual({ editable: false, priceEditable: false });
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => String(input).endsWith('/tally/v1/info')
    ? new Response(JSON.stringify({ permissions: ['UpdateCatalog'] })) : new Response('', { status: 500 })));
  expect(await catalogueEditable(context, till)).toEqual({ editable: false, priceEditable: false });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
  expect(await catalogueEditable(context, till)).toEqual({ editable: false, priceEditable: false });
});

it("offers the price edit only when the channel's tax mode is the one the till shows", async () => {
  vi.stubGlobal('fetch', editor({ defaultCurrencyCode: 'EUR', pricesIncludeTax: true }));
  expect(await catalogueEditable(context, till)).toEqual({ editable: true, priceEditable: false });
  expect(await catalogueEditable(context, { ...till, pricesIncludeTax: true })).toEqual({ editable: true, priceEditable: true });
  vi.stubGlobal('fetch', respond({ data: { me: { channels: [{ id: '2', permissions: ['ReadCatalog'] }] },
    activeChannel: { id: '2', defaultCurrencyCode: 'EUR', pricesIncludeTax: false } } }));
  expect(await catalogueEditable(context, till)).toEqual({ editable: false, priceEditable: false });
});

// Synced: allocated 2, threshold 1. In the store now: on hand 20, allocated 4, the variant's own threshold 3, so saleable 13.
const synced = { field: 'stock' as const, text: '10', target };
const level20 = (variant: object = {}) => respond({ data: { globalSettings: { outOfStockThreshold: 9 }, productVariant: {
  stockLevels: [{ stockLocationId: '3', stockOnHand: 20, stockAllocated: 4 }], useGlobalOutOfStockThreshold: false, outOfStockThreshold: 3, ...variant } } });
it('writes stock from the fresh allocated and threshold, not the synced ones', async () => {
  const fetch = level20();
  vi.stubGlobal('fetch', fetch);
  expect(await checkStockEdit(context, '7', synced, '13')).toEqual({ id: '7', stockLevels: [{ stockLocationId: '3', stockOnHand: 17 }] });
  const request = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
  expect(request.variables).toEqual({ id: '7' });
  expect(request.query).toContain('productVariant(id: $id)');
  // A variant on the global threshold takes the store's global figure: saleable 20 - 4 - 9 = 7, on hand 10 + 4 + 9.
  vi.stubGlobal('fetch', level20({ useGlobalOutOfStockThreshold: true }));
  expect(await checkStockEdit(context, '7', synced, '7')).toEqual({ id: '7', stockLevels: [{ stockLocationId: '3', stockOnHand: 23 }] });
});

it("refuses a stock write when the fresh saleable figure differs from the row's", async () => {
  vi.stubGlobal('fetch', level20());
  expect(await checkStockEdit(context, '7', synced, '15')).toBe('stock_changed');
  // Saleable never goes below 0, as the connector's variantStock shows it: on hand 5 less allocated 4 less threshold 3 is 0.
  vi.stubGlobal('fetch', level20({ stockLevels: [{ stockLocationId: '3', stockOnHand: 5, stockAllocated: 4 }] }));
  expect(await checkStockEdit(context, '7', synced, '-2')).toBe('stock_changed');
  expect(await checkStockEdit(context, '7', synced, '0')).toEqual({ id: '7', stockLevels: [{ stockLocationId: '3', stockOnHand: 17 }] });
});

it('writes nothing when the stock refetch fails', async () => {
  for (const reply of [
    vi.fn(async () => new Response('{}', { status: 500 })), vi.fn(async () => { throw new Error('offline'); }),
    respond({ errors: [{ message: 'boom' }] }), respond({ data: { productVariant: null, globalSettings: { outOfStockThreshold: 0 } } }),
    respond({ data: { productVariant: { stockLevels: [] }, globalSettings: { outOfStockThreshold: 0 } } }),
  ]) {
    vi.stubGlobal('fetch', reply);
    expect(await checkStockEdit(context, '7', synced, '13')).toBe('failed');
    expect(reply).toHaveBeenCalledTimes(1);
  }
});

it('saves one variant update and names a refusal', async () => {
  const fetch = respond({ data: { updateProductVariants: [{ id: '7' }] } });
  vi.stubGlobal('fetch', fetch);
  expect(await saveVariantUpdate(context, { id: '7', price: 950 })).toBeNull();
  expect(JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).variables.input).toEqual([{ id: '7', price: 950 }]);
  vi.stubGlobal('fetch', respond({ errors: [{ message: 'x', extensions: { code: 'FORBIDDEN' } }] }));
  expect(await saveVariantUpdate(context, { id: '7', price: 950 })).toBe('forbidden');
  vi.stubGlobal('fetch', respond({ errors: [{ message: 'boom' }] }));
  expect(await saveVariantUpdate(context, { id: '7', price: 950 })).toBe('failed');
});

it('asks the cashier to check the figure after an unclear change', () => {
  expect(productEditText('unknown', englishT)).toBe("The store didn't answer clearly, so this change may already be saved. Check the figure in the list before you try again.");
});

it.each([
  [200, '<html>ok</html>', 'unknown'],
  [408, {}, 'unknown'],
  [500, {}, 'unknown'],
  [502, '<html>Proxy page</html>', 'unknown'],
  [503, { errors: [{ message: 'Refused' }] }, 'failed'],
  [408, { errors: [{ message: 'Refused' }] }, 'failed'],
  [400, {}, 'failed'],
  [429, '<html>Too many requests</html>', 'failed'],
  [403, {}, 'forbidden'],
])('answers an Admin API write %i %j with %j', async (status, body, expected) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })));
  expect(await saveVariantUpdate(context, { id: '7', price: 950 })).toBe(expected);
});

it('reports an unclear Admin API write when the request loses its answer', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  expect(await saveVariantUpdate(context, { id: '7', price: 950 })).toBe('unknown');
});

it('saves stock as one compare-and-set POST on the plugin route', async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ saleable: 9, stockOnHand: 12 }), { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  expect(await saveStock({ ...context, headers: { Authorization: 'Bearer t', 'vendure-token': 'pos' } } as SyncContext, '7', '5', ' 9 ')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://store.test/tally/v1/variants/7/stock');
  expect(init.method).toBe('POST');
  expect(init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer t', 'vendure-token': 'pos' });
  expect(JSON.parse(init.body as string)).toEqual({ expectedSaleable: 5, saleable: 9 });
});

it.each([
  [200, { saleable: 9, stockOnHand: 9 }, null],
  [200, '<html>ok</html>', 'unknown'],
  [200, { saleable: 8, stockOnHand: 8 }, 'unknown'],
  [200, {}, 'unknown'],
  [408, {}, 'unknown'],
  [408, { code: 'stock_busy' }, 'failed'],
  [400, {}, 'failed'],
  [409, { code: 'stock_changed', message: 'x', saleable: 3 }, 'stock_changed'],
  [409, { code: 'stock_changed', message: 'x', saleable: 9 }, null],
  [404, { statusCode: 404, message: 'Cannot POST /tally/v1/variants/7/stock', error: 'Not Found' }, false],
  [404, 'Cannot POST /tally/v1/variants/7/stock', false],
  [404, { code: 'variant_not_found', message: 'x' }, 'failed'],
  [503, { code: 'stock_busy', message: 'x' }, 'failed'],
  [503, { statusCode: 503, message: 'Service Unavailable' }, 'unknown'],
  [409, { code: 'stock_level_not_single', message: 'x' }, 'failed'],
  [400, { code: 'invalid_payload', message: 'x' }, 'failed'],
  [403, { message: 'Forbidden' }, 'forbidden'],
  [401, {}, 'forbidden'],
])('answers a stock route %i %j with %j', async (status, body, expected) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })));
  expect(await saveStock(context, '7', '5', '9')).toBe(expected);
});

it('reports an unclear save when the stock route fetch fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  expect(await saveStock(context, '7', '5', '9')).toBe('unknown');
});
