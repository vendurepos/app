import { createSystemPrintTransport, DEFAULT_RECEIPT_HTML_TEMPLATE, mintUuid, receiptTemplateData, renderLogiclessTemplate, type PrintTransport, type ReceiptData } from '@tallyui/pos';

/** TallyUI's Standard receipt body (DEFAULT_RECEIPT_HTML_TEMPLATE, unchanged) over the receipt's template data. ADR 0012. */
export function standardReceiptHtml(receipt: ReceiptData): string {
  return renderLogiclessTemplate(DEFAULT_RECEIPT_HTML_TEMPLATE, receiptTemplateData(receipt));
}

/** Prints standardReceiptHtml(receipt) through the print dialog from TallyUI's print frame. Never rejects and never logs (the job holds the receipt). */
export async function printStandardReceipt(receipt: ReceiptData, transport: PrintTransport = createSystemPrintTransport()): Promise<void> {
  try {
    await transport.print({ id: mintUuid(), kind: 'receipt', html: standardReceiptHtml(receipt) });
  } catch {
    // A dialog print had no failure line before (window.print() never told), so a refused frame print is dropped too,
    // and so is a throw from the render or the transport: the caller is the receipt's auto-print effect.
  }
}
