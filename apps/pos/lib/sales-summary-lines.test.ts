import type { Margin, SalesFigures } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { salesSummaryLines } from './sales-summary-lines';

const margin: Margin = { costedNetMinor: 0, costMinor: 0, profitMinor: 0, marginPct: null, missingLines: 0, missingQuantity: 0 };
const figures: SalesFigures = {
  range: { from: '2026-11-17', to: '2026-11-17' },
  totals: {
    grossMinor: 952, netMinor: 800, taxMinor: 152, discountMinor: 80, refundsMinor: 0, embeddedRefundsMinor: 0,
    roundingMinor: 0, refundBasis: 'dated', grossAfterRefundsMinor: 952,
    orderCount: 1, averageMinor: 952, items: 1, margin,
  },
  payments: { rows: [{ method: 'cash', label: 'Cash', amountMinor: 952, orders: 1 }], takenMinor: 952 },
  products: [], categories: [], taxes: [],
  whereSold: { channel: [] }, cashiers: [], brands: [],
  refunds: { count: 0, amountMinor: 0, orders: 0 },
  series: [],
};

it("prints one day's summary with its payments", () => {
  expect(salesSummaryLines(figures, 'EUR', englishT)).toEqual([
    'Sales summary', '2026-11-17', 'Total €9.52', 'Orders 1', 'Average order €9.52', 'Items 1', 'Discounts €0.80',
    'Tax €1.52', 'Refunds 0 · €0.00', 'Payments', 'Cash €9.52',
  ]);
});

it('prints cancelled sales after payments, with the remaining count only when positive', () => {
  const rows = [{ code: 'T-2', amountMinor: 1234 }, { code: 'T-1', amountMinor: 50 }];
  const summary = salesSummaryLines(figures, 'EUR', englishT);
  const listed = [...summary, 'Payment cancelled T-2 €12.34', 'Payment cancelled T-1 €0.50'];
  expect(salesSummaryLines(figures, 'EUR', englishT, null, null)).toEqual(summary);
  expect(salesSummaryLines(figures, 'EUR', englishT, null, { rows, more: 0 })).toEqual(listed);
  expect(salesSummaryLines(figures, 'EUR', englishT, null, { rows, more: 3 })).toEqual([...listed, 'Payment cancelled: 3 more']);
});

it('prints a range of days as from – to', () => {
  const lines = salesSummaryLines({ ...figures, range: { from: '2026-11-10', to: '2026-11-17' } }, 'EUR', englishT);
  expect(lines[1]).toBe('2026-11-10 – 2026-11-17');
});

it('leaves out Payments with no rows, and prints the method for an empty label', () => {
  const none = salesSummaryLines({ ...figures, payments: { rows: [], takenMinor: 0 } }, 'EUR', englishT);
  expect(none).not.toContain('Payments');
  const unlabelled = { method: 'card', label: '', amountMinor: 952, orders: 1 };
  const lines = salesSummaryLines({ ...figures, payments: { rows: [unlabelled], takenMinor: 952 } }, 'EUR', englishT);
  expect(lines.slice(-2)).toEqual(['Payments', 'card €9.52']);
});

it('marks a till-only summary on the line after the title', () => {
  const lines = salesSummaryLines(figures, 'EUR', englishT, 'This till only, offline');
  expect(lines.slice(0, 3)).toEqual(['Sales summary', 'This till only, offline', '2026-11-17']);
});

it('reads every word from the catalogue and keeps every figure', () => {
  const keyT = ((key: string) => key) as AppT;
  expect(salesSummaryLines(figures, 'EUR', keyT, 'scope')).toEqual([
    'vendurepos.sales_summary.title', 'scope', '2026-11-17', 'vendurepos.sales_summary.total', 'vendurepos.sales_summary.orders',
    'vendurepos.sales_summary.average', 'vendurepos.sales_summary.items', 'vendurepos.sales_summary.discounts',
    'vendurepos.sales_summary.tax', 'vendurepos.sales_summary.refunds', 'vendurepos.sales_summary.payments', 'Cash €9.52',
  ]);
});

it('passes each figure to its line', () => {
  const t = ((key, values) => `${key}|${JSON.stringify(values ?? {})}`) as AppT;
  const lines = salesSummaryLines(figures, 'EUR', t);
  expect(lines).toContain('vendurepos.sales_summary.total|{"amount":"€9.52"}');
  expect(lines).toContain('vendurepos.sales_summary.orders|{"orders":1}');
  expect(lines).toContain('vendurepos.sales_summary.items|{"items":1}');
  expect(lines).toContain('vendurepos.sales_summary.refunds|{"refunds":0,"amount":"€0.00"}');
});
