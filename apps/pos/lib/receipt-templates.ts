import type { ReceiptTemplate } from '@tallyui/core';
import { resolvePrinter, SYSTEM_PRINTER_ID, type PrinterProfile } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { directSinkFor } from './usb-printer';

/** TallyUI's routing shape for a template: no body here, as Standard prints TallyUI's own template body, not the on-screen receipt (ADR 0012). */
export type AppReceiptTemplate = Pick<ReceiptTemplate, 'id' | 'kind' | 'engine' | 'paper'>;

/** v2's receipt templates, this app's copy until TallyUI ships one (desk ruling, 9.5c). */
export const RECEIPT_TEMPLATES: readonly AppReceiptTemplate[] = [
  { id: 'standard', kind: 'receipt', engine: 'html' },
  { id: 'thermal-80mm', kind: 'receipt', engine: 'thermal', paper: '80mm' },
  { id: 'thermal-58mm', kind: 'receipt', engine: 'thermal', paper: '58mm' },
];

/** The print dialog as resolvePrinter's built-in system printer; its shown name is printerName's. */
export const PRINT_DIALOG: PrinterProfile = { id: SYSTEM_PRINTER_ID, name: SYSTEM_PRINTER_ID, connectionType: 'system', isBuiltIn: true };

/** A template's title as the cashier reads it. */
export function templateTitle(template: AppReceiptTemplate, t: AppT): string {
  if (template.engine === 'html') return t('vendurepos.receipt_templates.standard');
  return template.paper === '58mm' ? t('vendurepos.receipt_templates.thermal_narrow') : t('vendurepos.receipt_templates.thermal_wide');
}

/** A routable printer's name as the cashier reads it: the dialog's comes from the catalogue. */
export function printerName(printer: PrinterProfile, t: AppT): string {
  return printer === PRINT_DIALOG ? t('vendurepos.receipt_templates.print_dialog') : printer.name;
}

/** The printers a template can go to: the dialog and the printers the app can reach directly. */
export function routablePrinters(profiles: readonly PrinterProfile[]): PrinterProfile[] {
  return [PRINT_DIALOG, ...profiles.filter((profile) => directSinkFor(profile) !== null)];
}

/** resolvePrinter over routablePrinters: null and PRINT_DIALOG both mean the dialog. */
export function templatePrinter(template: AppReceiptTemplate, profiles: readonly PrinterProfile[],
  overrides: Readonly<Record<string, string>>): PrinterProfile | null {
  return resolvePrinter({ template, profiles: routablePrinters(profiles), overrides });
}

/**
 * The printer a receipt goes to directly: the first thermal template whose printer isn't the dialog, else null.
 * The device's default printer wins across paper widths, as 9.5b's first-direct-printer rule did (spec 9.5c D-1).
 */
export function receiptPrinter(profiles: readonly PrinterProfile[], overrides: Readonly<Record<string, string>>): PrinterProfile | null {
  const direct = RECEIPT_TEMPLATES.filter((template) => template.engine === 'thermal')
    .map((template) => templatePrinter(template, profiles, overrides))
    .filter((printer): printer is PrinterProfile => printer !== null && printer !== PRINT_DIALOG);
  return direct.find((printer) => printer.isDefault === true) ?? direct[0] ?? null;
}

/** The row text: the printer's name, after Auto's prefix unless it was chosen; the dialog's name when resolved to null. */
export function templatePrinterLabel(template: AppReceiptTemplate, profiles: readonly PrinterProfile[],
  overrides: Readonly<Record<string, string>>, t: AppT): string {
  const name = printerName(templatePrinter(template, profiles, overrides) ?? PRINT_DIALOG, t);
  // Standard always prints through the dialog; a saved choice counts only while its printer is still there.
  const chosen = template.engine === 'html' || routablePrinters(profiles).some((printer) => printer.id === overrides[template.id]);
  return chosen ? name : t('vendurepos.receipt_templates.auto_printer', { name });
}

/** The template the sheet opens on: the thermal template today's Print receipt follows (receiptPrinter), else Standard. */
export function sheetTemplateId(profiles: readonly PrinterProfile[], overrides: Readonly<Record<string, string>>): string {
  const printer = receiptPrinter(profiles, overrides);
  return RECEIPT_TEMPLATES.find((template) => printer !== null && template.engine === 'thermal'
    && templatePrinter(template, profiles, overrides) === printer)?.id ?? 'standard';
}

/**
 * Where this print goes: a direct printer, or null for the print dialog. Standard always goes to the dialog. A thermal
 * template goes to the cashier's pick for this print when there is one, else to its route (templatePrinter).
 */
export function sheetPrinter(template: AppReceiptTemplate, profiles: readonly PrinterProfile[],
  overrides: Readonly<Record<string, string>>, manualPrinterId: string | null): PrinterProfile | null {
  if (template.engine === 'html') return null;
  const printer = resolvePrinter({ template, profiles: routablePrinters(profiles), overrides, manualPrinterId: manualPrinterId ?? undefined });
  return printer === PRINT_DIALOG ? null : printer;
}
