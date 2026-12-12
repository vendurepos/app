import { formatClosureDate, type RegisterSession } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { handoverSlipLines } from './handover-slip';

const session = {
  id: 'session-1', register_id: 'drawer-1', store_key: 'vendurepos_orders_0000abcd', status: 'open',
  business_day: '2026-09-30', opened_at_gmt: '2026-09-30T07:00:00.000Z', opened_by: 'cashier@example.com',
  expected_float_minor: null, counted_float_minor: 10000, opening_variance_minor: null,
} as RegisterSession;
const outbox = { sales: { pending: 0, rejected: 0, stuck: 0 }, tillUpdates: { pending: 0, rejected: 0, stuck: 0 } };
const context = {
  store: 'http://127.0.0.1:3200', currency: 'EUR', timezone: 'UTC', locale: 'en', printedAt: '2026-09-30T12:00:00.000Z', cashier: 'cashier@example.com', outbox,
};
const register = { session, expected: { cash: 10452, external: 952 }, salesCount: 2, blind: false };

it('dates the hand-over slip in the till language', () => {
  const lines = handoverSlipLines(register, { ...context, locale: 'de' }, englishT);
  expect(lines[3]).toContain(formatClosureDate(context.printedAt, { timezone: 'UTC', locale: 'de' }).datetime);
});

it('prints the hand-over slip naming the cashier and the expected tenders', () => {
  expect(handoverSlipLines(register, context, englishT)).toEqual([
    'Hand-over slip', 'http://127.0.0.1:3200', 'Register · open since 07:00 · cashier@example.com', 'Printed Sep 30, 2026, 12:00',
    'Handed over by cashier@example.com', '2 sales', 'Expected Cash €104.52', 'Expected Card €9.52',
  ]);
});

it('omits expected figures while blind and prints unsent sales and till updates', () => {
  expect(handoverSlipLines({ ...register, salesCount: 1, blind: true }, {
    ...context, outbox: { sales: { ...outbox.sales, pending: 1 }, tillUpdates: { ...outbox.tillUpdates, pending: 2 } },
  }, englishT)).toEqual([
    'Hand-over slip', 'http://127.0.0.1:3200', 'Register · open since 07:00 · cashier@example.com', 'Printed Sep 30, 2026, 12:00',
    'Handed over by cashier@example.com', '1 sale', '1 unsent sale', '2 unsent till updates',
  ]);
});

it('names the bound register on the slip', () => {
  expect(handoverSlipLines(register, { ...context, registerName: 'Front counter' }, englishT)[2]).toBe('Front counter · open since 07:00 · cashier@example.com');
});

it('prints plural unsent counts', () => {
  expect(handoverSlipLines({ ...register, blind: true }, {
    ...context, outbox: { sales: { ...outbox.sales, pending: 2 }, tillUpdates: { ...outbox.tillUpdates, pending: 1 } },
  }, englishT).slice(-2)).toEqual(['2 unsent sales', '1 unsent till update']);
});

it('reads every word of the slip from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  expect(handoverSlipLines(register, context, keyT)).toEqual([
    'vendurepos.handover_slip.title', 'http://127.0.0.1:3200',
    'vendurepos.handover_slip.register · vendurepos.handover_slip.open_since · cashier@example.com',
    'vendurepos.handover_slip.printed', 'vendurepos.handover_slip.handed_over_by', 'vendurepos.handover_slip.sales',
    'vendurepos.handover_slip.expected', 'vendurepos.handover_slip.expected',
  ]);
  expect(handoverSlipLines(register, { ...context, registerName: 'Front counter' }, keyT)[2].startsWith('Front counter · ')).toBe(true);
});
