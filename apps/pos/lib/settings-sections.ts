import type { AppStringKey } from './app-strings';

export type SettingsSectionId = 'general' | 'tax' | 'register' | 'printing' | 'customer-display' | 'barcode' | 'card-readers' | 'theme' | 'sync-log';
export interface SettingsSection { id: SettingsSectionId; labelKey: AppStringKey }
/**
 * The Settings sections in v2's order (General, Tax, …, Printing, …, Barcode Scanning), with this till's own Register
 * and Sync log. Printing only where the till prints (the web); Customer display only where the store advertises one;
 * Card readers only where the store lists a card reader method.
 */
export function settingsSections({ printing, customerDisplay, cardReaders }: { printing: boolean; customerDisplay: boolean; cardReaders: boolean }): SettingsSection[] {
  return [
    { id: 'general', labelKey: 'vendurepos.settings_sections.general' },
    { id: 'tax', labelKey: 'vendurepos.settings_sections.tax' },
    { id: 'register', labelKey: 'vendurepos.settings_sections.register' },
    ...(printing ? [{ id: 'printing' as const, labelKey: 'vendurepos.settings_sections.printing' as const }] : []),
    ...(customerDisplay ? [{ id: 'customer-display' as const, labelKey: 'vendurepos.settings_sections.customer_display' as const }] : []),
    { id: 'barcode', labelKey: 'vendurepos.settings_sections.barcode' },
    ...(cardReaders ? [{ id: 'card-readers' as const, labelKey: 'vendurepos.settings_sections.card_readers' as const }] : []),
    { id: 'theme', labelKey: 'vendurepos.settings_sections.theme' },
    { id: 'sync-log', labelKey: 'vendurepos.settings_sections.sync_log' },
  ];
}
