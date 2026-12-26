import { csvFromCells, type Margin, type SalesFigures } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { salesCsv, salesCsvFileName } from './sales-csv';

const margin: Margin = { costedNetMinor: 0, costMinor: 0, profitMinor: 0, marginPct: null, missingLines: 0, missingQuantity: 0 };
const figures: SalesFigures = {
  range: { from: '2026-11-18', to: '2026-11-19' },
  totals: {
    grossMinor: 1904, netMinor: 1600, taxMinor: 304, discountMinor: 80, refundsMinor: 0, embeddedRefundsMinor: 0,
    roundingMinor: 0, refundBasis: 'dated', grossAfterRefundsMinor: 1904,
    orderCount: 2, averageMinor: 952, items: 3, margin,
  },
  payments: { rows: [{ method: 'cash', label: 'Cash', amountMinor: 1904, orders: 2 }], takenMinor: 1904 },
  products: [{ key: 'mug', name: 'Tally "Fixture" Mug', quantity: 3, netMinor: 1600, margin }],
  categories: [{ key: 'kitchen', name: 'Kitchen', quantity: 3, netMinor: 1600, margin }],
  whereSold: { channel: [] }, cashiers: [], brands: [],
  taxes: [{ key: 'std', ratePpm: 190000, label: 'VAT 19%', taxMinor: 304, netMinor: 1600 }],
  refunds: { count: 1, amountMinor: 952, orders: 1 },
  series: [],
};

it('writes the summary, payments, products, categories and taxes as plain decimals', () => {
  expect(salesCsv(figures, 'EUR', englishT)).toBe([
    '"Section","Name","Quantity","Amount"',
    '"Summary","Total","","19.04"',
    '"Summary","Net sales","","16.00"',
    '"Summary","Orders","2",""',
    '"Summary","Average order","","9.52"',
    '"Summary","Items","3",""',
    '"Summary","Discounts","","0.80"',
    '"Summary","Tax","","3.04"',
    '"Summary","Refunds","1","9.52"',
    '"Payments","Cash","2","19.04"',
    '"Products","Tally ""Fixture"" Mug","3","16.00"',
    '"Categories","Kitchen","3","16.00"',
    '"Taxes","VAT 19%","","3.04"',
  ].join('\r\n'));
});

it('appends cancelled sales and the remaining count, passing codes through csvFromCells', () => {
  const rows = [{ code: 'T-2', amountMinor: 1234 }, { code: '=1+1', amountMinor: 50 }];
  const csv = salesCsv(figures, 'EUR', englishT);
  const listed = [csv, '"Payment cancelled","T-2","","12.34"', csvFromCells([['Payment cancelled', '=1+1', '', '0.50']])].join('\r\n');
  expect(salesCsv(figures, 'EUR', englishT, null, null)).toBe(csv);
  expect(salesCsv(figures, 'EUR', englishT, null, { rows, more: 0 })).toBe(listed);
  expect(salesCsv(figures, 'EUR', englishT, null, { rows, more: 3 })).toBe(listed + '\r\n"Payment cancelled","3 more","3",""');
});

it('reads every word from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  const lines = salesCsv({ ...figures, categories: [...figures.categories, { key: '', name: '', quantity: 1, netMinor: 300, margin }] }, 'EUR', keyT, 'This till only').split('\r\n');
  expect(lines).toEqual([
    '"vendurepos.sales_csv.section","vendurepos.sales_csv.name","vendurepos.sales_csv.quantity","vendurepos.sales_csv.amount"',
    '"vendurepos.sales_csv.scope","This till only","",""',
    '"vendurepos.sales_csv.summary","vendurepos.sales_csv.total","","19.04"',
    '"vendurepos.sales_csv.summary","vendurepos.sales_csv.net_sales","","16.00"',
    '"vendurepos.sales_csv.summary","vendurepos.sales_csv.orders","2",""',
    '"vendurepos.sales_csv.summary","vendurepos.sales_csv.average","","9.52"',
    '"vendurepos.sales_csv.summary","vendurepos.sales_csv.items","3",""',
    '"vendurepos.sales_csv.summary","vendurepos.sales_csv.discounts","","0.80"',
    '"vendurepos.sales_csv.summary","vendurepos.sales_csv.tax","","3.04"',
    '"vendurepos.sales_csv.summary","vendurepos.sales_csv.refunds","1","9.52"',
    '"vendurepos.sales_csv.payments","Cash","2","19.04"',
    '"vendurepos.sales_csv.products","Tally ""Fixture"" Mug","3","16.00"',
    '"vendurepos.sales_csv.categories","Kitchen","3","16.00"',
    '"vendurepos.sales_csv.categories","vendurepos.sales_csv.uncategorised","1","3.00"',
    '"vendurepos.sales_csv.taxes","VAT 19%","","3.04"',
  ]);
});

it('writes the uncategorised category row as Uncategorised', () => {
  const categories = [
    { key: '3', name: 'Gifts', quantity: 2, netMinor: 800, margin },
    { key: '', name: '', quantity: 1, netMinor: 300, margin },
  ];
  const lines = salesCsv({ ...figures, categories }, 'EUR', englishT).split('\r\n');
  expect(lines.filter((line) => line.startsWith('"Categories"'))).toEqual([
    '"Categories","Gifts","2","8.00"',
    '"Categories","Uncategorised","1","3.00"',
  ]);
});

it('names the file sales-summary-<from>-<to>.csv', () => {
  expect(salesCsvFileName(figures)).toBe('sales-summary-2026-11-18-2026-11-19.csv');
});

it('writes a zero-decimal currency without a fraction', () => {
  const yen = { ...figures, totals: { ...figures.totals, grossMinor: 1200 } };
  expect(salesCsv(yen, 'JPY', englishT).split('\r\n')[1]).toBe('"Summary","Total","","1200"');
});

it('marks a till-only export with a Scope row after the header', () => {
  const marked = salesCsv(figures, 'EUR', englishT, 'This till only').split('\r\n');
  expect(marked[1]).toBe('"Scope","This till only","",""');
  expect(marked.filter((_, i) => i !== 1)).toEqual(salesCsv(figures, 'EUR', englishT).split('\r\n'));
});

it('names a till-only file sales-summary-this-till-<from>-<to>.csv', () => {
  expect(salesCsvFileName(figures, 'This till only')).toBe('sales-summary-this-till-2026-11-18-2026-11-19.csv');
});
