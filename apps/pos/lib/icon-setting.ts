import { useSyncExternalStore } from 'react';
import { ICON_SETTINGS } from '@tallyui/components';
import { defaultStore, type KeyValueStore } from './session';

export const ICONS_KEY = 'vendurepos.ui.icons';
export type IconSetting = (typeof ICON_SETTINGS)[number];
export const ICON_LABELS: Record<IconSetting, string> = {
  auto: 'Match theme', tabler: 'Tabler', hugeicons: 'Hugeicons', phosphor: 'Phosphor',
};
const listeners = new Set<() => void>();

export function loadIcons(store: KeyValueStore = defaultStore()): IconSetting {
  const value = store.getItem(ICONS_KEY);
  return ICON_SETTINGS.find((id) => id === value) ?? 'auto';
}
export function saveIcons(value: IconSetting, store: KeyValueStore = defaultStore()): void {
  store.setItem(ICONS_KEY, value);
  for (const listener of listeners) listener();
}
export function subscribeIcons(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useStoredIcons(): IconSetting {
  return useSyncExternalStore(subscribeIcons, () => loadIcons(), () => 'auto');
}
