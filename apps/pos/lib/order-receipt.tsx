import { useState, type JSX } from 'react';
import { Platform } from 'react-native';
import { Button, Text, VStack } from '@tallyui/components';
import type { VendureOrder } from '@tallyui/connector-vendure';
import type { PaymentMethodDescriptor, ServerCapabilities, SyncContext } from '@tallyui/core';
import { CurrencyProvider } from '@tallyui/pos';
import { useDateLocale } from './language-setting';
import { receiptDate } from './receipt-date';
import { canEmailReceipt } from './receipt-email';
import { EmailReceiptAction, ReceiptEmailPanel, receiptEmailDefault, useReceiptEmailToggle } from './receipt-email-action';
import { storedOrderNotPaid } from './receipt-hold';
import { ReceiptPrintSheet } from './receipt-print-sheet';
import { useReceiptPrinter } from './receipt-printer';
import { ReceiptView } from './receipt-view';
import { printDialogReceipt, printStandardReceipt } from './standard-receipt';
import { StandardReceiptPreview } from './standard-receipt-preview';
import { storedReceiptData } from './stored-receipt';
import { useAppT } from './use-app-t';
import type { ReceiptStore } from './use-receipt-store';

/**
 * A stored order's receipt, reprinted from the order sheet: the live receipt's layout, built from the order the store holds.
 * Email receipt is offered for a till's order only: the route refuses any other with 409 not_till_order.
 * Orders still awaiting payment show a notice instead of offering print or email.
 */
export function OrderReceipt({ order, store, pricesIncludeTax, moneyPrecision, onBack, capabilities, context, paymentMethods }: {
  order: VendureOrder; store: ReceiptStore; pricesIncludeTax: boolean; moneyPrecision: number; onBack(): void;
  capabilities?: ServerCapabilities; context?: SyncContext; paymentMethods?: readonly PaymentMethodDescriptor[];
}): JSX.Element {
  const t = useAppT();
  const locale = useDateLocale();
  const receipt = storedReceiptData(order, { ...store, pricesIncludeTax, moneyPrecision, paymentMethods });
  const direct = useReceiptPrinter(t);
  const email = useReceiptEmailToggle();
  const notPaid = storedOrderNotPaid(order);
  const emailTo = !notPaid && canEmailReceipt(capabilities) && context !== undefined && order.code && order.customFields?.tallyClientOrderId
    ? context : null;
  const [sheetOpen, setSheetOpen] = useState(false);
  const view = {
    receipt,
    orderLine: t('vendurepos.order_receipt.order_line', { number: receipt.header.orderNumber, date: receiptDate(receipt.header.date, locale) }),
    customer: receipt.header.customer,
    lineDiscountLabel: (i: number, j: number) => receipt.lineItems[i].displayDiscounts[j].label,
  };
  // The orders panel sits outside the sale's CurrencyProvider; the order's own currency formats its money, as the live receipt's does.
  return (
    <CurrencyProvider currencyCode={receipt.currency}>
      <ReceiptView {...view} testID="order-receipt"
        actions={(
          <>
            {/* The print sheet (a direct printer or the browser's print dialog); native has no print path yet, so no button there. */}
            {Platform.OS === 'web' && !notPaid ? (
              <Button testID="order-receipt-print" variant="secondary" disabled={direct.busy} onPress={() => setSheetOpen(true)}>
                <Text>{t('vendurepos.order_receipt.print')}</Text>
              </Button>
            ) : null}
            {direct.status?.failed && !notPaid ? (
              <Button testID="order-receipt-print-dialog" variant="secondary" onPress={() => void printStandardReceipt(receipt, locale)}>
                <Text>{t('vendurepos.order_receipt.print_dialog')}</Text>
              </Button>
            ) : null}
            {emailTo ? <EmailReceiptAction testID="order-receipt-email" open={email.open} onToggle={email.toggle} /> : null}
            <Button testID="order-receipt-back" className="flex-1" onPress={onBack}>
              <Text>{t('vendurepos.order_receipt.back')}</Text>
            </Button>
          </>
        )} />
      {notPaid ? (
        <VStack space="none" className="px-3 pb-3">
          <Text testID="order-receipt-not-paid" className="text-destructive">{t('vendurepos.order_receipt.not_paid')}</Text>
        </VStack>
      ) : null}
      {direct.status ? (
        <VStack dataSet={{ print: 'hide' }} space="none" className="px-3 pb-3">
          <Text testID="order-receipt-print-status">{direct.status.text}</Text>
        </VStack>
      ) : null}
      {emailTo && email.open ? (
        <ReceiptEmailPanel testID="order-receipt-email-panel" context={emailTo} orderCode={order.code}
          defaultAddress={receiptEmailDefault(order.customer)} sendKey={email.sendKey} />
      ) : null}
      <ReceiptPrintSheet open={sheetOpen && !notPaid} onOpenChange={setSheetOpen} onPrint={(target, paper) => {
        if (notPaid) return;
        if (target === null) void printDialogReceipt(receipt, locale, paper); else void direct.print(receipt, target);
      }}>
        {(paper) => <StandardReceiptPreview receipt={receipt} paper={paper} testID="order-receipt-preview" />}
      </ReceiptPrintSheet>
    </CurrencyProvider>
  );
}
