import type { SyncContext } from '@tallyui/core';
import { useMemo, useSyncExternalStore } from 'react';
import type { AppT } from './app-strings';
import { isFieldName } from './barcode-field';
import { defaultStore, storeKeyHash, type KeyValueStore, type Session } from './session';

export interface SearchFields { readonly product: readonly string[]; readonly variant: readonly string[] }
export const NO_SEARCH_FIELDS: SearchFields = Object.freeze({ product: Object.freeze([]), variant: Object.freeze([]) });
export const MAX_SEARCH_FIELDS = 10;
type StoreChannel = Pick<Session, 'url' | 'channelToken'>;
const listeners = new Set<() => void>();

export function hasSearchFields(fields: SearchFields | undefined): fields is SearchFields {
  return !!(fields?.product.length || fields?.variant.length);
}
export function searchFieldsKey({ url, channelToken }: StoreChannel): string {
  return `vendurepos.till.searchFields.${storeKeyHash(`${url}\n${channelToken ?? ''}`)}`;
}
export function parseFieldNames(text: string): string[] | null {
  const names = [...new Set(text.split(/[,\s]+/).filter(Boolean))];
  return names.length <= MAX_SEARCH_FIELDS && names.every(isFieldName) ? names : null;
}
export function isValidSearchFields(fields: SearchFields): boolean {
  return [fields.product, fields.variant].every(names => Array.isArray(names) && names.length <= MAX_SEARCH_FIELDS &&
    names.every(name => typeof name === 'string' && isFieldName(name)));
}

function parseStoredFields(raw: string | null): SearchFields {
  if (raw === null) return NO_SEARCH_FIELDS;
  try {
    const fields = JSON.parse(raw);
    return fields && isValidSearchFields(fields) ? fields : NO_SEARCH_FIELDS;
  } catch { return NO_SEARCH_FIELDS; }
}
export function loadSearchFields(session: StoreChannel, store: KeyValueStore = defaultStore()): SearchFields {
  return parseStoredFields(store.getItem(searchFieldsKey(session)));
}
export function saveSearchFields(session: StoreChannel, fields: SearchFields, store: KeyValueStore = defaultStore()): void {
  if (!isValidSearchFields(fields)) throw new Error('Invalid search field names');
  store.setItem(searchFieldsKey(session), JSON.stringify(fields));
  listeners.forEach(listener => listener());
}
export function onSearchFieldsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useSearchFields(session: Session | null): SearchFields {
  const raw = useSyncExternalStore(onSearchFieldsChange, () => session ? defaultStore().getItem(searchFieldsKey(session)) : null);
  return useMemo(() => parseStoredFields(raw), [raw]);
}

export function searchFieldsText(fields: SearchFields): ((product: any) => (string | number | undefined)[]) | undefined {
  if (!hasSearchFields(fields)) return undefined;
  return product => [
    ...fields.product.map(name => product.customFields?.[name]),
    ...(product.variants ?? []).flatMap((variant: any) => fields.variant.map(name => variant.customFields?.[name])),
  ].map(value => typeof value === 'string' || Number.isFinite(value) ? value : undefined);
}

export type SearchFieldsCheck = { ok: true } | { ok: false; error: string };
export async function checkSearchFields(context: SyncContext, fields: SearchFields, t: AppT): Promise<SearchFieldsCheck> {
  try {
    const response = await fetch(`${context.baseUrl}/admin-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
      body: JSON.stringify({ query: '{ globalSettings { serverConfig { entityCustomFields { entityName customFields { ... on CustomField { name type list } } } } } }' }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (body.errors?.length) throw new Error(body.errors[0].message);
    const entities = body.data.globalSettings.serverConfig.entityCustomFields as {
      entityName: string; customFields: { name: string; type: string; list: boolean }[];
    }[];
    for (const [entity, names] of [['Product', fields.product], ['ProductVariant', fields.variant]] as const) {
      const available = entities.find(entry => entry.entityName === entity)?.customFields;
      for (const name of names) {
        const field = available?.find(entry => entry.name === name);
        if (!field) return { ok: false, error: entity === 'Product' ? t('vendurepos.search_fields.no_product_field', { name }) : t('vendurepos.search_fields.no_variant_field', { name }) };
        if (field.list !== false || !['string', 'localeString', 'text', 'localeText', 'int', 'float'].includes(field.type)) {
          return { ok: false, error: t('vendurepos.search_fields.not_searchable', { name }) };
        }
      }
    }
    return { ok: true };
  } catch (error) {
    if (context.signal?.aborted) throw error;
    return { ok: false, error: t('vendurepos.search_fields.check_failed', { reason: error instanceof Error ? error.message : String(error) }) };
  }
}
