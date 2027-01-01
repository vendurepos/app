import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
    cards_to_check: 'Card payments to check', late_card_payments: 'Card payments decided after their session closed',
    late_card_confirmed: 'Confirmed', late_card_not_taken: 'Not taken', late_card_hold_open: 'Not taken, hold still open',
    outside_session_cash: 'Cash taken outside a session', outside_session_payment: 'Payment taken outside a session',
    outside_session_counted: 'Counted in this session', outside_session_not_counted: 'Not counted in this session',
    outside_session_discarded: 'The sale was discarded', outside_session_in_sales: 'In the sales total',
    discarded_cash_given_back: 'Cash given back', discarded_cash_kept: 'Cash kept in the drawer',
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
    cards_to_check: 'vendurepos.closure_words.cards_to_check', late_card_payments: 'vendurepos.closure_words.late_card_payments',
    late_card_confirmed: 'vendurepos.closure_words.late_card_confirmed', late_card_not_taken: 'vendurepos.closure_words.late_card_not_taken',
    late_card_hold_open: 'vendurepos.closure_words.late_card_hold_open',
    outside_session_cash: 'vendurepos.closure_words.outside_session_cash', outside_session_payment: 'vendurepos.closure_words.outside_session_payment',
    outside_session_counted: 'vendurepos.closure_words.outside_session_counted',
    outside_session_not_counted: 'vendurepos.closure_words.outside_session_not_counted',
    outside_session_discarded: 'vendurepos.closure_words.outside_session_discarded',
    outside_session_in_sales: 'vendurepos.closure_words.outside_session_in_sales',
    discarded_cash_given_back: 'vendurepos.closure_words.discarded_cash_given_back',
    discarded_cash_kept: 'vendurepos.closure_words.discarded_cash_kept',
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

const cashNoteEarlier = 'Cash paid out before this session opened can show as a shortage where the drawer was next counted: at an earlier close, at this opening, or on another till that took the register over.';

it('n1: names another till in the cash note when a refund paid in cash has no closure number', () => {
  const numbered = { refund_id: 'refund-3', order_id: 'order-7', session_id: 'session-0', answer: 'paid_out',
    by_method: { cash: 476 }, amount_minor: 476, closure_number: 2 };
  const unnumbered = { refund_id: 'refund-5', order_id: 'order-5', session_id: 'session-x', answer: 'paid_out', by_method: { cash: 100 }, amount_minor: 100 };
  const card = { refund_id: 'refund-4', order_id: 'order-6', session_id: 'session-x', answer: 'no_cash', by_method: { external: 725 }, amount_minor: 725 };
  const added = (rows: object[]) => addedLines({ noted_late_refunds: rows }, 'Card expected €9.52');
  const note = 'These refunds were made in an earlier session and are in no figure of this report.';
  const numberedLines = ['Late refund, paid out before this session €4.76', '  In cash €4.76', '  Made in closure #2'];
  expect(added([numbered, unnumbered])).toEqual([
    ...numberedLines, 'Late refund, paid out before this session €1.00', '  In cash €1.00', note, cashNoteEarlier,
  ]);
  // A card refund without a number leaves today's note.
  expect(added([numbered, card])).toEqual([...numberedLines, 'Late refund, no cash €7.25', note,
    'Cash paid out before this session opened can show as a shortage where the drawer was next counted: at an earlier close, or at this opening.']);
});

/** The lines the Z gains from these breakdowns, all in one place right after `after`; the rest of the Z is as without them. */
function addedLines(breakdowns: object, after: string, base = closure, currency = 'EUR', t = englishT): string[] {
  const without = zReportLines(base, { ...context, currency }, t);
  const lines = zReportLines({ ...base, breakdowns: { ...base.breakdowns, ...breakdowns } }, { ...context, currency }, t);
  const from = without.indexOf(after) + 1, to = from + lines.length - without.length;
  expect(from).toBeGreaterThan(0);
  expect([...lines.slice(0, from), ...lines.slice(to)]).toEqual(without);
  return lines.slice(from, to);
}

const carried = [
  { order_id: 'order-7', payment_id: 'payment-7', session_id: 'session-0', closure_number: 2, closed_at: '2026-09-29T17:00:00.000Z', amount_minor: 1200 },
  { order_id: 'order-6', payment_id: 'payment-6', session_id: 'session-x', amount_minor: 350 },
];
const toCheck = { count: 3, amount_minor: 2502, carried };
const card = { order_id: 'order-9', payment_id: 'payment-9', session_id: 'session-0', closure_number: 2,
  closed_at: '2026-09-29T17:00:00.000Z', method: 'external', state: 'captured', amount_minor: 1190 };
const confirmed = { lines: [{ ...card, sale_count: 1, tax_rates: [{ rate_ppm: 190000, net_minor: 1000, tax_minor: 190 }] }],
  in_minor: 1190, out_minor: 0, net_minor: 1190, sale_count: 1, tax_rates: [{ rate_ppm: 190000, net_minor: 1000, tax_minor: 190 }] };
const unknownRow = { ...card, order_id: 'order-4', payment_id: 'payment-4', closure_number: 1, closed_at: '2026-09-28T17:00:00.000Z', amount_minor: 500 };
const heading = 'Card payments decided after their session closed';
const unknownLines = ['  Confirmed €5.00, closure #1, Sep 28, 2026, 17:00',
  "    Closure #1 was closed by an earlier version, so this till can't tell whether its report counted this payment."];
const lateNote = "These payments belong to earlier sessions. They are not in this report's sales, takings or tax.";

it('c1: prints the card payments to check after the tenders and before the count note', () => {
  const noted = { ...closure, breakdowns: { ...closure.breakdowns, variance_note: 'Till drawer jammed' } };
  expect(addedLines({ cards_to_check: { count: 2, amount_minor: 1904 } }, 'Card expected €9.52', noted)).toEqual(['Card payments to check (2) €19.04']);
});

it('c2: prints each card payment carried over, with its closure when it has one', () => {
  expect(addedLines({ cards_to_check: toCheck }, 'Card expected €9.52')).toEqual([
    'Card payments to check (3) €25.02', '  Of these, closure #2, Sep 29, 2026, 17:00: €12.00', '  Of these, from an earlier session: €3.50',
  ]);
});

it('k1: prints a late card payment confirmed, its sale and its tax, after the noted refunds', () => {
  const noted = { ...late, breakdowns: { ...late.breakdowns, noted_late_refunds: [
    { refund_id: 'refund-3', order_id: 'order-7', session_id: 'session-x', answer: 'paid_out', by_method: { cash: 476 }, amount_minor: 476 }] } };
  const totals = ['  Added €11.90', '  Net change €11.90', '  Sales +1'];
  const row = ['  Confirmed €11.90, closure #2, Sep 29, 2026, 17:00', '    Counts this sale and its tax in the totals of this list.'];
  expect(addedLines({ late_card_payments: confirmed }, cashNoteEarlier, noted)).toEqual(
    [heading, ...row, ...totals, '  Tax 19%: net €10.00, tax €1.90', lateNote]);
  // A rate with a code names it, and the unknown rows follow the totals.
  const coded = { ...confirmed, unknown: [unknownRow], tax_rates: [{ rate_ppm: 190000, code: 'DE', net_minor: 1000, tax_minor: 190 }] };
  expect(addedLines({ late_card_payments: coded }, cashNoteEarlier, noted)).toEqual(
    [heading, ...row, ...totals, '  Tax 19% (DE): net €10.00, tax €1.90', ...unknownLines, lateNote]);
});

it('k2: prints late card payments not taken, with the hold still open or not, and what they take off', () => {
  const off = [{ rate_ppm: 190000, net_minor: -1000, tax_minor: -190 }];
  const notTaken = { lines: [
    { ...card, state: 'failed', hold_released: true, amount_minor: -1190, sale_count: -1, tax_rates: off },
    { ...card, order_id: 'order-8', payment_id: 'payment-8', state: 'failed', hold_released: false, amount_minor: -300 },
  ], in_minor: 0, out_minor: 1490, net_minor: -1490, sale_count: -1, tax_rates: off };
  expect(addedLines({ late_card_payments: notTaken }, 'Card expected €9.52')).toEqual([
    heading, '  Not taken -€11.90, closure #2, Sep 29, 2026, 17:00', '    Takes this sale and its tax off the totals of this list.',
    '  Not taken, hold still open -€3.00, closure #2, Sep 29, 2026, 17:00',
    '  Taken off €14.90', '  Net change -€14.90', '  Sales -1', '  Tax 19%: net -€10.00, tax -€1.90', lateNote,
  ]);
});

it('k3: prints no totals when no late card payment has a known figure', () => {
  const onlyUnknown = { lines: [], unknown: [unknownRow], in_minor: 0, out_minor: 0, net_minor: 0, sale_count: 0, tax_rates: [] };
  expect(addedLines({ late_card_payments: onlyUnknown }, 'Card expected €9.52')).toEqual([heading, ...unknownLines, lateNote]);
});

it('k4: prints yen without decimals', () => {
  expect(addedLines({ cards_to_check: { count: 1, amount_minor: 1200, carried: carried.slice(0, 1) }, late_card_payments: confirmed },
    'Card expected ¥952', closure, 'JPY')).toEqual([
    'Card payments to check (1) ¥1,200', '  Of these, closure #2, Sep 29, 2026, 17:00: ¥1,200',
    heading, '  Confirmed ¥1,190, closure #2, Sep 29, 2026, 17:00', '    Counts this sale and its tax in the totals of this list.',
    '  Added ¥1,190', '  Net change ¥1,190', '  Sales +1', '  Tax 19%: net ¥1,000, tax ¥190', lateNote,
  ]);
});

it('reads the card payment lines from the catalogue', () => {
  const z = 'vendurepos.z_report.';
  const both = { cards_to_check: toCheck, late_card_payments: { ...confirmed, out_minor: 300, unknown: [unknownRow],
    lines: [...confirmed.lines, { ...card, payment_id: 'payment-8', state: 'failed', hold_released: true, amount_minor: -300, sale_count: -1 }],
    tax_rates: [...confirmed.tax_rates, { rate_ppm: 70000, code: 'DE', net_minor: 0, tax_minor: 0 }] } };
  expect(addedLines(both, `${z}tender_expected`, { ...closure, counted: {}, variance: {}, expected: { external: 952 } }, 'EUR', ((key: string) => key) as AppT)).toEqual([
    `${z}cards_to_check`, `  ${z}cards_to_check_carried`, `  ${z}cards_to_check_carried_earlier`,
    'vendurepos.closure_words.late_card_payments', `  ${z}late_card`, `    ${z}late_card_add_sale`, `  ${z}late_card`, `    ${z}late_card_remove_sale`,
    `  ${z}late_card_in`, `  ${z}late_card_out`, `  ${z}late_card_net`, `  ${z}late_card_sales`, `  ${z}late_card_tax`, `  ${z}late_card_tax_code`,
    `  ${z}late_card`, `    ${z}late_card_unknown`, `${z}late_card_note`,
  ]);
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

// TallyUI 6.62.0: payments taken with no register session known. The base has a discarded parked sale and orders still syncing.
const cashOutside = { payment_id: 'payment-9', sale_id: 'sale-9', method: 'cash', taken_at: '2026-09-30T08:00:00.000Z', amount_minor: 952, counted: true, discarded: false };
const cardOutside = { payment_id: 'payment-8', sale_id: 'sale-8', method: 'external', taken_at: '2026-09-30T09:30:00.000Z', amount_minor: 300, counted: false, discarded: true };
const withDiscard = { ...closure, unsynced_count: 2, breakdowns: { ...closure.breakdowns, discarded_parked_sales: [
  { draft_id: 'draft-1', by_method: {}, total_minor: 500, unreadable: true, approved_by: 'manager-1', approved_by_name: 'Mia', discarded_at: '2026-09-30T10:00:00.000Z' },
] } };
const discardedNote = '  Recorded at park, payments unreadable';

it('outside session z1: prints each payment and its note between the discarded parked sales and the unsynced note', () => {
  const lines = zReportLines({ ...withDiscard, breakdowns: { ...withDiscard.breakdowns, taken_outside_session: [cashOutside, cardOutside] } }, context, englishT);
  expect(lines.slice(lines.indexOf('Perpetual refunds €0.00') + 1)).toEqual([
    'Discarded parked sale draft-1: €5.00, approved by Mia, Sep 30, 2026, 10:00', discardedNote,
    'Cash taken outside a session sale-9: Cash €9.52, Sep 30, 2026, 08:00', '  Counted in this session',
    'Payment taken outside a session sale-8: Card €3.00, Sep 30, 2026, 09:30', '  Not counted in this session; The sale was discarded',
    '2 orders still syncing',
  ]);
});

it('outside session z2: prints an amount in its own currency as the document gives it', () => {
  expect(addedLines({ taken_outside_session: [{ ...cashOutside, currency: 'USD' }] }, discardedNote, withDiscard)).toEqual([
    'Cash taken outside a session sale-9: Cash 9.52 USD, Sep 30, 2026, 08:00', '  Counted in this session',
  ]);
});

it('outside session z3: prints nothing more when there is no such payment', () => {
  expect(addedLines({ taken_outside_session: [] }, discardedNote, withDiscard)).toEqual([]);
});

it('outside session z4: says that an uncounted payment is in the sales total', () => {
  expect(addedLines({ taken_outside_session: [{ ...cashOutside, counted: false, in_sales: true }] }, discardedNote, withDiscard)).toEqual([
    'Cash taken outside a session sale-9: Cash €9.52, Sep 30, 2026, 08:00', '  Not counted in this session; In the sales total',
  ]);
});

// #1492: a discarded parked sale that held cash of an earlier session.
const discardedCash = { draft_id: 'draft-2', by_method: { cash: 500 }, approved_by: 'manager-1', approved_by_name: 'Mia', discarded_at: '2026-09-30T10:00:00.000Z' };
const discardedLines = (entry: object) => addedLines({ discarded_parked_sales: [{ ...discardedCash, ...entry }] }, 'Perpetual refunds €0.00');

it('discarded cash d1: names the cash given back', () => {
  expect(discardedLines({ cash_given_back_minor: 500 })).toEqual([
    'Discarded parked sale draft-2: €5.00, approved by Mia, Sep 30, 2026, 10:00', '  Cash given back €5.00',
  ]);
});

it('discarded cash d2: names the cash kept in the drawer', () => {
  expect(discardedLines({ cash_kept_minor: 500 })).toEqual([
    'Discarded parked sale draft-2: €5.00, approved by Mia, Sep 30, 2026, 10:00', '  Cash kept in the drawer €5.00',
  ]);
});

it('discarded cash d3: prints the cash in its own currency as the document gives it', () => {
  expect(discardedLines({ cash_given_back_minor: 500, currency: 'USD' })).toEqual([
    'Discarded parked sale draft-2: 5.00 USD, approved by Mia, Sep 30, 2026, 10:00', '  Cash given back 5.00 USD',
  ]);
});

it("passes every word that TallyUI's closure document reads", () => {
  // Words of sections this report does not print.
  const notPrinted = ['cash_rounding', 'held_cash_not_in_sales', 'held_out_sale', 'refund_tax_unassigned', 'terminal_refunds_owed', 'tender_correction_sale'];
  const source = readFileSync(resolve(__dirname, '../node_modules/@tallyui/pos/src/register/closure-document.ts'), 'utf8');
  const words = [...new Set([...source.matchAll(/\bi18n\.(\w+)/g)].map(([, word]) => word))];
  expect(words.length).toBeGreaterThan(15);
  const known = [...Object.keys(closureWords(englishT)), ...notPrinted];
  expect(words.filter((word) => !known.includes(word))).toEqual([]);
});
