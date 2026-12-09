import { DEFAULT_CATALOGUE_TABLE_COLUMNS, normalizeCatalogueTableColumns, type CatalogueTableColumns } from '@tallyui/pos';
import { defaultStore, type KeyValueStore } from './session';

export const TABLE_COLUMNS_KEY = 'vendurepos.till.tableColumns';

/** The stored table columns for this till (TallyUI's normalizeCatalogueTableColumns), or v2's DEFAULT_CATALOGUE_TABLE_COLUMNS when none, unreadable or not an object. */
export function loadTableColumns(store: KeyValueStore = defaultStore()): CatalogueTableColumns {
  const raw = store.getItem(TABLE_COLUMNS_KEY);
  if (raw === null) return DEFAULT_CATALOGUE_TABLE_COLUMNS;
  try {
    return normalizeCatalogueTableColumns(JSON.parse(raw)) ?? DEFAULT_CATALOGUE_TABLE_COLUMNS;
  } catch {
    return DEFAULT_CATALOGUE_TABLE_COLUMNS;
  }
}

export function saveTableColumns(columns: CatalogueTableColumns, store: KeyValueStore = defaultStore()): void {
  store.setItem(TABLE_COLUMNS_KEY, JSON.stringify(columns));
}
