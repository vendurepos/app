import { useSyncExternalStore } from 'react';
import { defaultStore, type KeyValueStore } from './session';

export const LANGUAGE_KEY = 'vendurepos.ui.language';
/** The app's languages; TallyUI 6.14.0's I18nProvider bundles English only (CHECKLIST 9.3). */
export const LANGUAGES = [{ code: 'en', label: 'English' }] as const;
export type LanguageCode = (typeof LANGUAGES)[number]['code'];
const listeners = new Set<() => void>();

export function loadLanguage(store: KeyValueStore = defaultStore()): LanguageCode {
  const value = store.getItem(LANGUAGE_KEY);
  return LANGUAGES.find(({ code }) => code === value)?.code ?? 'en';
}
export function saveLanguage(code: LanguageCode, store: KeyValueStore = defaultStore()): void {
  store.setItem(LANGUAGE_KEY, code);
  for (const listener of listeners) listener();
}
export function subscribeLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useStoredLanguage(): LanguageCode {
  return useSyncExternalStore(subscribeLanguage, () => loadLanguage(), () => 'en');
}
