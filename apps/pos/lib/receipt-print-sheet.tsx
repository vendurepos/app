import { useEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react';
import { View } from 'react-native';
import { ReceiptSheet } from '@tallyui/components';
import type { PrinterProfile, ReceiptPaper } from '@tallyui/pos';
import { loadPrinterProfiles, loadTemplatePrinters } from './printer-profiles';
import { coveredByDialog } from './print-cover';
import { PRINT_DIALOG, printerName, RECEIPT_TEMPLATES, routablePrinters, sheetPrinter, sheetTemplateId, templatePrinter, templateTitle } from './receipt-templates';
import { useAppT } from './use-app-t';

type SheetState = { profiles: PrinterProfile[]; overrides: Record<string, string>; templateId: string; manualPrinterId: string | null };
const CLOSED: SheetState = { profiles: [], overrides: {}, templateId: 'standard', manualPrinterId: null };
// Standard is A4 at 96 dpi. Thermal widths round up 48 or 32 characters at 7.8 px plus 24 px padding and 16 px frame body margin.
const PAPER_WIDTH = { standard: 794, '80mm': 416, '58mm': 292 };

/** Renders nothing: its unmount is the sheet's content leaving the document, once it has slid out (D-2). */
function WhenGone({ gone }: { gone: RefObject<() => void> }) {
  useEffect(() => () => gone.current(), [gone]);
  return null;
}

/**
 * v2's print sheet for a manual Print receipt (desk ruling 9.5d): template, printer for this print, preview,
 * Close/Print. Nothing picked here is saved. `onPrint` gets a direct printer, or null for the print dialog, and is
 * called only once the sheet has left the document, so a dialog print never prints the sheet. A dialog print goes only
 * if the receipt (this sheet's parent) is still shown then: not unmounted, and not hidden or covered with the till behind
 * a panel or overlay opened meanwhile. A direct print always goes, as it holds its own receipt.
 */
export function ReceiptPrintSheet({ open, onOpenChange, onPrint, children }: {
  open: boolean; onOpenChange(open: boolean): void; onPrint(printer: PrinterProfile | null, paper: ReceiptPaper | null): void;
  children: (paper: ReceiptPaper | null) => ReactNode;
}): JSX.Element {
  const t = useAppT();
  const [opened, setOpened] = useState(false);
  const [sheet, setSheet] = useState(CLOSED);
  // Read once each time the sheet opens: the printers and Settings › Printing's routing, never written from here.
  if (open !== opened) {
    setOpened(open);
    if (open) {
      const profiles = loadPrinterProfiles();
      const overrides = loadTemplatePrinters();
      setSheet({ profiles, overrides, templateId: sheetTemplateId(profiles, overrides), manualPrinterId: null });
    }
  }
  const { profiles, overrides, templateId, manualPrinterId } = sheet;
  const template = RECEIPT_TEMPLATES.find((each) => each.id === templateId) ?? RECEIPT_TEMPLATES[0];
  const paper = template.paper ?? null;
  const printers = routablePrinters(profiles);
  const templates = RECEIPT_TEMPLATES.map((each) => ({ id: each.id, title: templateTitle(each, t) }));
  const pickable = template.engine === 'thermal' && printers.some((printer) => printer !== PRINT_DIALOG);
  // Capture both picks on Print. A second Print before unmount replaces them, so one close is one print.
  const pending = useRef<{ printer: PrinterProfile | null; paper: ReceiptPaper | null } | null>(null);
  // Laid out where the receipt is (the sheet itself draws through the host): null once the receipt unmounts, and not
  // shown while the till is hidden behind a panel. The content's own unmount comes later, through the host.
  const marker = useRef<View & { checkVisibility?(): boolean; offsetParent?: unknown }>(null);
  const gone = useRef(() => {});
  useEffect(() => {
    gone.current = () => {
      const target = pending.current;
      pending.current = null;
      const node = marker.current;
      const shown = !!node && (node.checkVisibility?.() ?? node.offsetParent !== null)
        && !(typeof document !== 'undefined' && coveredByDialog(node as unknown as Node, document));
      // A dialog print now would print whatever replaced or covers the receipt (the next sale's till, a panel,
      // or overlays drawn over the till).
      if (target && (target.printer !== null || shown)) onPrint(target.printer, target.paper);
    };
  });
  return (
    <>
    <View ref={marker} pointerEvents="none" aria-hidden dataSet={{ print: 'hide' }} style={{ position: 'absolute', width: 0, height: 0 }} />
    <ReceiptSheet open={open} title={t('vendurepos.receipt_print.title')} templates={templates} templateId={templateId}
      paperWidth={PAPER_WIDTH[paper ?? 'standard']}
      // Close, the X, Escape or the scrim: nothing prints.
      onOpenChange={(next) => { if (!next) pending.current = null; onOpenChange(next); }}
      // v2 resets the pick when the template changes.
      onTemplateChange={(id) => setSheet({ ...sheet, templateId: id, manualPrinterId: null })}
      printers={pickable ? printers.map((printer) => ({ id: printer.id, name: printerName(printer, t) })) : undefined} printerId={manualPrinterId}
      autoPrinterName={printerName(templatePrinter(template, profiles, overrides) ?? PRINT_DIALOG, t)}
      onPrinterChange={(id) => setSheet({ ...sheet, manualPrinterId: id })} printerLabel={printerName(PRINT_DIALOG, t)}
      onPrint={() => {
        pending.current = { printer: sheetPrinter(template, profiles, overrides, manualPrinterId), paper };
        onOpenChange(false);
      }}>
      {children(paper)}
      <WhenGone gone={gone} />
    </ReceiptSheet>
    </>
  );
}
