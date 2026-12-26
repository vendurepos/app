import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerCapabilities } from '@tallyui/core';
import { deriveDrawerTerms } from '@tallyui/pos';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { APPROVAL_INFO_TIMEOUT_MS, approvalCountedAdvertised, approvalFailureText, approvalOpening, approvalVariance, lateRefunds, readApprovalCountedAdvertised, requestManagerApproval,
  requestReapproval, storeScalesMoney, usesStoreApproval, type ApprovalFailureCode } from './manager-approval';
import { sessionContext, type Session } from './session';

const session = { url: 'https://shop.example.com', token: 'till-token', channelToken: 'chan' } as Session;
const EUR_P2 = { precision: 2, currency: 'EUR', capabilities: undefined };
const JPY_P2 = { precision: 2, currency: 'JPY', capabilities: { moneyUnits: 'store' } } as const;
const PASSWORD = 'hunter2-manager-secret';
const input = { sessionId: 'sess-1', variance: { cash: -1000 }, username: 'manager', password: PASSWORD };
const fetchMock = vi.fn<typeof fetch>();
const INVALID_BODY = { code: 'approval_invalid_credentials', message: 'server text' };
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  for (const method of CONSOLE_METHODS) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
  for (const method of CONSOLE_METHODS) expect(JSON.stringify(vi.mocked(console[method]).mock.calls)).not.toContain(PASSWORD);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const caps = (register: number, registerApproval?: { thresholdMinor: number }) =>
  ({ orderCreate: 5, register, ...(registerApproval ? { registerApproval } : {}) }) as ServerCapabilities;

describe('usesStoreApproval', () => {
  it('is true only at contract 3 with registerApproval and a session the store holds', () => {
    expect(usesStoreApproval(caps(3, { thresholdMinor: 500 }), true)).toBe(true);
  });
  it.each([
    ['contract 2', caps(2, { thresholdMinor: 500 }), true],
    ['no registerApproval', caps(3), true],
    ['a session the store does not hold', caps(3, { thresholdMinor: 500 }), false],
    ['no capabilities', undefined, true],
  ])('is false for %s', (_, capabilities, live) => {
    expect(usesStoreApproval(capabilities, live)).toBe(false);
  });
});

describe('approvalCountedAdvertised', () => {
  it.each([
    [{ registerApprovalCounted: { v: 1 } }, true], [{ registerApprovalCounted: { v: 2 } }, true],
    [{}, false], [null, false], [{ registerApprovalCounted: null }, false], [{ registerApprovalCounted: true }, false],
    [{ registerApprovalCounted: { v: 0 } }, false], [{ registerApprovalCounted: { v: '1' } }, false],
    [{ registerApprovalCounted: { v: 1.5 } }, false], [{ registerApprovalCounted: [] }, false], [[], false],
  ])('reads %j as %s', (info, advertised) => {
    expect(approvalCountedAdvertised(info)).toBe(advertised);
  });
});

describe('readApprovalCountedAdvertised', () => {
  it.each([
    [200, { registerApprovalCounted: { v: 1 } }, true], [200, {}, false],
    [404, { registerApprovalCounted: { v: 1 } }, null], [500, { registerApprovalCounted: { v: 1 } }, null],
  ] as const)('reads status %i and body %j', async (status, body, advertised) => {
    fetchMock.mockResolvedValue(Response.json(body, { status }));
    expect(await readApprovalCountedAdvertised(session)).toBe(advertised);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('https://shop.example.com/tally/v1/info', { headers: sessionContext(session).headers, signal: expect.any(AbortSignal) });
  });
  it.each(['not json', 'null', '[]'])('returns null for a successful answer that is not a JSON object', async (body) => {
    fetchMock.mockResolvedValue(new Response(body, { status: 200 }));
    expect(await readApprovalCountedAdvertised(session)).toBeNull();
  });
  it("releases its timer and the caller's abort listener after an answer", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue(Response.json({ registerApprovalCounted: { v: 1 } }));
      const caller = new AbortController();
      const removeListener = vi.spyOn(caller.signal, 'removeEventListener');
      await expect(readApprovalCountedAdvertised(session, caller.signal)).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
    } finally { vi.useRealTimers(); }
  });
  it('returns null when the store cannot be reached', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await readApprovalCountedAdvertised(session)).toBeNull();
  });
  it('aborts a stalled fetch and returns null even if the fetch ignores its signal', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockReturnValue(new Promise<Response>(() => {}));
      const pending = readApprovalCountedAdvertised(session);
      await vi.advanceTimersByTimeAsync(APPROVAL_INFO_TIMEOUT_MS);
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
      await expect(pending).resolves.toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('returns null when the caller has already aborted', async () => {
    const caller = new AbortController();
    caller.abort();
    fetchMock.mockResolvedValue(Response.json({ registerApprovalCounted: { v: 1 } }));
    expect(await readApprovalCountedAdvertised(session, caller.signal)).toBeNull();
  });
});

describe('storeScalesMoney', () => {
  it.each([
    [null, false], [EUR_P2, false], [{ ...JPY_P2, currency: 'EUR' }, false], [JPY_P2, true], [{ ...JPY_P2, currency: undefined }, true],
    [{ ...JPY_P2, currency: 'XXX' }, true],
  ] as const)('checks the store scale for %j', (units, scaled) => {
    expect(storeScalesMoney(units)).toBe(scaled);
  });
});

describe('approvalOpening', () => {
  const counted = { cash: 9000, external: 2500 };
  const variance = { cash: -1000, external: 500 };
  const opening = { session, capabilities: caps(3, { thresholdMinor: 500 }), liveAtStore: true, sessionId: 'sess-1', units: EUR_P2,
    counted: { ...counted, card: 7 }, expected: { cash: 10000, external: 2000 } };

  it('opens the typed sheet without reading info on contract 2', async () => {
    const read = vi.fn();
    expect(await approvalOpening({ ...opening, capabilities: caps(2, { thresholdMinor: 500 }) }, read)).toEqual({ kind: 'typed' });
    expect(read).not.toHaveBeenCalled();
  });
  it.each([
    [JPY_P2, true, { counted }], [EUR_P2, true, { counted }], [EUR_P2, false, { variance }], [EUR_P2, null, { variance }],
    [JPY_P2, false, 'refused'], [JPY_P2, null, 'unreachable'],
  ] as const)('opens for %j with advertised=%s', async (units, advertised, figure) => {
    const read = vi.fn().mockResolvedValue(advertised);
    expect(await approvalOpening({ ...opening, units }, read)).toEqual(typeof figure === 'string' ? { kind: figure }
      : { kind: 'manager', sessionId: 'sess-1', variance, figure });
    expect(read).toHaveBeenCalledExactlyOnceWith(session);
  });

  // #595: a plugin without the counted form never counts a late refund in the later session.
  const late = { cash: 952, external: 300 };
  const answer = (advertised: boolean | null) => vi.fn().mockResolvedValue(advertised);
  it('m1: late refunds change nothing for a store that takes the counted figures', async () => {
    expect(await approvalOpening({ ...opening, late }, answer(true))).toEqual({ kind: 'manager', sessionId: 'sess-1', variance, figure: { counted } });
  });
  it.each([
    [late, { cash: -1952, external: 200 }], [{ cash: 952, external: 0 }, { cash: -1952, external: 500 }],
    [{ cash: 0, external: 300 }, { cash: -1000, external: 200 }],
  ])('m2: late refunds of %j are added to expected for a store without the counted form, and the till keeps its own variance', async (amounts, corrected) => {
    expect(await approvalOpening({ ...opening, late: amounts }, answer(false)))
      .toEqual({ kind: 'manager', sessionId: 'sess-1', variance, figure: { variance: corrected } });
  });
  it('m2: a late amount of 0 adds no key to the variance', async () => {
    expect(await approvalOpening({ ...opening, counted: { cash: 9000 }, expected: { cash: 10000 }, late: { cash: 952, external: 0 } }, answer(false)))
      .toEqual({ kind: 'manager', sessionId: 'sess-1', variance: { cash: -1000 }, figure: { variance: { cash: -1952 } } });
  });
  it.each([false, null])('m3, m4: no late refund with advertised=%s sends the till\'s variance', async (advertised) => {
    expect(await approvalOpening({ ...opening, late: { cash: 0, external: 0 } }, answer(advertised)))
      .toEqual({ kind: 'manager', sessionId: 'sess-1', variance, figure: { variance } });
  });
  it.each([{ cash: 952, external: 0 }, { cash: 0, external: 300 }])('m4: an unreadable info with late refunds of %j is an unreachable store', async (amounts) => {
    expect(await approvalOpening({ ...opening, late: amounts }, answer(null))).toEqual({ kind: 'unreachable' });
  });
  it.each([[false, 'refused'], [null, 'unreachable']] as const)('m4: a scaled store with late refunds and advertised=%s is %s, as without', async (advertised, kind) => {
    expect(await approvalOpening({ ...opening, units: JPY_P2, late }, answer(advertised))).toEqual({ kind });
  });
});

describe('lateRefunds', () => {
  const row = (session_id: string, kind: string, method_id: string, amountMinor: number) => ({ session_id, status: 'captured', kind, method_id, amountMinor });
  const movement = (id: string, type: 'paid_in' | 'paid_out', amountMinor: number) => ({ id, session_id: 's2', type, amountMinor, voided_by: null, voids: null });
  const refund = (sessionId: string, byMethod: Record<string, number>, appliedSessionId?: string) =>
    ({ status: 'applied', sessionId, ...(appliedSessionId ? { appliedSessionId } : {}), result: { byMethod } });
  const input = {
    session: { id: 's2', countedFloatMinor: 10000 },
    ledgerRowsBySession: [row('s2', 'cash', 'pm-1', 5000), row('s2', 'external', 'external', 7000), row('s1', 'cash', 'pm-1', 900)],
    movements: [movement('m1', 'paid_in', 400), movement('m2', 'paid_out', 150)],
  } as unknown as Parameters<typeof deriveDrawerTerms>[0];
  const own = [refund('s2', { cash: 110 }), refund('s2', { external: 220 })];

  it("m6: reads the late cash and the late rest out of TallyUI's own drawer terms", () => {
    const terms = deriveDrawerTerms({ ...input, refunds: [...own, refund('s1', { cash: 1000 }, 's2'), refund('s1', { external: 2000 }, 's2'),
      refund('s1', { cash: 30, external: 40 }, 's2'), refund('s1', { cash: 9, external: 9 })] as never });
    expect(terms.expected).toEqual({ cash: 10000 + 5000 - 110 - 1030 + 400 - 150, external: 7000 - 220 - 2040 });
    expect(lateRefunds(terms)).toEqual({ cash: 1030, external: 2040 });
  });
  it('m6: is 0 without a late refund and without terms', () => {
    expect(lateRefunds(deriveDrawerTerms({ ...input, refunds: own as never }))).toEqual({ cash: 0, external: 0 });
    expect(lateRefunds(undefined)).toEqual({ cash: 0, external: 0 });
    expect(lateRefunds(null)).toEqual({ cash: 0, external: 0 });
  });
});

describe('approvalVariance', () => {
  it('is counted minus expected per key', () => {
    expect(approvalVariance({ cash: 9000, external: 2500 }, { cash: 10000, external: 2000 })).toEqual({ cash: -1000, external: 500 });
  });
});

describe('requestManagerApproval', () => {
  const countedInput = { sessionId: 'sess-1', counted: { cash: 500, external: 0 }, username: 'manager', password: PASSWORD };
  it.each([[JPY_P2, 50000], [EUR_P2, 500]] as const)('posts only counted in store units for %j', async (units, cash) => {
    fetchMock.mockResolvedValue(Response.json({ approval: 'proof' }));
    await requestManagerApproval(session, countedInput, units);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ ...countedInput, counted: { cash, external: 0 } });
  });

  it.each([[JPY_P2, 50000, 90400], [EUR_P2, 500, 904]] as const)('p1: posts refund ids and held payments in store units for %j', async (units, cash, amountMinor) => {
    fetchMock.mockResolvedValue(Response.json({ approval: 'proof' }));
    const payment = { clientPaymentId: 'p1', method: 'cash', amountMinor: 904 };
    await requestManagerApproval(session, { ...countedInput, refundIds: ['r1', 'r2'], heldPayments: [payment] }, units);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ ...countedInput, counted: { cash, external: 0 },
      refundIds: ['r1', 'r2'], heldPayments: [{ ...payment, amountMinor }] });
  });

  it('refuses an unknown counted currency before posting', async () => {
    expect(await requestManagerApproval(session, countedInput, { ...JPY_P2, currency: 'XXX' })).toEqual({ ok: false, code: 'failed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts only cash and external when counted includes card', async () => {
    fetchMock.mockResolvedValue(Response.json({ approval: 'proof' }));
    await requestManagerApproval(session, { ...countedInput, counted: { cash: 500, external: 0, card: 7 } }, EUR_P2);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).counted).toEqual({ cash: 500, external: 0 });
  });

  it('converts only the variance from yen before posting', async () => {
    fetchMock.mockResolvedValue(Response.json({ approval: 'proof' }));
    await requestManagerApproval(session, { ...input, variance: { cash: -500, external: 0 } }, JPY_P2);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ ...input, variance: { cash: -50000, external: 0 } });
  });

  it('refuses missing or invalid store units before posting', async () => {
    for (const units of [null, { ...JPY_P2, currency: 'XXX' }]) {
      expect(await requestManagerApproval(session, input, units)).toEqual({ ok: false, code: 'failed' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the four fields with the session headers and a JSON content type', async () => {
    fetchMock.mockResolvedValue(Response.json({ approval: 'proof', approvedBy: '7', approvedByName: 'Mia Manager', expiresAt: 'x' }));
    expect(await requestManagerApproval(session, input, EUR_P2)).toEqual({ ok: true, approval: 'proof', approvedBy: '7', approvedByName: 'Mia Manager' });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${session.url}/tally/v1/register-approvals`, {
      method: 'POST', headers: { ...sessionContext(session).headers, 'content-type': 'application/json' }, body: expect.any(String),
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual(input);
  });

  it.each([
    [401, 'approval_invalid_credentials', 'invalid_credentials'],
    [403, 'approval_forbidden', 'forbidden'],
    [429, 'approval_rate_limited', 'rate_limited'],
    [404, 'approval_session_unknown', 'session_gone'],
    [409, 'approval_session_closed', 'session_gone'],
    [400, 'invalid_payload', 'failed'],
    [404, 'approval_request_unknown', 'request_unknown'],
  ])('maps %i %s', async (status, storeCode, code) => {
    fetchMock.mockResolvedValue(Response.json({ code: storeCode, message: 'server text' }, { status }));
    expect(await requestManagerApproval(session, input, EUR_P2)).toEqual({ ok: false, code });
  });

  it.each([401, 403])("reads the till's own %i (no approval code) as a session that ended", async (status) => {
    fetchMock.mockResolvedValue(Response.json({ message: 'Unauthorized' }, { status }));
    expect(await requestManagerApproval(session, input, EUR_P2)).toEqual({ ok: false, code: 'session_ended' });
  });

  it('says the store is unreachable when fetch rejects', async () => {
    fetchMock.mockRejectedValue(new TypeError(`failed ${PASSWORD}`));
    expect(await requestManagerApproval(session, input, EUR_P2)).toEqual({ ok: false, code: 'store_unreachable' });
  });

  it.each([
    ['a 200 without an approval', () => Response.json({ approvedBy: '7' })],
    ['a 500', () => new Response('boom', { status: 500 })],
  ])('falls back to try again for %s', async (_, response) => {
    fetchMock.mockResolvedValue(response());
    expect(await requestManagerApproval(session, input, EUR_P2)).toEqual({ ok: false, code: 'failed' });
  });
});

describe('4.3d: approval by closure id', () => {
  const byId = { sessionId: 'sess-1', closureId: 'closure-1', username: 'manager', password: PASSWORD };
  const sent = (call: number) => JSON.parse(fetchMock.mock.calls[call][1]?.body as string);
  const PROOF = { approval: 'proof', approvedBy: '7', approvedByName: 'Mia Manager', expiresAt: 'x' };
  const OK = { ok: true, approval: 'proof', approvedBy: '7', approvedByName: 'Mia Manager' };
  const legacy = () => Response.json({ code: 'invalid_payload', message: 'unknown field in the body' }, { status: 400 });

  it('requestManagerApproval with a closureId posts the four fields and no variance', async () => {
    fetchMock.mockResolvedValue(Response.json(PROOF));
    expect(await requestManagerApproval(session, byId, JPY_P2)).toEqual(OK);
    expect(sent(0)).toEqual(byId);
  });

  it.each(['register_approval_required', 'register_approval_invalid'] as const)(
    "requestReapproval for %s posts the closure id alone, and a 400 invalid_payload (an older plugin) posts once more with the refusal's variance", async (code) => {
    fetchMock.mockResolvedValueOnce(legacy()).mockResolvedValueOnce(Response.json(PROOF));
    expect(await requestReapproval(session, { ...byId, code, variance: { cash: 600 } }, EUR_P2)).toEqual(OK);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sent(0)).toEqual(byId);
    expect(sent(1)).toEqual({ sessionId: 'sess-1', variance: { cash: 600 }, username: 'manager', password: PASSWORD });
  });

  it("shows the second answer after the fallback, with exactly 2 calls", async () => {
    fetchMock.mockResolvedValueOnce(legacy()).mockResolvedValueOnce(Response.json(INVALID_BODY, { status: 401 }));
    expect(await requestReapproval(session, { ...byId, code: 'register_approval_required', variance: { cash: 600 } }, EUR_P2)).toEqual({ ok: false, code: 'invalid_credentials' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  const invalid = { ...byId, code: 'register_approval_invalid', variance: { cash: 600 } } as const;
  const unknown = () => Response.json({ code: 'approval_request_unknown' }, { status: 404 });

  it.each([
    ['A1', EUR_P2, 600],
    ['A2', JPY_P2, 60000],
  ] as const)('%s. an unknown invalid approval retries once with the variance in store units', async (_, units, cash) => {
    fetchMock.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(Response.json(PROOF));
    expect(await requestReapproval(session, invalid, units)).toEqual(OK);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sent(0)).toEqual(byId);
    expect(sent(1)).toEqual({ sessionId: 'sess-1', variance: { cash }, username: 'manager', password: PASSWORD });
  });

  it('A3. a first 404 approval_request_unknown makes no second call for a required approval', async () => {
    fetchMock.mockResolvedValue(Response.json({ code: 'approval_request_unknown', message: 'x' }, { status: 404 }));
    expect(await requestReapproval(session, { ...byId, code: 'register_approval_required', variance: { cash: 600 } }, EUR_P2))
      .toEqual({ ok: false, code: 'request_unknown' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('A4. invalid credentials stop an invalid approval after one request', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(INVALID_BODY, { status: 401 }));
    expect(await requestReapproval(session, invalid, EUR_P2)).toEqual({ ok: false, code: 'invalid_credentials' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('A4. two unknown answers stop an invalid approval after two requests', async () => {
    fetchMock.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(unknown());
    expect(await requestReapproval(session, invalid, EUR_P2)).toEqual({ ok: false, code: 'request_unknown' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('approvalFailureText', () => {
  const keyT = ((key: string) => key) as AppT;

  it('words each code through t', () => {
    expect(approvalFailureText('invalid_credentials', keyT)).toBe('vendurepos.manager_approval.invalid_credentials');
    expect(approvalFailureText('forbidden', keyT)).toBe('vendurepos.manager_approval.forbidden');
    expect(approvalFailureText('rate_limited', keyT)).toBe('vendurepos.manager_approval.rate_limited');
    expect(approvalFailureText('session_gone', keyT)).toBe('vendurepos.manager_approval.session_gone');
    expect(approvalFailureText('request_unknown', keyT)).toBe('vendurepos.manager_approval.request_unknown');
    expect(approvalFailureText('session_ended', keyT)).toBe('vendurepos.catalogue_notice.session_ended');
    expect(approvalFailureText('store_unreachable', keyT)).toBe('vendurepos.manager_approval.store_unreachable');
    expect(approvalFailureText('failed', keyT)).toBe('vendurepos.manager_approval.failed');
  });

  it('keeps the English', () => {
    expect(approvalFailureText('invalid_credentials', englishT)).toBe('The username or password is wrong.');
    expect(approvalFailureText('forbidden', englishT)).toBe("This user can't approve register variances.");
    expect(approvalFailureText('rate_limited', englishT)).toBe('Too many failed approvals. Try again in a few minutes.');
    expect(approvalFailureText('session_gone', englishT)).toBe('The store no longer has this register session open.');
    expect(approvalFailureText('request_unknown', englishT)).toBe('The store has no refused closure to approve for this session.');
    expect(approvalFailureText('session_ended', englishT)).toBe('Your session has ended. Sign in again to keep selling.');
    expect(approvalFailureText('store_unreachable', englishT)).toBe("Couldn't reach the store.");
    expect(approvalFailureText('failed', englishT)).toBe("The store couldn't approve this count. Try again.");
  });

  it('reads an unknown code as the generic line', () => {
    expect(approvalFailureText('nope' as ApprovalFailureCode, keyT)).toBe('vendurepos.manager_approval.failed');
  });
});
