import { beforeEach, expect, it, vi } from 'vitest';
import { ICON_SETTINGS } from '@tallyui/components';
import { englishT } from './__fixtures__/app-t-en';
import { ICONS_KEY, iconLabel, loadIcons, saveIcons, subscribeIcons } from './icon-setting';
import type { KeyValueStore } from './session';

vi.mock('@tallyui/components', () => ({ ICON_SETTINGS: ['auto', 'tabler', 'hugeicons', 'phosphor'] }));

let store: KeyValueStore;
beforeEach(() => {
  const data = new Map<string, string>();
  store = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
});

it('auto by default', () => {
  expect(loadIcons(store)).toBe('auto');
});

it('saves and loads each icon setting', () => {
  for (const id of ICON_SETTINGS) {
    saveIcons(id, store);
    expect(store.getItem(ICONS_KEY)).toBe(id);
    expect(loadIcons(store)).toBe(id);
  }
});

it('an unknown stored value reads as auto', () => {
  store.setItem(ICONS_KEY, 'unknown');
  expect(loadIcons(store)).toBe('auto');
});

it('notifies on save and stops after unsubscribe', () => {
  const listener = vi.fn(() => expect(loadIcons(store)).toBe('phosphor'));
  const unsubscribe = subscribeIcons(listener);
  saveIcons('phosphor', store);
  expect(listener).toHaveBeenCalledTimes(1);
  unsubscribe();
  saveIcons('auto', store);
  expect(listener).toHaveBeenCalledTimes(1);
});

it('names each icon family as before', () => {
  expect(Object.fromEntries(ICON_SETTINGS.map((icons) => [icons, iconLabel(icons, englishT)]))).toEqual({
    auto: 'Match theme', tabler: 'Tabler', hugeicons: 'Hugeicons', phosphor: 'Phosphor',
  });
});
