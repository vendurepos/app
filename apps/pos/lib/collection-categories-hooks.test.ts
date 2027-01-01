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

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void> };
let calls: Call[];
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const leave = () => step(() => root.unmount());
/** The requests to that store that are neither answered nor ended. */
const stillOpen = (store: { url: string }) => calls.filter(call => call.url.startsWith(store.url) && !call.answered && !call.signal?.aborted);
/** `deaf`: requests ignore their signal, so an answer can still arrive after the abort. */
function startSilentStore(deaf = false) {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', (url: string, { signal }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (!deaf && signal?.aborted) stop();
    else if (!deaf) signal?.addEventListener('abort', stop);
    const call: Call = { url, signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }) };
    calls.push(call);
  }));
}
afterEach(() => { vi.useRealTimers(); });
const other = { ...session, url: 'https://other.test' };
function SessionProbe({ session }: { session: Session }) { collectionsRead = useCollections(session); return null; }
const show = (session: Session) => step(() => root.render(createElement(SessionProbe, { session })));

it('every collections page read ends with its session and on unmount', async () => {
  startSilentStore();
  await show(session);
  expect(stillOpen(session)).toHaveLength(1);
  // One of two collections answers, so the next page is asked for.
  await calls[0].answer({ data: { collections: { totalItems: 2, items: items.slice(0, 1) } } });
  expect(stillOpen(session)).toHaveLength(1);
  await show(other);
  expect(stillOpen(session)).toHaveLength(0);
  expect(stillOpen(other)).toHaveLength(1);
  await leave();
  expect(stillOpen(other)).toHaveLength(0);
});

it('an ended collections read that still answers saves and shows nothing', async () => {
  startSilentStore(true);
  await show(session);
  await show(other);
  await calls[0].answer({ data: { collections: { totalItems: 2, items } } });
  expect(collectionsRead).toBeNull();
  expect(defaultStore().getItem(key)).toBeNull();
});
