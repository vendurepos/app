import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatClosureDate, type Closure, type RegisterSession } from '@tallyui/pos';
import { describe, expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { closureHistoryRows, openSessionRows, zCopyLines } from './closure-history';
import { handoverSlipLines } from './handover-slip';
import { dateLocale, deviceLocale, type LanguageCode } from './language-setting';
import { openSince } from './open-since';
import { xReportLines } from './x-report';
import { zReportLines } from './z-report';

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
  it("uses the till language with a German device's region", () => {
    expect(dateLocale('en', 'de-DE')).toBe('en-DE');
  });
  it.each([
    ['en_AU', 'en'],
    ['en-u-ca-buddhist', 'en'],
    ['en-AU-u-ca-islamic-nu-arab', 'en-AU'],
    ['zh-Hant-TW', 'en-150'],
    ['zh-Hant-HK', 'en-HK'],
    ['pa-Guru-IN', 'en-IN'],
    ['es-ES', 'en-ES'],
    ['vi-VN', 'en-150'],
    ['en-VN', 'en-150'],
    ['de', 'en'],
    ['En-GB', 'En-GB'],
    ['en-US-x-private', 'en-US'],
  ])('uses %s as the device and returns %s', (device, expected) => {
    expect(dateLocale('en', device)).toBe(expected);
  });
  it('uses the bare till language when no region fallback is listed', () => {
    // only 'en' is a till language today; a later one with no REGION_FALLBACK entry falls back to its bare code
    expect(dateLocale('de' as LanguageCode, 'en-VN')).toBe('de');
  });
  it('every answer is a tag Intl accepts', () => {
    for (const device of ['en', 'en-GB', 'en_AU', 'en-u-ca-buddhist', 'en-AU-u-nu-thai', 'de-DE', 'zh-Hant-TW', 'En-gb', '', 'vi-VN', 'es-ES']) {
      expect(() => new Intl.DateTimeFormat(dateLocale('en', device))).not.toThrow();
    }
    const at = '2026-12-14T14:05:00.000Z';
    expect(formatClosureDate(at, { timezone: 'UTC', locale: dateLocale('en', 'en-u-ca-buddhist-nu-thai') }).datetime)
      .toBe(formatClosureDate(at, { timezone: 'UTC', locale: 'en' }).datetime);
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
    opened_at: at, closed_at: at, business_day: '2026-01-01', till_expected: {}, expected: {}, counted: {}, variance: {},
    period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: '0.1.0', print_count: 0, order_ids: [], movement_ids: [], breakdowns: {},
  };
  const dates = new Map<string, string>();
  for (const device of ['en-GB', 'en-US', 'de-DE', 'es-ES']) {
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

    const z = zReportLines(closure, context, englishT);
    expect(z[2]).toContain(expected);
    expect(z[3]).toContain(expected);

    const listed = closureHistoryRows([closure], { ownRegisterId: session.register_id, names: {}, storeKey: '',
      currency: 'EUR', timezone: 'UTC', locale, today: '2026-01-01', blind: false, t: englishT });
    expect(listed[0]?.closedAt).toBe(expected);

    const rows = openSessionRows([], rowOptions);
    expect(rows[0]?.since).toContain(expected);
    expect(openSessionRows([], rowOptions)).toEqual(rows);
  }
  expect(dates.get('en-GB')).toContain('14 Dec 2026');
  expect(dates.get('en-US')).toContain('Dec 14, 2026');
  expect(dates.get('de-DE')).toContain('14 Dec 2026, 14:05');
  expect(dates.get('es-ES')).toContain('14 Dec 2026, 14:05');
});

it('open since dates another day in the device order of the till language', () => {
  const opened = new Date(2026, 10, 16, 14, 38);
  const now = new Date(2026, 10, 17, 9, 0);
  const dates = new Map<string, string>();
  for (const device of ['en-GB', 'en-US', 'de-DE', 'es-ES']) {
    const locale = dateLocale('en', device);
    const result = openSince(opened, now, locale);
    expect(result).toBe(`${new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short' }).format(opened)} 14:38`);
    expect(openSince(opened, now, locale)).toBe(result);
    dates.set(device, result);
  }
  expect(dates.get('en-GB')).toBe('Mon 16 Nov 14:38');
  expect(dates.get('en-US')).toBe('Mon, Nov 16 14:38');
  expect(dates.get('de-DE')).toBe('Mon, 16 Nov 14:38');
  expect(dates.get('es-ES')).toBe('Mon, 16 Nov 14:38');
});

it('the #897 sites format dates only in the locale they are given', () => {
  const SITES = ['./open-since.ts', './till-sales-hero.tsx', './customer-fields.ts', './customer-sheet.tsx', './order-list.ts', './orders-panel.tsx', './receipt-email.ts', './register-conflict.ts', './order-detail.ts', './customers-panel.tsx', './sync-log-card.tsx', './receipt-date.ts', './standard-receipt.ts', './order-receipt.tsx', './sale-receipt.tsx'];
  const SITE_COMPONENTS: readonly [file: string, call: RegExp, hooks: number][] = [
    ['./reports-drawer-card.tsx', /openSince\([^\n]*, locale\)/, 1],
    ['./till-frame.tsx', /openSince\([^\n]*, locale\)/, 1],
    ['./register-choice-settings.tsx', /registerChoices\([^\n]*, locale\)/, 1],
    ['../components/till-screen.tsx', /countDescription\([^\n]*, locale\)/, 2],
    ['./till-sales-hero.tsx', /compareLabel\([^\n]*, locale\)/, 1],
    ['./till-sales-hero.tsx', /dayAxisLabel\([^\n]*, locale\)/, 1],
    ['./customer-sheet.tsx', /useCustomerFields\([^\n]*, locale\)/, 1],
    ['./customer-sheet.tsx', /toLocaleDateString\(locale, /, 1],
    ['./customer-fields.ts', /customerFieldValue\([^\n]*, locale\)/, 0],
    ['./orders-panel.tsx', /groupOrdersByDay\([^\n]*, locale\)/, 2],
    ['./orders-panel.tsx', /toLocaleString\(locale\)/, 2],
    ['./orders-panel.tsx', /toLocaleTimeString\(locale, /, 2],
    ['./receipt-email-action.tsx', /receiptEmailFailureText\([^\n]*, locale\)/, 1],
    ['./register-conflict-card.tsx', /registerConflictText\([^\n]*, locale\)/, 1],
    ['./order-sheet.tsx', /orderHeaderMeta\([^\n]*, locale \}\)/, 1],
    ['./customers-panel.tsx', /new Intl\.DateTimeFormat\(locale, \{/, 1],
    ['./sync-log-card.tsx', /toLocaleTimeString\(locale\)/, 1],
    ['./order-receipt.tsx', /date: receiptDate\(receipt\.header\.date, locale\)/, 1],
    ['./sale-receipt.tsx', /printStandardReceipt\(receipt, locale\)/, 1],
    ['./standard-receipt-preview.tsx', /dialogReceiptHtml\(receipt, locale, paper\)/, 1],
    ['./receipt-printer.ts', /printReceiptTo\(to, receipt, t, locale\)/, 1],
  ];
  for (const file of SITES) expect(readFileSync(resolve(__dirname, file), 'utf8')).not.toMatch(/'en-GB'|toLocale\w*String\((undefined|\))|DateTimeFormat\((undefined|\))/);
  expect(readFileSync(resolve(__dirname, './order-list.ts'), 'utf8')).not.toContain('Intl.DateTimeFormat(undefined');
  for (const [file, call, hooks] of SITE_COMPONENTS) {
    const source = readFileSync(resolve(__dirname, file), 'utf8');
    expect(source).toMatch(call);
    expect(source.match(/const locale = useDateLocale\(\);/g)?.length ?? 0).toBeGreaterThanOrEqual(hooks);
    expect(source).not.toMatch(/const locale = (?!useDateLocale\(\);)/);
  }
  const reports = readFileSync(resolve(__dirname, './till-reports.ts'), 'utf8');
  expect(reports.match(/'en-GB'/g)?.length).toBe(1);
  expect(reports).toMatch(/new Intl\.DateTimeFormat\('en-GB', \{[^\n]*hourCycle: 'h23'/);
});
