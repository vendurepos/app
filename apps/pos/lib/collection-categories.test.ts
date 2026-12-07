import { afterEach, describe, expect, it, vi } from 'vitest';
import { vendureProductTraits } from '@tallyui/connector-vendure';
import type { ProductTraits, SyncContext } from '@tallyui/core';
import { listCategories } from '@tallyui/pos';
import { listCollectionImages, loadStoredPrivateCollectionIds, privateCollectionIds, saveStoredPrivateCollectionIds, storedPrivateCollectionsKey, withCollectionImages, withPublicCollections } from './collection-categories';
import { defaultStore } from './session';

const derived = [{ id: '3', name: 'Apparel' }, { id: '1', name: 'Coffee' }, { id: '2', name: 'Drinkware' }];

describe('stored private collection ids', () => {
  const key = storedPrivateCollectionsKey({ url: 'https://store.test' });
  afterEach(() => defaultStore().removeItem(key));

  it('round-trips the ids and replaces them with an empty set when all collections are public', () => {
    saveStoredPrivateCollectionIds(key, new Set(['5', '9']));
    expect(loadStoredPrivateCollectionIds(key)).toEqual(new Set(['5', '9']));
    saveStoredPrivateCollectionIds(key, new Set());
    expect(loadStoredPrivateCollectionIds(key)).toEqual(new Set());
  });

  it('returns null for missing or invalid data', () => {
    expect(loadStoredPrivateCollectionIds(key)).toBeNull();
    for (const invalid of ['{', '{}', '["5",9]']) {
      defaultStore().setItem(key, invalid);
      expect(loadStoredPrivateCollectionIds(key)).toBeNull();
    }
  });

  it('swallows a storage write failure', () => {
    const store = { getItem: () => null, removeItem: vi.fn(), setItem: () => { throw new Error('full'); } };
    expect(() => saveStoredPrivateCollectionIds(key, new Set(['5']), store)).not.toThrow();
  });

  it('keys by store and channel, not credentials', () => {
    const session = { url: 'https://store.test', channelToken: 'one', email: 'one@example.test', token: 'first' };
    const otherLogin = { ...session, email: 'two@example.test', token: 'second' };
    expect(storedPrivateCollectionsKey(session)).toBe(storedPrivateCollectionsKey(otherLogin));
    expect(storedPrivateCollectionsKey(session)).not.toBe(storedPrivateCollectionsKey({ ...session, url: 'https://other.test' }));
    expect(storedPrivateCollectionsKey(session)).not.toBe(storedPrivateCollectionsKey({ ...session, channelToken: 'two' }));
  });
});

describe('collection variant pages', () => {
  const context: SyncContext = { connectorId: 'vendure', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer till' }, signal: new AbortController().signal };
  const reply = (data: unknown) => ({ ok: true, json: async () => ({ data }) });
  const variants = (start: number, count: number) => Array.from({ length: count }, (_, index) => ({ id: String(start + index) }));
  const collection = (id: string, totalItems: number, items: { id: string }[]) => ({ id, name: `C${id}`, isPrivate: false, featuredAsset: null, productVariants: { totalItems, items } });
  afterEach(() => vi.unstubAllGlobals());

  it('returns each collection’s variant ids in one request per collections page when they fit', async () => {
    const collections = Array.from({ length: 101 }, (_, index) => collection(String(index + 1), 2, variants(index * 2, 2)));
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply({ collections: { totalItems: 101, items: collections.slice(0, 100) } }))
      .mockResolvedValueOnce(reply({ collections: { totalItems: 101, items: collections.slice(100) } }));
    vi.stubGlobal('fetch', fetch);
    expect(await listCollectionImages(context)).toEqual(collections);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      expect(JSON.parse(init.body).query).toMatch(/productVariants\(options: \{ take: 100 \}\) \{ totalItems items \{ id \}/);
    }
  });

  it('fetches just the missing page of the spanning collection and preserves id order', async () => {
    const other = collection('2', 1, variants(200, 1));
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply({ collections: { totalItems: 2, items: [collection('1', 150, variants(1, 100)), other] } }))
      .mockResolvedValueOnce(reply({ collection: { productVariants: { totalItems: 150, items: variants(101, 50) } } }));
    vi.stubGlobal('fetch', fetch);
    expect(await listCollectionImages(context)).toEqual([collection('1', 150, variants(1, 150)), other]);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[1];
    expect(url).toBe('https://store.test/admin-api');
    expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers } });
    expect(init.signal).toBe(context.signal);
    expect(JSON.parse(init.body)).toEqual({ query: expect.stringContaining('query CollectionVariants('), variables: { id: '1', options: { skip: 100, take: 100 } } });
  });

  it('throws when the variant follow-up is refused', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply({ collections: { totalItems: 1, items: [collection('1', 150, variants(1, 100))] } }))
      .mockResolvedValueOnce({ ok: false, status: 403 });
    vi.stubGlobal('fetch', fetch);
    await expect(listCollectionImages(context)).rejects.toThrow('Vendure API error: 403');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('collection categories', () => {
  it('adds each collection image by id, keeps a collection without one bare, ignores other ids and keeps the order', () => {
    expect(withCollectionImages(derived, [
      { id: '1', name: 'Coffee', isPrivate: false, featuredAsset: { preview: 'https://store.test/assets/coffee__preview.jpg' } },
      { id: '2', name: 'Drinkware', isPrivate: false, featuredAsset: null },
      { id: '9', name: 'Hidden', isPrivate: true, featuredAsset: { preview: 'https://store.test/assets/hidden__preview.jpg' } },
    ])).toEqual([
      { id: '3', name: 'Apparel' },
      { id: '1', name: 'Coffee', imageUrl: 'https://store.test/assets/coffee__preview.jpg' },
      { id: '2', name: 'Drinkware' },
    ]);
  });

  it('gives undefined while the read has not landed or failed, so Catalogue keeps its own tiles', () => {
    expect(withCollectionImages(derived, null)).toBeUndefined();
  });

  it('keeps the connector image where the read has none, and the read image wins where both have one (1.5e)', () => {
    const categories = [
      { id: '1', name: 'Coffee', imageUrl: 'https://store.test/connector/coffee.jpg' },
      { id: '2', name: 'Drinkware', imageUrl: 'https://store.test/connector/drinkware.jpg' },
      { id: '3', name: 'Apparel', imageUrl: 'https://store.test/connector/apparel.jpg' },
    ];
    expect(withCollectionImages(categories, [
      { id: '1', name: 'Coffee', isPrivate: false, featuredAsset: { preview: 'https://store.test/assets/coffee__preview.jpg' } },
      { id: '2', name: 'Drinkware', isPrivate: false, featuredAsset: null },
    ])).toEqual([
      { id: '1', name: 'Coffee', imageUrl: 'https://store.test/assets/coffee__preview.jpg' },
      { id: '2', name: 'Drinkware', imageUrl: 'https://store.test/connector/drinkware.jpg' },
      { id: '3', name: 'Apparel', imageUrl: 'https://store.test/connector/apparel.jpg' },
    ]);
  });

  it('the connector puts each collection image on its category, and the public traits keep it (1.5e)', () => {
    const doc = { collections: [
      { id: '1', name: 'Coffee', featuredAsset: { id: 'a1', preview: 'https://store.test/assets/coffee__preview.jpg' } },
      { id: '9', name: 'Staff picks', featuredAsset: { id: 'a9', preview: 'https://store.test/assets/staff__preview.jpg' } },
    ] };
    const wrapped = withPublicCollections(vendureProductTraits, new Set(['9']));
    expect(listCategories([doc], wrapped)).toEqual([
      { id: '1', name: 'Coffee', imageUrl: 'https://store.test/assets/coffee__preview.jpg' },
    ]);
  });

  it('lists the private collections, and nothing while the read has not landed', () => {
    expect(privateCollectionIds(null)).toBeNull();
    expect(privateCollectionIds([
      { id: '9', name: 'Staff picks', isPrivate: true, featuredAsset: null },
      { id: '1', name: 'Coffee', isPrivate: false, featuredAsset: null },
      { id: '5', name: 'Gifts', isPrivate: true, featuredAsset: null },
    ])).toStrictEqual(new Set(['9', '5']));
  });

  it('leaves private collections out of what the cashier browses, keeping the order and the public ones', () => {
    const categories = [{ id: '9', name: 'Staff picks' }, { id: '1', name: 'Coffee' }, { id: '5', name: 'Gifts' }];
    const products = [{ categories }];
    const traits = { getCategories: doc => doc.categories, getCategoryNames: doc => doc.categories.map(category => category.name) } as ProductTraits<typeof products[number]>;
    const wrapped = withPublicCollections(traits, new Set(['9']));
    expect(wrapped.getCategories!(products[0])).toStrictEqual([{ id: '1', name: 'Coffee' }, { id: '5', name: 'Gifts' }]);
    expect(wrapped.getCategoryNames(products[0])).toStrictEqual(['Coffee', 'Gifts']);
    expect(listCategories(products, wrapped).map(category => category.id)).not.toContain('9');
  });

  it('changes nothing when no collection is private or the read has not landed', () => {
    const withoutCategories = {} as ProductTraits<unknown>;
    const traits = { ...withoutCategories, getCategories: () => derived };
    expect(withPublicCollections(traits, null)).toBe(traits);
    expect(withPublicCollections(traits, new Set())).toBe(traits);
    expect(withPublicCollections(withoutCategories, new Set(['9']))).toBe(withoutCategories);
  });

  it('reads every page of the channel collections through the Admin API, and throws on a refusal', async () => {
    const reply = (items: unknown[]) => ({ ok: true, status: 200, json: async () => ({ data: { collections: { totalItems: 101, items } } }) });
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply(Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), name: `C${i + 1}`, isPrivate: false, featuredAsset: null }))))
      .mockResolvedValueOnce(reply([{ id: '101', name: 'C101', isPrivate: false, featuredAsset: { preview: 'p' } }]))
      .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({}) });
    vi.stubGlobal('fetch', fetch);
    try {
      const context = { baseUrl: 'https://store.test', headers: {} } as SyncContext;
      expect(await listCollectionImages(context)).toHaveLength(101);
      expect(fetch.mock.calls[0][0]).toBe('https://store.test/admin-api');
      expect(JSON.parse(fetch.mock.calls[1][1].body).variables.options).toEqual({ skip: 100, take: 100 });
      await expect(listCollectionImages(context)).rejects.toThrow('403');
    } finally { vi.unstubAllGlobals(); }
  });
});
