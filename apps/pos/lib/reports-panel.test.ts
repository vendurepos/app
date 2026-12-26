import { describe, expect, it, vi } from 'vitest';
import type { SalesFigures } from '@tallyui/pos';
import type { SalesReportV2, SalesReportV3 } from './sales-report';
import { reportsView, storeAnswer, type Spread, type StoreSales } from './store-sales';
import { categoriesHelp, paymentCancelledLines } from './reports-panel';
import { englishT } from './__fixtures__/app-t-en';

vi.mock('react-native', () => ({ Platform: { OS: 'web' }, ScrollView: () => null, View: () => null }));
vi.mock('@tallyui/components', () => ({}));
vi.mock('./till-sales-hero', () => ({ TillSalesHero: () => null }));
vi.mock('./use-store-sales', () => ({ useStoreSales: () => ({ status: 'loading' }) }));
vi.mock('./use-fresh-list', () => ({ useFreshList: () => [] }));

const DAY = { from: '2026-11-20', to: '2026-11-20' };
const BEFORE = { from: '2026-11-19', to: '2026-11-19' };
const V2: SalesReportV2 = {
  version: 2, timezone: 'UTC', currencyCode: 'EUR', registerId: null, cashierId: null,
  from: '2026-11-20T00:00:00.000Z', to: '2026-11-21T00:00:00.000Z',
  orders: { count: 1, salesMinor: 952, taxMinor: 0, discountsMinor: 0, itemCount: 1 },
  refunds: { count: 0, totalMinor: 0, orderCount: 0 }, byMethod: [], byDay: [], byHour: [], products: [], productsTruncated: false, taxes: [],
};
const V3: SalesReportV3 = {
  ...V2, version: 3, orders: { ...V2.orders, medianMinor: 952, largestMinor: 952 },
  categories: [{ collectionId: '2', name: 'Drinkware', quantity: 1, salesMinor: 952 }],
};
const viewOf = (store: StoreSales) => {
  const spread: Spread = { current: { medianMinor: 0, largestMinor: 0 }, comparison: undefined };
  return reportsView(store, () => ({ figures: {} as SalesFigures, hourly: null, spread }), [], englishT);
};
const answer = (report: SalesReportV2 | SalesReportV3) =>
  storeAnswer({ status: 'ok', report }, { status: 'ok', report }, DAY, BEFORE, true);

describe('paymentCancelledLines', () => {
  it('formats the sale in the till currency', () => {
    const eur = { rows: [{ code: 'T-1', amountMinor: 1234 }], more: 0 };
    const jpy = { rows: [{ code: 'T-1', amountMinor: 1200 }], more: 0 };
    expect(paymentCancelledLines({ paymentCancelled: eur }, 'EUR', englishT)).toEqual(['Payment cancelled · T-1 · €12.34']);
    expect(paymentCancelledLines({ paymentCancelled: jpy }, 'JPY', englishT)).toEqual(['Payment cancelled · T-1 · ¥1,200']);
  });

  it('keeps the order and ends with the remaining count', () => {
    const rows = [{ code: 'T-2', amountMinor: 1234 }, { code: 'T-1', amountMinor: 50 }];
    expect(paymentCancelledLines({ paymentCancelled: { rows, more: 3 } }, 'EUR', englishT)).toEqual([
      'Payment cancelled · T-2 · €12.34', 'Payment cancelled · T-1 · €0.50', 'Payment cancelled · 3 more',
    ]);
  });

  it('shows all 20 listed sales and one line for the other three', () => {
    const orders = Array.from({ length: 20 }, (_, i) => ({ code: `T-${23 - i}`, amountMinor: 1234 }));
    const view = viewOf(answer({ ...V3, notPaid: { orderCount: 23, orders } }));
    expect(paymentCancelledLines(view, 'EUR', englishT)).toEqual([
      ...orders.map(row => `Payment cancelled · ${row.code} · €12.34`), 'Payment cancelled · 3 more',
    ]);
  });

  it('has no lines without cancelled payments', () => {
    expect(paymentCancelledLines({ paymentCancelled: null }, 'EUR', englishT)).toEqual([]);
  });
});

describe('categoriesHelp (8.1q)', () => {
  it('a v3 store answer shows the Categories card and its help line', () => {
    const view = viewOf(answer(V3));
    expect(view.hide).not.toContain('categories');
    expect(categoriesHelp(view, englishT)).toBe('Categories: a product in several collections counts in each.');
  });

  it('a v2 store answer hides the card and has no help line', () => {
    const view = viewOf(answer(V2));
    expect(view.hide).toContain('categories');
    expect(categoriesHelp(view, englishT)).toBeNull();
  });

  it('the till view has no help line', () => {
    for (const status of ['loading', 'offline', 'forbidden', 'unsupported', 'error'] as const) {
      expect(categoriesHelp(viewOf({ status }), englishT)).toBeNull();
    }
  });
});
