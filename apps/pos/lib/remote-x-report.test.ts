import { recordRegisterFact } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { englishT, SESSION_ENDED_TEXT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { printLines } from './print-lines';
import {
  cashMovementsFromRead, failedRefundsAtPrint, printRemoteXReport, remoteXReport, xReportOffered, type MovementRead,
} from './remote-x-report';
import type { Session } from './session';

vi.mock('./print-lines', () => ({ printLines: vi.fn() }));
vi.mock('@tallyui/pos', async (importActual) => ({ ...await importActual<typeof import('@tallyui/pos')>(), recordRegisterFact: vi.fn() }));

const session: Session = {
  url: 'http://127.0.0.1:3200', email: 'cashier@example.com', token: 'token-1',
  settings: { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 190000 } },
  stock: { trackInventory: true, outOfStockThreshold: 0 },
};
const movement = (over: Partial<MovementRead> & Pick<MovementRead, 'id'>): MovementRead => ({
  type: 'paid_in', amountMinor: 0, reason: null, voids: null, createdAt: '2026-09-30T09:00:00.000Z', createdBy: 'cashier@example.com', ...over,
});
// The plugin's live session: a paid in of 5.00, a paid out of 2.00 and a paid in of 3.00 the plugin's void row reverses.
const movements = [
  movement({ id: 'm-1', amountMinor: 500, reason: 'float' }),
  movement({ id: 'm-2', type: 'paid_out', amountMinor: 200, reason: 'milk' }),
  movement({ id: 'm-3', amountMinor: 300, reason: 'tip' }),
  movement({ id: 'm-4', type: 'void', voids: 'm-3' }),
];
const live = {
  id: 'session-2', status: 'open', openedAt: '2026-09-30T07:00:00.000Z', openedBy: 'other@example.com', deviceId: 'device-2', deviceName: 'Front',
  countedFloatMinor: 10000, expected: { cash: 10300 }, salesCount: 2, paidInMinor: 500, paidOutMinor: 200, movements,
};
const EUR_P2 = { precision: 2, currency: 'EUR', capabilities: undefined };
const JPY_P2 = { precision: 2, currency: 'JPY', capabilities: { moneyUnits: 'store' } } as const;
const context = { units: EUR_P2, store: 'Shop', currency: 'EUR', timezone: 'UTC', locale: 'en', blind: false, printedAt: '2026-09-30T12:00:00.000Z', t: englishT };
const answer = (status: number, body: unknown = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(printLines).mockReset();
  vi.mocked(recordRegisterFact).mockReset();
});

const report = { lines: ['line 1', 'line 2'], sessionId: 'session-9' };
const actor = { id: 'cashier@example.com', name: 'Cashier' };

it('records the remote dispatch only after the print resolves', async () => {
  let finishPrint!: () => void;
  vi.mocked(printLines).mockReturnValueOnce(new Promise<void>((resolve) => { finishPrint = resolve; }));
  const pending = printRemoteXReport(report, 'drawer-2', actor, englishT);
  expect(vi.mocked(printLines).mock.calls).toStrictEqual([['X report', ['line 1', 'line 2']]]);
  expect(recordRegisterFact).not.toHaveBeenCalled();
  finishPrint();
  await pending;
  expect(vi.mocked(recordRegisterFact).mock.calls).toStrictEqual([[{ kind: 'x-report-dispatched', sessionId: 'session-9', registerId: 'drawer-2', actor }]]);
});

it('rethrows a failed remote print without recording a dispatch', async () => {
  const error = new Error('printer gone');
  vi.mocked(printLines).mockRejectedValueOnce(error);
  await expect(printRemoteXReport(report, 'drawer-2', actor, englishT)).rejects.toBe(error);
  expect(recordRegisterFact).not.toHaveBeenCalled();
});

it('prints without recording a dispatch when there is no actor', async () => {
  await printRemoteXReport(report, 'drawer-2', undefined, englishT);
  expect(printLines).toHaveBeenCalledTimes(1);
  expect(recordRegisterFact).not.toHaveBeenCalled();
});

it("prints another register's live session with the plugin's void as the till's", async () => {
  const fetch = answer(200, { session: live, closures: { items: [] } });
  vi.stubGlobal('fetch', fetch);
  const result = await remoteXReport(session, 'drawer-2', context);
  expect(result).toMatchObject({ sessionId: 'session-2' });
  const lines = 'lines' in result ? result.lines : [];
  expect(lines).toEqual(expect.arrayContaining([
    'X report · Register open', 'Sales 2', 'Opening float €100.00',
    'Paid in €5.00 float', 'Paid out €2.00 milk', 'Paid in €3.00 tip (voided)', 'Void €3.00 tip',
  ]));
  expect(lines.some((line) => line.endsWith('expected €103.00'))).toBe(true);
  expect(String((fetch.mock.calls[0] as unknown[])[0])).toMatch(/\/tally\/v1\/registers\/drawer-2\?take=1$/);
});

it.each([
  [JPY_P2, '¥10,000', '¥500', '¥15,000'], [EUR_P2, '€10,000.00', '€500.00', '€15,000.00'],
] as const)('prints float, movement and expected cash in $currency units', async (units, float, paidIn, expected) => {
  vi.stubGlobal('fetch', answer(200, { session: { ...live, countedFloatMinor: 1000000, expected: { cash: 1500000 },
    movements: [movement({ id: 'm', amountMinor: 50000, reason: 'float' })] } }));
  const result = await remoteXReport(session, 'drawer-2', { ...context, units, currency: units.currency });
  expect(result).toMatchObject({ lines: expect.arrayContaining([`Opening float ${float}`, `Paid in ${paidIn} float`, expect.stringContaining(`expected ${expected}`)]) });
});

it('reads failed refunds in yen for a local X print', async () => {
  const refund = { refundId: 'ref', method: 'card', amountMinor: 120000, observedAt: live.openedAt };
  vi.stubGlobal('fetch', answer(200, { session: { ...live, failedRefunds: [refund] } }));
  expect(await failedRefundsAtPrint(session, 'drawer-2', live.id, 'device-2', JPY_P2, vi.fn())).toEqual([{ ...refund, amountMinor: 1200 }]);
});

it('refuses both register reads without units', async () => {
  vi.stubGlobal('fetch', vi.fn());
  expect(await failedRefundsAtPrint(session, 'drawer-2', live.id, 'device-2', null, vi.fn())).toBe('unchecked');
  expect(await remoteXReport(session, 'drawer-2', { ...context, units: null })).toEqual({ notice: "Couldn't reach the store.", retry: true, refresh: false });
  expect(fetch).not.toHaveBeenCalled();
});

it('prints no expected figures while the count is blind', async () => {
  vi.stubGlobal('fetch', answer(200, { session: live, closures: { items: [] } }));
  const result = await remoteXReport(session, 'drawer-2', { ...context, blind: true });
  const lines = 'lines' in result ? result.lines : ['missing'];
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.filter((line) => line.includes('expected'))).toEqual([]);
});

it.each([
  [{ orderCode: 'T7Q2KD' }, 'Card refund €4.52 for order T7Q2KD failed (observed Sep 30, 2026, 09:15); retry it or pay it out another way'],
  [{}, 'Card refund €4.52 failed (observed Sep 30, 2026, 09:15); retry it or pay it out another way'],
])('prints a failed refund with %j after the unchanged expected amount', async (order, expectedLine) => {
  const failedRefunds = [{ refundId: 'rf-9', method: 'stripe', amountMinor: 452, observedAt: '2026-09-30T09:15:00.000Z', ...order }];
  vi.stubGlobal('fetch', answer(200, { session: { ...live, failedRefunds }, closures: { items: [] } }));
  const result = await remoteXReport(session, 'drawer-2', context);
  expect('lines' in result && result.lines.slice(-2)).toEqual([
    'Cash expected €103.00',
    expectedLine,
  ]);
});

it.each([
  ['a rejected fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }), { notice: "Couldn't reach the store.", retry: true, refresh: false }],
  ['401', answer(401), { notice: SESSION_ENDED_TEXT, retry: false, refresh: false }],
  ['403', answer(403), { notice: SESSION_ENDED_TEXT, retry: false, refresh: false }],
  ['404', answer(404), { notice: 'This register has closed; its Z report is in the list.', retry: false, refresh: true }],
  ['500', answer(500), { notice: "Couldn't reach the store.", retry: true, refresh: false }],
  ['no live session', answer(200, { session: null, closures: { items: [] } }), { notice: 'This register has closed; its Z report is in the list.', retry: false, refresh: true }],
  ['a counting session', answer(200, { session: { ...live, status: 'counting' }, closures: { items: [] } }), { notice: null, retry: false, refresh: true }],
  ['an older plugin without movements', answer(200, { session: { ...live, movements: undefined }, closures: { items: [] } }),
    { notice: null, retry: false, refresh: true }],
])('answers %s with its notice', async (_name, fetch, expected) => {
  vi.stubGlobal('fetch', fetch);
  expect(await remoteXReport(session, 'drawer-2', context)).toEqual(expected);
});

it('reads its notices from the catalogue', async () => {
  const keyT = ((key: string) => key) as AppT;
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
  expect(await remoteXReport(session, 'drawer-2', { ...context, t: keyT }))
    .toEqual({ notice: 'vendurepos.x_report_notice.store_unreachable', retry: true, refresh: false });
  vi.stubGlobal('fetch', answer(404));
  expect(await remoteXReport(session, 'drawer-2', { ...context, t: keyT }))
    .toEqual({ notice: 'vendurepos.x_report_notice.register_closed', retry: false, refresh: true });
  vi.stubGlobal('fetch', answer(401));
  expect(await remoteXReport(session, 'drawer-2', { ...context, t: keyT }))
    .toEqual({ notice: 'vendurepos.catalogue_notice.session_ended', retry: false, refresh: false });
});

it('keeps a void whose target is not in the read at its own amount and no reason', () => {
  expect(cashMovementsFromRead('session-2', [movement({ id: 'm-9', type: 'void', voids: 'm-elsewhere' })])).toEqual([{
    id: 'm-9', session_id: 'session-2', type: 'void', amountMinor: 0, reason: '', created_at_gmt: '2026-09-30T09:00:00.000Z',
    created_by: 'cashier@example.com', voids: 'm-elsewhere', voided_by: null,
  }]);
});

it("offers the X report only for another register's open, printable session", () => {
  const options = { ownRegisterId: 'drawer-1', status: 'open' as const, printable: ['drawer-1', 'drawer-2'] };
  expect(xReportOffered('drawer-2', options)).toBe(true);
  expect(xReportOffered('drawer-1', options)).toBe(false);
  expect(xReportOffered('drawer-2', { ...options, status: 'counting' })).toBe(false);
  expect(xReportOffered('drawer-3', options)).toBe(false);
});

it('4.3c: prints a blind read without expected or paid in/out', async () => {
  const { expected: _expected, paidInMinor: _in, paidOutMinor: _out, ...blindLive } = live;
  vi.stubGlobal('fetch', answer(200, { session: blindLive, closures: { items: [] } }));
  const result = await remoteXReport(session, 'drawer-2', { ...context, blind: true });
  const lines = 'lines' in result ? result.lines : ['missing'];
  expect(lines).toEqual(expect.arrayContaining(['Opening float €100.00', 'Paid in €5.00 float']));
  expect(lines.filter((line) => line.includes('expected') || line.includes('undefined'))).toEqual([]);
});
