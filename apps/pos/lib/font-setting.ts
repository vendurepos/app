import { useSyncExternalStore } from 'react';
import { FONT_SETTINGS } from '@tallyui/theme';
import { defaultStore, type KeyValueStore } from './session';
import type { AppT } from './app-strings';

export const FONT_KEY = 'vendurepos.ui.font';
export type FontSetting = (typeof FONT_SETTINGS)[number];
/** Typeface names are proper nouns: they stay as written in every language. */
const FONT_NAMES: Record<Exclude<FontSetting, 'auto' | 'system'>, string> = {
  instrument: 'DM Sans · Instrument Serif', grotesk: 'Space Grotesk',
  fraunces: 'DM Sans · Fraunces', manrope: 'Manrope',
};
export function fontLabel(font: FontSetting, t: AppT): string {
  if (font === 'auto') return t('vendurepos.font_setting.match_theme');
  if (font === 'system') return t('vendurepos.font_setting.system');
  return FONT_NAMES[font];
}
const listeners = new Set<() => void>();

export function loadFont(store: KeyValueStore = defaultStore()): FontSetting {
  const value = store.getItem(FONT_KEY);
  return FONT_SETTINGS.find((font) => font === value) ?? 'auto';
}
export function saveFont(font: FontSetting, store: KeyValueStore = defaultStore()): void {
  store.setItem(FONT_KEY, font);
  for (const listener of listeners) listener();
}
export function subscribeFont(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useStoredFont(): FontSetting {
  return useSyncExternalStore(subscribeFont, () => loadFont(), () => 'auto');
}
