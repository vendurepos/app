import { beforeEach, expect, it } from 'vitest';
import { loadCompleteWhenPaid, saveCompleteWhenPaid } from './complete-when-paid-setting';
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

it('is on when nothing is stored', () => {
  expect(loadCompleteWhenPaid(store)).toBe(true);
});

it('is off when the till stored 0', () => {
  store.setItem('vendurepos.till.completeWhenPaid', '0');
  expect(loadCompleteWhenPaid(store)).toBe(false);
});

it('round-trips false then true', () => {
  saveCompleteWhenPaid(false, store);
  expect(loadCompleteWhenPaid(store)).toBe(false);
  saveCompleteWhenPaid(true, store);
  expect(loadCompleteWhenPaid(store)).toBe(true);
});
