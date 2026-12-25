import type { PosRefund } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { closeWarningLines, closeWarningText, paidOnOpenSales } from './close-warnings';

const view = { currency: 'EUR', locale: 'en-GB', now: new Date(2026, 11, 24, 17, 0) };

function refund(id: string, overrides: Partial<PosRefund> = {}, createdAt = '2026-12-24T14:05:00.000Z', totalMinor = 952): PosRefund {
  return {
    id, commandId: `command-${id}`, orderId: 'order-1', sessionId: 's1', registerId: 'r1', status: 'pending',
    // The record's own times differ from the payload's, which is the time the warning shows.
    createdAt: '2026-12-24T16:00:00.000Z', updatedAt: '2026-12-24T16:00:00.000Z',
    envelope: {
      id: `command-${id}`, type: 'order.refund', version: 2, deviceId: 'd1', attempt: 1, createdAt,
      payload: {
        clientRefundId: id, orderId: 'order-1', clientOrderId: 'client-1', registerId: 'r1', sessionId: 's1', cashierRef: 'sam',
        lines: [], shippingMinor: 0, adjustmentMinor: 0, totalMinor, destination: 'original_method', reason: 'Damaged', createdAt,
      },
    },
    ...overrides,
  };
}

it('has no warnings when nothing is left', () => {
  expect(closeWarningLines(0, 0, [], 's1')).toEqual([]);
});

it('warns about one parked sale', () => {
  expect(closeWarningLines(1, 0, [], 's1')).toEqual([{ code: 'parkedSales', count: 1 }]);
});

it('warns about several parked sales', () => {
  expect(closeWarningLines(3, 0, [], 's1')).toEqual([{ code: 'parkedSales', count: 3 }]);
});

it('warns about a partly paid sale', () => {
  expect(closeWarningLines(0, 500, [], 's1')).toEqual([{ code: 'partlyPaidSale' }]);
});

it('p1 warns when only a parked sale is partly paid', () => {
  const parked = [{ paidMinor: 500 }];
  const lines = closeWarningLines(parked.length, paidOnOpenSales(0, parked), [], 's1');
  expect(lines.map(line => closeWarningText(line, englishT, view))).toEqual(['1 parked sale', 'A sale is partly paid']);
});

it.each([{}, { paidMinor: 0 }])('p2 lists only the unpaid parked sale for %o', sale => {
  expect(closeWarningLines(1, paidOnOpenSales(0, [sale]), [], 's1')).toEqual([{ code: 'parkedSales', count: 1 }]);
});

it('lists parked sales before a partly paid sale', () => {
  expect(closeWarningLines(2, 500, [], 's1')).toEqual([
    { code: 'parkedSales', count: 2 },
    { code: 'partlyPaidSale' },
  ]);
});

it('words parked sales in the singular and plural', () => {
  expect(closeWarningText({ code: 'parkedSales', count: 1 }, englishT, view)).toBe('1 parked sale');
  expect(closeWarningText({ code: 'parkedSales', count: 3 }, englishT, view)).toBe('3 parked sales');
});

it('words the partly paid sale warning', () => {
  expect(closeWarningText({ code: 'partlyPaidSale' }, englishT, view)).toBe('A sale is partly paid');
});

it('b1: names a refund of this session the store has not confirmed, one an admin must finish included', () => {
  const line = { code: 'waitingRefund', id: 'rf-1', orderId: 'order-1', amountMinor: 952, createdAt: '2026-12-24T14:05:00.000Z' };
  expect(closeWarningLines(0, 0, [refund('rf-1')], 's1')).toEqual([line]);
  expect(closeWarningLines(0, 0, [refund('rf-1', { error: { code: 'needs_admin', message: 'Ask a manager' } })], 's1')).toEqual([line]);
});

it('b2: lists the older waiting refund first', () => {
  const newer = refund('rf-1', {}, '2026-12-24T15:00:00.000Z', 100);
  const older = refund('rf-2', {}, '2026-12-24T09:00:00.000Z', 200);
  older.envelope.payload.orderId = 'order-2';
  expect(closeWarningLines(0, 0, [newer, older], 's1')).toEqual([
    { code: 'waitingRefund', id: 'rf-2', orderId: 'order-2', amountMinor: 200, createdAt: '2026-12-24T09:00:00.000Z' },
    { code: 'waitingRefund', id: 'rf-1', orderId: 'order-1', amountMinor: 100, createdAt: '2026-12-24T15:00:00.000Z' },
  ]);
});

it('b3: leaves out refunds of another session and refunds that are no longer waiting', () => {
  const others = [refund('other', { sessionId: 's2' }), ...(['applied', 'rejected', 'unsent'] as const).map((status) => refund(status, { status }))];
  expect(closeWarningLines(0, 0, [...others, refund('rf-1')], 's1').map((line) => 'id' in line && line.id)).toEqual(['rf-1']);
  expect(closeWarningLines(0, 0, others, 's1')).toEqual([]);
});

it('b4: lists waiting refunds before parked sales and a partly paid sale', () => {
  expect(closeWarningLines(2, 500, [refund('rf-1')], 's1').map(({ code }) => code)).toEqual(['waitingRefund', 'parkedSales', 'partlyPaidSale']);
});

it('b5: words a waiting refund with its amount and time, and the day once it is a later day', () => {
  const line = { code: 'waitingRefund', id: 'rf-1', orderId: 'order-1', amountMinor: 952, createdAt: new Date(2026, 11, 24, 14, 5).toISOString() } as const;
  const text = (time: string) =>
    `The store hasn't confirmed the refund of €9.52 from ${time}. Open its order and send it again first, or the closing report won't count it.`;
  expect(closeWarningText(line, englishT, view)).toBe(text('14:05'));
  expect(closeWarningText(line, englishT, { ...view, now: new Date(2026, 11, 25, 9, 0) })).toBe(text('Thu 24 Dec 14:05'));
});

it('b6: shows waiting refunds in whole yen and dinars with three decimals', () => {
  const line = { code: 'waitingRefund', id: 'rf-1', orderId: 'order-1', createdAt: new Date(2026, 11, 24, 14, 5).toISOString() } as const;
  expect(closeWarningText({ ...line, amountMinor: 1200 }, englishT, { ...view, currency: 'JPY' })).toBe(
    "The store hasn't confirmed the refund of ¥1,200 from 14:05. Open its order and send it again first, or the closing report won't count it.");
  expect(closeWarningText({ ...line, amountMinor: 9520 }, englishT, { ...view, currency: 'KWD' })).toBe(
    "The store hasn't confirmed the refund of KWD\u00a09.520 from 14:05. Open its order and send it again first, or the closing report won't count it.");
});

it('b7: names an earlier refund day in the German date locale', () => {
  const line = { code: 'waitingRefund', id: 'rf-1', orderId: 'order-1', amountMinor: 952, createdAt: new Date(2026, 11, 24, 14, 5).toISOString() } as const;
  expect(closeWarningText(line, englishT, { ...view, locale: 'de-DE', now: new Date(2026, 11, 25, 9, 0) })).toContain('Do., 24. Dez. 14:05');
});
