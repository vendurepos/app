import { orderReference } from '@tallyui/components';
import { createSystemPrintTransport, DEFAULT_RECEIPT_HTML_TEMPLATE, mintUuid, receiptTemplateData, renderLogiclessTemplate, type PrintTransport, type ReceiptData } from '@tallyui/pos';

/** TallyUI's Standard receipt body (DEFAULT_RECEIPT_HTML_TEMPLATE, unchanged) over the receipt's template data. ADR 0012. */
export function standardReceiptHtml(receipt: ReceiptData): string {
  return renderLogiclessTemplate(DEFAULT_RECEIPT_HTML_TEMPLATE, receiptTemplateData(receipt));
}

/** The live receipt's Order row (ReceiptConfig.orderNumber): the store's order code once known (a blank or whitespace-only code counts as unknown,
 *  since TallyUI trims it to empty and prints the full local id), else the screen's short reference, never the full local id. */
export function liveReceiptOrderNumber(code: string | null, posOrder: { id: string; serverRefs?: { displayId?: string } }): string {
  return code?.trim() || orderReference(posOrder);
}

/** A device-key session is a till, so the cashier row reads "Till" (ReceiptConfig.cashierKind, TallyUI 6.22.0). */
export function liveReceiptCashierKind(till: boolean | undefined): 'till' | 'staff' {
  return till ? 'till' : 'staff';
}

/** Prints standardReceiptHtml(receipt) through the print dialog from TallyUI's print frame. Never rejects and never logs (the job holds the receipt). */
export async function printStandardReceipt(receipt: ReceiptData, transport?: PrintTransport): Promise<void> {
  try {
    await (transport ?? createSystemPrintTransport()).print({ id: mintUuid(), kind: 'receipt', html: standardReceiptHtml(receipt) });
  } catch {
    // A dialog print had no failure line before (window.print() never told), so a refused frame print is dropped too,
    // and so is a throw from creating the transport, the render or the print: the caller is the receipt's auto-print effect.
  }
}
