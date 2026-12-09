import { beforeEach, expect, it } from 'vitest';
import { DEFAULT_CATALOGUE_TABLE_COLUMNS } from '@tallyui/pos';
import { loadTableColumns, saveTableColumns, TABLE_COLUMNS_KEY } from './table-columns-setting';
import type { KeyValueStore } from './session';

let store: KeyValueStore;
beforeEach(() => {
  const data = new Map<string, string>();
  store = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
});

it("v2's default table columns when nothing is stored", () => {
  expect(loadTableColumns(store)).toEqual(DEFAULT_CATALOGUE_TABLE_COLUMNS);
});

it('saves and loads the table columns under TABLE_COLUMNS_KEY', () => {
  const columns = {
    show: { ...DEFAULT_CATALOGUE_TABLE_COLUMNS.show, sku: true, stock: true },
    underName: { ...DEFAULT_CATALOGUE_TABLE_COLUMNS.underName, categories: false, barcode: true },
  };
  saveTableColumns(columns, store);
  expect(store.getItem(TABLE_COLUMNS_KEY)).toBe(JSON.stringify(columns));
  expect(loadTableColumns(store)).toEqual(columns);
});

it('a stored value that is not JSON or not an object reads as the default columns', () => {
  for (const value of ['not json', '[]', 'null']) {
    store.setItem(TABLE_COLUMNS_KEY, value);
    expect(loadTableColumns(store)).toEqual(DEFAULT_CATALOGUE_TABLE_COLUMNS);
  }
});

it('a stored object keeps its known switches over the default and drops unknown keys', () => {
  store.setItem(TABLE_COLUMNS_KEY, '{"show":{"sku":true,"bogus":true},"underName":{"stock":false}}');
  const columns = loadTableColumns(store);
  expect(columns).toEqual({
    show: { ...DEFAULT_CATALOGUE_TABLE_COLUMNS.show, sku: true },
    underName: { ...DEFAULT_CATALOGUE_TABLE_COLUMNS.underName, stock: false },
  });
  expect(columns.show).not.toHaveProperty('bogus');
});

it('a value stored before TallyUI 6.20.0 loads with the Categories column off', () => {
  store.setItem(TABLE_COLUMNS_KEY, '{"show":{"sku":true},"underName":{}}');
  const columns = loadTableColumns(store);
  expect(columns.show.category).toBe(false);
  expect(columns.show.sku).toBe(true);
});
