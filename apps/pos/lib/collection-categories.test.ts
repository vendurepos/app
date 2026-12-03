import { describe, expect, it, vi } from 'vitest';
import type { ProductTraits, SyncContext } from '@tallyui/core';
import { listCategories } from '@tallyui/pos';
import { listCollectionImages, privateCollectionIds, withCollectionImages, withPublicCollections } from './collection-categories';

const derived = [{ id: '3', name: 'Apparel' }, { id: '1', name: 'Coffee' }, { id: '2', name: 'Drinkware' }];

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
