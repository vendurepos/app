import { useCallback, useRef, useState } from 'react';
import {
  createBrowserReceiptDrawer, createEscPosTransport, createPrintQueue, DEFAULT_RECEIPT_TEMPLATES, encodeThermalTemplate, ESCPOS_CODE_PAGES, mintUuid,
  printerCommands, receiptTemplateData,
  type EscPosCodePageName, type PrintJob, type PrinterProfile, type ReceiptData,
} from '@tallyui/pos';
import { useDateLocale } from './language-setting';
import { loadPrinterProfiles, loadTemplatePrinters, printerLanguage, printerPaper } from './printer-profiles';
import { receiptDate } from './receipt-date';
import { receiptPrinter } from './receipt-templates';
import { directSinkFor } from './usb-printer';
import { xmlSafe } from './xml-safe';
import type { AppT } from './app-strings';

/** The cashier's line after a job reached the printer. */
export const printedOn = (name: string, t: AppT) => t('vendurepos.receipt_printer.sent_to', { name });
/** The cashier's line for any failed job, whatever its PrintError code. */
export const printFailed = ({ connectionType, name }: PrinterProfile, t: AppT) => connectionType === 'usb'
  ? t('vendurepos.receipt_printer.failed_usb', { name }) : connectionType === 'bluetooth'
    ? t('vendurepos.receipt_printer.failed_bluetooth', { name }) : t('vendurepos.receipt_printer.failed', { name });
/** The till's notice for a failed job once its receipt has gone, so there is no dialog button to offer. */
export const printFailedAfterClose = ({ connectionType, name }: PrinterProfile, t: AppT) => connectionType === 'usb'
  ? t('vendurepos.receipt_printer.failed_after_close_usb', { name }) : connectionType === 'bluetooth'
    ? t('vendurepos.receipt_printer.failed_after_close_bluetooth', { name }) : t('vendurepos.receipt_printer.failed_after_close', { name });

/**
 * The till's receipt printer: the printer the receipt templates go to (Epson ePOS, Star WebPRNT, WebUSB or Web Bluetooth,
 * the default one first), as routed in Settings › Printing; null sends receipts to the print dialog.
 */
export function directPrinter(profiles: readonly PrinterProfile[], overrides: Readonly<Record<string, string>> = {}): PrinterProfile | null {
  return receiptPrinter(profiles, overrides);
}

// The latest saved profile for each printer id, set before every job, so a queued job's transport is built with the
// address as it is now. One queue for the module: one printer prints one job at a time (v2's per-printer queue), and
// a stalled printer never holds up another.
const printers = new Map<string, PrinterProfile>();
// The latest receipt's locale, for a receipt drawn as an image when its job starts. Only printReceiptTo sets it: a test page has none.
let receiptLocale: string;
const drawReceipt = createBrowserReceiptDrawer();
const queue = createPrintQueue({
  transportFor: (id) => {
    const profile = printers.get(id)!;
    return createEscPosTransport({
      sink: directSinkFor(profile)!, drawReceipt, format: { formatDate: (iso) => receiptDate(iso, receiptLocale) },
      // The transport reads `language` as saved, and a Star printer saved without one takes Star Line.
      profile: { ...profile, language: printerLanguage(profile) },
    });
  },
});

async function send(profile: PrinterProfile, job: PrintJob | (() => PrintJob), t: AppT): Promise<string | null> {
  printers.set(profile.id, profile);
  try {
    await queue.print(profile.id, typeof job === 'function' ? job() : job);
    return null;
  } catch {
    // The queue rejects with toPrintError's PrintError for any failure; every code reads the same to the cashier.
    // Never retried, and never logged: the job holds the receipt.
    return printFailed(profile, t);
  }
}

/** TallyUI's thermal receipt body for this printer's paper, as ESC/POS bytes, with the profile's options as the transport reads them. */
export function thermalReceiptBytes(profile: PrinterProfile, receipt: ReceiptData, locale: string): Uint8Array {
  return encodeThermalTemplate(DEFAULT_RECEIPT_TEMPLATES[printerPaper(profile)], receiptTemplateData(xmlSafe(receipt), {
    // Money takes the printer's code page, so a currency symbol the page lacks prints as its ISO code (as encodeEscPos).
    escposCodePage: profile.codePage ?? 'cp437',
    formatDate: (iso) => receiptDate(iso, locale),
  }), {
    columns: profile.columns ?? 42, codePage: profile.codePage, cut: profile.autoCut ?? true,
    openDrawer: profile.autoOpenDrawer ?? false, drawerConnector: profile.drawerConnector ?? 'pin2',
    language: printerLanguage(profile),
  });
}

/** Prints `receipt` on `profile` through its queue; null once it printed, else the cashier's failure line. */
export async function printReceiptTo(profile: PrinterProfile, receipt: ReceiptData, t: AppT, locale: string): Promise<string | null> {
  receiptLocale = locale;
  // With no `bytes`, the transport draws the receipt and sends the picture.
  return send(profile, () => profile.receiptAsImage === true ? { id: mintUuid(), kind: 'receipt', receipt: xmlSafe(receipt) }
    : { id: mintUuid(), kind: 'receipt', bytes: thermalReceiptBytes(profile, receipt, locale) }, t);
}

// TallyUI's resolveCodePage is private; use its cp437 default for any name outside the table.
function profilePage(profile: PrinterProfile) {
  const name = profile.codePage;
  return name !== undefined && Object.hasOwn(ESCPOS_CODE_PAGES, name)
    ? ESCPOS_CODE_PAGES[name as EscPosCodePageName] : ESCPOS_CODE_PAGES.cp437;
}

/** Prints a short test page (title, printer name, paper width), fed and cut; null or the failure line, as printReceiptTo. */
export async function printTestTo(profile: PrinterProfile, t: AppT): Promise<string | null> {
  // createEscPosTransport prints a job's `bytes` as given (it lays out `receipt` only when there are none).
  const bytes = printerCommands(printerLanguage(profile), profilePage(profile))
    .init().codePage().align('center').bold(true).text(`${t('vendurepos.receipt_printer.test_title')}\n`).bold(false)
    .text(`${profile.name}\n${printerPaper(profile) === '58mm' ? t('vendurepos.receipt_printer.test_paper_narrow') : t('vendurepos.receipt_printer.test_paper_wide')}\n`).feed(3).cut().bytes();
  return send(profile, { id: mintUuid(), kind: 'test', bytes }, t);
}

/**
 * A receipt's direct print: the device's direct printer (read once per mount), busy while a job runs, then its status
 * line. `print` prints on `to` (the direct printer unless given) and resolves to the failure line, or null; a call with
 * no printer, or while a job runs, is ignored.
 */
export function useReceiptPrinter(t: AppT) {
  const locale = useDateLocale();
  const [printer] = useState(() => directPrinter(loadPrinterProfiles(), loadTemplatePrinters()));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; failed: boolean } | null>(null);
  // `busy` disables the button only from the next render: a double tap lands before it.
  const running = useRef(false);
  const print = useCallback(async (receipt: ReceiptData, to: PrinterProfile | null = printer): Promise<string | null> => {
    if (to === null || running.current) return null;
    running.current = true;
    setBusy(true);
    const failure = await printReceiptTo(to, receipt, t, locale);
    running.current = false;
    setBusy(false);
    setStatus({ text: failure ?? printedOn(to.name, t), failed: failure !== null });
    return failure;
  }, [printer, t, locale]);
  return { printer, busy, status, print };
}
