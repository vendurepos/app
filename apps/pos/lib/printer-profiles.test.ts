import { beforeEach, expect, it } from 'vitest';
import { ESCPOS_CODE_PAGES, type PrinterProfile } from '@tallyui/pos';
import { englishT } from './__fixtures__/app-t-en';
import type { KeyValueStore } from './session';
import {
  codePageLabel, PRINTER_CODE_PAGES, printerCodePage, printerLanguage,
  connectionLabel, loadPrinterProfiles, loadTemplatePrinters, PRINTER_CONNECTIONS, PRINTER_PROFILES_KEY, PRINTER_VENDORS, printerPaper, printerSummary, removePrinterProfile,
  savePrinterProfile, saveTemplatePrinter, TEMPLATE_PRINTERS_KEY, vendorLabel,
} from './printer-profiles';

let store: KeyValueStore;
const printer: PrinterProfile = { id: 'front', name: 'Front counter', connectionType: 'network', address: '192.168.1.50', port: 9100, columns: 42, vendor: 'epson' };
beforeEach(() => {
  const data = new Map<string, string>();
  store = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
});

it('loads an empty store as no printers', () => {
  expect(loadPrinterProfiles(store)).toEqual([]);
});

it('round-trips a saved profile exactly', () => {
  savePrinterProfile(printer, store);
  expect(loadPrinterProfiles(store)).toEqual([printer]);
});

it('edits the same id without duplicating it or moving its position', () => {
  savePrinterProfile(printer, store);
  const edited = { ...printer, name: 'Back office' };
  savePrinterProfile(edited, store);
  expect(loadPrinterProfiles(store)).toEqual([edited]);
  const other = { ...printer, id: 'other' };
  savePrinterProfile(other, store);
  savePrinterProfile(printer, store);
  expect(loadPrinterProfiles(store)).toEqual([printer, other]);
});

it('removes only the requested id and leaves unknown ids unchanged', () => {
  const other = { ...printer, id: 'other' };
  savePrinterProfile(printer, store);
  savePrinterProfile(other, store);
  removePrinterProfile('unknown', store);
  expect(loadPrinterProfiles(store)).toEqual([printer, other]);
  removePrinterProfile(printer.id, store);
  expect(loadPrinterProfiles(store)).toEqual([other]);
});

it.each(['invalid JSON', '{}', '"x"'])('loads %s as no printers', (saved) => {
  store.setItem(PRINTER_PROFILES_KEY, saved);
  expect(loadPrinterProfiles(store)).toEqual([]);
});

it('loads unreadable storage as no printers', () => {
  store.getItem = () => { throw new Error('unreadable'); };
  expect(loadPrinterProfiles(store)).toEqual([]);
});

it('drops invalid entries and keeps valid entries in stored order', () => {
  const usb: PrinterProfile = { id: 'usb', name: 'USB printer', connectionType: 'usb' };
  store.setItem(PRINTER_PROFILES_KEY, JSON.stringify([
    null, 'printer', { ...printer, id: 1 }, { id: 'missing-name', connectionType: 'usb' },
    { ...printer, name: '' }, { ...printer, connectionType: 'system' }, printer,
    { ...printer, connectionType: 'cloud' }, { ...printer, columns: '42' }, usb,
  ]));
  expect(loadPrinterProfiles(store)).toEqual([printer, usb]);
});

it.each([[32, '58mm'], [42, '80mm'], [undefined, '80mm']] as const)('maps %s columns to %s', (columns, paper) => {
  expect(printerPaper({ ...printer, columns })).toBe(paper);
});

it('round-trips each vendor and still loads an old profile with none', () => {
  const { vendor: _, ...old } = printer;
  for (const profile of [printer, { ...printer, id: 'star', vendor: 'star' as const }, { ...printer, id: 'other', vendor: 'generic' as const }, { ...old, id: 'old' }]) {
    savePrinterProfile(profile, store);
  }
  expect(loadPrinterProfiles(store).map((profile) => profile.vendor)).toEqual(['epson', 'star', 'generic', undefined]);
});

it('drops an unknown vendor and keeps the rest of the profile', () => {
  store.setItem(PRINTER_PROFILES_KEY, JSON.stringify([{ ...printer, vendor: 'zebra' }]));
  const { vendor: _, ...rest } = printer;
  expect(loadPrinterProfiles(store)).toStrictEqual([rest]);
});

it('summarizes a network address with its make, port and paper width', () => {
  expect(printerSummary(printer, englishT)).toBe('Network · Epson · 192.168.1.50:9100 · 80 mm');
  expect(printerSummary({ ...printer, vendor: 'generic' }, englishT)).toBe('Network · Other · 192.168.1.50:9100 · 80 mm');
});

it('summarizes USB without an address', () => {
  expect(printerSummary({ id: 'usb', name: 'USB printer', connectionType: 'usb', columns: 32 }, englishT)).toBe('USB · 58 mm');
});

it('shows the make in place of a WebUSB address and keeps a typed USB address', () => {
  const usb: PrinterProfile = { ...printer, connectionType: 'usb', address: 'webusb:1208:42:A' };
  expect(printerSummary(usb, englishT)).toBe('USB · Epson · 80 mm');
  expect(printerSummary({ ...usb, vendor: undefined }, englishT)).toBe('USB · Other · 80 mm');
  expect(printerSummary({ ...usb, address: '/dev/usb/lp0' }, englishT)).toBe('USB · /dev/usb/lp0 · 80 mm');
});

it('shows the make for a chosen Bluetooth printer and keeps a typed Bluetooth address', () => {
  const bluetooth: PrinterProfile = { ...printer, connectionType: 'bluetooth', vendor: 'generic', address: 'webbluetooth:MTP-II' };
  expect(printerSummary(bluetooth, englishT)).toBe('Bluetooth · Other · 80 mm');
  expect(printerSummary({ ...bluetooth, address: '00:11:22:33:44:55' }, englishT)).toBe('Bluetooth · 00:11:22:33:44:55 · 80 mm');
});

it('names each connection and make as v2 does', () => {
  expect(PRINTER_CONNECTIONS.map(({ value }) => connectionLabel(value, englishT))).toEqual(['Network', 'Bluetooth', 'USB']);
  expect(PRINTER_VENDORS.map(({ value }) => vendorLabel(value, englishT))).toEqual(['Epson', 'Star', 'Other']);
});

it('offers every code page once in receipt language order', () => {
  const pages = PRINTER_CODE_PAGES.map(({ value }) => value);
  expect(pages).toEqual(['cp437', 'cp858', 'cp866', 'cp737']);
  expect([...pages].sort()).toEqual(Object.keys(ESCPOS_CODE_PAGES).sort());
  expect(pages.map((page) => codePageLabel(page, englishT))).toEqual(['English', 'Western European', 'Cyrillic', 'Greek']);
});

it('uses cp437 for a missing or unknown code page', () => {
  expect(printerCodePage(printer)).toBe('cp437');
  expect(printerCodePage({ ...printer, codePage: 'cp858' })).toBe('cp858');
  expect(printerCodePage({ ...printer, codePage: 'constructor' })).toBe('cp437');
});

it('defaults to Star Line for Star and ESC/POS for other printers', () => {
  expect(printerLanguage(printer)).toBe('esc-pos');
  expect(printerLanguage({ ...printer, vendor: 'star' })).toBe('star-line');
  expect(printerLanguage({ ...printer, vendor: 'generic' })).toBe('esc-pos');
  expect(printerLanguage({ ...printer, vendor: undefined })).toBe('esc-pos');
});

it.each(['star-prnt', 'esc-pos'] as const)('keeps a Star printer’s stored %s language', (language) => {
  expect(printerLanguage({ ...printer, vendor: 'star', language })).toBe(language);
});

it("round-trips each template's printer and Auto clears it", () => {
  saveTemplatePrinter('thermal-80mm', 'front', store);
  saveTemplatePrinter('thermal-58mm', 'system', store);
  expect(loadTemplatePrinters(store)).toEqual({ 'thermal-80mm': 'front', 'thermal-58mm': 'system' });
  saveTemplatePrinter('thermal-80mm', null, store);
  expect(loadTemplatePrinters(store)).toEqual({ 'thermal-58mm': 'system' });
  expect(JSON.parse(store.getItem(TEMPLATE_PRINTERS_KEY)!)).toEqual({ 'thermal-58mm': 'system' });
});

it('loads unreadable template routing as Auto for every template', () => {
  for (const [saved, routing] of [['not json', {}], ['[]', {}], [JSON.stringify({ a: 1, b: 'p' }), { b: 'p' }]] as const) {
    store.setItem(TEMPLATE_PRINTERS_KEY, saved);
    expect(loadTemplatePrinters(store)).toEqual(routing);
  }
});
