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
 * When the till language with the device's region has no CLDR data, Intl drops the region (en-VN → en). Bare `en`
 * is US month-first order, which reads as the wrong day almost everywhere else, so English falls back to en-150
 * (day-first, 24-hour). A language not listed falls back to its bare code. Desk ruling 2026-12-13, #897.
 */
const REGION_FALLBACK: Partial<Record<string, string>> = { en: 'en-150' };

/**
 * Use the device base when its language matches, otherwise the till language with the device script and region.
 * Without a region use the bare till language; if Intl cannot keep the region, use the language's fallback.
 * Extension subtags (-u-ca-…, -u-nu-…) are dropped, so printed documents keep the Gregorian calendar and Latin digits.
 */
export function dateLocale(language: LanguageCode, device: string = deviceLocale()): string {
  const subtags = device.split('-');
  const end = subtags.findIndex((subtag, index) => index > 0 && subtag.length === 1);
  const base = end < 0 ? subtags : subtags.slice(0, end);
  const details = base.slice(1);
  const regionPattern = /^([A-Za-z]{2}|\d{3})$/;
  const region = details.find(subtag => regionPattern.test(subtag));
  if (!region) return language;
  const script = details.find(subtag => /^[A-Za-z]{4}$/.test(subtag));
  const candidate = base[0]?.toLowerCase() === language.toLowerCase() ? base.join('-') : [language, script, region].filter(Boolean).join('-');
  const fallback = REGION_FALLBACK[language] ?? language;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat(candidate).resolvedOptions().locale;
  } catch {
    return fallback;
  }
  const kept = resolved.split('-').slice(1).find(subtag => regionPattern.test(subtag));
  return kept?.toLowerCase() === region.toLowerCase() ? candidate : fallback;
}

/** The till's date locale for a component: `dateLocale` of the stored till language on this device. */
export function useDateLocale(): string {
  return dateLocale(useStoredLanguage());
}
