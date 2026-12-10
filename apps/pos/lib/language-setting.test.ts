import { beforeEach, expect, it, vi } from 'vitest';
import { LANGUAGE_KEY, LANGUAGES, loadLanguage, saveLanguage, subscribeLanguage } from './language-setting';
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

it("'en' by default", () => {
  expect(loadLanguage(store)).toBe('en');
});

it('saves and loads each language', () => {
  for (const { code } of LANGUAGES) {
    saveLanguage(code, store);
    expect(store.getItem(LANGUAGE_KEY)).toBe(code);
    expect(loadLanguage(store)).toBe(code);
  }
});

it('an unknown stored value reads as English', () => {
  store.setItem(LANGUAGE_KEY, 'xx');
  expect(loadLanguage(store)).toBe('en');
});

it('notifies on save and stops after unsubscribe', () => {
  const listener = vi.fn(() => expect(store.getItem(LANGUAGE_KEY)).toBe('en'));
  const unsubscribe = subscribeLanguage(listener);
  saveLanguage('en', store);
  expect(listener).toHaveBeenCalledTimes(1);
  unsubscribe();
  saveLanguage('en', store);
  expect(listener).toHaveBeenCalledTimes(1);
});
