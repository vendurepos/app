import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductTraits, SyncContext } from '@tallyui/core';
import { createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { renderToString } from 'react-dom/server';
import { CATALOGUE } from './demo/catalogue';
import { DEMO_FACETS, demoFacetValues } from './demo/facets';
import {
  brandFacetIds, cachedPublicFacets, listPublicFacets, productFacets, PUBLIC_FACET_OPTIONS, readPublicFacets, shownFacetIds,
  storedFacetsKey, useBrandFacetIds, usePublicFacetIds, withBrands, withFacetTerms,
} from './product-facets';
import { sessionContext, sessionKey, type KeyValueStore, type Session } from './session';

describe('product facets', () => {
  it('picks only brand-coded facet ids', () => {
    expect(brandFacetIds([...DEMO_FACETS, { id: '4', code: 'brand' }])).toEqual(new Set(['2', '4']));
  });

  it('gives named brand values in document order, and none without brand ids or facet values', () => {
    const [category, tally] = demoFacetValues(CATALOGUE[0]);
    const product = { facetValues: [category, tally, { ...tally, name: '' }, { ...tally, id: '7', name: 'House' }] };
    const traits = withBrands({} as ProductTraits<unknown>, brandFacetIds(DEMO_FACETS));
    expect(traits.getBrands!(product)).toEqual([{ id: '6', name: 'Tally' }, { id: '7', name: 'House' }]);
    expect(traits.getBrands!({})).toEqual([]);
    expect(withBrands(traits, null).getBrands!(product)).toEqual([]);
  });

  it('shows only the public facets the store returns, less the collection-mirroring category facet', () => {
    expect(shownFacetIds([{ id: '1', code: 'category' }, { id: '2', code: 'brand' }])).toEqual(new Set(['2']));
    expect(PUBLIC_FACET_OPTIONS).toEqual({ take: 100, filter: { isPrivate: { eq: false } } });
  });

  it('lists each shown facet once with its values sorted by name, and none before privacy is known', () => {
    const products = [
      { name: 'A', facetValues: [
        { id: '7', name: 'House', facet: { id: '2', name: 'Brand' } },
        { id: '8', name: 'Roastery Direct', facet: { id: '3', name: 'Supplier' } },
      ] },
      { name: 'B', facetValues: [{ id: '6', name: 'Tally', facet: { id: '2', name: 'Brand' } }] },
      { name: 'C' },
    ];
    expect(productFacets(products, new Set(['2']))).toEqual([
      { id: '2', name: 'Brand', values: [{ id: '7', name: 'House' }, { id: '6', name: 'Tally' }] },
    ]);
    expect(productFacets(products, null)).toEqual([]);
  });

  it('reads the public facets through the Admin API with the isPrivate filter', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200,
      json: async () => ({ data: { facets: { items: [{ id: '2', code: 'brand' }] } } }),
    });
    vi.stubGlobal('fetch', fetch);
    try {
      expect(await listPublicFacets({ baseUrl: 'https://store.test', headers: {} } as SyncContext)).toEqual([{ id: '2', code: 'brand' }]);
      expect(fetch.mock.calls[0][0]).toBe('https://store.test/admin-api');
      expect(JSON.parse(fetch.mock.calls[0][1].body).variables.options).toEqual(PUBLIC_FACET_OPTIONS);
    } finally { vi.unstubAllGlobals(); }
  });

  it("gives the Catalogue each product's public facet values as terms, keyed by facet, less category and private facets", () => {
    // The store lists public facets only (Supplier, id 3, is private); category is hidden.
    const shown = shownFacetIds([{ id: '1', code: 'category' }, { id: '2', code: 'brand' }, { id: '4', code: 'colour' }]);
    const traits = withFacetTerms({ getId: (doc: { id: string }) => doc.id } as unknown as ProductTraits<any>, shown);
    const mug = { id: 'm', facetValues: [
      { id: '1', name: 'Drinkware', facet: { id: '1', name: 'category' } },
      { id: '6', name: 'Tally', facet: { id: '2', name: 'Brand' } },
      { id: '9', name: 'Blue', facet: { id: '4', name: 'Colour' } },
      { id: '8', name: 'Roastery Direct', facet: { id: '3', name: 'Supplier' } },
    ] };
    expect(traits.getTerms!(mug)).toEqual([
      { group: '2', groupName: 'Brand', id: '6', name: 'Tally' },
      { group: '4', groupName: 'Colour', id: '9', name: 'Blue' },
    ]);
    expect(traits.getTerms!({ id: 'bare' })).toEqual([]);
    expect(withFacetTerms(traits, null).getTerms!(mug)).toEqual([]);
    expect(traits.getId({ id: 'm' })).toBe('m');
  });

  // Each test uses its own session keys: the cache lives for the whole app run.
  const context = { baseUrl: 'https://store.test', headers: {} } as SyncContext;

  describe('device-stored public facets', () => {
    let store: KeyValueStore;
    const key = storedFacetsKey({ url: 'https://store.test' });
    const facets = [{ id: '2', code: 'brand' }];
    const error = new Error('offline');
    const refused = async () => { throw error; };

    beforeEach(() => {
      const data = new Map<string, string>();
      store = {
        getItem: key => data.get(key) ?? null,
        setItem: (key, value) => { data.set(key, value); },
        removeItem: key => { data.delete(key); },
      };
    });

    it('stores only the id and code from a successful read', async () => {
      await readPublicFacets('save-facets', context, async () => [{ ...facets[0], name: 'Brand' }], { key, store });
      expect(JSON.parse(store.getItem(key)!)).toEqual(facets);
    });

    it('restores a saved list on a cold failure and keeps it in memory', async () => {
      store.setItem(key, JSON.stringify(facets));
      expect(await readPublicFacets('cold-facets', context, refused, { key, store })).toEqual(facets);
      store.removeItem(key);
      expect(await readPublicFacets('cold-facets', context, refused, { key, store })).toEqual(facets);
    });

    it('prefers the list in memory to the saved list', async () => {
      await readPublicFacets('warm-facets', context, async () => facets, { key, store });
      store.setItem(key, JSON.stringify([{ id: '4', code: 'colour' }]));
      expect(await readPublicFacets('warm-facets', context, refused, { key, store })).toEqual(facets);
    });

    it('rethrows the read error with nothing stored', async () => {
      await expect(readPublicFacets('no-facets', context, refused, { key, store })).rejects.toBe(error);
    });

    it.each(['{', '{}', '[null]', '[{"id":2,"code":"brand"}]', '[{"id":"2"}]'])('rethrows the read error for invalid stored data: %s', async value => {
      store.setItem(key, value);
      await expect(readPublicFacets(`invalid-facets:${value}`, context, refused, { key, store })).rejects.toBe(error);
    });

    it('does not answer with facets saved for a different channel at the same url', async () => {
      const other = storedFacetsKey({ url: 'https://store.test', channelToken: 'other' });
      expect(other).not.toBe(key);
      await readPublicFacets('channel-default', context, async () => facets, { key, store });
      await expect(readPublicFacets('channel-other', context, refused, { key: other, store })).rejects.toBe(error);
    });
  });

  it('keeps the last good facet list for the session when a read fails', async () => {
    const good = [{ id: '2', code: 'brand' }];
    expect(await readPublicFacets('keep', context, async () => good)).toEqual(good);
    expect(await readPublicFacets('keep', context, async () => { throw new Error('offline'); })).toEqual(good);
    expect(cachedPublicFacets('keep')).toEqual(good);
  });

  it("rethrows a failed read with nothing cached, and never shares one session's list with another", async () => {
    await expect(readPublicFacets('fresh', context, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(cachedPublicFacets('fresh')).toBeNull();
    await readPublicFacets('store-a', context, async () => [{ id: '2', code: 'brand' }]);
    expect(cachedPublicFacets('store-a')).toEqual([{ id: '2', code: 'brand' }]);
    expect(cachedPublicFacets('store-b')).toBeNull();
  });

  it('brand ids are only the brand-coded facets of the cached list', async () => {
    await readPublicFacets('mapped', context, async () => [{ id: '1', code: 'category' }, { id: '2', code: 'brand' }, { id: '4', code: 'colour' }]);
    const cached = cachedPublicFacets('mapped')!;
    expect(brandFacetIds(cached)).toEqual(new Set(['2']));
    expect(shownFacetIds(cached)).toEqual(new Set(['2', '4']));
  });

  it('both hooks answer the cached facet ids at first render (offline after one good read)', async () => {
    const session = { url: 'https://facet-hooks.example', email: 'till@example.com', token: 't', settings: {}, stock: { trackInventory: true, outOfStockThreshold: 0 } } as Session;
    await readPublicFacets(sessionKey(session), sessionContext(session), async () => [{ id: '1', code: 'category' }, { id: '2', code: 'brand' }, { id: '4', code: 'colour' }]);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    try {
      const seen: Record<string, ReadonlySet<string> | null> = {};
      const Probe = () => { seen.brand = useBrandFacetIds(session); seen.shown = usePublicFacetIds(session); seen.none = useBrandFacetIds(null); return null; };
      renderToString(createElement(Probe));
      expect(seen).toEqual({ brand: new Set(['2']), shown: new Set(['2', '4']), none: null });
    } finally { vi.unstubAllGlobals(); }
  });
});
