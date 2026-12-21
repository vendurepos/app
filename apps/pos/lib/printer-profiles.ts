import { ESCPOS_CODE_PAGES, PAPER_COLUMNS, type EscPosCodePageName, type PrinterProfile, type ReceiptPaper } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { isBluetoothAddress } from './bluetooth-printer';
import { defaultStore, type KeyValueStore } from './session';
import { isUsbAddress } from './usb-printer';

export const PRINTER_PROFILES_KEY = 'vendurepos.printer.profiles';
export type SavedPrinterConnection = 'network' | 'bluetooth' | 'usb';
export const PRINTER_CONNECTIONS: ReadonlyArray<{ value: SavedPrinterConnection }> = [
  { value: 'network' },
  { value: 'bluetooth' },
  { value: 'usb' },
];
export type SavedPrinterVendor = NonNullable<PrinterProfile['vendor']>;
// A printer's make; PrinterProfile reads a missing vendor as `generic`.
export const PRINTER_VENDORS: readonly { value: SavedPrinterVendor }[] = [
  { value: 'epson' },
  { value: 'star' },
  { value: 'generic' },
];
/** The receipt languages a printer can be set to, by code page, in the order shown. */
export const PRINTER_CODE_PAGES: readonly { value: EscPosCodePageName }[] = [
  { value: 'cp437' },
  { value: 'cp858' },
  { value: 'cp866' },
  { value: 'cp737' },
];

/** A connection's name as the cashier reads it. */
export function connectionLabel(connection: SavedPrinterConnection, t: AppT): string {
  if (connection === 'bluetooth') return t('vendurepos.printer_profiles.bluetooth');
  return connection === 'usb' ? t('vendurepos.printer_profiles.usb') : t('vendurepos.printer_profiles.network');
}

/** A printer's make as the cashier reads it; `generic` reads as Other. */
export function vendorLabel(vendor: SavedPrinterVendor, t: AppT): string {
  if (vendor === 'epson') return t('vendurepos.printer_profiles.epson');
  return vendor === 'star' ? t('vendurepos.printer_profiles.star') : t('vendurepos.printer_profiles.other');
}

/** A code page's name as the cashier reads it. */
export function codePageLabel(codePage: EscPosCodePageName, t: AppT): string {
  if (codePage === 'cp437') return t('vendurepos.printer_profiles.english');
  if (codePage === 'cp858') return t('vendurepos.printer_profiles.western_european');
  return codePage === 'cp866' ? t('vendurepos.printer_profiles.cyrillic') : t('vendurepos.printer_profiles.greek');
}

/** The printer's code page; cp437, which the print path uses too, when none or an unknown one is stored. */
export function printerCodePage(profile: PrinterProfile): EscPosCodePageName {
  const name = profile.codePage;
  return name !== undefined && Object.hasOwn(ESCPOS_CODE_PAGES, name) ? name as EscPosCodePageName : 'cp437';
}

/** The commands the printer takes: the profile's own, else Star Line for a Star printer (as v2) and ESC/POS for the rest. */
export function printerLanguage(profile: PrinterProfile): NonNullable<PrinterProfile['language']> {
  return profile.language ?? (profile.vendor === 'star' ? 'star-line' : 'esc-pos');
}

export const DEFAULT_PRINTER_PORT = 9100; // v2's default raw-print port, as PrinterProfile's doc says.

// An unknown vendor is dropped, not the printer: the rest of the profile still holds.
function withKnownVendor(profile: PrinterProfile): PrinterProfile {
  if (profile.vendor === undefined || PRINTER_VENDORS.some(({ value }) => value === profile.vendor)) return profile;
  const kept = { ...profile };
  delete kept.vendor;
  return kept;
}

export function loadPrinterProfiles(store: KeyValueStore = defaultStore()): PrinterProfile[] {
  try {
    const saved: unknown = JSON.parse(store.getItem(PRINTER_PROFILES_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((profile): profile is PrinterProfile =>
      profile !== null && typeof profile === 'object' && typeof profile.id === 'string' &&
      typeof profile.name === 'string' && profile.name.length > 0 &&
      PRINTER_CONNECTIONS.some(({ value }) => value === profile.connectionType) &&
      (profile.columns === undefined || typeof profile.columns === 'number')).map(withKnownVendor) : [];
  } catch {
    return [];
  }
}

export function savePrinterProfile(profile: PrinterProfile, store: KeyValueStore = defaultStore()): void {
  const profiles = loadPrinterProfiles(store);
  const index = profiles.findIndex((saved) => saved.id === profile.id);
  if (index < 0) profiles.push(profile); else profiles[index] = profile;
  store.setItem(PRINTER_PROFILES_KEY, JSON.stringify(profiles));
}

export function removePrinterProfile(id: string, store: KeyValueStore = defaultStore()): void {
  store.setItem(PRINTER_PROFILES_KEY, JSON.stringify(loadPrinterProfiles(store).filter((profile) => profile.id !== id)));
}

export function printerPaper(profile: PrinterProfile): ReceiptPaper {
  return profile.columns === PAPER_COLUMNS['58mm'] ? '58mm' : '80mm';
}

export function printerSummary(profile: PrinterProfile, t: AppT): string {
  const network = profile.connectionType === 'network';
  const chosen = (profile.connectionType === 'usb' && isUsbAddress(profile.address))
    || (profile.connectionType === 'bluetooth' && isBluetoothAddress(profile.address));
  const address = profile.address && network && profile.port ? `${profile.address}:${profile.port}` : profile.address;
  const connection = PRINTER_CONNECTIONS.find(({ value }) => value === profile.connectionType)?.value;
  const vendor = network || chosen ? PRINTER_VENDORS.find(({ value }) => value === (profile.vendor ?? 'generic'))?.value : undefined;
  return [connection && connectionLabel(connection, t), vendor && vendorLabel(vendor, t), chosen ? undefined : address,
    printerPaper(profile) === '58mm' ? t('vendurepos.printer_profiles.paper_narrow') : t('vendurepos.printer_profiles.paper_wide')]
    .filter(Boolean).join(' · ');
}

export const TEMPLATE_PRINTERS_KEY = 'vendurepos.printer.templatePrinters';

/** Template id to printer profile id (or SYSTEM_PRINTER_ID); a template with no entry is Auto. Per device. */
export function loadTemplatePrinters(store: KeyValueStore = defaultStore()): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(store.getItem(TEMPLATE_PRINTERS_KEY) ?? '{}');
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}

/** Saves a template's printer; null removes the entry, so the template goes back to Auto. */
export function saveTemplatePrinter(templateId: string, printerId: string | null, store: KeyValueStore = defaultStore()): void {
  const { [templateId]: _, ...routing } = loadTemplatePrinters(store);
  store.setItem(TEMPLATE_PRINTERS_KEY, JSON.stringify(printerId === null ? routing : { ...routing, [templateId]: printerId }));
}
