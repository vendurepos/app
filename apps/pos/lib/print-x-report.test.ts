import type { RegisterSession, RegisterSessionCollection, useRegisterSession } from '@tallyui/pos';
import { recordRegisterFact } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { printLines } from './print-lines';
import { printXReport } from './print-x-report';
import { FAILED_REFUNDS_READ_TIMEOUT_MS } from './remote-x-report';
import { sessionContext, type Session } from './session';

vi.mock('./print-lines', () => ({ printLines: vi.fn() }));
vi.mock('@tallyui/pos', async (importActual) => ({ ...await importActual<typeof import('@tallyui/pos')>(), recordRegisterFact: vi.fn() }));

const UNCHECKED = "Failed card refunds: not checked (couldn't read this session from the store)";
const session = {
  id: 'session-1', register_id: 'drawer-1', store_key: 'vendurepos_orders_0000abcd', status: 'open',
  business_day: '2026-09-30', opened_at_gmt: '2026-09-30T07:00:00.000Z', opened_by: 'cashier@example.com',
  expected_float_minor: null, counted_float_minor: 10000, opening_variance_minor: null,
} as RegisterSession;
type Register = ReturnType<typeof useRegisterSession>;
const register = (over: Partial<Register> = {}) =>
  ({ session, expected: { cash: 10000 }, movements: [], salesCount: 0, blind: false, ...over }) as Register;
const actor = { id: 'cashier@example.com', name: 'cashier@example.com' };
const storeSession: Session = {
  url: 'http://127.0.0.1:3200', email: actor.id, token: 'token-1',
  settings: { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 190000 } },
  stock: { trackInventory: true, outOfStockThreshold: 0 },
};
const held = new Set<string>();
const context = { units: { precision: 2, currency: 'EUR', capabilities: undefined }, store: storeSession.url, storeSession, currency: 'EUR', timezone: 'UTC', locale: 'en', actor, deviceId: 'till-device-1', t: englishT,
  sessions: { findOne: (id: string) => ({ exec: async () => (held.has(id) ? { id } : null) }) } as unknown as RegisterSessionCollection };
const fetchMock = vi.fn<typeof fetch>();
const printedLines = () => vi.mocked(printLines).mock.lastCall![1];
const failedRefund = { refundId: 'refund-1', method: 'card', amountMinor: 452, observedAt: '2026-09-30T09:15:00Z' };

beforeEach(() => {
  held.clear();
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock.mockReset().mockResolvedValue(Response.json({ session: { id: session.id, failedRefunds: [] } })));
  vi.mocked(printLines).mockReset().mockResolvedValue(undefined);
  vi.mocked(recordRegisterFact).mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('prints the X report, then records it as dispatched', async () => {
  await printXReport(register(), context);
  expect(printLines).toHaveBeenCalledOnce();
  expect(printLines).toHaveBeenCalledWith('X report', expect.arrayContaining(['X report · Register open']));
  expect(recordRegisterFact).toHaveBeenCalledOnce();
  expect(recordRegisterFact).toHaveBeenCalledWith({ kind: 'x-report-dispatched', sessionId: 'session-1', registerId: 'drawer-1', actor });
  expect(vi.mocked(printLines).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(recordRegisterFact).mock.invocationCallOrder[0]);
});

it('rethrows a failed print and records nothing', async () => {
  vi.mocked(printLines).mockRejectedValue(new Error('no printer'));
  await expect(printXReport(register(), context)).rejects.toThrow('no printer');
  expect(recordRegisterFact).not.toHaveBeenCalled();
});

it('joins an in-flight print, then prints again after dispatch', async () => {
  let resolveRead!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
  const first = printXReport(register(), context);
  const second = printXReport(register(), context);
  resolveRead(Response.json({ session: { id: session.id, failedRefunds: [] } }));
  await Promise.all([first, second]);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(printLines).toHaveBeenCalledOnce();
  expect(recordRegisterFact).toHaveBeenCalledOnce();
  await printXReport(register(), context);
  expect(printLines).toHaveBeenCalledTimes(2);
});

it('does not join an in-flight print for a different session', async () => {
  const pending: ((response: Response) => void)[] = [];
  fetchMock.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  const first = printXReport(register(), context);
  const second = printXReport(register({ session: { ...session, id: 'session-b' } as RegisterSession }), context);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  pending[0](Response.json({ session: { id: session.id } }));
  pending[1](Response.json({ session: { id: 'session-b' } }));
  await Promise.all([first, second]);
});

it('rejects both callers when a shared print fails, then allows a new print', async () => {
  vi.mocked(printLines).mockRejectedValueOnce(new Error('no printer'));
  const first = printXReport(register(), context);
  const second = printXReport(register(), context);
  await Promise.all([expect(first).rejects.toThrow('no printer'), expect(second).rejects.toThrow('no printer')]);
  await printXReport(register(), context);
  expect(printLines).toHaveBeenCalledTimes(2);
});

it('prints and records nothing without an open session', async () => {
  await printXReport(register({ session: null }), context);
  await printXReport(register({ session: { ...session, status: 'counting' } as RegisterSession }), context);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(printLines).not.toHaveBeenCalled();
  expect(recordRegisterFact).not.toHaveBeenCalled();
});

it.each([false, true])('prints a matching failed refund and records dispatch (blind: %s)', async (blind) => {
  fetchMock.mockResolvedValueOnce(Response.json({ session: { id: session.id, failedRefunds: [{ ...failedRefund, orderCode: 'T7Q2KD' }] } }));
  await printXReport(register({ blind }), context);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:3200/tally/v1/registers/drawer-1?take=1');
  expect(fetchMock.mock.calls[0][1]?.headers).toEqual(sessionContext(storeSession).headers);
  expect(printedLines().at(-1)).toBe('Card refund €4.52 for order T7Q2KD failed (observed Sep 30, 2026, 09:15); retry it or pay it out another way');
  expect(recordRegisterFact).toHaveBeenCalledWith({ kind: 'x-report-dispatched', sessionId: session.id, registerId: session.register_id, actor });
});

it('prints a failed refund from a resumed session opened on this device', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ session: { id: 'store-session-9', deviceId: 'till-device-1', status: 'open', failedRefunds: [failedRefund] } }));
  await printXReport(register(), context);
  expect(printedLines().at(-1)).toBe('Card refund €4.52 failed (observed Sep 30, 2026, 09:15); retry it or pay it out another way');
});

it.each([
  ['fetch rejects', () => Promise.reject(new Error('offline'))],
  ['status 500', async () => Response.json({ session: { id: session.id, failedRefunds: [failedRefund] } }, { status: 500 })],
  ['status 401', async () => Response.json({ session: { id: session.id, failedRefunds: [failedRefund] } }, { status: 401 })],
  ['no live session', async () => Response.json({ session: null })],
  ['different session on another device', async () => Response.json({ session: { id: 'session-2', deviceId: 'till-device-2' } })],
  ['different session, no device', async () => Response.json({ session: { id: 'session-2', deviceId: null } })],
  ["this till's previous session, held locally", async () => {
    held.add('previous-session');
    return Response.json({ session: { id: 'previous-session', deviceId: 'till-device-1', status: 'open', failedRefunds: [failedRefund] } });
  }],
  ['same device, not open', async () => Response.json({ session: { id: 'store-session-9', deviceId: 'till-device-1', status: 'counting', failedRefunds: [failedRefund] } })],
  ['same device, no local sessions', async () => Response.json({ session: { id: 'store-session-9', deviceId: 'till-device-1', status: 'open', failedRefunds: [failedRefund] } })],
] as const)('prints the unchecked notice and records dispatch: %s', async (label, read) => {
  await printXReport(register(), context);
  const baseline = printedLines();
  vi.mocked(recordRegisterFact).mockClear();
  fetchMock.mockImplementationOnce(read);
  await printXReport(register(), label === 'same device, no local sessions' ? { ...context, sessions: null } : context);
  expect(printedLines()).toEqual([...baseline, UNCHECKED]);
  expect(recordRegisterFact).toHaveBeenCalledWith({ kind: 'x-report-dispatched', sessionId: session.id, registerId: session.register_id, actor });
});

it('prints the unchecked notice when the local session lookup rejects', async () => {
  const sessions = { findOne: () => ({ exec: async () => { throw new Error('read failed'); } }) } as unknown as RegisterSessionCollection;
  fetchMock.mockResolvedValueOnce(Response.json({ session: { id: 'store-session-9', deviceId: 'till-device-1', status: 'open', failedRefunds: [failedRefund] } }));
  await printXReport(register(), { ...context, sessions });
  expect(printedLines().at(-1)).toBe(UNCHECKED);
});

it('reads its print title and unchecked notice from the catalogue', async () => {
  const keyT = ((key: string) => key) as AppT;
  fetchMock.mockResolvedValueOnce(Response.json({ session: { id: 'store-session-9', deviceId: 'till-device-1', status: 'open', failedRefunds: [failedRefund] } }));
  await printXReport(register(), { ...context, sessions: null, t: keyT });
  expect(printLines).toHaveBeenCalledWith('vendurepos.print_title.x_report', expect.arrayContaining(['vendurepos.x_report_notice.failed_refunds_unchecked']));
});

it('aborts a stalled read, prints the unchecked notice and records dispatch', async () => {
  expect(FAILED_REFUNDS_READ_TIMEOUT_MS).toBe(3000);
  fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  const printing = printXReport(register(), context);
  await vi.advanceTimersByTimeAsync(FAILED_REFUNDS_READ_TIMEOUT_MS - 1);
  expect(printLines).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await printing;
  expect(printedLines().at(-1)).toBe(UNCHECKED);
  expect(recordRegisterFact).toHaveBeenCalledWith({ kind: 'x-report-dispatched', sessionId: session.id, registerId: session.register_id, actor });
});

it('prints the same report when an older plugin omits failedRefunds', async () => {
  await printXReport(register(), context);
  const baseline = printedLines();
  fetchMock.mockResolvedValueOnce(Response.json({ session: { id: session.id } }));
  await printXReport(register(), context);
  expect(printedLines()).toEqual(baseline);
});
