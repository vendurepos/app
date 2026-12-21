import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, View } from 'react-native';
import { Button, discountLabel, orderReference, PaidHeadline, Text, VStack } from '@tallyui/components';
import type { PaymentMethodDescriptor, ServerCapabilities, SyncContext } from '@tallyui/core';
import { buildReceiptData, useCurrencyFormatter, type PosOrder, type PrinterProfile, type useSale } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { loadAutoPrint } from './auto-print-setting';
import { canEmailReceipt } from './receipt-email';
import { EmailReceiptAction, ReceiptEmailPanel, receiptEmailDefault, useReceiptEmailToggle, useStoredOrderCode } from './receipt-email-action';
import { autoPrintDue, receiptActions, useReceiptHold } from './receipt-hold';
import { ReceiptPrintSheet } from './receipt-print-sheet';
import { printFailedAfterClose, useReceiptPrinter } from './receipt-printer';
import { ReceiptView } from './receipt-view';
import { useDateLocale } from './language-setting';
import { liveReceiptCashierKind, liveReceiptOrderNumber, printStandardBill, printStandardReceipt } from './standard-receipt';
import { StandardReceiptPreview } from './standard-receipt-preview';
import { useAppT } from './use-app-t';

/**
 * The completed sale's receipt, with paid-back money from the stored order; New sale starts the next one.
 * `onPrintFailedAfterClose` hears of a direct print (auto or Print receipt) that failed once this receipt had gone;
 * while it shows, its own status line says so. Email receipt shows once the store has the order (its code is in `orders`).
 * A server-captured card payment holds printing and email until the store confirms capture.
 * onConfirmed hears when the showing receipt's hold is 'print', after its auto-print.
 */
export function SaleReceipt({ sale, store, cashier, registerId, till, paymentMethods, changeHeadline, onPrintFailedAfterClose, onConfirmed, orders, capabilities, context }: {
  sale: ReturnType<typeof useSale>; store: string; cashier: string; registerId: string; till?: boolean;
  paymentMethods?: readonly PaymentMethodDescriptor[];
  changeHeadline?: boolean;
  onPrintFailedAfterClose?(text: string): void;
  onConfirmed?(orderId: string): void;
  orders?: RxCollection<PosOrder> | null; capabilities?: ServerCapabilities; context?: SyncContext;
}) {
  const t = useAppT();
  const format = useCurrencyFormatter();
  const locale = useDateLocale();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const printedFor = useRef<string | null>(null);
  const { stage } = sale;
  const receiptOrderId = stage.kind === 'receipt' ? stage.order.id : null;
  // The outbox keys the stored order by the PosOrder's own id; the sale order's id is only its `saleId`.
  const code = useStoredOrderCode(orders ?? null, stage.kind === 'receipt' ? stage.posOrder.id : null);
  const hold = useReceiptHold(orders ?? null, stage.kind === 'receipt' ? stage.order : null, stage.kind === 'receipt' ? stage.posOrder.id : null);
  const actions = receiptActions(hold, t);
  const email = useReceiptEmailToggle();
  const receipt = useMemo(() => stage.kind === 'receipt'
    ? buildReceiptData(stage.order, { storeName: store, cashier, cashierKind: liveReceiptCashierKind(till), register: registerId, paymentMethods, orderNumber: liveReceiptOrderNumber(code, stage.posOrder) }, stage.posOrder)
    : null, [stage, store, cashier, till, registerId, paymentMethods, code]);
  const { printer, busy, status, print: printDirect } = useReceiptPrinter(t);
  // Only a direct print fails; the till's notice offers Orders, not the dialog button that went with the receipt.
  const afterPrint = useCallback((failure: string | null, profile: PrinterProfile) => {
    if (failure !== null && !mounted.current) onPrintFailedAfterClose?.(printFailedAfterClose(profile, t));
  }, [onPrintFailedAfterClose, t]);
  const [sheetOpen, setSheetOpen] = useState(false);
  // A direct printer takes the receipt (resolving to its failure line, or null); without one, the browser's print dialog does.
  const print = useMemo(() => {
    if (Platform.OS !== 'web' || receipt === null) return undefined;
    if (printer === null) return () => printStandardReceipt(receipt, locale).then(() => null);
    return () => printDirect(receipt);
  }, [receipt, printer, printDirect, locale]);
  useEffect(() => {
    if (!autoPrintDue(receiptOrderId, printedFor.current, hold)) return;
    printedFor.current = receiptOrderId;
    if (loadAutoPrint()) void print?.().then((failure) => { if (printer) afterPrint(failure, printer); });
  }, [receiptOrderId, print, afterPrint, printer, hold]);
  useEffect(() => {
    if (receiptOrderId !== null && hold === 'print') onConfirmed?.(receiptOrderId);
  }, [receiptOrderId, hold, onConfirmed]);
  if (stage.kind !== 'receipt' || receipt === null) return null;
  const { order, posOrder } = stage;
  const emailTo = actions.email && canEmailReceipt(capabilities) && code !== null && context !== undefined ? { code, context } : null;
  const view = {
    receipt,
    coupons: order.display.coupons,
    orderLine: till
      ? t('vendurepos.sale_receipt.order_line_till', { number: orderReference(posOrder), cashier: String(receipt.header.cashier) })
      : t('vendurepos.sale_receipt.order_line', { number: orderReference(posOrder), cashier: String(receipt.header.cashier) }),
    customer: order.customer?.name,
    lineDiscountLabel: (i: number, j: number) => t('vendurepos.sale_receipt.discount_off', { discount: discountLabel(order.lineItems[i].discounts[j], receipt.currency) }),
  };
  return (
    <>
      {changeHeadline && receipt.changeDueMinor > 0 ? (
        <View dataSet={{ print: 'hide' }}>
          <PaidHeadline change={format({ amount: receipt.changeDueMinor, currency: receipt.currency })} className="pt-4" />
        </View>
      ) : null}
      <ReceiptView {...view} testID="receipt"
        actions={(
          <>
            {/* The print sheet (a direct printer or the browser's print dialog); native has no print path yet, so no button there. */}
            {print && actions.print ? (
              <Button testID="receipt-print" variant="secondary" disabled={busy} onPress={() => setSheetOpen(true)}>
                <Text>{t('vendurepos.sale_receipt.print')}</Text>
              </Button>
            ) : null}
            {status?.failed && actions.print ? (
              <Button testID="receipt-print-dialog" variant="secondary" onPress={() => void printStandardReceipt(receipt, locale)}>
                <Text>{t('vendurepos.sale_receipt.print_dialog')}</Text>
              </Button>
            ) : null}
            {/* Reserve the email action's space while the sale waits to reach the store. */}
            {emailTo ? <EmailReceiptAction testID="receipt-email" open={email.open} onToggle={email.toggle} /> : (hold === 'wait' || hold === 'print') && canEmailReceipt(capabilities) && context !== undefined && code === null ? (
              <View testID="receipt-email-pending" pointerEvents="none" aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" className="opacity-0">
                <Button variant="secondary" disabled><Text>{t('vendurepos.receipt_email.button')}</Text></Button>
              </View>
            ) : null}
            <Button testID="new-sale" className="flex-1" onPress={sale.newSale}>
              <Text>{t('vendurepos.sale_receipt.new_sale')}</Text>
            </Button>
          </>
        )} />
      {actions.notice ? (
        <VStack dataSet={actions.noticePrints ? undefined : { print: 'hide' }} space="none" className="px-3 pb-3">
          <Text testID="receipt-hold-notice" className={hold === 'not_paid' ? 'text-destructive' : 'text-foreground'}>{actions.notice}</Text>
        </VStack>
      ) : null}
      {status ? (
        <VStack dataSet={{ print: 'hide' }} space="none" className="px-3 pb-3">
          <Text testID="receipt-print-status">{status.text}</Text>
        </VStack>
      ) : null}
      {emailTo && email.open ? (
        <ReceiptEmailPanel testID="receipt-email-panel" context={emailTo.context} orderCode={emailTo.code}
          defaultAddress={receiptEmailDefault(order.customer)} sendKey={email.sendKey} />
      ) : null}
      <ReceiptPrintSheet open={sheetOpen && actions.print} onOpenChange={setSheetOpen} onPrint={(target) => {
        if (!actions.print) return;
        if (target === null) void printStandardReceipt(receipt, locale);
        else void printDirect(receipt, target).then((failure) => afterPrint(failure, target));
      }}>
        <StandardReceiptPreview receipt={receipt} testID="receipt-preview" />
      </ReceiptPrintSheet>
    </>
  );
}

/** The open sale as an unpaid bill (v2's Order details › Print, CHECKLIST 2.11b): read only, it changes nothing in the sale. */
export function useSaleBillPrint(order: ReturnType<typeof useSale>['order'], store: string | undefined): (() => void) | undefined {
  const t = useAppT();
  const locale = useDateLocale();
  if (!store) return undefined;
  return () => {
    const receipt = buildReceiptData(order, { storeName: store });
    void printStandardBill(receipt, locale, {
      title: t('vendurepos.receipt.bill_title'),
      lineDiscountLabel: (i, j) => t('vendurepos.sale_receipt.discount_off', { discount: discountLabel(order.lineItems[i].discounts[j], receipt.currency) }),
    });
  };
}
