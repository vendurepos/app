import { minorUnitDigits } from '@tallyui/core';
import { csvFromCells, minorToDecimal, type SalesFigures } from '@tallyui/pos';
import type { AppT } from './app-strings';
import type { PaymentCancelled } from './store-sales';

/**
 * The Sales room's figures as CSV rows (Section, Name, Quantity, Amount), amounts as plain decimals;
 * a `scope` row after the header marks figures as this till's own, not the store's (8.1n).
 */
export function salesCsv(figures: SalesFigures, currency: string, t: AppT, scope: string | null = null, paymentCancelled: PaymentCancelled | null = null): string {
  const digits = minorUnitDigits(currency);
  const amount = (minor: number) => minorToDecimal(minor, digits);
  const { totals, refunds } = figures;
  const summary = t('vendurepos.sales_csv.summary');
  const cancelled = t('vendurepos.sales_csv.payment_cancelled');
  const more = paymentCancelled?.more ?? 0;
  return csvFromCells([
    [t('vendurepos.sales_csv.section'), t('vendurepos.sales_csv.name'), t('vendurepos.sales_csv.quantity'), t('vendurepos.sales_csv.amount')],
    ...(scope ? [[t('vendurepos.sales_csv.scope'), scope, '', '']] : []),
    [summary, t('vendurepos.sales_csv.total'), '', amount(totals.grossMinor)],
    [summary, t('vendurepos.sales_csv.net_sales'), '', amount(totals.netMinor)],
    [summary, t('vendurepos.sales_csv.orders'), totals.orderCount, ''],
    [summary, t('vendurepos.sales_csv.average'), '', amount(totals.averageMinor)],
    [summary, t('vendurepos.sales_csv.items'), totals.items, ''],
    [summary, t('vendurepos.sales_csv.discounts'), '', amount(totals.discountMinor)],
    [summary, t('vendurepos.sales_csv.tax'), '', amount(totals.taxMinor)],
    [summary, t('vendurepos.sales_csv.refunds'), refunds.count, amount(refunds.amountMinor)],
    ...figures.payments.rows.map((row) => [t('vendurepos.sales_csv.payments'), row.label || row.method, row.orders, amount(row.amountMinor)]),
    ...figures.products.map((row) => [t('vendurepos.sales_csv.products'), row.name, row.quantity, amount(row.netMinor)]),
    // TallyUI does not export its label for the category row keyed ''.
    ...figures.categories.map((row) => [t('vendurepos.sales_csv.categories'), row.key === '' ? t('vendurepos.sales_csv.uncategorised') : row.name, row.quantity, amount(row.netMinor)]),
    ...figures.taxes.map((row) => [t('vendurepos.sales_csv.taxes'), row.label, '', amount(row.taxMinor)]),
    ...(paymentCancelled?.rows.map(row => [cancelled, row.code, '', amount(row.amountMinor)]) ?? []),
    ...(more > 0 ? [[cancelled, t('vendurepos.sales_csv.payment_cancelled_more', { count: more }), more, '']] : []),
  ]);
}

/**
 * v2's `sales-<report>-<from>-<to>.csv`; the till's report is the summary.
 * With a `scope`, `-this-till` marks figures as this till's own, not the store's (8.1n).
 */
export function salesCsvFileName(figures: SalesFigures, scope: string | null = null): string {
  return `sales-summary-${scope ? 'this-till-' : ''}${figures.range.from}-${figures.range.to}.csv`;
}
