import { discountLabel } from '@tallyui/components';
import type { Order, ReceiptData } from '@tallyui/pos';
import type { AppT } from './app-strings';

export function lineDiscountLabel(
  order: Pick<Order, 'lineItems'>, receipt: Pick<ReceiptData, 'lineItems' | 'currency'>, t: AppT,
): (lineIndex: number, discountIndex: number) => string {
  return (lineIndex, discountIndex) => {
    const discount = order.lineItems[lineIndex].discounts[discountIndex];
    // The receipt appends carried coupon rows after the line's own discounts.
    return discount
      ? t('vendurepos.sale_receipt.discount_off', { discount: discountLabel(discount, receipt.currency) })
      : receipt.lineItems[lineIndex].displayDiscounts[discountIndex].label;
  };
}
