import { useEffect, useMemo, useState } from 'react';
import type { ProductCategory, ProductTraits, SyncContext } from '@tallyui/core';
import { listCategories } from '@tallyui/pos';
import { onCatalogueRefresh } from './catalogue';
import { defaultStore, sessionContext, type KeyValueStore, type Session } from './session';

// One page of the channel's collections; a store with more is read page by page, well under Vendure's list limit.
const COLLECTIONS_PAGE = 100;
// One page of a collection's variants, well under Vendure's list limit.
const VARIANTS_PAGE = 100;

/** A Vendure collection's featured image (CHECKLIST 1.5b): its preview URL, the same form the product images use. */
export interface CollectionImage { id: string; name: string; isPrivate: boolean; featuredAsset: { preview: string } | null; productVariants?: { totalItems: number; items: { id: string }[] } }

/** The channel's collections with their featured asset. Any failure (offline, a refusal, a store error) throws. */
export async function listCollectionImages(context: SyncContext): Promise<CollectionImage[]> {
  const query = `query CollectionImages($options: CollectionListOptions) {
    collections(options: $options) { totalItems items { id name isPrivate featuredAsset { preview } productVariants(options: { take: ${VARIANTS_PAGE} }) { totalItems items { id } } } }
  }`;
  const items: CollectionImage[] = [];
  for (;;) {
    const response = await fetch(`${context.baseUrl}/admin-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
      body: JSON.stringify({ query, variables: { options: { skip: items.length, take: COLLECTIONS_PAGE } } }),
    });
    if (!response.ok) throw new Error(`Vendure API error: ${response.status}`);
    const body = await response.json();
    if (body.errors?.length) throw new Error(body.errors[0].message);
    const page: { totalItems: number; items: CollectionImage[] } = body.data.collections;
    for (const { id, productVariants } of page.items) while (productVariants && productVariants.items.length < productVariants.totalItems) {
      const query = `query CollectionVariants($id: ID!, $options: ProductVariantListOptions) { collection(id: $id) { productVariants(options: $options) { totalItems items { id } } } }`;
      const variables = { id, options: { skip: productVariants.items.length, take: VARIANTS_PAGE } };
      const response = await fetch(`${context.baseUrl}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
        signal: context.signal, body: JSON.stringify({ query, variables }) });
      if (!response.ok) throw new Error(`Vendure API error: ${response.status}`);
      const body = await response.json();
      if (body.errors?.length) throw new Error(body.errors[0].message);
      const next = body.data.collection.productVariants;
      productVariants.totalItems = next.totalItems;
      if (!next.items.length) break;
      productVariants.items.push(...next.items);
    }
    items.push(...page.items);
    if (!page.items.length || items.length >= page.totalItems) return items;
  }
}

/**
 * For each category the read names, its preview wins, and no preview clears the connector's image (1.5e, #757).
 * Categories the read does not name keep their connector images. A failed or pending read gives undefined,
 * so Catalogue keeps its own list and images.
 */
export function withCollectionImages(categories: readonly ProductCategory[], collections: readonly CollectionImage[] | null): ProductCategory[] | undefined {
  if (!collections) return undefined;
  const images = new Map(collections.map(collection => [String(collection.id), collection.featuredAsset?.preview] as const));
  return categories.map(category => {
    if (!images.has(category.id)) return category;
    const imageUrl = images.get(category.id);
    if (imageUrl) return { ...category, imageUrl };
    const { imageUrl: _imageUrl, ...withoutImage } = category;
    return withoutImage;
  });
}

/** The ids of the private collections, or null while the read has not landed. */
export function privateCollectionIds(collections: readonly CollectionImage[] | null): ReadonlySet<string> | null {
  return collections && new Set(collections.filter(collection => collection.isPrivate === true).map(collection => String(collection.id)));
}

/** Device-store key prefix for the last good private-collection ids (#668): ids only. */
export const STORED_PRIVATE_COLLECTIONS_PREFIX = 'vendurepos.collections.private:';
export function storedPrivateCollectionsKey(session: Pick<Session, 'url' | 'channelToken'>): string {
  return STORED_PRIVATE_COLLECTIONS_PREFIX + JSON.stringify([session.url, session.channelToken ?? '']);
}
export function loadStoredPrivateCollectionIds(key: string, store: KeyValueStore = defaultStore()): ReadonlySet<string> | null {
  try {
    const ids: unknown = JSON.parse(store.getItem(key) ?? 'null');
    return Array.isArray(ids) && ids.every(id => typeof id === 'string') ? new Set(ids) : null;
  } catch { return null; }
}
export function saveStoredPrivateCollectionIds(key: string, ids: ReadonlySet<string>, store: KeyValueStore = defaultStore()): void {
  try { store.setItem(key, JSON.stringify([...ids])); }
  catch { return; }
}

/** What the cashier browses shows public collections only (desk 2026-12-03, as for facets on 2026-11-21); the report keeps private ones (app#665). */
export function withPublicCollections<Doc>(traits: ProductTraits<Doc>, privateIds: ReadonlySet<string> | null): ProductTraits<Doc> {
  const categories = traits.getCategories;
  if (!privateIds?.size || !categories) return traits;
  const getCategories = (doc: Doc) => categories(doc).filter(category => !privateIds.has(category.id));
  return { ...traits, getCategories, getCategoryNames: doc => getCategories(doc).map(category => category.name) };
}

/**
 * Read the channel's collections once per session and again on Sync now, keeping them in memory only.
 * A 401 or 403 is a failure here, as for the till's other side reads: the catalogue's own sync signs the till out.
 */
export function useCollections(session: Session): CollectionImage[] | null {
  const [collections, setCollections] = useState<CollectionImage[] | null>(null);
  const [generation, setGeneration] = useState(0);
  useEffect(() => onCatalogueRefresh(() => setGeneration(current => current + 1)), []);
  useEffect(() => { setCollections(null); }, [session]);
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    listCollectionImages({ ...sessionContext(session), signal: controller.signal }).then(
      items => {
        if (!cancelled) {
          saveStoredPrivateCollectionIds(storedPrivateCollectionsKey(session), privateCollectionIds(items)!);
          setCollections(items);
        }
      },
      // A failed re-read keeps the last collections; only a session change (above) clears them.
      () => {});
    return () => { cancelled = true; controller.abort(); };
  }, [session, generation]);
  return collections;
}

/** Catalogue and Products use the store and channel's last good private ids until the live collections read takes precedence. */
export function usePublicCollectionTraits<Doc>(session: Session, traits: ProductTraits<Doc>, collections: readonly CollectionImage[] | null): ProductTraits<Doc> {
  const stored = useMemo(() => loadStoredPrivateCollectionIds(storedPrivateCollectionsKey(session)), [session]);
  return useMemo(() => withPublicCollections(traits, privateCollectionIds(collections) ?? stored), [traits, collections, stored]);
}

/** Catalogue's `categories` with each collection's featured image (1.5b); the caller passes the public traits (1.5c), and undefined keeps Catalogue's own list. */
export function useCollectionCategories<Doc>(products: readonly Doc[], traits: ProductTraits<Doc>, collections: readonly CollectionImage[] | null): ProductCategory[] | undefined {
  return useMemo(() => withCollectionImages(listCategories(products, traits), collections), [products, traits, collections]);
}
