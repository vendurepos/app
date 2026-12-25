import { describe, expect, it } from 'vitest';
import type { SalesFilters } from '@tallyui/components';
import type { ProductTraits } from '@tallyui/core';
import { presetRange, saleFigures, type LineJoin, type PosOrder, type PosRefund, type ReportOrder, type SalesFigures } from '@tallyui/pos';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { catalogueJoin, cashierNameOf, cashierSalesToday, compareLabel, dayAxisLabel, hourlyGross, initialSalesFilters, refundTimeOfDay, reportOptions, reportStatusOptions, runningTotal, storeCashierNameOf, tillHourly, tillOrderSpread, tillSalesFigures, unfilteredStoreCashiers, withCashierOptions } from './till-reports';

it('names the till status options from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  expect(reportStatusOptions(englishT)).toEqual([
    { value: 'all', label: 'All' }, { value: 'applied', label: 'Synced' }, { value: 'pending', label: 'Waiting to sync' },
  ]);
  expect(reportStatusOptions(keyT).map(({ label }) => label)).toEqual([
    'vendurepos.till_reports.status_all', 'vendurepos.till_reports.status_applied', 'vendurepos.till_reports.status_pending',
  ]);
});

it('runningTotal sums each value with every value before it', () => {
  expect(runningTotal([])).toStrictEqual([]);
  expect(runningTotal([0, 500, 0, 250])).toStrictEqual([0, 500, 500, 750]);
  expect(runningTotal([100, -40])).toStrictEqual([100, 60]);
});

const timezone = 'Europe/Madrid';
const today = '2026-11-16T12:00:00.000Z';
const filters = initialSalesFilters(new Date(today), timezone);
const order = (id: string, overrides: Partial<PosOrder> = {}) => ({
  id, createdAt: today, syncStatus: 'applied', cashierRef: 'cashier-a', registerId: 'register-a',
  totalMinor: 952, taxMinor: 152, discountMinor: 0, lines: [], payments: [], taxByRate: [], ...overrides,
}) as unknown as PosOrder;
const refund = (id: string, orderId: string, overrides: Partial<PosRefund> = {}) => ({
  id, orderId, createdAt: today, status: 'applied', registerId: 'register-a',
  envelope: { payload: { createdAt: today, totalMinor: 100 } }, ...overrides,
}) as unknown as PosRefund;
const figures = (orders: PosOrder[], refunds: PosRefund[] = [], selected: Partial<SalesFilters> = {}, join?: LineJoin) =>
  tillSalesFigures({ orders, refunds, filters: { ...filters, ...selected }, timezone, join });

describe('the register’s sale counting rule', () => {
  const cash = { id: 'cash', method: 'cash', amountMinor: 952 } as const;
  const card = { id: 'card', method: 'external', amountMinor: 952, paymentIntentId: 'pi-1' } as const;
  const capture = { clientPaymentId: card.id, paymentIntentId: card.paymentIntentId };
  const failed = { code: 'payment_capture_failed', ...capture, holdReleased: true } as const;
  const failedSale = order('failed', {
    payments: [card], warnings: [failed], serverRefs: { orderId: 'server', totalMinor: 952 },
  });
  const settlement = { attemptId: 'attempt', at: today };

  it.each([
    { row: 'v1 applied cash', sale: order('cash', { payments: [cash] }), counts: true },
    { row: 'v2 pending capture failure', sale: order('pending', { syncStatus: 'pending', payments: [card], warnings: [failed] }), counts: true },
    { row: 'v3 applied capture failure', sale: failedSale, counts: false },
    { row: 'v4 uncertain capture', sale: order('uncertain', {
      payments: [card], warnings: [{ code: 'payment_capture_uncertain', ...capture }],
    }), counts: false },
    { row: 'v5 cancelled', sale: order('cancel', { storeSettlement: { ...settlement, kind: 'cancel', state: 'done' } }), counts: false },
    { row: 'v6 reversed', sale: order('reverse', { storeSettlement: { ...settlement, kind: 'reverse', state: 'done' } }), counts: false },
    { row: 'v7 reversal sending', sale: order('sending', { storeSettlement: { ...settlement, kind: 'reverse', state: 'sending' } }), counts: true },
    { row: 'v8 rejected', sale: order('rejected', { syncStatus: 'rejected', payments: [cash] }), counts: false },
  ])('$row in totals, hours and spread', ({ sale, counts }) => {
    const orders = [sale];
    const grossMinor = counts ? 952 : 0;
    expect(figures(orders).totals).toMatchObject({ orderCount: counts ? 1 : 0, grossMinor, taxMinor: counts ? 152 : 0 });
    const hours = Array<number>(24).fill(0);
    hours[13] = grossMinor;
    expect(tillHourly({ orders, filters, timezone })?.hours).toEqual(hours);
    expect(tillOrderSpread({ orders, filters, timezone }).current).toEqual({ medianMinor: grossMinor, largestMinor: grossMinor });
  });

  it('v9 counts the applied refund of a sale whose capture failed', () => {
    const applied = refund('refund', 'server', { status: 'applied' });
    const { totals, refunds } = figures([failedSale], [applied], { cashierId: 'cashier-a' });
    expect(totals.orderCount).toBe(0);
    expect(refunds).toMatchObject({ count: 1, amountMinor: 100 });
  });

  it.each(['payment_capture_failed', 'payment_capture_uncertain'] as const)(
    'v10 leaves out a whole sale paid part in cash when its card has %s, while the register counts the cash',
    (code) => {
      const sale = order('split', {
        payments: [{ ...cash, amountMinor: 500 }, { ...card, amountMinor: 452 }],
        warnings: [code === 'payment_capture_failed' ? failed : { code, ...capture }],
        serverRefs: { orderId: 'server', totalMinor: 952 },
      });
      expect(figures([sale]).totals).toMatchObject({ orderCount: 0, grossMinor: 0 });
      expect(figures([sale]).payments).toEqual({ rows: [], takenMinor: 0 });
      expect(saleFigures(sale).taken).toMatchObject([{ id: 'cash', amountMinor: 500 }]);
    },
  );
});

it('formats refund time in the store or device zone using the date locale', () => {
  const at = '2026-07-12T13:05:46.000Z';
  expect(refundTimeOfDay(at, timezone, 'en-GB')).toBe('15:05');
  expect(refundTimeOfDay(at, timezone, 'en-US')).toMatch(/^03:05\sPM$/);
  expect(refundTimeOfDay(at, 'device', 'en-GB')).toBe(new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
});

describe('till refund rows', () => {
  const sale = order('local', { serverRefs: { orderId: 'server', displayId: 'DEMO-42', totalMinor: 952 } });
  const applied = refund('first', 'server');
  const row = { id: 'first', orderId: 'server', at: today, amountMinor: 100 };
  const referenced = { ...row, orderReference: 'DEMO-42' };

  it('uses the display id of the matching store order and the refund amount', () => {
    const { refunds } = figures([sale], [applied]);
    expect(refunds.rows).toStrictEqual([referenced]);
    expect(refunds.amountMinor).toBe(100);
  });

  it('omits the reference when the store order is absent even if a local id matches', () => {
    const { refunds } = figures([order('server', { serverRefs: { orderId: 'other', displayId: 'DEMO-2', totalMinor: 952 } })], [applied]);
    expect(refunds.rows).toStrictEqual([row]);
    expect(refunds.amountMinor).toBe(100);
  });

  it('omits the reference when the order has no display id', () => {
    const { refunds } = figures([order('local', { serverRefs: { orderId: 'server', totalMinor: 952 } })], [applied]);
    expect(refunds.rows).toStrictEqual([row]);
    expect(refunds.amountMinor).toBe(100);
  });

  it('keeps both refunds of one order in order and sums their amounts', () => {
    const second = refund('second', 'server', { envelope: { payload: { createdAt: today, totalMinor: 250 } } as PosRefund['envelope'] });
    const { refunds } = figures([sale], [applied, second]);
    expect(refunds.rows).toStrictEqual([referenced, { ...referenced, id: 'second', amountMinor: 250 }]);
    expect(refunds.amountMinor).toBe(350);
  });

  it('lists refunds newest first, breaking ties by ascending id without reordering the input', () => {
    const createdAt = '2026-11-16T11:00:00.000Z';
    const envelope = { payload: { createdAt, totalMinor: 250 } } as PosRefund['envelope'];
    const input = [refund('b', 'server'), refund('a', 'server', { createdAt, envelope }), refund('Z', 'server')];
    const { refunds } = figures([sale], input);
    expect(refunds.rows!.map((row) => row.id)).toStrictEqual(['Z', 'b', 'a']);
    expect(refunds.amountMinor).toBe(450);
    expect(input.map((item) => item.id)).toStrictEqual(['b', 'a', 'Z']);
  });

  it('uses the answer total when it differs from the requested amount', () => {
    const { refunds } = figures([sale], [{ ...applied, result: { totalMinor: 75 } as PosRefund['result'] }]);
    expect(refunds.rows).toStrictEqual([{ ...referenced, amountMinor: 75 }]);
    expect(refunds.amountMinor).toBe(75);
  });

  it('excludes pending and rejected refunds from both rows and total', () => {
    const { refunds } = figures([sale], [refund('p', 'server', { status: 'pending' }), refund('r', 'server', { status: 'rejected' })]);
    expect(refunds.rows).toStrictEqual([]);
    expect(refunds.amountMinor).toBe(0);
  });

  it('finds the reference even when the refunding cashier did not make the sale', () => {
    const envelope = { payload: { createdAt: today, totalMinor: 100, cashierRef: 'cashier-b' } } as PosRefund['envelope'];
    const result = figures([sale], [{ ...applied, envelope }], { cashierId: 'cashier-b' });
    expect(result.totals.orderCount).toBe(0);
    expect(result.refunds.rows).toStrictEqual([referenced]);
    expect(result.refunds.amountMinor).toBe(100);
  });

  it('includes a reason only on the refund that has one', () => {
    const envelope = { payload: { createdAt: today, totalMinor: 100, reason: 'Damaged' } } as PosRefund['envelope'];
    const { refunds } = figures([sale], [{ ...applied, envelope }, refund('second', 'server')]);
    expect(refunds.rows).toStrictEqual([{ ...referenced, reason: 'Damaged' }, { ...referenced, id: 'second' }]);
    expect(refunds.amountMinor).toBe(200);
  });

  it('provides an empty list when there are no refunds', () => {
    const { refunds } = figures([sale]);
    expect(refunds.rows).toStrictEqual([]);
    expect(refunds.amountMinor).toBe(0);
  });
});

describe('the till catalogue join', () => {
  const tally = { id: '6', name: 'Tally' }, house = { id: '7', name: 'House' };
  const gifts = { id: '3', name: 'Gifts', slug: 'gifts' };
  const staff = { id: '90', name: 'Staff picks', isPrivate: true };
  const products = [
    { id: 'mug', brands: [tally, house], categories: [] }, { id: 'beans', brands: [house], categories: [] },
    { id: 'bare', brands: [], categories: [] }, { id: 'tote', brands: [], categories: [gifts] },
    { id: 'pack', brands: [tally], categories: [staff, { id: '2', name: 'Coffee' }] },
  ];
  const traits = { getId: product => product.id, getCategories: product => product.categories } as ProductTraits<typeof products[number]>;
  const join = catalogueJoin(products, { ...traits, getBrands: product => product.brands }, null);

  it('joins the first brand by product id and leaves unbranded or unknown products out', () => {
    expect(join({ productId: 'mug' })).toEqual({ brand: tally });
    expect(join({ productId: 'bare' })).toBeUndefined();
    expect(join({ productId: 'unknown' })).toBeUndefined();
    expect(catalogueJoin(products, traits, null)({ productId: 'mug' })).toBeUndefined();
  });

  it('returns only the available brand and first collection, including a private first collection', () => {
    expect(join({ productId: 'beans' })).toStrictEqual({ brand: house });
    expect(join({ productId: 'tote' })).toStrictEqual({ category: { id: '3', name: 'Gifts' } });
    expect(join({ productId: 'pack' })).toStrictEqual({ category: { id: '90', name: 'Staff picks' }, brand: tally });
    expect(join({ productId: undefined })).toBeUndefined();
    const withoutCategories = catalogueJoin(products, { ...traits, getCategories: undefined, getBrands: product => product.brands }, null);
    expect(withoutCategories({ productId: 'pack' })).toStrictEqual({ brand: tally });
  });

  describe('sold variant collections (#666)', () => {
    const mugs = { id: '1', name: 'Mugs' }, gifts = { id: '2', name: 'Gifts' };
    const productId = 'mug', [variantA, variantB] = ['A', 'B'];
    const product = { id: productId, brands: [], categories: [mugs, gifts], variants: [{ id: variantA }, { id: variantB }] };
    const collection = (category: typeof mugs, ...ids: string[]) => ({ ...category, featuredAsset: null, isPrivate: false,
      productVariants: { totalItems: ids.length, items: ids.map(id => ({ id })) } });

    it('names each sold variant by the collection that holds it', () => {
      const join = catalogueJoin([product], traits, [collection(mugs, variantA), collection(gifts, variantB)]);
      expect(join({ productId, variantId: variantB })).toEqual({ category: gifts });
      expect(join({ productId, variantId: variantA })).toEqual({ category: mugs });
    });

    it('chooses by product order when both collections hold the variant, regardless of read order', () => {
      const collections = [collection(mugs, variantA), collection(gifts, variantA)];
      for (const order of [collections, [...collections].reverse()]) {
        expect(catalogueJoin([product], traits, order)({ productId, variantId: variantA })).toEqual({ category: mugs });
      }
    });

    it('falls back to Mugs when no collection holds the sold variant or the line has no variant id', () => {
      const join = catalogueJoin([product], traits, [collection(mugs), collection(gifts, variantA)]);
      expect(join({ productId, variantId: variantB })).toEqual({ category: mugs });
      expect(join({ productId })).toEqual({ category: mugs });
    });

    it('falls back to Mugs before the collections read lands', () => {
      expect(catalogueJoin([product], traits, null)({ productId, variantId: variantB })).toEqual({ category: mugs });
    });

    it("keeps the product's first brand when the sold variant's collection names the category", () => {
      const join = catalogueJoin([{ ...product, brands: [tally] }], { ...traits, getBrands: p => p.brands },
        [collection(mugs, variantA), collection(gifts, variantB)]);
      expect(join({ productId, variantId: variantB })).toStrictEqual({ category: gifts, brand: tally });
      expect(join({ productId, variantId: variantA })).toStrictEqual({ category: mugs, brand: tally });
    });

    it('falls back to Mugs when the landed collections carry no variant ids', () => {
      const collections = [mugs, gifts].map(category => ({ ...category, featuredAsset: null, isPrivate: false }));
      expect(catalogueJoin([product], traits, collections)({ productId, variantId: variantB })).toEqual({ category: mugs });
    });
  });

  it('groups net sales by first collection, combines uncategorised lines and leaves the rows unchanged by refunds', () => {
    const line = (productId: string, quantity: number, unitPriceMinor: number) => ({
      id: productId, productId, name: productId, sku: productId, quantity, unitPriceMinor,
      discountMinor: 0, netMinor: quantity * unitPriceMinor, taxLines: [],
    });
    const taxRounding = { granularity: 'per_line_items', mode: 'half_up' } as const;
    const orders = [
      order('one', { taxRounding, totalMinor: 1000, taxMinor: 0, lines: [line('tote', 2, 400), line('beans', 1, 200)] }),
      order('two', { taxRounding, totalMinor: 700, taxMinor: 0, lines: [line('pack', 1, 600), line('missing', 1, 100)] }),
    ];
    const { categories, brands } = figures(orders, [], {}, join);
    expect(categories.map(({ key, name, quantity, netMinor }) => [key, name, quantity, netMinor])).toEqual([
      ['3', 'Gifts', 2, 800], ['90', 'Staff picks', 1, 600], ['', '', 2, 300],
    ]);
    expect(brands.map(({ key, quantity, netMinor }) => [key, quantity, netMinor])).toEqual([['6', 1, 600], ['7', 1, 200]]);
    expect(figures(orders, [refund('refund-one', 'one')], {}, join).categories).toEqual(categories);
  });

  it('reports each brand’s own net, omitting unbranded lines and reporting no brands without a join', () => {
    const sale = (productId: string, netMinor: number) => order(productId, {
      pricesIncludeTax: false, taxRounding: { granularity: 'per_line_items', mode: 'half_up' }, totalMinor: netMinor + 152,
      lines: [{ id: productId, productId, name: productId, sku: productId, quantity: 1, unitPriceMinor: netMinor,
        discountMinor: 0, netMinor, taxLines: [{ ratePpm: 190000, taxMicros: '1520000' }] }],
    });
    const orders = [sale('mug', 800), sale('beans', 600), sale('bare', 400)];
    const { brands } = tillSalesFigures({ orders, refunds: [], filters, timezone, join });
    expect(brands.map(({ key, name, netMinor }) => [key, name, netMinor])).toEqual([['6', 'Tally', 800], ['7', 'House', 600]]);
    expect(figures(orders).brands).toEqual([]);
  });
});

it('cashierNameOf uses the cashier filter label and leaves empty or unknown ids unnamed', () => {
  const { cashierOptions } = reportOptions([order('a', { cashierRef: 'a@x' }), order('b', { cashierRef: 'b@x' })]);
  const name = cashierNameOf(cashierOptions);
  expect(name('b@x')).toBe('b@x');
  expect(name('')).toBeUndefined();
  expect(name('unknown')).toBeUndefined();
});

it('storeCashierNameOf names a known id by its label, an unknown one by itself, and no cashier not at all', () => {
  const name = storeCashierNameOf(cashierNameOf([{ value: 'a@x', label: 'Ada' }]));
  expect(name('a@x')).toBe('Ada');
  expect(name('other-till@x')).toBe('other-till@x');
  expect(name('')).toBeUndefined();
});

describe('the store view’s cashier filter (#650)', () => {
  const { cashierOptions } = reportOptions([order('b', { cashierRef: 'b@x' }), order('d', { cashierRef: 'd@x' })]);

  it('returns the original options when no new ids are supplied', () => {
    expect(withCashierOptions(cashierOptions, [])).toBe(cashierOptions);
    expect(withCashierOptions(cashierOptions, ['', null, undefined])).toBe(cashierOptions);
    expect(withCashierOptions(cashierOptions, ['d@x', 'b@x'])).toBe(cashierOptions);
  });

  it('sorts new and local cashier ids together, once per id', () => {
    expect(withCashierOptions(cashierOptions, ['c@x', 'a@x', 'c@x', '', null, 'b@x'])).toEqual(
      ['a@x', 'b@x', 'c@x', 'd@x'].map((value) => ({ value, label: value })),
    );
  });

  it('reads cashier ids only from an unfiltered store answer', () => {
    const store = { status: 'ok', hourly: null, figures: { cashiers: ['t2', '', 't3'].map((key) => ({ key })) } as SalesFigures } as const;
    const v5 = { ...store, cashiers: true } as const;
    expect(unfilteredStoreCashiers(v5, null)).toEqual(['t2', 't3']);
    expect(unfilteredStoreCashiers(v5, 't2')).toBeNull();
    expect(unfilteredStoreCashiers(store, null)).toEqual([]);
    expect(unfilteredStoreCashiers({ status: 'loading' }, null)).toBeNull();
    expect(unfilteredStoreCashiers({ status: 'error' }, null)).toBeNull();
  });
});

describe('tillSalesFigures', () => {
  it('groups gross and order count by cashier reference', () => {
    const orders = [order('a', { cashierRef: 'a@x', totalMinor: 952 }), order('b', { cashierRef: 'b@x', totalMinor: 500 })];
    expect(figures(orders).cashiers).toMatchObject([
      { key: 'a@x', amountMinor: 952, orders: 1 },
      { key: 'b@x', amountMinor: 500, orders: 1 },
    ]);
  });

  it('counts pending and applied orders today, but excludes rejected orders', () => {
    const orders = [order('pending', { syncStatus: 'pending' }), order('applied'), order('rejected', { syncStatus: 'rejected' })];
    expect(figures(orders).totals.orderCount).toBe(2);
    expect(figures(orders, [], { cashierId: '', registerId: '' }).totals.orderCount).toBe(2);
  });

  it('keeps orders by their status and refunds by their own sync status', () => {
    const orders = [order('pending', { syncStatus: 'pending', totalMinor: 500 }), order('applied')];
    const refunds = [refund('pending-sale', 'pending'), refund('applied-sale', 'applied'), refund('unknown-sale', 'unknown')];
    const synced = figures(orders, refunds, { status: 'applied' });
    const waiting = figures(orders, refunds, { status: 'pending' });
    expect(synced.totals.orderCount).toBe(1);
    expect(synced.totals.grossMinor).toBe(952);
    expect(waiting.totals.orderCount).toBe(1);
    expect(waiting.totals.grossMinor).toBe(500);
    expect(synced.refunds.count).toBe(3);
    expect(waiting.refunds.count).toBe(0);
  });

  it('keeps the selected cashier’s orders and excludes refunds of another cashier’s orders', () => {
    const orders = [order('a', { serverRefs: { orderId: 'server-a', totalMinor: 952 } }), order('b', { cashierRef: 'cashier-b', serverRefs: { orderId: 'server-b', totalMinor: 952 } })];
    const refunds = [refund('a-refund', 'server-a'), refund('b-refund', 'server-b')];
    const result = figures(orders, refunds, { cashierId: 'cashier-a' });
    expect(result.totals.orderCount).toBe(1);
    expect(result.refunds.count).toBe(1);
  });

  it('with a cashier filter, a refund counts for the cashier who made it, as the store report does', () => {
    const orders = [order('a', { serverRefs: { orderId: 'server-a', totalMinor: 952 } })];
    const refunds = [
      refund('b-refunds-a', 'server-a', { envelope: { payload: { createdAt: today, totalMinor: 100, cashierRef: 'cashier-b' } } as PosRefund['envelope'] }),
      refund('a-refunds-elsewhere', 'not-on-device', { envelope: { payload: { createdAt: today, totalMinor: 200, cashierRef: 'cashier-a' } } as PosRefund['envelope'] }),
      refund('nobody-elsewhere', 'not-on-device'),
      refund('no-cashier-a', 'server-a'),
    ];
    const cashierB = figures(orders, refunds, { cashierId: 'cashier-b' });
    const cashierA = figures(orders, refunds, { cashierId: 'cashier-a' });
    expect(cashierB.refunds.count).toBe(1);
    expect(cashierB.refunds.amountMinor).toBe(100);
    expect(cashierA.refunds.count).toBe(2);
    expect(cashierA.refunds.amountMinor).toBe(300);
    expect(figures(orders, refunds).refunds.count).toBe(4);
  });

  it('keeps only the selected register’s orders and refunds', () => {
    const orders = [order('a'), order('b', { registerId: 'register-b' })];
    const refunds = [refund('a-refund', 'unknown'), refund('b-refund', 'a', { registerId: 'register-b' })];
    const result = figures(orders, refunds, { registerId: 'register-a' });
    expect(result.totals.orderCount).toBe(1);
    expect(result.refunds.count).toBe(1);
  });

  it('counts only applied refunds, with a pending refund of a kept order adding nothing', () => {
    const refunds = [refund('applied', 'a'), refund('pending', 'a', { status: 'pending' })];
    expect(figures([order('a')], refunds).refunds.count).toBe(1);
  });

  it('leaves yesterday outside today but includes it in the comparison range', () => {
    const result = figures([order('yesterday', { createdAt: '2026-11-15T12:00:00.000Z' })]);
    expect(result.totals.orderCount).toBe(0);
    expect(result.comparison?.totals.orderCount).toBe(1);
  });
});

describe('cashierSalesToday', () => {
  it('counts only the picked cashier’s sales today, excluding rejected orders', () => {
    const orders = [
      order('mine'), order('mine-2', { totalMinor: 500 }), order('theirs', { cashierRef: 'cashier-b' }),
      order('yesterday', { createdAt: '2026-11-15T12:00:00.000Z' }), order('rejected', { syncStatus: 'rejected' }),
    ];
    expect(cashierSalesToday({ orders, refunds: [], cashierRef: 'cashier-a', now: new Date(today), timezone })).toBe(1452);
    expect(cashierSalesToday({ orders, refunds: [], cashierRef: 'cashier-b', now: new Date(today), timezone })).toBe(952);
  });
});

describe('tillOrderSpread', () => {
  const spreadOf = (orders: PosOrder[]) => tillOrderSpread({ orders, filters, timezone });
  const totals = (...minors: number[]) => minors.map((totalMinor, i) => order(`o${i}`, { totalMinor }));

  it('takes the middle total for an odd count, and the largest', () => {
    expect(spreadOf(totals(2000, 500, 952)).current).toEqual({ medianMinor: 952, largestMinor: 2000 });
  });

  it('averages the two middle totals for an even count', () => {
    expect(spreadOf(totals(2000, 100, 500, 300)).current).toEqual({ medianMinor: 400, largestMinor: 2000 });
  });

  it('rounds the even-count median', () => {
    expect(spreadOf(totals(101, 200)).current.medianMinor).toBe(151);
  });

  it('leaves rejected orders and other days out of current, and puts yesterday in the comparison', () => {
    const result = spreadOf([
      ...totals(500, 952),
      order('rejected', { syncStatus: 'rejected', totalMinor: 9999 }),
      order('yesterday', { createdAt: '2026-11-15T12:00:00.000Z', totalMinor: 5000 }),
    ]);
    expect(result.current).toEqual({ medianMinor: 726, largestMinor: 952 });
    expect(result.comparison).toEqual({ medianMinor: 5000, largestMinor: 5000 });
  });

  it('gives zeros and no comparison with no orders', () => {
    expect(spreadOf([])).toEqual({ current: { medianMinor: 0, largestMinor: 0 }, comparison: undefined });
  });
});

it('lists distinct sorted cashiers and registers, excluding rejected orders and empty references', () => {
  expect(reportOptions([
    order('b', { cashierRef: 'cashier-b', registerId: 'register-b' }), order('a'), order('duplicate'),
    order('blank', { cashierRef: '', registerId: '' }), order('missing', { cashierRef: undefined, registerId: undefined }),
    order('rejected', { syncStatus: 'rejected', cashierRef: 'cashier-c', registerId: 'register-c' }),
  ])).toEqual({
    cashierOptions: [{ value: 'cashier-a', label: 'cashier-a' }, { value: 'cashier-b', label: 'cashier-b' }],
    registerOptions: [{ value: 'register-a', label: 'register-a' }, { value: 'register-b', label: 'register-b' }],
  });
});

it('Reports filters leave the all-choice to TallyUI: no option is empty or all (#670)', () => {
  const { cashierOptions, registerOptions } = reportOptions([order('a'), order('b', { cashierRef: 'cashier-b', registerId: 'register-b' })]);
  for (const options of [cashierOptions, registerOptions, withCashierOptions(cashierOptions, ['cashier-c'])]) {
    expect(options.some(({ value, label }) => value === '' || value === 'all' || label === 'All')).toBe(false);
    expect(options).toHaveLength(new Set(options.map(({ value }) => value)).size);
  }
});

it('initialises today in the given timezone, comparing previous, with all statuses and no cashier or register', () => {
  expect(initialSalesFilters(new Date('2026-11-16T00:30:00.000Z'), 'America/New_York')).toEqual({
    preset: 'today', range: { from: '2026-11-15', to: '2026-11-15' }, compare: 'previous', status: 'all', cashierId: null, registerId: null,
  });
});

it('hourlyGross sums same-hour gross into 24 buckets and excludes other days', () => {
  const orders = [
    { at: '2026-11-16T15:30:00Z', totalMinor: 952 },
    { at: '2026-11-16T15:10:00Z', totalMinor: 100 },
    { at: '2026-11-17T15:30:00Z', totalMinor: 952 },
  ] as unknown as ReportOrder[];
  const hours = hourlyGross(orders, '2026-11-16', 'America/New_York');
  expect(hours).toHaveLength(24);
  expect(hours[10]).toBe(1052);
  expect(hours.reduce((sum, gross) => sum + gross, 0)).toBe(1052);
});

it('hourlyGross takes the hour from the requested timezone', () => {
  const orders = [{ at: '2026-11-16T15:30:00Z', totalMinor: 952 }] as unknown as ReportOrder[];
  expect(hourlyGross(orders, '2026-11-16', 'Europe/Berlin')[16]).toBe(952);
});

it('tillHourly separates today and yesterday and excludes rejected orders from the gross', () => {
  const timezone = 'America/New_York';
  const selected = { ...filters, range: presetRange('today', new Date(today), timezone) };
  const orders = [
    order('today', { createdAt: '2026-11-16T15:30:00Z' }),
    order('yesterday', { createdAt: '2026-11-15T14:30:00Z' }),
    order('rejected', { createdAt: '2026-11-16T15:10:00Z', syncStatus: 'rejected' }),
  ];
  const result = tillHourly({ orders, filters: selected, timezone })!;
  expect(result.hours[10]).toBe(952);
  expect(result.compareHours[9]).toBe(952);
  expect(result.hours[9]).toBe(0);
  expect(result.hours.reduce((sum, gross) => sum + gross, 0)).toBe(tillSalesFigures({ orders, refunds: [], filters: selected, timezone }).totals.grossMinor);
});

it('tillHourly returns null for thisWeek even when its range is one day', () => {
  const selected: SalesFilters = { ...filters, preset: 'thisWeek', range: presetRange('thisWeek', new Date(today), timezone) };
  expect(tillHourly({ orders: [order('today')], filters: selected, timezone })).toBeNull();
});

it('compareLabel names yesterday, last weekday, the week before and the month before', () => {
  const selected = { ...filters, range: presetRange('today', new Date(today), timezone) };
  expect(compareLabel(selected, englishT, 'en-GB')).toBe('vs yesterday');
  expect(compareLabel({ ...selected, compare: 'week' }, englishT, 'en-GB')).toBe('vs last Monday');
  expect(compareLabel({ ...selected, preset: 'thisWeek', range: presetRange('thisWeek', new Date(today), timezone) }, englishT, 'en-GB')).toBe('vs the week before');
  expect(compareLabel({ ...selected, preset: 'thisMonth', range: presetRange('thisMonth', new Date(today), timezone) }, englishT, 'en-GB')).toBe('vs the month before');
});

it('compareLabel names the weekday in the locale it is given', () => {
  const selected = { ...filters, range: presetRange('today', new Date(today), timezone) };
  expect(compareLabel({ ...selected, compare: 'week' }, englishT, 'de-DE')).toBe('vs last Montag');
  expect(compareLabel({ ...selected, compare: 'week' }, englishT, 'en-US')).toBe('vs last Monday');
});

it('dayAxisLabel follows the date locale', () => {
  expect(dayAxisLabel('2026-12-14', 'en-GB')).toBe('14 Dec');
  expect(dayAxisLabel('2026-12-14', 'en-US')).toBe('Dec 14');
  expect(dayAxisLabel('2026-12-14', 'en-DE')).toBe('14 Dec');
});

it('compareLabel words each comparison through the till translator', () => {
  const selected = { ...filters, range: presetRange('today', new Date(today), timezone) };
  const calls: [string, unknown][] = [];
  const spyT = ((key: string, params?: unknown) => { calls.push([key, params]); return key; }) as AppT;
  expect(compareLabel(selected, spyT, 'en-GB')).toBe('vendurepos.till_reports.compare_yesterday');
  expect(compareLabel({ ...selected, compare: 'week' }, spyT, 'en-GB')).toBe('vendurepos.till_reports.compare_weekday');
  expect(calls[1]).toEqual(['vendurepos.till_reports.compare_weekday', { weekday: 'Monday' }]);
  expect(compareLabel({ ...selected, preset: 'thisWeek', range: presetRange('thisWeek', new Date(today), timezone) }, spyT, 'en-GB')).toBe('vendurepos.till_reports.compare_week');
  expect(compareLabel({ ...selected, preset: 'thisMonth', range: presetRange('thisMonth', new Date(today), timezone) }, spyT, 'en-GB')).toBe('vendurepos.till_reports.compare_month');
});
