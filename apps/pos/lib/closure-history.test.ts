import { formatMoney } from '@tallyui/core';
import { formatClosureDate, type Closure } from '@tallyui/pos';
import { describe, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import {
  closureRegisterNames, fetchChannelClosures,
  closureCashiers, closureCsvFileName, closureFromRead, closureHistoryCsv, closureHistoryRows, closureSummary, mergeClosures, openSessionRows, zCopyLines,
  type ClosureFilters, type TallyClosureRead,
} from './closure-history';
import type { Session } from './session';
import { zReportLines } from './z-report';

it('closureRegisterNames trims device names and translates unnamed registers', () => {
  expect(closureRegisterNames([{ id: 'named', lastDeviceName: '  Front desk  ' }, { id: '123456789', lastDeviceName: null }], englishT))
    .toEqual({ named: 'Front desk', '123456789': englishT('vendurepos.register_choice.unnamed', { id: '12345678' }) });
});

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

const options = {
  t: englishT,
  ownRegisterId: 'drawer-1', names: {}, storeKey: 'vendurepos_orders_0000abcd', currency: 'EUR', timezone: 'UTC', locale: 'en', today: '2026-09-30', blind: false,
};

it("lists this till's closures newest first", () => {
  const previous = {
    ...closure, id: 'session-2', number: 2, business_day: '2026-09-29', opened_at: '2026-09-29T07:00:00.000Z',
    closed_at: '2026-09-29T17:00:00.000Z', variance: { cash: -500 }, period_sales_total_minor: 0,
  };
  expect(closureHistoryRows([previous, { ...closure, id: 'other-store', store_key: 'vendurepos_orders_ffff0000' }, closure], options)).toEqual([
    { id: 'session-1', registerId: 'drawer-1', register: 'This device', number: 3, closedAt: 'Sep 30, 2026, 17:00', salesTotal: '€19.04',
      cashAtOpen: '€100.00', cashAtClose: '€104.52', variance: 'Exact', expected: '€104.52', day: '2026-09-30', dayLabel: 'Today' },
    { id: 'session-2', registerId: 'drawer-1', register: 'This device', number: 2, closedAt: 'Sep 29, 2026, 17:00', salesTotal: '€0.00',
      cashAtOpen: '€100.00', cashAtClose: '€104.52', variance: '€5.00 short', expected: '€104.52', day: '2026-09-29', dayLabel: 'Yesterday' },
  ]);
});

it('leaves out closures older than 92 days', () => {
  expect(closureHistoryRows([{ ...closure, business_day: '2026-05-01' }], options)).toEqual([]);
});

it('words an over and a missing cash variance', () => {
  expect(closureHistoryRows([{ ...closure, variance: { cash: 200 } }], options)[0].variance).toBe('€2.00 over');
  expect(closureHistoryRows([{ ...closure, variance: {} }], options)[0].variance).toBe('');
});

it('shows no figures while the count is blind', () => {
  expect(closureHistoryRows([closure], { ...options, blind: true })).toEqual([
    { id: 'session-1', registerId: 'drawer-1', register: 'This device', number: 3, closedAt: 'Sep 30, 2026, 17:00', salesTotal: '', cashAtOpen: '',
      cashAtClose: '', variance: '', expected: '', day: '2026-09-30', dayLabel: 'Today' },
  ]);
});

it('leaves out a missing cash at open and close', () => {
  const { opening_float: _float, ...breakdowns } = closure.breakdowns;
  expect(closureHistoryRows([{ ...closure, counted: {}, breakdowns } as Closure], options)[0])
    .toMatchObject({ cashAtOpen: '', cashAtClose: '' });
});

it("exports v2's closures CSV of this till's closures", () => {
  const lines = closureHistoryCsv([closure, { ...closure, id: 'other-store', store_key: 'vendurepos_orders_ffff0000' }], { ...options, store: 'Demo store' })
    .split('\r\n').filter(Boolean);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toBe('"Business day","Closure","Register","Store","Opened","Closed","Closed by","Expected (cash)","Counted (cash)",'
    + '"Variance (cash)","Expected (external)","Counted (external)","Variance (external)","Status","Note"');
  expect(lines[1].startsWith('"2026-09-30","3","This device","Demo store",')).toBe(true);
  expect(lines[1]).toContain('"104.52","104.52","0.00 Exact"');
  expect(lines[1].endsWith(',""')).toBe(true);
});

it("exports a closure's count note in the CSV's Note column", () => {
  const lines = closureHistoryCsv([{ ...closure, breakdowns: { ...closure.breakdowns, variance_note: '  Float miscounted at open  ' } } as Closure],
    { ...options, store: 'Demo store' }).split('\r\n').filter(Boolean);
  expect(lines[1].endsWith(',"Float miscounted at open"')).toBe(true);
});

it("names the closures CSV by the listed closures' dates", () => {
  expect(closureCsvFileName([], options)).toBe('closures-2026-09-30.csv');
  expect(closureCsvFileName([closure], options)).toBe('closures-2026-09-30-to-2026-09-30.csv');
  const older = {
    ...closure, id: 'session-1b', number: 1, business_day: '2026-09-01',
    opened_at: '2026-09-01T07:00:00.000Z', closed_at: '2026-09-01T17:00:00.000Z',
  };
  const middle = {
    ...closure, id: 'session-2', number: 2, business_day: '2026-09-29',
    opened_at: '2026-09-29T07:00:00.000Z', closed_at: '2026-09-29T17:00:00.000Z',
  };
  expect(closureCsvFileName([
    middle, closure, older, { ...older, id: 'other-store', store_key: 'vendurepos_orders_ffff0000', business_day: '2026-08-15',
      opened_at: '2026-08-15T07:00:00.000Z', closed_at: '2026-08-15T17:00:00.000Z' },
  ], options)).toBe('closures-2026-09-01-to-2026-09-30.csv');
  expect(closureCsvFileName([{ ...closure, closed_at: '2026-09-30T23:30:00.000Z' }], {
    ...options, timezone: 'Europe/Berlin', today: '2026-10-01',
  })).toBe('closures-2026-10-01-to-2026-10-01.csv');
});

it('lists, sums and exports only the closures the filters show, as v2 10b', () => {
  const yesterday = {
    ...closure, id: 'session-2', number: 2, business_day: '2026-09-29', opened_at: '2026-09-29T07:00:00.000Z',
    closed_at: '2026-09-29T17:00:00.000Z', counted: { cash: 5000 },
  };
  const front = { ...closure, id: 'front-1', register_id: 'front-counter', number: 1, closed_by: 'sam@example.com', closed_at: '2026-09-30T18:00:00.000Z', counted: { cash: 20000 } };
  const all = [closure, yesterday, front];
  const today: ClosureFilters = { from: '2026-09-30', to: '2026-09-30', registerId: null, cashier: null };
  const ids = (filters: ClosureFilters) => closureHistoryRows(all, { ...options, filters }).map((row) => row.id);
  expect(ids(today)).toEqual(['front-1', 'session-1']);
  expect(ids({ ...today, registerId: 'front-counter' })).toEqual(['front-1']);
  expect(ids({ ...today, cashier: 'cashier@example.com' })).toEqual(['session-1']);
  expect(ids({ ...today, from: '2026-09-29', to: '2026-09-29' })).toEqual(['session-2']);
  expect(closureSummary(all, { ...options, open: 0, filters: today })).toMatchObject({ sessions: '2', cashAtClose: '€304.52' });
  const exported = (filters: ClosureFilters) => closureHistoryCsv(all, { ...options, store: 'Demo store', filters })
    .split('\r\n').filter(Boolean).slice(1).map((line) => line.split(',')[1]).sort();
  expect(exported(today)).toEqual(['"1"', '"3"']);
  expect(exported({ ...today, registerId: 'front-counter' })).toEqual(['"1"']);
  expect(exported({ ...today, from: '2026-09-29', to: '2026-09-29' })).toEqual(['"2"']);
  expect(closureCsvFileName(all, { ...options, filters: { ...today, from: '2026-09-29', to: '2026-09-29' } })).toBe('closures-2026-09-29-to-2026-09-29.csv');
  expect(closureCashiers(all, options)).toEqual(['cashier@example.com', 'sam@example.com']);
});

const context = { store: 'http://127.0.0.1:3200', currency: 'EUR', timezone: 'UTC', locale: 'en', printedAt: '2026-09-30T18:15:00.000Z' };

it('dates closure rows, open sessions and the Z copy in the till language', () => {
  const german = { timezone: 'UTC', locale: 'de' };
  const [row] = closureHistoryRows([closure], { ...options, ...german });
  expect(row.closedAt).toBe(formatClosureDate(closure.closed_at, german).datetime);
  expect(row.closedAt).not.toBe(closureHistoryRows([closure], options)[0].closedAt);
  const own = { status: 'open', openedAt: closure.opened_at };
  expect(openSessionRows([], { ...options, ...german, own })[0].since).toBe(formatClosureDate(own.openedAt, german).datetime);
  const keyT = ((key: string, values?: Record<string, string | number>) => values ? `${key} ${JSON.stringify(values)}` : key) as AppT;
  expect(zCopyLines(closure, { ...context, locale: 'de' }, keyT)[1]).toContain(formatClosureDate(context.printedAt, german).datetime);
});

it('marks a reprinted Z as a copy', () => {
  expect(zCopyLines(closure, context, englishT)).toEqual([
    'Z report · Closure #3', 'Copy · printed Sep 30, 2026, 18:15', ...zReportLines(closure, context, englishT).slice(1),
  ]);
});

// Another register's closure as the plugin's GET /tally/v1/registers/:id reads it: no breakdowns, no business day.
const read: TallyClosureRead = {
  closureId: 'closure-9', sessionId: 'session-9', registerId: 'drawer-2', number: 1, businessDay: null,
  openedAt: '2026-09-30T08:00:00.000Z', closedAt: '2026-09-30T18:00:00.000Z', closedBy: null, approvedBy: null,
  tillExpected: { cash: 15000 }, counted: { cash: 15000 }, expected: { cash: 15000 }, variance: { cash: 0 },
  periodSalesTotalMinor: 24550, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 24550, perpetualRefundsTotalMinor: 0,
  unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '0.1.0', orderIds: ['order-9'], movementIds: [], receivedAt: '2026-09-30T18:00:01.000Z',
};
it('refuses unknown units and converts both the live float and closure cash once for JPY', async () => {
  const session = { url: 'https://store.test', token: 't' } as Session;
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ items: [{ id: read.registerId }] }))
    .mockResolvedValueOnce(Response.json({ session: { countedFloatMinor: 1000000 }, closures: { items: [{ ...read, counted: { cash: 1500000 } }] } }));
  try {
    await expect(fetchChannelClosures(session, options.storeKey, null)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    const result = await fetchChannelClosures(session, options.storeKey, { precision: 2, currency: 'JPY', capabilities: { moneyUnits: 'store' } });
    expect(result.floats[read.registerId]).toBe(10000);
    expect(result.closures[0].counted.cash).toBe(15000);
  } finally { fetch.mockRestore(); }
});

it('r4: reads a closure of register contract 8 as the same Closure without its two fields, in any store unit', async () => {
  const fields = { leftOut: { orderIds: ['order-8'], paymentIds: ['payment-8'] }, latePayments: [{ clientOrderId: 'order-7', clientPaymentId: 'payment-7',
    sessionId: 'session-7', state: 'captured', amountMinor: 1500000, saleCount: 1, taxRates: [{ ratePpm: 100000, netMinor: 1363600, taxMinor: 136400 }] }] };
  const closures = async (item: object, units: Parameters<typeof fetchChannelClosures>[2]) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ items: [{ id: read.registerId }] }))
      .mockResolvedValueOnce(Response.json({ session: null, closures: { items: [item] } }));
    try {
      return (await fetchChannelClosures({ url: 'https://store.test', token: 't' } as Session, options.storeKey, units)).closures;
    } finally { fetch.mockRestore(); }
  };
  for (const [currency, cash] of [['EUR', 15000], ['JPY', 150]] as const) {
    const units = { precision: 2, currency, capabilities: { moneyUnits: 'store' as const } };
    const plain = await closures(read, units);
    expect(plain[0].counted.cash).toBe(cash);
    expect(await closures({ ...read, ...fields }, units)).toEqual(plain);
  }
});

const remote = closureFromRead(read, options.storeKey);
const names = { 'drawer-2': 'Front counter' };

it("maps the plugin's closure read onto a Closure", () => {
  expect(remote).toEqual({
    id: 'closure-9', server_closure_id: 'closure-9', session_id: 'session-9', register_id: 'drawer-2', store_key: options.storeKey,
    business_day: '', closed_by: null, number: 1, opened_at: read.openedAt, closed_at: read.closedAt, till_expected: { cash: 15000 },
    expected: { cash: 15000 }, counted: { cash: 15000 }, variance: { cash: 0 }, period_sales_total_minor: 24550, period_refunds_total_minor: 0,
    perpetual_sales_total_minor: 24550, perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0, software_version: '0.1.0',
    breakdowns: {}, order_ids: ['order-9'], movement_ids: [], printed_at: null, print_count: 0, number_retried: false, corrections_count: 0,
  });
});

const floated = closureFromRead({ ...read, countedFloatMinor: 12000 }, options.storeKey);

it("maps a read's float into the opening float breakdown; an older read keeps none", () => {
  expect(floated.breakdowns).toEqual({ opening_float: { expected_minor: null, counted_minor: 12000, variance_minor: null } });
  expect(closureFromRead(read, options.storeKey).breakdowns).toEqual({});
});

it("keeps another register's count note beside its float and prints it on the Z copy", () => {
  const noted = closureFromRead({ ...read, countedFloatMinor: 12000, countNote: 'Two coins in the safe' }, options.storeKey);
  expect(noted.breakdowns).toEqual({ ...floated.breakdowns, variance_note: 'Two coins in the safe' });
  expect(zCopyLines(noted, context, englishT)).toContain('Count note: Two coins in the safe');
});

it.each([{}, { countNote: null }, { countNote: '' }, { countNote: '   ' }])('omits the variance_note key for %j', (fields) => {
  expect(closureFromRead({ ...read, ...fields }, options.storeKey).breakdowns).not.toHaveProperty('variance_note');
});

it("prints another register's Z copy without the lines its read lacks", () => {
  const context = { store: 'http://127.0.0.1:3200', currency: 'EUR', timezone: 'UTC', locale: 'en', printedAt: '2026-09-30T18:15:00.000Z' };
  const lines = zCopyLines(remote, context, englishT);
  expect(lines.filter((line) => line.includes('undefined') || line.startsWith('Opening float'))).toEqual([]);
  expect(lines).toEqual(expect.arrayContaining(['Sales total €245.50', 'Cash expected €150.00', 'Cash counted €150.00', 'Cash variance €0.00']));
  expect(zCopyLines(floated, context, englishT)).toContain('Opening float €120.00');
});

it("keeps the local copy of a closure the server also has, and adds other registers' after the local ones", () => {
  const synced = { ...closure, id: 'session-5', server_closure_id: 'closure-5' };
  const merged = mergeClosures([closure, synced], [{ ...remote, id: 'session-1' }, { ...remote, id: 'closure-5' }, remote]);
  expect(merged.map((row) => row.id)).toEqual(['session-1', 'session-5', 'closure-9']);
  expect(merged[0]).toBe(closure);
});

it("lists every register's closures of this store, this device's and the others' by name", () => {
  const rows = closureHistoryRows([closure, remote, { ...remote, id: 'other-store', store_key: 'vendurepos_orders_ffff0000' }], { ...options, names });
  expect(rows.map(({ id, register }) => ({ id, register }))).toEqual([
    { id: 'closure-9', register: 'Front counter' }, { id: 'session-1', register: 'This device' },
  ]);
  expect(rows[0]).toMatchObject({ registerId: 'drawer-2', salesTotal: '€245.50', cashAtOpen: '', cashAtClose: '€150.00', variance: 'Exact' });
  expect(closureHistoryRows([floated], { ...options, names })[0]).toMatchObject({ cashAtOpen: '€120.00' });
  expect(closureHistoryRows([remote], { ...options, names: {} })[0].register).toBe(`Register ${remote.register_id.slice(0, 8)}`);
});

it("names another register in the closures CSV's Register column", () => {
  const lines = closureHistoryCsv([closure, remote], { ...options, names, store: 'Demo store' }).split('\r\n').filter(Boolean);
  expect(lines.slice(1).map((line) => line.split(',')[2])).toEqual(['"Front counter"', '"This device"']);
});

it("gives each register with a live session an open row, this device's as 'This device'", () => {
  const session = { openedAt: '2026-09-30T08:15:00.000Z', openedBy: null, deviceName: null };
  expect(openSessionRows([
    { id: 'drawer-1', receivedAt: '', lastDeviceName: 'Till 1', session: { ...session, status: 'open' } },
    { id: 'drawer-2', receivedAt: '', lastDeviceName: 'Front counter', session: { ...session, status: 'counting' } },
    { id: 'drawer-3', receivedAt: '', lastDeviceName: 'Back office', session: null },
  ], { ownRegisterId: 'drawer-1', timezone: 'UTC', locale: 'en', t: englishT })).toEqual([
    { registerId: 'drawer-1', register: 'This device', status: 'open', since: 'Sep 30, 2026, 08:15' },
    { registerId: 'drawer-2', register: 'Front counter', status: 'counting', since: 'Sep 30, 2026, 08:15' },
  ]);
});

describe("openSessionRows with this till's local session", () => {
  const session = { openedAt: '2026-09-30T08:15:00.000Z', openedBy: null, deviceName: null };
  const other = { id: 'drawer-2', receivedAt: '', lastDeviceName: 'Front counter', session: { ...session, status: 'counting' as const } };
  const otherRow = { registerId: 'drawer-2', register: 'Front counter', status: 'counting', since: 'Sep 30, 2026, 08:15' };
  const ids = { ownRegisterId: 'drawer-1', timezone: 'UTC', locale: 'en', t: englishT };

  it('adds the local open when the server lists no session for this register yet', () => {
    const own = { status: 'open', openedAt: '2026-09-30T09:45:00.000Z' };
    expect(openSessionRows([{ id: 'drawer-1', receivedAt: '', lastDeviceName: 'Till 1', session: null }, other], { ...ids, own })).toEqual([
      { registerId: 'drawer-1', register: 'This device', status: 'open', since: 'Sep 30, 2026, 09:45' }, otherRow,
    ]);
  });

  it("drops the server's open for this register when the local session is gone (the local close is newer)", () => {
    const listed = [{ id: 'drawer-1', receivedAt: '', lastDeviceName: 'Till 1', session: { ...session, status: 'open' as const } }, other];
    expect(openSessionRows(listed, { ...ids, own: null })).toEqual([otherRow]);
    expect(openSessionRows(listed, { ...ids, own: { status: 'closed', openedAt: session.openedAt } })).toEqual([otherRow]);
  });

  it("reads this register from the server as before when no local session is given", () => {
    const listed = [{ id: 'drawer-1', receivedAt: '', lastDeviceName: 'Till 1', session: { ...session, status: 'open' as const } }, other];
    expect(openSessionRows(listed, ids)).toEqual([
      { registerId: 'drawer-1', register: 'This device', status: 'open', since: 'Sep 30, 2026, 08:15' }, otherRow,
    ]);
  });
});

it("sums the listed closures' cash variance and cash counted, and counts the open sessions with them", () => {
  const listed = [
    { ...closure, variance: { cash: -100 }, counted: { cash: 15000 } },
    { ...remote, variance: { cash: 0 }, counted: { cash: 10000 } },
    { ...remote, id: 'other-store', store_key: 'vendurepos_orders_ffff0000', variance: { cash: -900 }, counted: { cash: 90000 } },
  ];
  expect(closureSummary(listed, { ...options, open: 1 })).toEqual({
    sessions: '3', sessionsNote: '1 open · 2 closed', discrepancy: formatMoney({ amount: -100, currency: 'EUR' }), cashAtClose: '€250.00',
    cashAtOpen: '€100.00', cashActivity: '+€4.52',
  });
  expect(closureSummary(listed, { ...options, open: 1, blind: true })).toMatchObject({ discrepancy: '—', cashAtClose: '—' });
  expect(closureSummary([], { ...options, open: 0 })).toMatchObject({ sessions: '0', discrepancy: '—', cashAtClose: '—' });
});

it("v2's Cash at open sums open and closed floats, and Cash activity the closed sessions' expected less float", () => {
  // Counted differs from expected on both rows, so a sum over counted would read +€60.00, not +€30.00.
  const listed = [
    { ...closure, expected: { cash: 10000 }, counted: { cash: 12000 } },
    { ...floated, expected: { cash: 15000 }, counted: { cash: 16000 } },
  ];
  expect(closureSummary(listed, { ...options, open: 2, openFloats: [5000, undefined] })).toMatchObject({ cashAtOpen: '€270.00', cashActivity: '+€30.00' });
  expect(closureSummary([{ ...floated, expected: { cash: 11000 } }], { ...options, open: 0 }).cashActivity)
    .toBe(formatMoney({ amount: -1000, currency: 'EUR' }));
  expect(closureSummary([], { ...options, open: 1, openFloats: [5000] })).toMatchObject({ cashAtOpen: '€50.00', cashActivity: '+€0.00' });
  expect(closureSummary(listed, { ...options, open: 1, openFloats: [5000], blind: true })).toMatchObject({ cashAtOpen: '—', cashActivity: '—' });
  expect(closureSummary([remote], { ...options, open: 1, openFloats: [undefined] })).toMatchObject({ cashAtOpen: '—', cashActivity: '—' });
});

it('4.3c: maps a blind read without tillExpected, expected, variance or paid in/out, and lists it without throwing', () => {
  const { tillExpected: _till, expected: _expected, variance: _variance, ...blindRead } = read;
  const mapped = closureFromRead({ ...blindRead, countedFloatMinor: 10000 }, options.storeKey);
  expect(mapped).toMatchObject({ till_expected: {}, expected: {}, variance: {}, counted: { cash: 15000 } });
  const blind = { ...options, names, blind: true };
  expect(closureHistoryRows([mapped], blind)[0]).toMatchObject({ expected: '', variance: '', cashAtClose: '' });
  expect(closureSummary([mapped], { ...blind, open: 0 })).toMatchObject({ discrepancy: '—', cashActivity: '—' });
  expect(() => zCopyLines(mapped, { store: 'Shop', currency: 'EUR', timezone: 'UTC', locale: 'en', printedAt: '2026-09-30T18:15:00.000Z' }, englishT)).not.toThrow();
});

it("words the closures CSV's cashier and status columns in English", () => {
  const csv = closureHistoryCsv([{ ...closure, unsynced_count: 1 }, { ...closure, id: 'session-5', number: 5, corrections_count: 1 } as Closure],
    { ...options, store: 'Demo store' });
  expect(csv).toContain('"Unknown cashier"');
  expect(csv).toContain('"Unsynced"');
  expect(csv).toContain('"Corrected"');
});

it("the closures list's day labels, variance words, sessions note and CSV words read the app catalogue", () => {
  const keyT = ((key: string) => key) as AppT;
  const previous = { ...closure, id: 'session-2', number: 2, business_day: '2026-09-29', opened_at: '2026-09-29T07:00:00.000Z',
    closed_at: '2026-09-29T17:00:00.000Z', variance: { cash: -500 }, unsynced_count: 1 };
  const older = { ...closure, id: 'session-0', number: 1, business_day: '2026-09-28', opened_at: '2026-09-28T07:00:00.000Z',
    closed_at: '2026-09-28T17:00:00.000Z', variance: { cash: 200 }, corrections_count: 1 } as Closure;
  const rows = closureHistoryRows([older, previous, closure], { ...options, t: keyT });
  expect(rows.map((row) => row.dayLabel).slice(0, 2)).toEqual(['vendurepos.closure_list.day_today', 'vendurepos.closure_list.day_yesterday']);
  expect(rows.map((row) => row.variance)).toEqual(['vendurepos.closure_list.variance_exact', '€5.00 vendurepos.closure_list.variance_short',
    '€2.00 vendurepos.closure_list.variance_over']);
  expect(closureSummary([closure], { ...options, t: keyT, open: 1 }).sessionsNote).toBe('vendurepos.closure_list.sessions_note');
  const csv = closureHistoryCsv([older, previous, closure], { ...options, t: keyT, store: 'Demo store' });
  for (const key of ['csv_business_day', 'csv_closure', 'csv_register', 'csv_store', 'csv_opened', 'csv_closed', 'csv_closed_by',
    'csv_unknown_cashier', 'csv_expected', 'csv_counted', 'csv_variance', 'csv_status', 'csv_unsynced', 'csv_corrected', 'csv_note',
    'variance_exact', 'variance_short', 'variance_over']) expect(csv).toContain(`vendurepos.closure_list.${key}`);
});
