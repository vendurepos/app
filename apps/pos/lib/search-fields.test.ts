import { vendureProductTraits } from '@tallyui/connector-vendure';
import type { SyncContext } from '@tallyui/core';
import { searchProducts } from '@tallyui/pos';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { checkSearchFields, loadSearchFields, NO_SEARCH_FIELDS, onSearchFieldsChange, parseFieldNames, saveSearchFields, searchFieldsKey, searchFieldsText } from './search-fields';
import type { KeyValueStore } from './session';

const session = { url: 'https://shop.example.com', channelToken: 'pos' };
const fields = { product: ['material'], variant: ['supplierCode'] };
const eleven = Array.from({ length: 11 }, (_, index) => `field${index}`);
function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
}
afterEach(() => vi.unstubAllGlobals());

describe('parseFieldNames', () => {
  it.each([
    ['material, supplierCode', ['material', 'supplierCode']], ['  material,\tmaterial  supplierCode\n', ['material', 'supplierCode']],
    [' \t ', []], ['', []], ['a{b}', null], ['__typename', null], [eleven.join(','), null],
  ] as const)('parses %j', (text, expected) => expect(parseFieldNames(text)).toEqual(expected));
});

describe('stored search fields', () => {
  it('round-trips separate lists per store and channel, including an empty selection', () => {
    const store = memoryStore();
    const otherStore = { ...session, url: 'https://other.example.com' };
    const otherChannel = { ...session, channelToken: 'web' };
    expect(loadSearchFields(session, store)).toBe(NO_SEARCH_FIELDS);
    saveSearchFields(session, fields, store);
    saveSearchFields(otherStore, { ...fields, product: [] }, store);
    saveSearchFields(otherChannel, { ...fields, variant: [] }, store);
    expect(loadSearchFields(session, store)).toEqual(fields);
    expect(loadSearchFields(otherStore, store)).toEqual({ ...fields, product: [] });
    expect(loadSearchFields(otherChannel, store)).toEqual({ ...fields, variant: [] });
    saveSearchFields(session, NO_SEARCH_FIELDS, store);
    expect(store.getItem(searchFieldsKey(session))).toBe('{"product":[],"variant":[]}');
  });

  it.each(['not json', '{"product":"material"}', '{"product":["a b"],"variant":[]}', '{"product":[],"variant":[1]}',
    JSON.stringify({ product: eleven, variant: [] }), JSON.stringify({ product: [], variant: eleven }),
  ])('ignores tampered storage: %s', raw => {
    const store = memoryStore();
    store.setItem(searchFieldsKey(session), raw);
    expect(loadSearchFields(session, store)).toBe(NO_SEARCH_FIELDS);
  });

  it('notifies after saving and stops notifying on unsubscribe', () => {
    const store = memoryStore();
    const listener = vi.fn(() => loadSearchFields(session, store));
    const unsubscribe = onSearchFieldsChange(listener);
    saveSearchFields(session, fields, store);
    unsubscribe();
    saveSearchFields(session, NO_SEARCH_FIELDS, store);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveReturnedWith(fields);
  });

  it('rejects invalid names before writing storage or notifying', () => {
    const store = memoryStore();
    const listener = vi.fn();
    const unsubscribe = onSearchFieldsChange(listener);
    try {
      expect(() => saveSearchFields(session, { ...fields, variant: ['a{b}'] }, store)).toThrow('Invalid search field names');
      expect(store.getItem(searchFieldsKey(session))).toBeNull();
      expect(listener).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });
});

it('adds only configured text and finite numbers to the Vendure word search', () => {
  const product = { id: '1', name: 'Mug', customFields: { material: 'stoneware' }, variants: [
    { customFields: { supplierCode: 'SUP-0001' } }, { customFields: { supplierCode: 7 } }, { customFields: { supplierCode: { x: 1 } } },
  ] };
  const hook = searchFieldsText(fields);
  expect(searchFieldsText(NO_SEARCH_FIELDS)).toBeUndefined();
  expect(hook?.(product)).toEqual(['stoneware', 'SUP-0001', 7, undefined]);
  expect(hook?.({ customFields: { material: Infinity } })).toEqual([undefined]);
  expect(searchProducts([product], 'stoneware', vendureProductTraits, hook)).toEqual([product]);
  expect(searchProducts([product], 'stoneware', vendureProductTraits)).toEqual([]);
});

describe('checkSearchFields', () => {
  const context: SyncContext = { connectorId: 'vendure', baseUrl: session.url, headers: { Authorization: 'Bearer test', 'vendure-token': 'pos' }, signal: new AbortController().signal };
  function config(type: string, list = false) {
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: { globalSettings: { serverConfig: { entityCustomFields: [
      { entityName: 'Product', customFields: [{ name: 'material', type, list }] },
      { entityName: 'ProductVariant', customFields: [{ name: 'supplierCode', type: 'int', list: false }] },
    ] } } } }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }
  it.each(['string', 'localeString', 'text', 'localeText', 'int', 'float'])('accepts scalar %s using the authenticated config query', async type => {
    const fetch = config(type);
    expect(await checkSearchFields(context, fields, englishT)).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${context.baseUrl}/admin-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
      body: JSON.stringify({ query: '{ globalSettings { serverConfig { entityCustomFields { entityName customFields { ... on CustomField { name type list } } } } } }' }),
    });
  });
  it.each([
    [{ product: ['supplierCode'], variant: [] }, `This store's products have no custom field named "supplierCode".`],
    [{ product: [], variant: ['material'] }, `This store's product variants have no custom field named "material".`],
  ] as const)('requires names on their own entity: %j', async (selection, error) => {
    config('string');
    expect(await checkSearchFields(context, selection, englishT)).toEqual({ ok: false, error });
  });
  it.each([['text', true], ['relation', false]] as const)('rejects %s with list %s', async (type, list) => {
    config(type, list);
    expect(await checkSearchFields(context, fields, englishT)).toEqual({ ok: false, error: 'The custom field "material" is not a single text or number field, so it cannot be searched.' });
  });
  it.each([
    [new Response(null, { status: 500 }), 'HTTP 500'], [Response.json({ errors: [{ message: 'Not permitted' }] }), 'Not permitted'],
  ] as const)('reports a store error', async (response, message) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    expect(await checkSearchFields(context, fields, englishT)).toEqual({ ok: false, error: `Could not check the fields with the store (${message}). Try again when online.` });
  });
  it('reports network errors but propagates cancellation', async () => {
    const failure = new Error('offline');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure));
    expect(await checkSearchFields(context, fields, englishT)).toEqual({ ok: false, error: 'Could not check the fields with the store (offline). Try again when online.' });
    await expect(checkSearchFields({ ...context, signal: AbortSignal.abort() }, fields, englishT)).rejects.toBe(failure);
  });
});
