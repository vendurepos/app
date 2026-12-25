import { orderReference } from '@tallyui/components';
import { createSystemPrintTransport, DEFAULT_RECEIPT_HTML_TEMPLATE, mintUuid, receiptTemplateData, renderLogiclessTemplate, renderReceiptHtml, type PrintTransport, type ReceiptData, type ReceiptPaper } from '@tallyui/pos';
import { receiptDate } from './receipt-date';

/** TallyUI's Standard receipt body (DEFAULT_RECEIPT_HTML_TEMPLATE, unchanged) with the date from `receiptDate` in `locale`. ADR 0012. */
export function standardReceiptHtml(receipt: ReceiptData, locale: string): string {
  return renderLogiclessTemplate(DEFAULT_RECEIPT_HTML_TEMPLATE, receiptTemplateData(receipt, { formatDate: (iso) => receiptDate(iso, locale) }));
}

/** CHECKLIST 9.5(1): print the unpaid bill from 2.11b on the Standard template. */
export function standardBillHtml(receipt: ReceiptData, locale: string, bill: { title: string; lineDiscountLabel(lineIndex: number, discountIndex: number): string }): string {
  const data = receiptTemplateData(receipt, { formatDate: (iso) => receiptDate(iso, locale) });
  const billData = {
    ...data, document: { ...data.document, title: bill.title }, order: { ...data.order, number: '' }, payments: [], change: '',
    lines: data.lines.map((line, i) => ({ ...line, discounts: line.discounts.map((discount, j) => ({ ...discount, label: bill.lineDiscountLabel(i, j) })) })),
  };
  delete billData.paidBack;
  delete billData.refundDue;
  return renderLogiclessTemplate(DEFAULT_RECEIPT_HTML_TEMPLATE, billData);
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

export function dialogReceiptHtml(receipt: ReceiptData, locale: string, paper: ReceiptPaper | null): string {
  if (paper === null) return standardReceiptHtml(receipt, locale);
  return renderReceiptHtml(receipt, { paper, formatDate: (iso) => receiptDate(iso, locale) });
}

export async function printStandardReceipt(receipt: ReceiptData, locale: string, transport?: PrintTransport): Promise<void> {
  return printDialogReceipt(receipt, locale, null, transport);
}

/** Prints the selected receipt with `receiptDate` in `locale` through the print dialog from TallyUI's print frame. Never rejects and never logs (the job holds the receipt). */
export async function printDialogReceipt(receipt: ReceiptData, locale: string, paper: ReceiptPaper | null, transport?: PrintTransport): Promise<void> {
  try {
    await (transport ?? createSystemPrintTransport()).print({ id: mintUuid(), kind: 'receipt', html: dialogReceiptHtml(receipt, locale, paper) });
  } catch {
    // A dialog print had no failure line before (window.print() never told), so a refused frame print is dropped too,
    // and so is a throw from creating the transport, the render or the print: the caller is the receipt's auto-print effect.
  }
}

export async function printStandardBill(receipt: ReceiptData, locale: string, bill: Parameters<typeof standardBillHtml>[2], transport?: PrintTransport): Promise<void> {
  try {
    await (transport ?? createSystemPrintTransport()).print({ id: mintUuid(), kind: 'receipt', html: standardBillHtml(receipt, locale, bill) });
  } catch {
    // Drop print failures as in printStandardReceipt.
  }
}
