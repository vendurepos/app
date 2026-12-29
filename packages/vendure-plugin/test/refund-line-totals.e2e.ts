import { describe, expect, it } from 'vitest';
import { TALLY_CASH_ROUNDING_SKU, TALLY_DISCOUNT_SKU, TALLY_FEE_SKU, TALLY_ROUNDING_SKU } from '../src/service/constants';
import { REFUND_ROUNDING_RETURNED_MESSAGE, cashRoundingForRefund, cashRoundingRefusal, lineTotalsForRefund, roundingForRefund, roundingReturned } from '../src/service/refund-line-totals';

// #460: a pure unit test (no Postgres), kept under test/ like classification.e2e.ts so vitest's include finds it.
describe('lineTotalsForRefund (#460)', () => {
  const a = { id: 1, quantity: 2, proratedLinePriceWithTax: 2000, discountQuantity: 2 };
  const b = { id: 2, quantity: 1, proratedLinePriceWithTax: 500, discountQuantity: 1 };
  const discount = { id: 7, sku: TALLY_DISCOUNT_SKU, priceWithTax: -250 };
  const fee = { id: 8, sku: TALLY_FEE_SKU, priceWithTax: 100 };
  const legacy = JSON.stringify({ display: {}, taxByRate: [] });
  const linked = (lineDiscounts: Record<string, string>) => JSON.stringify({ display: {}, taxByRate: [], lineDiscounts });
  const none = () => 0;
  // The totals as a plain object keyed by line id, or the refusal as it is.
  const run = (lines: Array<typeof a>, surcharges: Array<typeof discount>, tallySnapshot: string | null | undefined,
    payload: Array<[typeof a, number]>, refundedOf: (line: typeof a) => number = none, previousHadLines = false) => {
    const result = lineTotalsForRefund({ lines, surcharges, customFields: { tallySnapshot } },
      payload.map(([line, quantity]) => ({ line, quantity })), refundedOf, previousHadLines);
    return 'totals' in result ? Object.fromEntries(result.totals) : result;
  };

  it('a linked discount comes off its own line only', () => {
    expect(run([a, b], [discount, fee], linked({ 1: '7' }), [[b, 1]])).toEqual({ 1: 1750, 2: 500 });
  });

  it('a linked order with a discount surcharge no link names is refused, never refunded undiscounted', () => {
    const surcharges = [discount, { id: 9, sku: TALLY_DISCOUNT_SKU, priceWithTax: -100 }];
    expect(run([a, b], surcharges, linked({ 1: '7' }), [[b, 1]])).toEqual({ refuse: true });
    expect(run([a, b], surcharges, linked({ 1: '7' }), [[a, 2], [b, 1]])).toEqual({ refuse: true });
  });

  it('the rounding bridge goes with the refund that takes everything left on the lines, whatever its sign', () => {
    const bridge = { id: 11, sku: TALLY_ROUNDING_SKU, priceWithTax: -2 };
    const order = { lines: [a, b], surcharges: [bridge] };
    const whole = [{ line: a, quantity: 2 }, { line: b, quantity: 1 }];
    expect(roundingForRefund(order, whole, none, false)).toBe(-2);
    expect(roundingForRefund(order, [{ line: a, quantity: 1 }], none, false)).toBe(0);
    expect(roundingForRefund(order, [], none, false)).toBe(0);
    expect(roundingForRefund(order, [{ line: a, quantity: 1 }, { line: b, quantity: 1 }], line => line.id === a.id ? 1 : 0, false)).toBe(-2);
    expect(roundingForRefund({ ...order, surcharges: [{ ...bridge, priceWithTax: 3 }] }, whole, none, false)).toBe(3);
    expect(roundingForRefund({ ...order, surcharges: [discount, fee] }, whole, none, false)).toBe(0);
  });

  it('a line cancelled below what was refunded counts as nothing left, as the till counts it', () => {
    const bridge = { id: 11, sku: TALLY_ROUNDING_SKU, priceWithTax: -2 };
    const order = { lines: [a, b], surcharges: [bridge] };
    expect(roundingForRefund(order, [{ line: b, quantity: 1 }], line => line.id === a.id ? a.quantity + 1 : 0, false)).toBe(-2);
  });

  it('an empty link map leaves every line at its prorated total', () => {
    expect(run([a, b], [fee], linked({}), [[a, 1]])).toEqual({ 1: 2000, 2: 500 });
  });

  it('an order with no discounts refunds as before, whatever its snapshot', () => {
    for (const snapshot of [legacy, null, '{not json']) expect(run([a, b], [fee], snapshot, [[a, 1]], none, true)).toEqual({ 1: 2000, 2: 500 });
  });

  it('an unlinked one-line order puts every discount on its line', () => {
    expect(run([a], [discount, { ...discount, id: 9, priceWithTax: -50 }], legacy, [[a, 1]], none, true)).toEqual({ 1: 1700 });
  });

  it('an unlinked refund of everything remaining carries the discount sum on the highest line id', () => {
    expect(run([a, b], [discount], legacy, [[b, 1], [a, 2]])).toEqual({ 1: 2000, 2: 250 });
  });

  it('a cancelled item keeps its own part of the discount, linked or on an unlinked one-line order (#1433)', () => {
    const left = { ...a, quantity: 1, proratedLinePriceWithTax: 1000, discountQuantity: 2 };
    expect(run([left, b], [discount], linked({ 1: '7' }), [[left, 1]])).toEqual({ 1: 875, 2: 500 });
    expect(run([left], [discount], legacy, [[left, 1]])).toEqual({ 1: 875 });
  });

  it('the part of the discount is not rounded (#1433)', () => {
    const left = { ...a, discountQuantity: 3 };
    const totals = run([left], [{ ...discount, priceWithTax: -100 }], linked({ 1: '7' }), [[left, 1]]) as Record<string, number>;
    expect(totals[1]).toBeCloseTo(2000 - 200 / 3, 6);
  });

  it('a line without items carries no discount (#1433)', () => {
    for (const discountQuantity of [0, 2]) {
      const empty = { ...a, quantity: 0, proratedLinePriceWithTax: 0, discountQuantity };
      const totals = run([empty, b], [discount], linked({ 1: '7' }), [[b, 1]]) as Record<string, number>;
      expect(totals[1]).toBeCloseTo(0);
    }
  });

  it('an unlinked refund of everything remaining carries the whole discount sum after a cancel too (#1433)', () => {
    const left = { ...a, quantity: 1, proratedLinePriceWithTax: 1000, discountQuantity: 2 };
    expect(run([left, b], [discount], legacy, [[b, 1], [left, 1]])).toEqual({ 1: 1000, 2: 250 });
  });

  it('refuses an unlinked whole-remaining refund after an earlier line refund', () => {
    expect(run([a, b], [discount], legacy, [[a, 1], [b, 1]], line => (line.id === 1 ? 1 : 0), true)).toEqual({ refuse: true });
  });

  it('refuses an unlinked partial refund', () => {
    expect(run([a, b], [discount], legacy, [[a, 2]])).toEqual({ refuse: true });
    expect(run([a, b], [discount], undefined, [[a, 1], [b, 1]])).toEqual({ refuse: true });
  });

  it('refuses a link to a surcharge the order does not have', () => {
    expect(run([a, b], [discount], linked({ 1: '99' }), [[b, 1]])).toEqual({ refuse: true });
  });

  it('refuses unparsable snapshot JSON when the order has discounts', () => {
    expect(run([a, b], [discount], '{not json', [[a, 1]])).toEqual({ refuse: true });
  });

  describe('#578: the rounding goes back once per order', () => {
    it('U1: roundingReturned counts a non-failed Refund that carried rounding, old or new key', () => {
      expect(roundingReturned([])).toBe(false);
      expect(roundingReturned([{ state: 'Settled', metadata: {} }])).toBe(false);
      expect(roundingReturned([{ state: 'Settled', metadata: { tallyRoundingMinor: 0 } }])).toBe(false);
      expect(roundingReturned([{ state: 'Failed', metadata: { tallyRoundingMinor: -3, tallyCashRoundingMinor: -2 } }])).toBe(false);
      expect(roundingReturned([{ state: 'Failed', metadata: { tallyRoundingMinor: -3, tallyFailedObservedAt: '2026-12-01T00:00:00Z' } }])).toBe(false);
      expect(roundingReturned([{ state: 'Settled', metadata: null }])).toBe(false);
      expect(roundingReturned([{ state: 'Settled', metadata: { tallyRoundingMinor: -1 } }])).toBe(true);
      expect(roundingReturned([{ state: 'Pending', metadata: { tallyCashRoundingMinor: -2 } }])).toBe(true);
      expect(roundingReturned([{ state: 'Settled', metadata: { tallyCashRoundingMinor: 2 } }])).toBe(true);
    });

    it('U2: once returned, the emptying refund takes neither the bridge nor the cash rounding', () => {
      const bridge = { id: 11, sku: TALLY_ROUNDING_SKU, priceWithTax: -1 };
      const cash = { id: 12, sku: TALLY_CASH_ROUNDING_SKU, priceWithTax: -2 };
      const order = { lines: [a, b], surcharges: [bridge, cash] };
      const whole = [{ line: a, quantity: 2 }, { line: b, quantity: 1 }];
      expect(roundingForRefund(order, whole, none, false)).toBe(-3);
      expect(roundingForRefund(order, whole, none, true)).toBe(0);
      expect(cashRoundingForRefund(order, whole, none, false)).toBe(-2);
      expect(cashRoundingForRefund(order, whole, none, true)).toBe(0);
    });

    it('U3: a till that still sends the returned cash rounding is told it went back, and offered 0', () => {
      expect(cashRoundingRefusal(-2, -2, 0, true)).toEqual({ message: REFUND_ROUNDING_RETURNED_MESSAGE, expectedRoundingMinor: 0 });
      expect(cashRoundingRefusal(0, -2, 0, true)).toBeUndefined();
      expect(cashRoundingRefusal(-2, -2, 0)).toEqual({
        message: "The cash rounding goes back only on the refund that takes every line's remaining quantity.", expectedRoundingMinor: 0,
      });
    });
  });
});
