// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProductTraits } from '@tallyui/core';
import { loadStoredPrivateCollectionIds, storedPrivateCollectionsKey, useCollections, usePublicCollectionTraits, type CollectionImage } from './collection-categories';
import { defaultStore, type Session } from './session';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = { url: 'https://store.test', email: 'till@example.test', token: 't', settings: {}, stock: { trackInventory: true, outOfStockThreshold: 0 } } as Session;
const key = storedPrivateCollectionsKey(session);
const otherKey = storedPrivateCollectionsKey({ url: 'https://other.test' });
const categories = [{ id: '1', name: 'Coffee' }, { id: '5', name: 'Gifts' }];
const traits = { ...({} as ProductTraits<unknown>), getCategories: () => categories };
const items = categories.map(category => ({ ...category, isPrivate: category.id === '5', featuredAsset: null, productVariants: { totalItems: 0, items: [] } }));
let root: { render(node: unknown): void; unmount(): void };
let result: ProductTraits<unknown>;
let collectionsRead: CollectionImage[] | null;

function TraitsProbe({ collections }: { collections: CollectionImage[] | null }) {
  result = usePublicCollectionTraits(session, traits, collections);
  return null;
}
function ReadProbe() {
  collectionsRead = useCollections(session);
  return null;
}
beforeEach(() => {
  defaultStore().removeItem(key);
  defaultStore().removeItem(otherKey);
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('filters the first render using the stored private ids', async () => {
  defaultStore().setItem(key, '["5"]');
  await act(async () => root.render(createElement(TraitsProbe, { collections: null })));
  expect(result.getCategories!(null)).toEqual([categories[0]]);
});

it('leaves the traits alone when only another store has private ids', async () => {
  defaultStore().setItem(otherKey, '["5"]');
  await act(async () => root.render(createElement(TraitsProbe, { collections: null })));
  expect(result).toBe(traits);
});

it('shows a collection the live read says is public despite the stored private id', async () => {
  defaultStore().setItem(key, '["5"]');
  const collections = items.map(item => ({ ...item, isPrivate: false }));
  await act(async () => root.render(createElement(TraitsProbe, { collections })));
  expect(result.getCategories!(null)).toEqual(categories);
});

it('stores only the private ids after a successful collections read', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { collections: { totalItems: 2, items } } }) }));
  await act(async () => root.render(createElement(ReadProbe)));
  expect(collectionsRead).toEqual(items);
  expect(loadStoredPrivateCollectionIds(key)).toEqual(new Set(['5']));
});

it('stores nothing after a refused read', async () => {
  const refused = vi.fn().mockResolvedValue({ ok: false, status: 403 });
  vi.stubGlobal('fetch', refused);
  await act(async () => root.render(createElement(ReadProbe)));
  expect(refused).toHaveBeenCalledOnce();
  expect(collectionsRead).toBeNull();
  expect(defaultStore().getItem(key)).toBeNull();
});
