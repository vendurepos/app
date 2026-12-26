import { formatMoney } from '@tallyui/core';
import type { SalesFigures } from '@tallyui/pos';
import type { AppT } from './app-strings';
import type { PaymentCancelled } from './store-sales';

/**
 * The lines of v2's Reports "Print summary" for the shown period (CHECKLIST 8.1), plain text for printLines;
 * a `scope` line after the title marks figures as this till's own, not the store's (8.1n).
 */
export function salesSummaryLines(figures: SalesFigures, currency: string, t: AppT, scope: string | null = null, paymentCancelled: PaymentCancelled | null = null): string[] {
  const money = (minor: number) => formatMoney({ amount: minor, currency }) ?? '';
  const { range, totals, refunds, payments } = figures;
  const lines = [
    t('vendurepos.sales_summary.title'),
    ...(scope ? [scope] : []),
    range.from === range.to ? range.from : `${range.from} – ${range.to}`,
    t('vendurepos.sales_summary.total', { amount: money(totals.grossMinor) }),
    t('vendurepos.sales_summary.orders', { orders: totals.orderCount }),
    t('vendurepos.sales_summary.average', { amount: money(totals.averageMinor) }),
    t('vendurepos.sales_summary.items', { items: totals.items }),
    t('vendurepos.sales_summary.discounts', { amount: money(totals.discountMinor) }),
    t('vendurepos.sales_summary.tax', { amount: money(totals.taxMinor) }),
    t('vendurepos.sales_summary.refunds', { refunds: refunds.count, amount: money(refunds.amountMinor) }),
  ];
  if (payments.rows.length > 0) {
    lines.push(t('vendurepos.sales_summary.payments'), ...payments.rows.map((row) => `${row.label || row.method} ${money(row.amountMinor)}`));
  }
  if (paymentCancelled) {
    for (const { code, amountMinor } of paymentCancelled.rows) lines.push(t('vendurepos.sales_summary.payment_cancelled', { code, amount: money(amountMinor) }));
    if (paymentCancelled.more > 0) lines.push(t('vendurepos.sales_summary.payment_cancelled_more', { count: paymentCancelled.more }));
  }
  return lines;
}
