import { describe, expect, it, vi } from 'vitest';
import { refundRowAmount, type SalesFigures } from '@tallyui/pos';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { cardPanel } from './reports-card-panels';
import type { SalesReportOutcome, SalesReportV2, SalesReportV4, SalesReportV5, SalesReportV6, SalesReportV7 } from './sales-report';
import { NO_MARGIN, refundRowsOf, reportsView, shownStore, storeAnswer, storeHourly, storeSalesFigures, type Spread, type StoreSales } from './store-sales';

const DAY = { from: '2026-11-20', to: '2026-11-20' };
const BEFORE = { from: '2026-11-19', to: '2026-11-19' };
const EMPTY = {
  version: 2 as const, timezone: 'UTC', currencyCode: 'EUR', registerId: null, cashierId: null,
  refunds: { count: 0, totalMinor: 0, orderCount: 0 }, byMethod: [], byDay: [], byHour: [], products: [], productsTruncated: false, taxes: [],
};
// 2026-11-20 in UTC. orders.taxMinor (620) is one cent off the tax rows' 621 on purpose.
const REPORT: SalesReportV2 = {
  ...EMPTY, from: '2026-11-20T00:00:00.000Z', to: '2026-11-21T00:00:00.000Z',
  orders: { count: 3, salesMinor: 4521, taxMinor: 620, discountsMinor: 150, itemCount: 5 },
  refunds: { count: 1, totalMinor: 952, orderCount: 1 },
  byMethod: [
    { method: 'card', salesMinor: 2569, refundsMinor: 0, orderCount: 2, refundCount: 0 },
    { method: 'cash', salesMinor: 1952, refundsMinor: 0, orderCount: 1, refundCount: 0 },
    { method: 'voucher', salesMinor: 0, refundsMinor: 952, orderCount: 0, refundCount: 1 },
  ],
  byDay: [{ day: '2026-11-20', orderCount: 3, salesMinor: 4521, refundsMinor: 952 }],
  byHour: [
    { hour: '2026-11-20T09', orderCount: 1, salesMinor: 1952, refundsMinor: 0 },
    { hour: '2026-11-20T14', orderCount: 2, salesMinor: 2569, refundsMinor: 952 },
  ],
  products: [
    { productVariantId: '7', sku: 'TOTE', name: 'Tote', quantity: 3, salesMinor: 2767 },
    { productVariantId: '1', sku: 'TALLY-MUG', name: 'Tally Fixture Mug', quantity: 2, salesMinor: 1904 },
  ],
  taxes: [
    { description: '7%', ratePercent: 7, baseMinor: 1000, taxMinor: 70 },
    { description: '19%', ratePercent: 19, baseMinor: 2900, taxMinor: 551 },
  ],
};
// 2026-11-19: one order.
const COMPARE: SalesReportV2 = {
  ...EMPTY, from: '2026-11-19T00:00:00.000Z', to: '2026-11-20T00:00:00.000Z',
  orders: { count: 1, salesMinor: 1000, taxMinor: 160, discountsMinor: 0, itemCount: 1 },
  taxes: [{ description: '19%', ratePercent: 19, baseMinor: 840, taxMinor: 160 }],
  byHour: [{ hour: '2026-11-19T09', orderCount: 1, salesMinor: 1000, refundsMinor: 0 }],
  byDay: [{ day: '2026-11-19', orderCount: 1, salesMinor: 1000, refundsMinor: 0 }],
};

describe('storeSalesFigures', () => {
  it('maps the v2 report to SalesFigures in exact cents', () => {
    const figures = storeSalesFigures(REPORT, COMPARE, DAY, BEFORE);
    expect(figures.whereSold.channel).toEqual([{ key: 'store', amountMinor: 4521, orders: 3, share: 1 }]);
    expect(figures).toMatchObject({ cashiers: [], brands: [] });
    expect(figures.totals).toEqual({ grossMinor: 4521, netMinor: 3900, taxMinor: 621, discountMinor: 150, refundsMinor: 952,
      embeddedRefundsMinor: 0, roundingMinor: 0, refundBasis: 'dated', grossAfterRefundsMinor: 3569, orderCount: 3,
      averageMinor: 1507, items: 5, margin: NO_MARGIN });
    expect('medianMinor' in figures.totals).toBe(false);
    expect('largestMinor' in figures.totals).toBe(false);
    expect(figures.products).toEqual([
      { key: '7', name: 'Tote', quantity: 3, netMinor: 2767, margin: NO_MARGIN },
      { key: '1', name: 'Tally Fixture Mug', quantity: 2, netMinor: 1904, margin: NO_MARGIN },
    ]);
    expect(figures.taxes).toEqual([
      { key: '[190000,"19%"]', ratePpm: 190000, label: '19%', taxMinor: 551, netMinor: 2900 },
      { key: '[70000,"7%"]', ratePpm: 70000, label: '7%', taxMinor: 70, netMinor: 1000 },
    ]);
    expect(figures.refunds).toEqual({ count: 1, amountMinor: 952, orders: 1 });
    expect(figures.categories).toEqual([]);
    expect(figures.range).toEqual(DAY);
    expect(figures.comparison?.range).toEqual(BEFORE);
    expect(figures.comparison?.totals).toMatchObject({ grossMinor: 1000, taxMinor: 160, netMinor: 840, averageMinor: 1000, items: 1,
      grossAfterRefundsMinor: 1000 });
  });

  it('omits the store channel only when there are no orders, not when gross is zero', () => {
    const report = { ...REPORT, orders: { ...REPORT.orders, salesMinor: 0 } };
    expect(storeSalesFigures(report, null, DAY, BEFORE).whereSold.channel).toEqual([{ key: 'store', amountMinor: 0, orders: 3, share: 0 }]);
    report.orders.count = 0;
    expect(storeSalesFigures(report, null, DAY, BEFORE).whereSold.channel).toEqual([]);
  });

  // A v6 answer: POS gross 1000 over 2 orders, and 2 online orders of 3000.
  const V6: SalesReportV6 = {
    ...REPORT, version: 6, orders: { ...REPORT.orders, count: 2, salesMinor: 1000, medianMinor: 0, largestMinor: null }, categories: [],
    cashRounding: { salesMinor: 0, orderCount: 0, unexplainedOrderCount: 0, refundedMinor: 0, refundCount: 0, netMinor: 0 },
    cashiers: [], brands: [], online: { orderCount: 2, salesMinor: 3000 },
  };

  it('a v6 report adds an Online row after In store, with shares of the card\'s own total', () => {
    const figures = storeSalesFigures(V6, null, DAY, BEFORE);
    expect(figures.whereSold.channel).toEqual([
      { key: 'store', amountMinor: 1000, orders: 2, share: 0.25 },
      { key: 'online', amountMinor: 3000, orders: 2, share: 0.75 },
    ]);
    expect(figures.totals).toMatchObject({ grossMinor: 1000, orderCount: 2 });
  });

  it('no Online row when v6 says online is null', () => {
    expect(storeSalesFigures({ ...V6, online: null }, null, DAY, BEFORE).whereSold.channel)
      .toEqual([{ key: 'store', amountMinor: 1000, orders: 2, share: 1 }]);
  });

  it('no Online row when v6 counts no online orders', () => {
    expect(storeSalesFigures({ ...V6, online: { orderCount: 0, salesMinor: 0 } }, null, DAY, BEFORE).whereSold.channel)
      .toEqual([{ key: 'store', amountMinor: 1000, orders: 2, share: 1 }]);
  });

  it('a period with online orders and no POS sale shows only the Online row', () => {
    const report: SalesReportV6 = { ...V6, orders: { ...V6.orders, count: 0, salesMinor: 0 } };
    expect(storeSalesFigures(report, null, DAY, BEFORE).whereSold.channel).toEqual([{ key: 'online', amountMinor: 3000, orders: 2, share: 1 }]);
  });

  // v7's rows as the plugin sends them, oldest first: 952 + 500 = 1452.
  type Row = NonNullable<SalesReportV7['refundRows']>[number];
  const FIRST: Row = { kind: 'refund', id: '1', orderId: '11', orderCode: 'T-11', reason: 'Damaged', amountMinor: 952, at: '2026-11-20T09:00:00.000Z' };
  const SECOND: Row = { ...FIRST, id: '2', orderId: '12', orderCode: 'T-12', reason: 'Too big', amountMinor: 500, at: '2026-11-20T14:00:00.000Z' };
  const v7 = (refundRows: unknown, count = 2, totalMinor = 1452) =>
    ({ ...V6, version: 7, refunds: { count, totalMinor, orderCount: count }, refundRows }) as SalesReportV7;

  it('(s1) two refunds, both in the figures: the panel, newest first, with both amounts and the total of the card', () => {
    const report = v7([FIRST, SECOND]);
    const { refunds } = storeSalesFigures(report, null, DAY, BEFORE);
    expect(refunds).toStrictEqual({ count: 2, amountMinor: 1452, orders: 2, rows: [
      { id: '2', orderId: '12', orderReference: 'T-12', at: '2026-11-20T14:00:00.000Z', amountMinor: 500, reason: 'Too big' },
      { id: '1', orderId: '11', orderReference: 'T-11', at: '2026-11-20T09:00:00.000Z', amountMinor: 952, reason: 'Damaged' },
    ] });
    expect(cardPanel('refunds', { refunds })).toBe('refunds');
    expect(report.refundRows).toEqual([FIRST, SECOND]);
  });

  it('(s2) no refund: the panel with no rows', () => {
    const { refunds } = storeSalesFigures(v7([], 0, 0), null, DAY, BEFORE);
    expect(refunds).toStrictEqual({ count: 0, amountMinor: 0, orders: 0, rows: [] });
    expect(cardPanel('refunds', { refunds })).toBe('refunds');
  });

  // The store saw the failure after the last refund, and sends the correction with its refund's id.
  const reversed = (row: Row, amountMinor = -row.amountMinor, at = '2026-11-20T15:00:00.000Z'): Row => ({ ...row, kind: 'correction', amountMinor, at });
  const shownFirst = { id: '1', orderId: '11', orderReference: 'T-11', at: FIRST.at, amountMinor: 952, reason: 'Damaged' };
  const shownSecond = { id: '2', orderId: '12', orderReference: 'T-12', at: SECOND.at, amountMinor: 500, reason: 'Too big' };
  const shownReversed = { kind: 'correction', at: '2026-11-20T15:00:00.000Z' };
  it.each<[string, Row[], number, number, object[]]>([
    ['(r1) a refund and the correction of another', [FIRST, reversed(SECOND)], 1, 452,
      [{ ...shownSecond, ...shownReversed, id: 'correction-2', amountMinor: -500 }, shownFirst]],
    ['(r2) only a correction', [reversed(FIRST, -1000)], 0, -1000, [{ ...shownFirst, ...shownReversed, id: 'correction-1', amountMinor: -1000 }]],
    ['(r3) a refund and its own correction, with one id', [FIRST, reversed(FIRST)], 1, 0,
      [{ ...shownFirst, ...shownReversed, id: 'correction-1', amountMinor: -952 }, shownFirst]],
    ['(r4) two refunds and two corrections', [FIRST, reversed(FIRST, -952, '2026-11-20T10:00:00.000Z'), SECOND, reversed({ ...SECOND, id: '3' }, -200)], 2, 300,
      [{ ...shownSecond, ...shownReversed, id: 'correction-3', amountMinor: -200 }, shownSecond,
        { ...shownFirst, kind: 'correction', id: 'correction-1', at: '2026-11-20T10:00:00.000Z', amountMinor: -952 }, shownFirst]],
  ])('%s: the panel, newest first, and the rows add up to the card', (_name, refundRows, count, totalMinor, rows) => {
    const figures = storeSalesFigures(v7(refundRows, count, totalMinor), null, DAY, BEFORE);
    expect(figures.refunds).toStrictEqual({ count, amountMinor: totalMinor, orders: count, rows });
    expect(figures.refunds.rows!.reduce((sum, row) => sum + refundRowAmount(row)!, 0)).toBe(totalMinor);
    expect(cardPanel('refunds', figures)).toBe('refunds');
  });

  it.each([['0 - 0', 0 - 0], ['-0', -0]])('(r11) a correction of %s: the panel, with an amount of 0', (_name, amountMinor) => {
    const { refunds } = storeSalesFigures(v7([reversed(FIRST, amountMinor)], 0, 0), null, DAY, BEFORE);
    expect(refunds).toMatchObject({ count: 0, amountMinor: 0, rows: [{ id: 'correction-1', kind: 'correction' }] });
    expect(refunds.rows!.map(refundRowAmount)).toStrictEqual([0]);
    expect(cardPanel('refunds', { refunds })).toBe('refunds');
  });

  it.each<[string, unknown, number, number]>([
    ['(r5) the same correction twice', [reversed(FIRST), reversed(FIRST)], 0, -1904],
    ['(r6) a correction above zero', [reversed(FIRST, 952)], 0, 952],
    ['(r8) a correction counted as a refund', [FIRST, reversed(SECOND)], 2, 452],
    ['(r9) a correction left out of the total', [FIRST, reversed(SECOND)], 1, 952],
    ['(r10) a correction with an empty id', [FIRST, { ...reversed(SECOND), id: '' }], 1, 452],
    ['(r10) a correction with a bad date', [FIRST, { ...reversed(SECOND), at: 'yesterday' }], 1, 452],
    ['(r10) a correction with no order code', [FIRST, { ...reversed(SECOND), orderCode: null }], 1, 452],
    ['(r10) a correction with a fraction', [FIRST, reversed(SECOND, -500.5)], 1, 451.5],
    ['(s5) a refund row with a minus', [FIRST, { ...SECOND, amountMinor: -500 }], 2, 452],
    ['(s6) the list left out', null, 501, 1452],
    ['(s7) one row missing', [FIRST, SECOND], 3, 1452],
    ['(s8) the sum differs by 1', [FIRST, SECOND], 2, 1453],
    ['(s9) the same id twice', [FIRST, { ...SECOND, id: '1' }], 2, 1452],
    ['(s10) not an array', { 0: FIRST, length: 1 }, 1, 952],
    ['(s10) a null row', [FIRST, null], 2, 952],
    ['(s10) an unknown kind', [FIRST, { ...SECOND, kind: 'void' }], 2, 1452],
    ['(s10) a bad date', [FIRST, { ...SECOND, at: 'yesterday' }], 2, 1452],
    ['(s10) a date that is not text', [FIRST, { ...SECOND, at: 1795183200000 }], 2, 1452],
    ['(s10) a fraction', [{ ...FIRST, amountMinor: 951.5 }, { ...SECOND, amountMinor: 500.5 }], 2, 1452],
    ['(s10) an empty id', [FIRST, { ...SECOND, id: '' }], 2, 1452],
    ['(s10) an empty order id', [FIRST, { ...SECOND, orderId: '' }], 2, 1452],
    ['(s10) no order code', [FIRST, { ...SECOND, orderCode: null }], 2, 1452],
  ])('%s: Orders, no rows, and the figures as they are', (_name, refundRows, count, totalMinor) => {
    const figures = storeSalesFigures(v7(refundRows, count, totalMinor), null, DAY, BEFORE);
    expect(figures.refunds).toStrictEqual({ count, amountMinor: totalMinor, orders: count });
    expect(figures.totals).toMatchObject({ grossMinor: 1000, refundsMinor: totalMinor, grossAfterRefundsMinor: 1000 - totalMinor });
    expect(cardPanel('refunds', figures)).toBeNull();
  });

  it('(s11) no reason: the panel, with reason absent', () => {
    const rows = refundRowsOf(v7([{ ...FIRST, reason: null }, { ...SECOND, reason: '' }]));
    expect(rows).toHaveLength(2);
    for (const row of rows!) expect(row).not.toHaveProperty('reason');
  });

  it('(s15) a correction in the comparison period only: the panel', () => {
    const compare = v7([{ ...FIRST, kind: 'correction', amountMinor: -1000 }], 0, -1000);
    const figures = storeSalesFigures(v7([FIRST, SECOND]), compare, DAY, BEFORE);
    expect(figures.refunds.rows?.map((row) => row.id)).toEqual(['2', '1']);
    expect(cardPanel('refunds', figures)).toBe('refunds');
    expect(figures.comparison?.totals.refundsMinor).toBe(-1000);
  });

  it('takes the tax headline from the sum of tax rows, not orders.taxMinor', () => {
    const { totals } = storeSalesFigures(REPORT, null, DAY, BEFORE);
    expect(totals.taxMinor).toBe(621);
    expect(totals.taxMinor).toBe(REPORT.taxes.reduce((sum, row) => sum + row.taxMinor, 0));
    expect(totals.taxMinor).not.toBe(REPORT.orders.taxMinor);
  });

  it('maps byMethod to payment rows by order count, leaving out refund-only methods', () => {
    const { payments } = storeSalesFigures(REPORT, null, DAY, BEFORE);
    expect(payments.rows).toEqual([
      { method: 'card', label: '', amountMinor: 2569, orders: 2 },
      { method: 'cash', label: '', amountMinor: 1952, orders: 1 },
    ]);
    expect(payments.takenMinor).toBe(4521);
  });

  it('fills every day of the range, zero where the store had no sale', () => {
    const week = { from: '2026-11-16', to: '2026-11-20' };
    const report = { ...REPORT, byDay: [
      { day: '2026-11-17', orderCount: 1, salesMinor: 800, refundsMinor: 0 },
      { day: '2026-11-20', orderCount: 3, salesMinor: 4521, refundsMinor: 952 },
    ] };
    const { series } = storeSalesFigures(report, null, week, week);
    expect(series.map((point) => point.day)).toEqual(['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20']);
    expect(series.map((point) => point.grossMinor)).toEqual([0, 800, 0, 0, 4521]);
    expect(series.map((point) => point.orderCount)).toEqual([0, 1, 0, 0, 3]);
  });
});

describe('storeHourly', () => {
  it('puts byHour into 24 bars for one day and its comparison, and none for a week', () => {
    const report = { ...REPORT, byHour: [...REPORT.byHour, { hour: '2026-11-21T09', orderCount: 1, salesMinor: 500, refundsMinor: 0 }] };
    const hourly = storeHourly(report, COMPARE, DAY, BEFORE, true)!;
    expect(hourly.hours).toHaveLength(24);
    expect(hourly.hours[9]).toBe(1952);
    expect(hourly.hours[14]).toBe(2569);
    expect(hourly.hours.filter((_, hour) => hour !== 9 && hour !== 14).every((value) => value === 0)).toBe(true);
    expect(hourly.compareHours).toHaveLength(24);
    expect(hourly.compareHours[9]).toBe(1000);
    expect(hourly.compareHours.reduce((sum, value) => sum + value, 0)).toBe(1000);
    expect(storeHourly(report, COMPARE, DAY, BEFORE, false)).toBeNull();
  });

  it('gives no comparison without a comparison report', () => {
    expect('comparison' in storeSalesFigures(REPORT, null, DAY, BEFORE)).toBe(false);
    expect(storeHourly(REPORT, null, DAY, BEFORE, true)!.compareHours).toEqual(Array(24).fill(0));
  });
});

describe('reportsView', () => {
  const STORE = storeSalesFigures(REPORT, COMPARE, DAY, BEFORE);
  const TILL_FIGURES = { ...STORE, totals: { ...STORE.totals, grossMinor: 999_999, medianMinor: 333_333, largestMinor: 666_666 } } as SalesFigures;
  const TILL_SPREAD: Spread = { current: { medianMinor: 333_333, largestMinor: 666_666 }, comparison: undefined };
  const TILL_OPTIONS = [{ value: 'all', label: 'All' }, { value: 'applied', label: 'Synced' }, { value: 'pending', label: 'Waiting to sync' }];
  const tillFn = () => vi.fn(() => ({ figures: TILL_FIGURES, hourly: null, spread: TILL_SPREAD }));

  it('reads the captions and the store status option from the catalogue', () => {
    const keyT = ((key: string) => key) as AppT;
    const store = reportsView({ status: 'ok', figures: STORE, hourly: null }, tillFn(), TILL_OPTIONS, keyT);
    expect(store.statusOptions).toEqual([{ value: 'all', label: 'vendurepos.store_sales.status_all' }]);
    expect(reportsView({ status: 'offline' }, tillFn(), TILL_OPTIONS, keyT).tillOnly).toBe('vendurepos.store_sales.till_only_offline');
    expect(reportsView({ status: 'forbidden' }, tillFn(), TILL_OPTIONS, keyT).tillOnly).toBe('vendurepos.store_sales.till_only');
  });

  it('store mode hides categories, the hero spread and the sync statuses, and never reads the till', () => {
    const till = tillFn();
    const hourly = storeHourly(REPORT, COMPARE, DAY, BEFORE, true);
    const view = reportsView({ status: 'ok', figures: STORE, hourly }, till, TILL_OPTIONS, englishT);
    expect(view.figures).toBe(STORE);
    expect(view.hourly).toBe(hourly);
    expect(till).not.toHaveBeenCalled();
    expect(view.storeWide).toBe(true);
    expect(view.hide).toEqual(['brands', 'cashiers', 'categories']);
    expect(view.statusOptions).toEqual([{ value: 'all', label: 'All' }]);
    expect(view.spread).toBeNull();
    expect(view.tillOnly).toBeNull();
    const text = JSON.stringify(view);
    for (const sentinel of ['999999', '333333', '666666']) expect(text).not.toContain(sentinel);
  });

  it('shows cancelled payments only with the store figures', () => {
    const paymentCancelled = { rows: [{ code: 'T-1', amountMinor: 1234 }], more: 3 };
    const store = { status: 'ok' as const, figures: STORE, hourly: null };
    expect(reportsView({ ...store, paymentCancelled }, tillFn(), TILL_OPTIONS, englishT).paymentCancelled).toEqual(paymentCancelled);
    expect(reportsView(store, tillFn(), TILL_OPTIONS, englishT).paymentCancelled).toBeNull();
    for (const status of ['offline', 'error', 'forbidden', 'unsupported', 'loading'] as const) {
      expect(reportsView({ status }, tillFn(), TILL_OPTIONS, englishT).paymentCancelled).toBeNull();
    }
  });

  it('store mode shows the Cashiers and Brands cards only for a v5 answer', () => {
    expect(reportsView({ status: 'ok', figures: STORE, hourly: null, categories: true, cashiers: true, brands: true }, tillFn(), TILL_OPTIONS, englishT).hide).toEqual([]);
    expect(reportsView({ status: 'ok', figures: STORE, hourly: null, categories: true, cashiers: true }, tillFn(), TILL_OPTIONS, englishT).hide).toEqual(['brands']);
    expect(reportsView({ status: 'ok', figures: STORE, hourly: null, categories: true }, tillFn(), TILL_OPTIONS, englishT).hide).toEqual(['brands', 'cashiers']);
  });

  it('offline and failed answers show the till with This till only, offline', () => {
    for (const status of ['offline', 'error'] as const) {
      const view = reportsView({ status } as StoreSales, tillFn(), TILL_OPTIONS, englishT);
      expect(view.figures).toBe(TILL_FIGURES);
      expect(view.spread).toBe(TILL_SPREAD);
      expect(view.storeWide).toBe(false);
      expect(view.tillOnly).toBe('This till only, offline');
      expect(view.hide).toEqual([]);
      expect(view.statusOptions).toBe(TILL_OPTIONS);
    }
  });

  it('a 403 or a plugin without v2 shows the till with This till only', () => {
    for (const status of ['forbidden', 'unsupported', 'loading'] as const) {
      const view = reportsView({ status } as StoreSales, tillFn(), TILL_OPTIONS, englishT);
      expect(view.figures).toBe(TILL_FIGURES);
      expect(view.tillOnly).toBe('This till only');
      expect(view.hide).toEqual([]);
    }
  });
});

describe('shownStore', () => {
  const ok: StoreSales = { status: 'ok', figures: storeSalesFigures(REPORT, COMPARE, DAY, BEFORE), hourly: null };

  it('shows store figures only for the query they answered', () => {
    expect(shownStore(ok, 'k', 'k')).toBe(ok);
    expect(shownStore(ok, 'k', 'other')).toEqual({ status: 'loading' });
    expect(shownStore(ok, null, 'k')).toEqual({ status: 'loading' });
    expect(shownStore({ status: 'offline' }, null, 'k')).toEqual({ status: 'offline' });
  });
});

describe('storeAnswer', () => {
  const okReport = { status: 'ok' as const, report: REPORT };
  const okCompare = { status: 'ok' as const, report: COMPARE };
  const failed = { status: 'error' as const, message: 'HTTP 500' };
  const answer = (a: SalesReportOutcome, b: SalesReportOutcome) => storeAnswer(a, b, DAY, BEFORE, true);

  it('turns two ok answers into the store figures, and a refusal wins over a failure', () => {
    const ok = answer(okReport, okCompare);
    expect(ok.status).toBe('ok');
    expect(ok.status === 'ok' && ok.figures.totals.grossMinor).toBe(4521);
    expect(answer({ status: 'forbidden' }, failed)).toEqual({ status: 'forbidden' });
    expect(answer({ status: 'unsupported' }, failed)).toEqual({ status: 'unsupported' });
    expect(answer(okReport, failed)).toEqual({ status: 'error' });
  });

  it.each([[1, 1, 0], [23, 20, 3], [0, 1, 0]])('keeps cancelled orders separate from figures (%i total, %i listed, %i more)', (orderCount, listed, more) => {
    const rows = Array.from({ length: listed }, (_, i) => ({ code: `T-${listed - i}`, amountMinor: 1234 + i }));
    const current = { ...REPORT, notPaid: { orderCount, orders: rows } };
    const result = answer({ status: 'ok', report: current }, okCompare);
    expect(result).toStrictEqual({ ...answer(okReport, okCompare), paymentCancelled: { rows, more } });
  });

  it('omits cancelled payments for missing or empty lists and ignores comparison cancellations', () => {
    const previous = { ...COMPARE, notPaid: { orderCount: 1, orders: [{ code: 'T-1', amountMinor: 1234 }] } };
    for (const current of [REPORT, { ...REPORT, notPaid: { orderCount: 1 } }, { ...REPORT, notPaid: { orderCount: 0, orders: [] } }]) {
      const result = answer({ status: 'ok', report: current }, { status: 'ok', report: previous });
      expect(result.status).toBe('ok');
      expect(result).not.toHaveProperty('paymentCancelled');
    }
  });

  it('marks cashiers for a v5 answer and not for a v4 one', () => {
    const v4: SalesReportV4 = { ...REPORT, version: 4, orders: { ...REPORT.orders, medianMinor: 0, largestMinor: null }, categories: [],
      cashRounding: { salesMinor: 0, orderCount: 0, unexplainedOrderCount: 0, refundedMinor: 0, refundCount: 0, netMinor: 0 } };
    const v5: SalesReportV5 = { ...v4, version: 5, cashiers: [], brands: [] };
    expect(answer({ status: 'ok', report: v5 }, okCompare)).toMatchObject({ status: 'ok', categories: true, cashiers: true, brands: true });
    const fromV4 = answer({ status: 'ok', report: v4 }, okCompare);
    expect(fromV4).toMatchObject({ status: 'ok', categories: true });
    expect(fromV4).not.toHaveProperty('cashiers');
    expect(fromV4).not.toHaveProperty('brands');
  });

  it('a report it cannot read is an error, not a crash', () => {
    expect(answer({ status: 'ok', report: {} as SalesReportV2 }, okCompare)).toEqual({ status: 'error' });
  });
});
