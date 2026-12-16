import { formatClosureDate, type CashMovement, type RegisterSession } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { xReportLines } from './x-report';

const session = {
  id: 'session-1', register_id: 'drawer-1', store_key: 'vendurepos_orders_0000abcd', status: 'open',
  business_day: '2026-09-30', opened_at_gmt: '2026-09-30T07:00:00.000Z', opened_by: 'cashier@example.com',
  expected_float_minor: null, counted_float_minor: 10000, opening_variance_minor: null,
} as RegisterSession;
const movements: CashMovement[] = [
  { id: 'movement-1', session_id: 'session-1', type: 'paid_out', amountMinor: 500, reason: 'Milk',
    created_at_gmt: '2026-09-30T09:00:00.000Z', created_by: 'cashier@example.com', voids: null, voided_by: null },
  { id: 'movement-2', session_id: 'session-1', type: 'paid_in', amountMinor: 200, reason: 'Change',
    created_at_gmt: '2026-09-30T10:00:00.000Z', created_by: 'cashier@example.com', voids: null, voided_by: 'movement-3' },
  { id: 'movement-3', session_id: 'session-1', type: 'void', amountMinor: 200, reason: 'Change',
    created_at_gmt: '2026-09-30T11:00:00.000Z', created_by: 'cashier@example.com', voids: 'movement-2', voided_by: null },
];
const register = { session, expected: { cash: 10452, external: 952 }, movements, salesCount: 2, blind: false };
const context = { store: 'http://127.0.0.1:3200', currency: 'EUR', timezone: 'UTC', locale: 'en', printedAt: '2026-09-30T12:00:00.000Z' };

it('dates the X report in the till language', () => {
  const german = { timezone: 'UTC', locale: 'de' };
  const refund = { method: 'stripe', amountMinor: 125, observedAt: '2026-09-30T09:15:00.000Z' };
  const lines = xReportLines({ ...register, failedRefunds: [refund] }, { ...context, locale: 'de' }, englishT);
  expect(lines[3]).toContain(formatClosureDate(context.printedAt, german).datetime);
  expect(lines.at(-1)).toContain(formatClosureDate(refund.observedAt, german).datetime);
});

it("prints the open session's figures so far", () => {
  expect(xReportLines(register, context, englishT)).toEqual([
    'X report · Register open', 'http://127.0.0.1:3200', 'Opened Sep 30, 2026, 07:00', 'Printed Sep 30, 2026, 12:00',
    'Sales 2', 'Opening float €100.00', 'Paid out €5.00 Milk', 'Paid in €2.00 Change (voided)', 'Void €2.00 Change',
    'Cash expected €104.52', 'Card expected €9.52',
  ]);
});

it('prints no expected figures while the count is blind', () => {
  expect(xReportLines({ ...register, blind: true }, context, englishT)).toEqual([
    'X report · Register open', 'http://127.0.0.1:3200', 'Opened Sep 30, 2026, 07:00', 'Printed Sep 30, 2026, 12:00',
    'Sales 2', 'Opening float €100.00', 'Paid out €5.00 Milk', 'Paid in €2.00 Change (voided)', 'Void €2.00 Change',
  ]);
});

it('prints a session with no sales or movements', () => {
  expect(xReportLines({ ...register, movements: [], salesCount: 0, expected: { cash: 10000 } }, context, englishT)).toEqual([
    'X report · Register open', 'http://127.0.0.1:3200', 'Opened Sep 30, 2026, 07:00', 'Printed Sep 30, 2026, 12:00',
    'Sales 0', 'Opening float €100.00', 'Cash expected €100.00',
  ]);
});

it('appends failed refunds in order without changing any figures, even for a blind count', () => {
  const failedRefunds = [
    { method: 'stripe', amountMinor: 125, observedAt: session.opened_at_gmt },
    { method: 'stripe', amountMinor: 452, observedAt: '2026-09-30T09:15:00.000Z' },
  ];
  const local = { ...context, timezone: 'Europe/Madrid' };
  for (const blind of [false, true]) {
    const baseline = xReportLines({ ...register, blind }, local, englishT);
    const lines = xReportLines({ ...register, blind, failedRefunds }, local, englishT);
    expect(baseline).toContain('Opened Sep 30, 2026, 09:00');
    expect(lines.slice(0, -2)).toEqual(baseline);
    expect(lines.slice(-2)).toEqual([
      'Card refund €1.25 failed (observed Sep 30, 2026, 09:00); retry it or pay it out another way',
      'Card refund €4.52 failed (observed Sep 30, 2026, 11:15); retry it or pay it out another way',
    ]);
  }
});

it('names each failed refund’s own order without changing the preceding report lines', () => {
  const failedRefunds = [
    { method: 'stripe', amountMinor: 125, observedAt: session.opened_at_gmt, orderCode: 'T7Q2KD' },
    { method: 'stripe', amountMinor: 452, observedAt: '2026-09-30T09:15:00.000Z', orderCode: 'J9XW4P' },
    { method: 'stripe', amountMinor: 300, observedAt: '2026-09-30T10:30:00.000Z' },
  ];
  expect(xReportLines({ ...register, failedRefunds }, context, englishT)).toEqual([
    ...xReportLines(register, context, englishT),
    'Card refund €1.25 for order T7Q2KD failed (observed Sep 30, 2026, 07:00); retry it or pay it out another way',
    'Card refund €4.52 for order J9XW4P failed (observed Sep 30, 2026, 09:15); retry it or pay it out another way',
    'Card refund €3.00 failed (observed Sep 30, 2026, 10:30); retry it or pay it out another way',
  ]);
});

it('prints the original failed refund wording for an empty order code', () => {
  const failedRefunds = [{ method: 'stripe', amountMinor: 125, observedAt: session.opened_at_gmt, orderCode: '' }];
  expect(xReportLines({ ...register, failedRefunds }, context, englishT).at(-1))
    .toBe('Card refund €1.25 failed (observed Sep 30, 2026, 07:00); retry it or pay it out another way');
});

it('names a failed cash refund as a cash refund (#1022)', () => {
  const failedRefunds = [
    { method: 'cash', amountMinor: 125, observedAt: session.opened_at_gmt, orderCode: 'T7Q2KD' },
    { method: 'cash', amountMinor: 300, observedAt: session.opened_at_gmt },
    { method: 'stripe', amountMinor: 452, observedAt: session.opened_at_gmt, orderCode: 'J9XW4P' },
  ];
  expect(xReportLines({ ...register, failedRefunds }, context, englishT).slice(-3)).toEqual([
    'Cash refund €1.25 for order T7Q2KD failed (observed Sep 30, 2026, 07:00); retry it or pay it out another way',
    'Cash refund €3.00 failed (observed Sep 30, 2026, 07:00); retry it or pay it out another way',
    'Card refund €4.52 for order J9XW4P failed (observed Sep 30, 2026, 07:00); retry it or pay it out another way',
  ]);
});

it('trims the order code and ignores a blank or non-string one (#1021 review)', () => {
  const failedRefunds = ['  T7Q2KD  ', '   ', 42 as unknown as string].map((orderCode) => ({
    method: 'stripe', amountMinor: 125, observedAt: session.opened_at_gmt, orderCode,
  }));
  const lines = xReportLines({ ...register, failedRefunds }, context, englishT);
  const noOrder = 'Card refund €1.25 failed (observed Sep 30, 2026, 07:00); retry it or pay it out another way';
  expect(lines.at(-3)).toContain('for order T7Q2KD failed');
  expect(lines.at(-2)).toBe(noOrder);
  expect(lines.at(-1)).toBe(noOrder);
});

it('reads every word of the X report from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  expect(xReportLines(register, context, keyT)).toEqual([
    'vendurepos.x_report.title', 'http://127.0.0.1:3200', 'vendurepos.x_report.opened', 'vendurepos.x_report.printed',
    'vendurepos.x_report.sales', 'vendurepos.x_report.opening_float', 'vendurepos.x_report.movement',
    'vendurepos.x_report.movement_voided', 'vendurepos.x_report.movement', 'vendurepos.x_report.tender_expected',
    'vendurepos.x_report.tender_expected',
  ]);
  expect(xReportLines({ ...register, failedRefunds: [{ method: 'stripe', amountMinor: 125, observedAt: session.opened_at_gmt }] }, context, keyT).at(-1))
    .toBe('vendurepos.x_report.failed_refund');
  const failedRefunds = [{ method: 'stripe', amountMinor: 125, observedAt: session.opened_at_gmt, orderCode: 'T7Q2KD' }];
  expect(xReportLines({ ...register, failedRefunds }, context, keyT).at(-1)).toBe('vendurepos.x_report.failed_refund_order');
  const cash = { method: 'cash', amountMinor: 125, observedAt: session.opened_at_gmt };
  expect(xReportLines({ ...register, failedRefunds: [{ ...cash, orderCode: 'T7Q2KD' }, cash] }, context, keyT).slice(-2))
    .toEqual(['vendurepos.x_report.failed_refund_cash_order', 'vendurepos.x_report.failed_refund_cash']);
});
