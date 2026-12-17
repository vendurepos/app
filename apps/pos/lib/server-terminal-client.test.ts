import { afterEach, expect, it, vi } from 'vitest';
import { createServerTerminalClient, SERVER_TERMINAL_TIMEOUT_MS, UNKNOWN_READER_ID, type ServerTerminalClientOptions } from './server-terminal-client';
import type { KeyValueStore } from './session';
import { terminalLegStore } from './terminal-legs';

const baseUrl = 'https://store.test';
const headers = { Authorization: 'Bearer test' };
const options: ServerTerminalClientOptions = {
  context: () => ({ connectorId: 'vendure', baseUrl, headers }), methodOf: () => 'stripe-terminal',
  orderId: () => 'order-1',
};
const request = { clientPaymentId: 'leg-1', amountMinor: 1250, currency: 'USD', readerId: 'tmr_X' };
const ref = { clientPaymentId: 'leg-1', paymentIntentId: 'pi_1' };
const authorized = { paymentIntentId: 'pi_1', state: 'authorized' };
const response = (status: number, body?: unknown) => new Response(JSON.stringify(body), { status });
function setup(overrides: Partial<ServerTerminalClientOptions> = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const sent = (index: number) => {
    const [url, init] = fetch.mock.calls[index];
    return { url, body: JSON.parse(init!.body as string) };
  };
  return { client: createServerTerminalClient({ ...options, ...overrides }), fetch, sent };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('f1: finds by leg id and preserves the store amount or unknown_payment refusal', async () => {
  const { client, fetch, sent } = setup({ find: true });
  fetch.mockResolvedValueOnce(response(200, { ...authorized, amountMinor: 950, currency: 'EUR' }))
    .mockResolvedValueOnce(response(404, { code: 'unknown_payment' }));
  expect(await client.find!('leg-1')).toStrictEqual({ ok: true, ...authorized, failureReason: null, amountMinor: 950 });
  expect(sent(0)).toStrictEqual({ url: `${baseUrl}/tally/v1/terminal/find`, body: { clientPaymentId: 'leg-1' } });
  expect(fetch.mock.calls[0][1]?.method).toBe('POST');
  expect(await client.find!('leg-1')).toStrictEqual({ ok: false, code: 'unknown_payment' });
});

it('f2: omits the find property unless enabled', () => {
  expect('find' in setup().client).toBe(false);
  expect('find' in setup({ find: false }).client).toBe(false);
});

it.each([1.5, -1, '950', Number.MAX_SAFE_INTEGER + 1, 0])('f3: status only carries safe nonnegative minor units: %s', async amountMinor => {
  const { client, fetch } = setup();
  fetch.mockResolvedValueOnce(response(200, authorized)).mockResolvedValueOnce(response(200, { ...authorized, amountMinor }));
  await client.collect(request);
  expect(await client.status(ref)).toStrictEqual({ ok: true, ...authorized, failureReason: null, ...(amountMinor === 0 && { amountMinor: 0 }) });
});

it('c1: posts the exact collect for a new leg and includes the known intent on a later collect', async () => {
  const { client, fetch, sent } = setup();
  const pending = { ...authorized, state: 'pending' };
  fetch.mockResolvedValueOnce(response(200, { ...authorized, amountMinor: 1250, currency: 'USD' }))
    .mockResolvedValueOnce(response(200, pending));
  expect(await client.collect(request)).toStrictEqual({ ok: true, ...authorized, failureReason: null, amountMinor: 1250 });
  const body = { ...request, methodId: 'stripe-terminal', clientOrderId: 'order-1' };
  expect(sent(0)).toStrictEqual({ url: `${baseUrl}/tally/v1/terminal/collect`, body });
  expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', signal: expect.any(AbortSignal) });
  expect(fetch.mock.calls[0][1]?.headers).toStrictEqual({ 'Content-Type': 'application/json', ...headers });
  expect(await client.collect({ ...request, paymentIntentId: 'pi_1' })).toStrictEqual({ ok: true, ...pending, failureReason: null });
  expect(sent(1).body).toStrictEqual({ ...body, paymentIntentId: 'pi_1' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('c2: keeps the decline reason and supplies null for a cancellation without one', async () => {
  const { client, fetch } = setup();
  const declined = { paymentIntentId: 'pi_1', state: 'declined', failureReason: 'card_declined' };
  const cancelled = { paymentIntentId: 'pi_1', state: 'cancelled' };
  fetch.mockResolvedValueOnce(response(200, declined)).mockResolvedValueOnce(response(200, cancelled));
  expect(await client.collect(request)).toStrictEqual({ ok: true, ...declined });
  expect(await client.collect(request)).toStrictEqual({ ok: true, ...cancelled, failureReason: null });
});

it.each([
  [503, 'stripe_uncertain', { retryable: true, paymentIntentId: 'pi_1' }], [409, 'reader_busy', {}],
  [409, 'reader_offline', {}], [404, 'unknown_reader', {}], [409, 'client_payment_id_reused', { paymentIntentId: 'pi_1' }],
  [409, 'payment_recorded', { paymentIntentId: 'pi_1' }],
] as const)('c3: preserves the %i %s refusal without inventing retries or intent ids', async (status, code, fields) => {
  const { client, fetch } = setup();
  fetch.mockResolvedValueOnce(response(status, { code, message: 'Refused', stripeCode: 'extra', retryable: 'true', ...fields }));
  expect(await client.collect(request)).toStrictEqual({ ok: false, code, message: 'Refused', ...fields });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([[404, 'unknown_method'], [409, 'method_unusable'], [422, 'unsupported_currency']] as const)(
  'c4: rewrites %i %s to a store configuration refusal', async (status, code) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response(status, { code, message: 'Check the store setup' }));
    expect(await client.collect(request)).toStrictEqual({ ok: false, code: 'store_configuration', message: 'Check the store setup' });
  });

it('c5: polls each split leg with its recorded method and reader (not the connected reader)', async () => {
  const methodOf = vi.fn().mockReturnValueOnce('stripe-a').mockReturnValueOnce('stripe-b');
  const { client, fetch, sent } = setup({ methodOf });
  for (const leg of ['A', 'B']) {
    fetch.mockResolvedValueOnce(response(200, { paymentIntentId: `pi_${leg}`, state: 'pending' }));
    await client.collect({ ...request, clientPaymentId: leg, readerId: `tmr_${leg}` });
  }
  for (const state of ['pending', 'authorized']) {
    for (const leg of ['A', 'B']) {
      const legRef = { clientPaymentId: leg, paymentIntentId: `pi_${leg}` };
      fetch.mockResolvedValueOnce(response(200, { paymentIntentId: legRef.paymentIntentId, state }));
      expect(await client.status(legRef)).toStrictEqual({ ok: true, paymentIntentId: legRef.paymentIntentId, state, failureReason: null });
      expect(sent(fetch.mock.calls.length - 1)).toStrictEqual({ url: `${baseUrl}/tally/v1/terminal/status`,
        body: { ...legRef, methodId: `stripe-${leg.toLowerCase()}`, readerId: `tmr_${leg}` } });
    }
  }
});

it.each([[401, undefined], [403, { message: 'Forbidden' }]] as const)('c6: maps %i without a code to unauthorized', async (status, body) => {
  const { client, fetch } = setup();
  fetch.mockResolvedValueOnce(response(status, body));
  expect(await client.collect(request)).toStrictEqual({ ok: false, code: 'unauthorized' });
});

it.each([
  [502, '<html>gateway</html>'], [504, undefined], [200, '{}'], [200, '{"paymentIntentId":"pi_1","state":"captured"}'],
  [200, '{"paymentIntentId":"","state":"authorized"}'],
  [201, JSON.stringify(authorized)],
] as const)('c7: rejects an unreadable or unexpected %i answer', async (status, body) => {
  const { client, fetch } = setup();
  fetch.mockResolvedValueOnce(new Response(body, { status }));
  await expect(client.collect(request)).rejects.toThrow(/collect/);
});

it('c7: rejects transport and body-read failures, including an unreadable 401', async () => {
  const { client, fetch } = setup();
  fetch.mockRejectedValueOnce(new Error('network error'));
  await expect(client.collect(request)).rejects.toThrow(/collect/);
  const unreadable = new Response(null, { status: 401 });
  vi.spyOn(unreadable, 'text').mockRejectedValueOnce(new Error('connection lost'));
  fetch.mockResolvedValueOnce(unreadable);
  await expect(client.collect(request)).rejects.toThrow(/collect/);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('c7: the timeout still rejects after headers arrive if the body never finishes', async () => {
  vi.useFakeTimers();
  const { client, fetch } = setup();
  fetch.mockImplementationOnce(async (_url, init) => new Response(new ReadableStream({ start(controller) {
    init!.signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
  } }), { status: 403 }));
  const rejected = expect(client.collect(request)).rejects.toThrow(/collect/);
  await vi.advanceTimersByTimeAsync(SERVER_TERMINAL_TIMEOUT_MS);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([[502, { code: 'ECONNRESET', message: 'upstream reset' }], [504, { code: 'GATEWAY_TIMEOUT' }],
  [409, { code: 'conflict', paymentIntentId: 'pi_1' }], [500, { code: 'stripe_refused_upstream' }]] as const)(
  'c7: rejects a %i answer whose code the plugin never sends', async (status, body) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response(status, body));
    await expect(client.collect(request)).rejects.toThrow(/collect/);
  });

it.each([401, 403] as const)('c6: maps %i with a foreign code to unauthorized', async (status) => {
  const { client, fetch } = setup();
  fetch.mockResolvedValueOnce(response(status, { statusCode: status, message: 'FORBIDDEN: You are not currently authorized to perform this action',
    timestamp: '2026-12-16T00:00:00.000Z', path: '/tally/v1/terminal/collect' }));
  expect(await client.collect(request)).toStrictEqual({ ok: false, code: 'unauthorized' });
});

it.each([401, 403] as const)('c6: maps %i with a code the plugin never sends to unauthorized', async (status) => {
  const { client, fetch } = setup();
  fetch.mockResolvedValueOnce(response(status, { code: 'FORBIDDEN', message: 'Forbidden' }));
  expect(await client.collect(request)).toStrictEqual({ ok: false, code: 'unauthorized' });
});

it.each([401, 403] as const)('c6: a plugin refusal code on %i stays that refusal, not unauthorized', async (status) => {
  const { client, fetch } = setup();
  fetch.mockResolvedValueOnce(response(status, { code: 'payment_recorded', message: 'Recorded', paymentIntentId: 'pi_1' }));
  expect(await client.collect(request)).toStrictEqual({ ok: false, code: 'payment_recorded', message: 'Recorded', paymentIntentId: 'pi_1' });
});

it.each(['invalid_payload', 'unknown_payment', 'unknown_reader', 'store_configuration', 'stripe_uncertain',
  'client_payment_id_reused', 'reader_busy', 'reader_offline', 'stripe_refused', 'payment_cancelled', 'already_captured',
  'payment_recorded', 'payment_busy'])('c3: preserves every plugin refusal code: %s', async (code) => {
  const { client, fetch } = setup();
  fetch.mockResolvedValueOnce(response(409, { code, message: 'Refused' }));
  expect(await client.collect(request)).toStrictEqual({ ok: false, code, message: 'Refused' });
});

it.each([undefined, ''])('c8: sends no collect for unknown method %s', async (methodId) => {
  const { client, fetch } = setup({ methodOf: () => methodId });
  expect(await client.collect(request)).toStrictEqual({ ok: false, code: 'invalid_payload', message: 'methodId unknown for this payment' });
  expect(fetch).not.toHaveBeenCalled();
});

it('r1: with no record, status sends nothing and refuses as reader_unknown', async () => {
  const { client, fetch } = setup({ legs: terminalLegStore({ url: baseUrl }, memoryStore()) });
  expect(await client.status(ref)).toStrictEqual({ ok: false, code: 'reader_unknown' });
  expect(fetch).not.toHaveBeenCalled();
});

it('r2: with no record, cancel posts the PaymentIntent cancel under UNKNOWN_READER_ID', async () => {
  const { client, fetch, sent } = setup({ legs: terminalLegStore({ url: baseUrl }, memoryStore()) });
  fetch.mockResolvedValueOnce(response(200, { paymentIntentId: 'pi_1', state: 'cancelled' }));
  expect(await client.cancel(ref)).toStrictEqual({ ok: true, paymentIntentId: 'pi_1', state: 'cancelled', failureReason: null });
  expect(sent(0)).toStrictEqual({ url: `${baseUrl}/tally/v1/terminal/cancel`, body: { ...ref, methodId: 'stripe-terminal', readerId: UNKNOWN_READER_ID } });
  expect(UNKNOWN_READER_ID).toMatch(/^tmr_[A-Za-z0-9]{1,255}$/);
});

it('r3: with no record, a cancel that cannot reach the store rejects as unknown', async () => {
  const { client, fetch } = setup({ legs: terminalLegStore({ url: baseUrl }, memoryStore()) });
  fetch.mockRejectedValueOnce(new Error('offline'));
  await expect(client.cancel(ref)).rejects.toThrow(/cancel/);
});

it('r4: readerKnown remembers the collected leg and recognizes its record after reload', async () => {
  const legs = terminalLegStore({ url: baseUrl }, memoryStore());
  const { client, fetch } = setup({ legs });
  expect(client.readerKnown(ref.clientPaymentId)).toBe(false);
  fetch.mockResolvedValueOnce(response(200, authorized));
  await client.collect(request);
  expect(client.readerKnown(ref.clientPaymentId)).toBe(true);
  const reloaded = setup({ legs }).client;
  expect(reloaded.readerKnown(ref.clientPaymentId)).toBe(true);
  expect(reloaded.readerKnown('other')).toBe(false);
});

it.each([undefined, 'order with spaces', 'x'.repeat(129)])('c10: uses the leg id when the order id is absent or invalid: %s', async (orderId) => {
  const { client, fetch, sent } = setup({ orderId: () => orderId });
  fetch.mockResolvedValueOnce(response(200, authorized));
  await client.collect(request);
  expect(sent(0).body.clientOrderId).toBe(request.clientPaymentId);
});

function memoryStore(): KeyValueStore {
  const values = new Map<string, string>();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}

it('t1: uses the collected reader and method after reload', async () => {
  const store = memoryStore();
  const first = setup({ legs: terminalLegStore({ url: baseUrl }, store) });
  first.fetch.mockResolvedValueOnce(response(200, authorized));
  await first.client.collect(request);
  const legs = terminalLegStore({ url: baseUrl }, store);
  const load = vi.spyOn(legs, 'load');
  const { client, fetch, sent } = setup({ legs, methodOf: () => undefined });
  for (const [index, route] of (['status', 'cancel'] as const).entries()) {
    fetch.mockResolvedValueOnce(response(200, authorized));
    await client[route](ref);
    expect(sent(index)).toEqual({ url: `${baseUrl}/tally/v1/terminal/${route}`, body: { ...ref, readerId: 'tmr_X', methodId: 'stripe-terminal' } });
    expect(load).toHaveBeenCalledTimes(index + 1);
  }
});

it('t2: prefers the recorded method and sends nothing if neither source knows it', async () => {
  const legs = terminalLegStore({ url: baseUrl }, memoryStore());
  legs.save(ref.clientPaymentId, { methodId: 'recorded', readerId: 'tmr_X' });
  const { client, fetch, sent } = setup({ legs, methodOf: id => id === ref.clientPaymentId ? 'live' : undefined });
  fetch.mockResolvedValueOnce(response(200, authorized));
  await client.status(ref);
  expect(sent(0).body.methodId).toBe('recorded');
  expect(await client.status({ ...ref, clientPaymentId: 'missing' })).toMatchObject({ ok: false, code: 'invalid_payload' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('t8: collects with the chosen method and reader without loading a stale leg', async () => {
  const legs = terminalLegStore({ url: baseUrl }, memoryStore());
  legs.save('L', { methodId: 'stale-method', readerId: 'tmr_OLD' });
  const load = vi.spyOn(legs, 'load');
  const { client, fetch, sent } = setup({ legs, methodOf: id => id === 'L' ? 'stripe-terminal' : undefined });
  fetch.mockResolvedValueOnce(response(200, authorized));
  await client.collect({ ...request, clientPaymentId: 'L' });
  expect(sent(0).body).toMatchObject({ clientPaymentId: 'L', methodId: 'stripe-terminal', readerId: 'tmr_X' });
  expect(load).not.toHaveBeenCalled();
});
