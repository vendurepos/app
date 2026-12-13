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

/** The device's own locale, as the runtime reports it (e.g. 'en-GB'). */
export function deviceLocale(): string {
  return Intl.DateTimeFormat().resolvedOptions().locale;
}

/**
 * The locale every date in the app is formatted in (desk ruling 2026-12-13, #897): the device's own locale when it
 * speaks the till language, so an en-GB till keeps "14 Dec" and an en-US one "Dec 14"; otherwise the bare till
 * language. One answer per device, so the screen, the slip, the X/Z reports and the closures always agree.
 * Extension subtags (-u-ca-…, -u-nu-…) are dropped, so printed documents keep the Gregorian calendar and Latin digits.
 */
export function dateLocale(language: LanguageCode, device: string = deviceLocale()): string {
  const subtags = device.split('-');
  const end = subtags.findIndex((subtag, index) => index > 0 && subtag.length === 1);
  const base = (end < 0 ? subtags : subtags.slice(0, end)).join('-');
  return subtags[0]?.toLowerCase() === language ? base : language;
}

/** The till's date locale for a component: `dateLocale` of the stored till language on this device. */
export function useDateLocale(): string {
  return dateLocale(useStoredLanguage());
}
