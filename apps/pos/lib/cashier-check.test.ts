import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CASHIER_CHECK_TIMEOUT_MS, cashierCheckAdvertised, checkCashier } from './cashier-check';

const context = { connectorId: 'vendure', baseUrl: 'https://shop.example', headers: { 'vendure-api-key': 'device-key' } };
const cashier = { id: '42', identifier: 'ann@shop.example', name: 'Ann', permissions: ['CreateOrder'] };
const fetch = vi.fn<typeof globalThis.fetch>();
beforeEach(() => vi.stubGlobal('fetch', fetch.mockReset()));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('recognises only an advertised finite cashier-check version of at least one', () => {
  for (const version of [1, 2]) expect(cashierCheckAdvertised({ cashierCheck: { v: version } })).toBe(true);
  for (const info of [{}, null, [], 'info', undefined, { cashierCheck: null }, { cashierCheck: [1] },
    ...[0, '1', NaN, Infinity].map(v => ({ cashierCheck: { v } }))]) expect(cashierCheckAdvertised(info)).toBe(false);
});

it('posts exactly the trimmed username and untouched password, returning only the checked fields', async () => {
  fetch.mockResolvedValue(Response.json({ ...cashier, extra: 'discard' }));
  const result = await checkCashier(context, '  ann@shop.example ', ' p w ');
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe(`${context.baseUrl}/tally/v1/cashier-checks`);
  expect(options).toMatchObject({ method: 'POST' });
  expect(options?.headers).toEqual({ 'Content-Type': 'application/json', ...context.headers });
  expect(JSON.parse(String(options?.body))).toStrictEqual({ username: cashier.identifier, password: ' p w ' });
  expect(result).toStrictEqual({ ok: true, cashier });
});

it("returns the check's id, and accepts the cashier without one when the id is unclean", async () => {
  const checkId = '3f1c1c0e-6f0b-4c43-9d5b-0a6a3d0f7b11';
  const answer = (id: unknown) => {
    fetch.mockResolvedValue(Response.json({ ...cashier, checkId: id }));
    return checkCashier(context, 'ann', 'pw');
  };
  for (const id of [checkId, 'a'.repeat(255)]) expect(await answer(id)).toStrictEqual({ ok: true, cashier: { ...cashier, checkId: id } });
  for (const id of ['', 'a'.repeat(256), 'a\u0000b', '\ud800', 'abc def', 7, null]) expect(await answer(id)).toStrictEqual({ ok: true, cashier });
});

it.each([{ id: undefined }, { identifier: '' }, { name: null }, { permissions: 'Sell' }, { permissions: [1] },
  { id: undefined, code: 'cashier_check_refused' }])('rejects malformed success fields %j', async fields => {
  fetch.mockResolvedValue(Response.json({ ...cashier, ...fields }));
  expect(await checkCashier(context, 'ann', 'pw')).toEqual({ ok: false, code: 'failed' });
});

it.each([
  [401, 'cashier_check_refused', 'refused'], [429, 'cashier_check_rate_limited', 'rate_limited'],
  [404, 'cashier_check_unavailable', 'unavailable'], [403, 'cashier_check_device_only', 'device_only'],
  [401, undefined, 'session_ended'], [403, null, 'session_ended'], [401, 'toString', 'session_ended'],
  [500, undefined, 'failed'], [400, 'invalid_payload', 'failed'],
] as const)('maps %s with code %s to %s', async (status, code, expected) => {
  fetch.mockResolvedValue(code === null ? new Response('not json', { status }) : Response.json({ code }, { status }));
  expect(await checkCashier(context, 'ann', 'pw')).toEqual({ ok: false, code: expected });
});

it('reports a rejected request without retrying', async () => {
  fetch.mockRejectedValue(new Error('offline'));
  expect(await checkCashier(context, 'ann', 'pw')).toEqual({ ok: false, code: 'unreachable' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['request', 'body', 'caller'])('aborts a pending check: %s', async phase => {
  vi.useFakeTimers();
  const caller = new AbortController();
  fetch.mockImplementation(async (_url, init) => {
    const pending = () => new Promise<never>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    if (phase !== 'body') return pending();
    const response = Response.json(cashier);
    vi.spyOn(response, 'json').mockImplementation(pending);
    return response;
  });
  const result = checkCashier({ ...context, signal: caller.signal }, 'ann', 'pw');
  if (phase === 'caller') caller.abort();
  else {
    await vi.advanceTimersByTimeAsync(CASHIER_CHECK_TIMEOUT_MS - 1);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(await result).toEqual({ ok: false, code: 'unreachable' });
  expect(vi.getTimerCount()).toBe(0);
});

it('neither logs nor returns the password on success or refusal', async () => {
  const password = 'secret typed password';
  const spies = (['log', 'warn', 'error'] as const).map(method => vi.spyOn(console, method).mockImplementation(() => {}));
  fetch.mockResolvedValueOnce(Response.json({ ...cashier, password }))
    .mockResolvedValueOnce(Response.json({ code: 'cashier_check_refused', message: password }, { status: 401 }));
  for (const ok of [true, false]) {
    const result = await checkCashier(context, 'ann', password);
    expect(result.ok).toBe(ok);
    expect(JSON.stringify(result)).not.toContain(password);
  }
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});
