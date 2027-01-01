import { useEffect, useMemo, useState } from 'react';
import type { ProductTraits, SyncContext } from '@tallyui/core';
import { defaultStore, sessionContext, type KeyValueStore, type Session } from './session';

// The collection-mirroring facet: Vendure's CSV import (and the dev store) put each product's collection in a `category`
// facet; the Category pill already lists collections, so a second pill would repeat it (Front desk ruling, 2026-11-21).
export const HIDDEN_FACET_CODES = ['category'];
// Vendure has no brand field, so a store labels brands with a facet of this code (parity 8.1b).
export const BRAND_FACET_CODE = 'brand';
// Only public facets are read (Vendure isPrivate; Front desk ruling, 2026-11-21). 100 is far above any till's facet count.
export const PUBLIC_FACET_OPTIONS = { take: 100, filter: { isPrivate: { eq: false } } };

/** One product facet with the values the listed products carry, each sorted by name (a facet pill and its picker). */
export interface ProductFacet { id: string; name: string; values: { id: string; name: string }[] }
type FacetValueDoc = { id: string; name: string; facet: { id: string; name: string } };

/** The store's public facets (id and code), as the till's role may read them. */
export async function listPublicFacets(context: SyncContext): Promise<{ id: string; code: string }[]> {
  const query = `query PublicFacets($options: FacetListOptions) { facets(options: $options) { items { id code } } }`;
  const response = await fetch(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query, variables: { options: PUBLIC_FACET_OPTIONS } }),
  });
  if (response.status === 401 || response.status === 403) throw new Error(`Vendure API error: ${response.status}`);
  if (!response.ok) throw new Error(`Vendure API error: ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) throw new Error(body.errors[0].message);
  return body.data.facets.items;
}

// Only a successful answer goes in, so a facet the store has not said is public never counts (app#646 review, S1).
// Memory uses the device store's key (store and channel), so it is never older than the stored list (#664).
const publicFacetCache = new Map<string, { id: string; code: string }[]>();

/** Device-store key prefix for the last good public-facet list (8.1p): ids and codes only. */
export const STORED_FACETS_PREFIX = 'vendurepos.facets.public:';
/** The device-store key for a store and channel. */
export function storedFacetsKey(session: Pick<Session, 'url' | 'channelToken'>): string {
  return STORED_FACETS_PREFIX + JSON.stringify([session.url, session.channelToken ?? '']);
}
/** The stored list, or null when there is none or it is not an array of { id: string; code: string }. */
export function loadStoredFacets(key: string, store: KeyValueStore = defaultStore()): { id: string; code: string }[] | null {
  try {
    const items: unknown = JSON.parse(store.getItem(key) ?? 'null');
    return Array.isArray(items) && items.every(item => item && typeof item.id === 'string' && typeof item.code === 'string') ? items : null;
  } catch { return null; }
}
/** Stores only id and code of each item, as JSON. A throwing setItem is swallowed. */
export function saveStoredFacets(key: string, items: readonly { id: string; code: string }[], store: KeyValueStore = defaultStore()): void {
  try { store.setItem(key, JSON.stringify(items.map(({ id, code }) => ({ id, code })))); }
  catch { return; }
}

/** The last good public-facet list in memory for this store and channel. */
export function cachedPublicFacets(key: string): { id: string; code: string }[] | null {
  return publicFacetCache.get(key) ?? null;
}

/**
 * Reads the public facets through `read` (default listPublicFacets) and caches a success under `key`.
 * On failure it uses memory first, then the saved list when supplied, and otherwise rethrows.
 */
export async function readPublicFacets(key: string, context: SyncContext, read = listPublicFacets,
  stored?: { key: string; store?: KeyValueStore }): Promise<{ id: string; code: string }[]> {
  try {
    const items = await read(context);
    // A cancelled read keeps nothing: a newer one may have answered already.
    if (context.signal?.aborted) throw new Error('Cancelled');
    publicFacetCache.set(key, items);
    if (stored) saveStoredFacets(stored.key, items, stored.store);
    return items;
  } catch (error) {
    if (context.signal?.aborted) throw error;
    const cached = cachedPublicFacets(key);
    if (cached) return cached;
    const saved = stored && loadStoredFacets(stored.key, stored.store);
    if (saved) { publicFacetCache.set(key, saved); return saved; }
    throw error;
  }
}

/** The session's cached public facets mapped through `map`; null with no session or nothing cached. */
function cachedFacetIds(session: Session | null, map: (items: { id: string; code: string }[]) => ReadonlySet<string>): ReadonlySet<string> | null {
  const items = session && cachedPublicFacets(storedFacetsKey(session)); return items ? map(items) : null;
}

/** The facet ids that get a pill: the public ones, less the hidden codes. */
export function shownFacetIds(items: { id: string; code: string }[]): ReadonlySet<string> {
  return new Set(items.filter(item => !HIDDEN_FACET_CODES.includes(item.code)).map(item => item.id));
}

export function brandFacetIds(items: { id: string; code: string }[]): ReadonlySet<string> {
  return new Set(items.filter(item => item.code === BRAND_FACET_CODE).map(item => item.id));
}

/** The product's values in the shown facets; none while `shown` is null. */
function shownFacetValues(product: unknown, shown: ReadonlySet<string> | null): FacetValueDoc[] {
  if (!shown) return [];
  return ((product as { facetValues?: FacetValueDoc[] }).facetValues ?? []).filter(value => shown.has(value.facet.id));
}

export function withBrands<Doc>(traits: ProductTraits<Doc>, brandIds: ReadonlySet<string> | null): ProductTraits<Doc> {
  return { ...traits, getBrands: doc => shownFacetValues(doc, brandIds).filter(value => value.name).map(({ id, name }) => ({ id, name })) };
}

/** The traits with `getTerms`: the product's shown facet values, each in its facet (the sell screen's pills, 1.6c). */
export function withFacetTerms<Doc>(traits: ProductTraits<Doc>, shown: ReadonlySet<string> | null): ProductTraits<Doc> {
  return { ...traits, getTerms: doc => shownFacetValues(doc, shown)
    .map(value => ({ group: value.facet.id, groupName: value.facet.name, id: value.id, name: value.name })) };
}

/**
 * The shown facets of the listed products, each once, sorted by name. Null (privacy not known yet, or the read failed)
 * shows none, so a private facet never shows.
 */
export function productFacets(products: readonly unknown[], shown: ReadonlySet<string> | null): ProductFacet[] {
  const facets = new Map<string, ProductFacet>();
  for (const product of products) {
    for (const value of shownFacetValues(product, shown)) {
      const facet = facets.get(value.facet.id) ?? { id: value.facet.id, name: value.facet.name, values: [] };
      if (!facet.values.some(v => v.id === value.id)) facet.values.push({ id: value.id, name: value.name });
      facets.set(facet.id, facet);
    }
  }
  return [...facets.values()].sort((a, b) => a.name.localeCompare(b.name))
    .map(facet => ({ ...facet, values: [...facet.values].sort((a, b) => a.name.localeCompare(b.name)) }));
}

/** `shownFacetIds` for the signed-in session: the last good list at once, then the store's; null until one succeeds. */
export function usePublicFacetIds(session: Session): ReadonlySet<string> | null {
  const [ids, setIds] = useState(() => cachedFacetIds(session, shownFacetIds));
  useEffect(() => {
    setIds(cachedFacetIds(session, shownFacetIds));
    let cancelled = false;
    const controller = new AbortController();
    readPublicFacets(storedFacetsKey(session), { ...sessionContext(session), signal: controller.signal }, undefined, { key: storedFacetsKey(session) })
      .then(items => { if (!cancelled) setIds(shownFacetIds(items)); }, () => {});
    return () => { cancelled = true; controller.abort(); };
  }, [session]);
  return ids;
}

/** `brandFacetIds` for the signed-in session, kept like usePublicFacetIds; null with no session or until a read succeeds. */
export function useBrandFacetIds(session: Session | null): ReadonlySet<string> | null {
  const [ids, setIds] = useState(() => cachedFacetIds(session, brandFacetIds));
  useEffect(() => {
    setIds(cachedFacetIds(session, brandFacetIds));
    if (!session) return;
    let cancelled = false;
    const controller = new AbortController();
    readPublicFacets(storedFacetsKey(session), { ...sessionContext(session), signal: controller.signal }, undefined, { key: storedFacetsKey(session) })
      .then(items => { if (!cancelled) setIds(brandFacetIds(items)); }, () => {});
    return () => { cancelled = true; controller.abort(); };
  }, [session]);
  return session ? ids : null;
}

/**
 * The Catalogue's facet pills (1.6c): its traits with `getTerms`, and one pill per shown facet the products carry, in
 * the Products panel's order. The picks stay in the Catalogue, which never persists them (10.2i: session only).
 */
export function useFacetTermPills<Doc>(session: Session, traits: ProductTraits<Doc>, products: readonly Doc[]): { traits: ProductTraits<Doc>; termPills: string[] } {
  const shown = usePublicFacetIds(session);
  const wrapped = useMemo(() => withFacetTerms(traits, shown), [traits, shown]);
  const termPills = useMemo(() => productFacets(products, shown).map(facet => facet.id), [products, shown]);
  return { traits: wrapped, termPills };
}
