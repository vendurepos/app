import { formatClosureDate, TAX_ROUNDING_MIXED_NOTE, type Closure } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { closureWords, unsyncedNote, zReportLines } from './z-report';

// A closure as writeClosure freezes it: a float of 100.00, a cash and a card sale of 9.52 at 19 %, a paid out of 5.00,
// and the cash counted exactly.
const closure: Closure = {
  id: 'session-1', session_id: 'session-1', register_id: 'drawer-1', store_key: 'vendurepos_orders_0000abcd', number: 3,
  opened_at: '2026-09-30T07:00:00.000Z', business_day: '2026-09-30', closed_by: 'cashier@example.com',
  closed_at: '2026-09-30T17:00:00.000Z',
  till_expected: { cash: 10452, external: 952 }, expected: { cash: 10452, external: 952 }, counted: { cash: 10452 },
  variance: { cash: 0 }, period_sales_total_minor: 1904, period_refunds_total_minor: 0, perpetual_sales_total_minor: 1904,
  perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0, software_version: '0.1.0', printed_at: null,
  print_count: 0, order_ids: ['order-1', 'order-2'], movement_ids: ['movement-1'],
  breakdowns: {
    payment_methods: { cash: { sales_minor: 952, refunds_minor: 0 }, external: { sales_minor: 952, refunds_minor: 0 } },
    tax_rates: { 190000: { name: 'Tax 19%', net_minor: 1600, tax_minor: 304, gross_minor: 1904 } },
    opening_float: { expected_minor: null, counted_minor: 10000, variance_minor: null },
    movements: [{ id: 'movement-1', type: 'paid_out', amountMinor: 500, reason: 'Milk', voids: null,
      created_at_gmt: '2026-09-30T09:00:00.000Z', created_by: 'cashier@example.com', voided_by: null }],
    transaction_count: 2,
  },
} as Closure;

const context = { store: 'http://127.0.0.1:3200', currency: 'EUR', timezone: 'UTC', locale: 'en', printedAt: '2026-09-30T17:01:00.000Z' };

it('dates the Z report in the till language', () => {
  const lines = zReportLines(closure, { ...context, locale: 'de' }, englishT);
  expect(lines[2]).toContain(formatClosureDate(closure.opened_at, { timezone: 'UTC', locale: 'de' }).datetime);
});

it('reads every word of the Z report from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  const noted = { ...closure, breakdowns: { ...closure.breakdowns, variance_note: 'Till drawer jammed' } };
  expect(zReportLines(noted, context, keyT)).toEqual([
    'vendurepos.z_report.title', 'http://127.0.0.1:3200', 'vendurepos.z_report.opened', 'vendurepos.z_report.closed',
    'vendurepos.z_report.sales', 'vendurepos.z_report.sales_total', 'vendurepos.z_report.refunds_total', 'vendurepos.z_report.opening_float',
    'vendurepos.z_report.tender_sales', 'vendurepos.z_report.tender_sales', 'vendurepos.z_report.tax_rate', 'vendurepos.z_report.movement',
    'vendurepos.z_report.tender_expected', 'vendurepos.z_report.tender_counted', 'vendurepos.z_report.tender_variance',
    'vendurepos.z_report.tender_expected', 'vendurepos.z_report.count_note', 'vendurepos.z_report.perpetual_sales', 'vendurepos.z_report.perpetual_refunds',
  ]);
  const voided = { ...closure, breakdowns: { ...closure.breakdowns,
    movements: [{ ...(closure.breakdowns.movements as Record<string, unknown>[])[0], voided_by: 'movement-2' }], approved_by_name: 'Sam' }, unsynced_count: 2 };
  const lines = zReportLines(voided, context, keyT);
  expect(lines).toContain('vendurepos.z_report.movement_voided');
  expect(lines).toContain('vendurepos.z_report.approved_by');
  expect(lines.at(-1)).toBe('vendurepos.z_report.unsynced');
});

it('prints the trimmed count note once between the last tender and perpetual sales', () => {
  const noted = { ...closure, breakdowns: { ...closure.breakdowns, variance_note: '  Till drawer jammed  ' } };
  const lines = zReportLines(noted, context, englishT);
  const note = 'Count note: Till drawer jammed';
  expect(lines.filter((line) => line.startsWith('Count note'))).toEqual([note]);
  const lastTender = lines.indexOf('Card expected €9.52');
  expect(lines.slice(lastTender, lastTender + 3)).toEqual(['Card expected €9.52', note, 'Perpetual sales €19.04']);
});

it('omits the count note when absent or blank', () => {
  const blank = { ...closure, breakdowns: { ...closure.breakdowns, variance_note: '  ' } };
  for (const row of [closure, blank]) {
    expect(zReportLines(row, context, englishT).filter((line) => line.startsWith('Count note'))).toEqual([]);
  }
});

it('says the still-syncing note in English by count', () => {
  expect(unsyncedNote(1, englishT)).toBe('1 order still syncing');
  expect(unsyncedNote(2, englishT)).toBe('2 orders still syncing');
  expect(unsyncedNote(0, englishT)).toBe('0 orders still syncing');
});

it('prints a voided movement in English, marked voided', () => {
  const voided = { ...closure, breakdowns: { ...closure.breakdowns,
    movements: [{ ...(closure.breakdowns.movements as Record<string, unknown>[])[0], voided_by: 'movement-2' }] } };
  expect(zReportLines(voided, context, englishT)).toContain('Paid out €5.00 Milk (voided)');
  expect(zReportLines(voided, context, englishT)).not.toContain('Paid out €5.00 Milk');
});

it('reads the closure words TallyUI prints from the catalogue', () => {
  expect(closureWords(englishT)).toEqual({
    over: 'over', short: 'short', exact: 'exact', paid_in: 'Paid in', paid_out: 'Paid out', no_sale: 'No sale', void: 'Void',
    discarded_parked_sale: 'Discarded parked sale', discarded_unreadable: 'Recorded at park, payments unreadable', late_refund: 'Late refund',
    late_refund_paid_before: 'Late refund, paid out before this session', late_refund_no_cash: 'Late refund, no cash',
  });
  const keyT = ((key: string) => key) as AppT;
  expect(closureWords(keyT)).toEqual({
    over: 'vendurepos.closure_words.over', short: 'vendurepos.closure_words.short', exact: 'vendurepos.closure_words.exact',
    paid_in: 'vendurepos.closure_words.paid_in', paid_out: 'vendurepos.closure_words.paid_out',
    no_sale: 'vendurepos.closure_words.no_sale', void: 'vendurepos.closure_words.void',
    discarded_parked_sale: 'vendurepos.closure_words.discarded_parked_sale', discarded_unreadable: 'vendurepos.closure_words.discarded_unreadable',
    late_refund: 'vendurepos.closure_words.late_refund',
    late_refund_paid_before: 'vendurepos.closure_words.late_refund_paid_before',
    late_refund_no_cash: 'vendurepos.closure_words.late_refund_no_cash',
  });
  const words = { ...closure, breakdowns: { ...closure.breakdowns, movements: [
    { ...(closure.breakdowns.movements as Record<string, unknown>[])[0], type: 'paid_in', reason: 'Change' },
    { ...(closure.breakdowns.movements as Record<string, unknown>[])[0], id: 'movement-3', type: 'no_sale', amountMinor: 0, reason: 'Drawer' },
  ] } };
  const lines = zReportLines(words, context, englishT);
  expect(lines).toContain('Paid in €5.00 Change');
  expect(lines.some((line) => line.startsWith('No sale ') && line.endsWith(' Drawer'))).toBe(true);
});

// #595: one refund in cash with its tax, one on a card terminal without a tax figure, both made in an earlier session.
const late = { ...closure, breakdowns: { ...closure.breakdowns, variance_note: 'Till drawer jammed', late_refunds: [
  { refund_id: 'refund-1', order_id: 'order-9', session_id: 'session-0', by_method: { cash: 952 }, amount_minor: 952, tax_minor: 152 },
  { refund_id: 'refund-2', order_id: 'order-8', session_id: 'session-0', by_method: { external: 300 }, amount_minor: 300 },
] } };

it('z1: prints each late refund and one note between the count note and the perpetual totals', () => {
  const lines = zReportLines(late, context, englishT);
  const from = lines.indexOf('Count note: Till drawer jammed');
  const added = ['Late refund €9.52', '  In cash €9.52', '  Tax €1.52', 'Late refund €3.00',
    "Late refunds were made in an earlier session and confirmed in this one. They are in the expected amounts, but not in this report's refund, tax and rounding totals."];
  expect(lines.slice(from + 1, from + 7)).toEqual([...added, 'Perpetual sales €19.04']);
  expect(lines.filter((line) => !added.includes(line))).toEqual(
    zReportLines({ ...late, breakdowns: { ...late.breakdowns, late_refunds: undefined } }, context, englishT));
});

it('z3: reads the late refund lines from the catalogue', () => {
  const lines = zReportLines(late, context, ((key: string) => key) as AppT);
  expect(lines.filter((line) => line.includes('late_refund'))).toEqual([
    'vendurepos.z_report.late_refund', '  vendurepos.z_report.late_refund_cash', '  vendurepos.z_report.late_refund_tax',
    'vendurepos.z_report.late_refund', 'vendurepos.z_report.late_refund_note',
  ]);
});

it('z4: prints noted refunds after the late refund note and explains a cash shortage only for cash', () => {
  const cash = { refund_id: 'refund-3', order_id: 'order-7', session_id: 'session-0', answer: 'paid_out',
    by_method: { cash: 476 }, amount_minor: 476, tax_minor: 76, closure_number: 2 };
  const card = { refund_id: 'refund-4', order_id: 'order-6', session_id: 'session-0', answer: 'no_cash',
    by_method: { external: 725 }, amount_minor: 725 };
  const lines = zReportLines(late, context, englishT);
  const at = lines.indexOf('Perpetual sales €19.04');
  const before = lines.slice(0, at), after = lines.slice(at);
  const note = 'These refunds were made in an earlier session and are in no figure of this report.';
  const both = { ...late, breakdowns: { ...late.breakdowns, noted_late_refunds: [cash, card] } };
  expect(zReportLines(both, context, englishT)).toEqual([
    ...before, 'Late refund, paid out before this session €4.76', '  In cash €4.76', '  Tax €0.76', '  Made in closure #2',
    'Late refund, no cash €7.25', note,
    'Cash paid out before this session opened can show as a shortage where the drawer was next counted: at an earlier close, or at this opening.',
    ...after,
  ]);
  const cardOnly = { ...late, breakdowns: { ...late.breakdowns, noted_late_refunds: [card] } };
  expect(zReportLines(cardOnly, context, englishT)).toEqual([...before, 'Late refund, no cash €7.25', note, ...after]);
});

// z2 (#595): the whole list, so a closure without late refunds prints no line or note about them.
it("prints the closure document's own figures", () => {
  expect(zReportLines(closure, context, englishT)).toEqual([
    'Z report · Closure #3', 'http://127.0.0.1:3200', 'Opened Sep 30, 2026, 07:00', 'Closed Sep 30, 2026, 17:00',
    'Sales 2', 'Sales total €19.04', 'Refunds total €0.00', 'Opening float €100.00', 'Cash sales €9.52', 'Card sales €9.52',
    'Tax 19%: net €16.00, tax €3.04, gross €19.04', 'Paid out €5.00 Milk',
    'Cash expected €104.52', 'Cash counted €104.52', 'Cash variance €0.00', 'Card expected €9.52',
    'Perpetual sales €19.04', 'Perpetual refunds €0.00',
  ]);
});

it("prints the period's refunds and the perpetual totals as frozen, and no line for a figure the closure was frozen without", () => {
  const refunded = { ...closure, period_refunds_total_minor: 200, perpetual_sales_total_minor: 50000, perpetual_refunds_total_minor: 1200 };
  const lines = zReportLines(refunded, context, englishT);
  expect(lines[lines.indexOf('Sales total €19.04') + 1]).toBe('Refunds total €2.00');
  const lastTender = lines.indexOf('Card expected €9.52');
  expect(lines.slice(lastTender + 1, lastTender + 3)).toEqual(['Perpetual sales €500.00', 'Perpetual refunds €12.00']);
  const older: Partial<Closure> = { ...closure };
  delete older.period_refunds_total_minor;
  delete older.perpetual_sales_total_minor;
  delete older.perpetual_refunds_total_minor;
  const withoutFigures = zReportLines(older as Closure, context, englishT);
  const isNew = (line: string) => /^(Refunds total|Perpetual )/.test(line);
  expect(withoutFigures.filter(isNew)).toEqual([]);
  expect(withoutFigures.join('\n')).not.toContain('NaN');
  expect(withoutFigures).toEqual(zReportLines(closure, context, englishT).filter((line) => !isNew(line)));
  const nulls = { ...closure, period_refunds_total_minor: null, perpetual_sales_total_minor: null, perpetual_refunds_total_minor: null };
  expect(zReportLines(nulls as unknown as Closure, context, englishT).filter(isNew)).toEqual([]);
});

it("notes the closure's orders still syncing when it was written, and nothing when there are none", () => {
  expect(zReportLines({ ...closure, unsynced_count: 2, unsynced_total_minor: 1904 }, context, englishT).at(-1)).toBe('2 orders still syncing');
  expect(zReportLines({ ...closure, unsynced_count: 1 }, context, englishT).at(-1)).toBe('1 order still syncing');
  expect(zReportLines(closure, context, englishT).join('\n')).not.toContain('syncing');
});

it('prints the mixed tax rounding note when the sales used more than one rounding (TallyUI #318)', () => {
  const mixed = { ...closure, breakdowns: { ...closure.breakdowns, tax_rounding_mixed: true } };
  expect(zReportLines(mixed, context, englishT).at(-1)).toBe(TAX_ROUNDING_MIXED_NOTE);
  expect(TAX_ROUNDING_MIXED_NOTE)
    .toBe("This register's sales used more than one tax rounding method. Each sale's tax is as its receipt showed.");
  expect(zReportLines(closure, context, englishT)).not.toContain(TAX_ROUNDING_MIXED_NOTE);
});

it('prints a typed approver when the closure carries one', () => {
  const approved = { ...closure, breakdowns: { ...closure.breakdowns, approved_by_name: 'Sam (typed)' } };
  expect(zReportLines(approved, context, englishT)).toContain('Approved by Sam (typed)');
  expect(zReportLines(closure, context, englishT).some((line) => line.startsWith('Approved by '))).toBe(false);
});
