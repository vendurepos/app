import { useEffect, type JSX, type ReactNode } from 'react';
import { HStack, injectPrintStyle, Text, VStack } from '@tallyui/components';
import { useCurrencyFormatter, type ReceiptData } from '@tallyui/pos';
import { discountRows, taxRateName, taxRowKey } from './cart-totals';
import { CouponRows } from './coupon-rows';
import { MoneyRow, TaxRows } from './sale-cart';
import { useAppT } from './use-app-t';

/** A receipt's layout, shared by the live sale's receipt and a stored order's reprint; every testid is built from testID. */
export function ReceiptView({ receipt, testID, orderLine, customer, coupons, lineDiscountLabel, actions }: {
  receipt: ReceiptData; testID: string; orderLine?: string; customer?: string;
  coupons?: { code: string; amountMinor: number }[];
  lineDiscountLabel(lineIndex: number, discountIndex: number): string; actions?: ReactNode;
}): JSX.Element {
  const t = useAppT();
  const format = useCurrencyFormatter();
  // TallyUI's print style, as its Receipt: what carries print: 'hide' stays off the page, so the receipt prints alone.
  useEffect(injectPrintStyle, []);
  const money = (amount: number) => format({ amount, currency: receipt.currency });
  const { totals } = receipt;
  const discounts = discountRows({ discountMinor: totals.discountMinor, coupons });
  const taxLabel = totals.taxInclusive ? t('vendurepos.receipt.tax_inclusive') : t('vendurepos.receipt.tax');
  return (
    <VStack testID={testID} space="none" className="gap-1.5 p-3">
      <Text className="font-semibold">{receipt.header.storeName}</Text>
      {receipt.header.storeAddress ? (
        <VStack testID={`${testID}-store-address`} space="none">
          {receipt.header.storeAddress.split('\n').map((line, index) => <Text key={index} className="text-xs text-muted-foreground">{line}</Text>)}
        </VStack>
      ) : null}
      <Text testID={`${testID}-order`} className="text-xs text-muted-foreground">{orderLine}</Text>
      {customer ? <Text testID={`${testID}-customer`} className="text-xs text-muted-foreground">{t('vendurepos.receipt.customer', { name: customer })}</Text> : null}
      {receipt.lineItems.map((line, index) => (
        <VStack key={index} space="none" className="border-b border-border py-1">
          <HStack space="sm" className="justify-between">
            <Text className="flex-1 text-sm">{line.quantity} × {line.name}</Text>
            <Text className="text-sm">{money(line.displayAmountMinor)}</Text>
          </HStack>
          {/* Before any discount, then the line's own discounts under it, as TallyUI's Receipt (ADR-063). */}
          {line.displayDiscounts.map((discount, i) => (
            <HStack key={i} space="none" className="justify-between pl-4">
              <Text className="text-xs text-muted-foreground">
                {lineDiscountLabel(index, i)}
              </Text>
              <Text testID={`${testID}-line-${index}-discount-${i}`} className="text-xs text-muted-foreground">−{money(discount.amountMinor)}</Text>
            </HStack>
          ))}
        </VStack>
      ))}
      {receipt.orderDiscountMinor > 0
        ? <MoneyRow label={t('vendurepos.receipt.order_discount')} amount={`−${money(receipt.orderDiscountMinor)}`} testID={`${testID}-order-discount`} /> : null}
      <MoneyRow label={t('vendurepos.receipt.subtotal')} amount={money(totals.subtotalMinor)} testID={`${testID}-subtotal`} />
      <CouponRows coupons={discounts.coupons} money={money} testID={`${testID}-coupon`} />
      {discounts.discountMinor > 0 ? <MoneyRow label={t('vendurepos.receipt.discount')} amount={`−${money(discounts.discountMinor)}`} testID={`${testID}-discount`} /> : null}
      {/* The subtotal excludes charges (TallyUI ADR-075), so they sit between it and the tax. */}
      {receipt.fees.map((charge, index) => <MoneyRow key={`fee-${index}`} label={charge.name} amount={money(charge.amountMinor)} testID={`${testID}-fee-${index}`} />)}
      {receipt.shipping.map((charge, index) => <MoneyRow key={`shipping-${index}`} label={charge.name} amount={money(charge.amountMinor)} testID={`${testID}-shipping-${index}`} />)}
      {totals.taxExempt ? <MoneyRow label={t('vendurepos.receipt.tax_exempt')} amount={money(totals.taxMinor)} testID={`${testID}-tax`} /> :
      <TaxRows label={taxLabel} amount={money(totals.taxMinor)} testID={`${testID}-tax`} rates={totals.taxLines.map((tax) => ({
        key: taxRowKey(totals.taxInclusive, tax.code, tax.ratePpm), name: taxRateName(tax.code, tax.ratePpm, t),
        amount: money(tax.amountMinor),
      }))} />}
      <MoneyRow label={t('vendurepos.receipt.total')} amount={money(totals.totalMinor)} testID={`${testID}-total`} strong />
      {receipt.payments.map((payment, index) => (
        <MoneyRow key={index} label={payment.method === 'cash' ? t('vendurepos.receipt.cash_tendered') : t('vendurepos.receipt.card')} amount={money(payment.amountMinor)}
          testID={`${testID}-payment-${payment.method}`} />
      ))}
      <MoneyRow label={t('vendurepos.receipt.change')} amount={money(receipt.changeDueMinor)} testID={`${testID}-change`} strong />
      {receipt.paidBack?.map((entry, index) => (
        <MoneyRow key={index} label={entry.kind === 'cash_returned' ? t('vendurepos.receipt.cash_returned') : entry.methodTitle !== undefined ? t('vendurepos.receipt.refund_owed', { method: entry.methodTitle }) : t('vendurepos.receipt.refund_owed_unknown')}
          amount={money(entry.amountMinor)} testID={`${testID}-paid-back-${index}`} />
      ))}
      {actions && (
      <HStack dataSet={{ print: 'hide' }} space="sm" className="mt-2">
        {actions}
      </HStack>
      )}
    </VStack>
  );
}
