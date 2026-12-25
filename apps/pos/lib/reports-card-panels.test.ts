import type { Margin, SalesFigures } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { cardPanel, panelCsvFileName, panelScope } from './reports-card-panels';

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

it('opens Refunds only with rows, leaves Orders on the Orders screen and opens every other panel', () => {
  const till = { refunds: { ...figures.refunds, rows: [] } };
  for (const view of [figures, till]) {
    for (const card of ['payments', 'products', 'categories', 'taxes', 'where-sold', 'brands', 'cashiers'] as const) {
      expect(cardPanel(card, view)).toBe(card);
    }
    expect(cardPanel('orders', view)).toBeNull();
  }
  expect(cardPanel('refunds', figures)).toBeNull();
  expect(cardPanel('refunds', till)).toBe('refunds');
});

it("words the scope as Print summary's period, then this till's marker", () => {
  expect(panelScope(figures, null)).toBe('2026-11-17');
  const range = { ...figures, range: { from: '2026-11-17', to: '2026-11-18' } };
  expect(panelScope(range, 'This till only, offline')).toBe('2026-11-17 – 2026-11-18 · This till only, offline');
});

it("marks a till-only panel's CSV name, and leaves the store's and unknown names unchanged", () => {
  const name = 'sales-payments-2026-11-17-2026-11-17.csv';
  expect(panelCsvFileName('payments', name, null)).toBe(name);
  expect(panelCsvFileName('payments', name, 'This till only')).toBe('sales-payments-this-till-2026-11-17-2026-11-17.csv');
  expect(panelCsvFileName('payments', 'sales-taxes-2026-11-17-2026-11-17.csv', 'This till only')).toBe('sales-taxes-2026-11-17-2026-11-17.csv');
  const channels = 'sales-channels-2026-11-17-2026-11-17.csv';
  expect(panelCsvFileName('where-sold', channels, 'This till only')).toBe('sales-channels-this-till-2026-11-17-2026-11-17.csv');
  expect(panelCsvFileName('where-sold', channels, null)).toBe(channels);
  const cashiers = 'sales-cashiers-2026-11-17-2026-11-17.csv';
  expect(panelCsvFileName('cashiers', cashiers, 'This till only')).toBe('sales-cashiers-this-till-2026-11-17-2026-11-17.csv');
  expect(panelCsvFileName('cashiers', cashiers, null)).toBe(cashiers);
  const brands = 'sales-brands-2026-11-17-2026-11-17.csv';
  expect(panelCsvFileName('brands', brands, 'This till only')).toBe('sales-brands-this-till-2026-11-17-2026-11-17.csv');
  expect(panelCsvFileName('brands', brands, null)).toBe(brands);
  const refunds = 'sales-refunds-2026-11-17-2026-11-17.csv';
  expect(panelCsvFileName('refunds', refunds, 'This till only')).toBe('sales-refunds-this-till-2026-11-17-2026-11-17.csv');
  expect(panelCsvFileName('refunds', refunds, null)).toBe(refunds);
});
