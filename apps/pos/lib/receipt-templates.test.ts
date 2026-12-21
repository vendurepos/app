import { expect, it, vi } from 'vitest';
import { SYSTEM_PRINTER_ID, type PrinterProfile } from '@tallyui/pos';
import { englishT } from './__fixtures__/app-t-en';
import {
  PRINT_DIALOG, printerName, RECEIPT_TEMPLATES, receiptPrinter, routablePrinters, sheetPrinter, sheetTemplateId, templatePrinter, templatePrinterLabel, templateTitle,
} from './receipt-templates';

// TEST-NET-1 addresses: never a real printer.
const epson80: PrinterProfile = { id: 'front', name: 'Front counter', connectionType: 'network', vendor: 'epson', address: '192.0.2.10', port: 9100, columns: 48 };
const star58: PrinterProfile = { id: 'back', name: 'Back office', connectionType: 'network', vendor: 'star', address: '192.0.2.11', port: 9100, columns: 32 };
const usb: PrinterProfile = { id: 'usb', name: 'USB printer', connectionType: 'usb', address: '/dev/usb/lp0', columns: 48 };
const generic: PrinterProfile = { ...epson80, id: 'generic', name: 'Other printer', vendor: 'generic' };
const [standard, thermal80, thermal58] = RECEIPT_TEMPLATES;

it('sends Standard to the print dialog, whatever printers there are', () => {
  expect(standard.id).toBe('standard');
  expect(templatePrinter(standard, [epson80, star58], {})).toBe(PRINT_DIALOG);
});

it('routes each thermal template to a direct printer of its paper width', () => {
  expect(templatePrinter(thermal80, [epson80, star58], {})).toBe(epson80);
  expect(templatePrinter(thermal58, [epson80, star58], {})).toBe(star58);
});

it('never routes a template to a printer the app cannot reach', () => {
  expect(templatePrinter(thermal80, [usb, generic], {})).toBeNull();
  expect(templatePrinter(thermal58, [usb, generic], {})).toBeNull();
  expect(routablePrinters([usb, generic])).toEqual([PRINT_DIALOG]);
});

it('routes only browser USB addresses and only with WebUSB', ({ onTestFinished }) => {
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const direct = { ...usb, id: 'direct', address: 'webusb:1208:42:A' };
  vi.stubGlobal('navigator', {});
  expect(routablePrinters([direct, usb])).toEqual([PRINT_DIALOG]);
  vi.stubGlobal('navigator', { usb: {} });
  expect(routablePrinters([direct, usb])).toEqual([PRINT_DIALOG, direct]);
  expect(receiptPrinter([direct], {})).toBe(direct);
  expect(receiptPrinter([usb], {})).toBeNull();
});

it('routes only browser Bluetooth addresses and only with Web Bluetooth', ({ onTestFinished }) => {
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const typed: PrinterProfile = { ...usb, id: 'bt', connectionType: 'bluetooth', address: '00:11:22:33:44:55' };
  const direct = { ...typed, id: 'direct', address: 'webbluetooth:MTP-II' };
  vi.stubGlobal('navigator', {});
  expect(routablePrinters([direct, typed])).toEqual([PRINT_DIALOG]);
  vi.stubGlobal('navigator', { bluetooth: {} });
  expect(routablePrinters([direct, typed])).toEqual([PRINT_DIALOG, direct]);
  expect(receiptPrinter([direct], {})).toBe(direct);
  expect(receiptPrinter([typed], {})).toBeNull();
});

it('a saved choice wins over Auto, and the dialog can be chosen', () => {
  expect(templatePrinter(thermal80, [epson80, star58], { 'thermal-80mm': SYSTEM_PRINTER_ID })).toBe(PRINT_DIALOG);
  expect(templatePrinter(thermal80, [epson80, star58], { 'thermal-80mm': star58.id })).toBe(star58);
});

it('a choice for a removed printer goes back to Auto', () => {
  expect(templatePrinter(thermal80, [epson80, star58], { 'thermal-80mm': 'gone' })).toBe(epson80);
});

it("prints directly on the printer today's receipts go to, with nothing saved", () => {
  expect(receiptPrinter([epson80], {})).toBe(epson80);
  const defaultStar = { ...star58, isDefault: true };
  expect(receiptPrinter([defaultStar], {})).toBe(defaultStar);
  expect(receiptPrinter([star58, epson80], {})).toBe(epson80);
  expect(receiptPrinter([epson80, defaultStar], {})).toBe(defaultStar);
  expect(receiptPrinter([usb], {})).toBeNull();
});

it('prints through the dialog when every thermal template is routed there', () => {
  expect(receiptPrinter([epson80], { 'thermal-80mm': 'system' })).toBeNull();
});

it('labels each row as v2 does', () => {
  expect(templatePrinterLabel(thermal80, [epson80], {}, englishT)).toBe('Auto — Front counter');
  expect(templatePrinterLabel(thermal80, [], {}, englishT)).toBe('Auto — Print dialog');
  expect(templatePrinterLabel(thermal80, [epson80], { 'thermal-80mm': SYSTEM_PRINTER_ID }, englishT)).toBe('Print dialog');
  expect(templatePrinterLabel(thermal80, [epson80], { 'thermal-80mm': epson80.id }, englishT)).toBe('Front counter');
  expect(templatePrinterLabel(standard, [epson80], {}, englishT)).toBe('Print dialog');
});

it('titles each template and names the dialog as v2 does', () => {
  expect(RECEIPT_TEMPLATES.map((template) => templateTitle(template, englishT))).toEqual(['Standard receipt', 'Thermal receipt (80 mm)', 'Thermal receipt (58 mm)']);
  expect(printerName(PRINT_DIALOG, englishT)).toBe('Print dialog');
  expect(printerName(epson80, englishT)).toBe('Front counter');
});

it("opens the print sheet on the template today's Print receipt follows, the default printer first", () => {
  expect(sheetTemplateId([], {})).toBe('standard');
  expect(sheetTemplateId([epson80], {})).toBe('thermal-80mm');
  expect(sheetTemplateId([star58], {})).toBe('thermal-58mm');
  expect(sheetTemplateId([epson80, { ...star58, isDefault: true }], {})).toBe('thermal-58mm');
  expect(sheetTemplateId([epson80], { 'thermal-80mm': SYSTEM_PRINTER_ID })).toBe('standard');
});

it("prints the sheet's template on the pick for this print, else on its route", () => {
  expect(sheetPrinter(standard, [epson80], {}, null)).toBeNull();
  expect(sheetPrinter(standard, [epson80], {}, epson80.id)).toBeNull();
  expect(sheetPrinter(thermal80, [epson80, star58], {}, null)).toBe(epson80);
  expect(sheetPrinter(thermal80, [epson80, star58], {}, SYSTEM_PRINTER_ID)).toBeNull();
  expect(sheetPrinter(thermal80, [epson80, star58], {}, star58.id)).toBe(star58);
  expect(sheetPrinter(thermal80, [epson80, star58], {}, 'gone')).toBeNull();
});
