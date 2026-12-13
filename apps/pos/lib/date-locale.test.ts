import { formatClosureDate, type Closure, type RegisterSession } from '@tallyui/pos';
import { describe, expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { openSessionRows, zCopyLines } from './closure-history';
import { handoverSlipLines } from './handover-slip';
import { dateLocale, deviceLocale } from './language-setting';
import { xReportLines } from './x-report';

describe('dateLocale', () => {
  it('keeps British English', () => {
    expect(dateLocale('en', 'en-GB')).toBe('en-GB');
  });
  it('keeps US English', () => {
    expect(dateLocale('en', 'en-US')).toBe('en-US');
  });
  it('keeps bare English', () => {
    expect(dateLocale('en', 'en')).toBe('en');
  });
  it('uses the till language on a German device', () => {
    expect(dateLocale('en', 'de-DE')).toBe('en');
  });
  it('matches the language case-insensitively without changing the device string', () => {
    expect(dateLocale('en', 'EN_au')).toBe('EN_au');
  });
  it('defaults to the runtime device locale', () => {
    expect(dateLocale('en')).toBe(dateLocale('en', deviceLocale()));
  });
});

it('the screen and every printed document date one instant identically on one device', () => {
  const at = '2026-12-14T14:05:00.000Z';
  const session: RegisterSession = {
    id: 'session-1', register_id: 'drawer-1', status: 'open', opened_at_gmt: '2026-09-30T07:00:00.000Z', counted_float_minor: 10000,
  };
  const register = { session, expected: {}, movements: [], salesCount: 0, blind: false };
  const outbox = { sales: { pending: 0, rejected: 0, stuck: 0 }, tillUpdates: { pending: 0, rejected: 0, stuck: 0 } };
  const closure: Closure = {
    id: session.id, session_id: session.id, register_id: session.register_id, number: 3,
    opened_at: session.opened_at_gmt, closed_at: '2026-09-30T17:00:00.000Z', till_expected: {}, expected: {}, counted: {}, variance: {},
    period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: '0.1.0', print_count: 0, order_ids: [], movement_ids: [], breakdowns: {},
  };
  const dates = new Map<string, string>();
  for (const device of ['en-GB', 'en-US', 'de-DE']) {
    const locale = dateLocale('en', device);
    const expected = formatClosureDate(at, { timezone: 'UTC', locale }).datetime;
    dates.set(device, expected);
    const context = { store: 'Shop', currency: 'EUR', timezone: 'UTC', locale, printedAt: at };
    const slipContext = { ...context, cashier: 'cashier@example.com', outbox };
    const rowOptions = { ownRegisterId: session.register_id, timezone: 'UTC', locale, own: { status: 'open', openedAt: at }, t: englishT };

    const report = xReportLines(register, context, englishT);
    expect(report[3]).toContain(expected);
    expect(xReportLines(register, context, englishT)).toEqual(report);

    const slip = handoverSlipLines(register, slipContext, englishT);
    expect(slip[3]).toContain(expected);
    expect(handoverSlipLines(register, slipContext, englishT)).toEqual(slip);

    const copy = zCopyLines(closure, context, englishT);
    expect(copy[1]).toContain(expected);
    expect(zCopyLines(closure, context, englishT)).toEqual(copy);

    const rows = openSessionRows([], rowOptions);
    expect(rows[0]?.since).toContain(expected);
    expect(openSessionRows([], rowOptions)).toEqual(rows);
  }
  expect(dates.get('en-GB')).toContain('14 Dec 2026');
  expect(dates.get('en-US')).toContain('Dec 14, 2026');
  expect(dates.get('de-DE')).toBe(formatClosureDate(at, { timezone: 'UTC', locale: 'en' }).datetime);
});
