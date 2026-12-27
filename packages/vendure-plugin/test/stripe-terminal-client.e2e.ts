import { expect, it, vi } from 'vitest';
import { StripeTerminalClient, type FetchLike } from '../src/service/stripe-terminal-client';

const secret = 'sk_test_terminal';
const base = 'https://api.stripe.com/v1';
const headers = { Authorization: `Bearer ${secret}`, 'Stripe-Version': '2024-06-20' };
const response = (body: unknown, status = 200) => ({ status, json: async () => body });
const reader = { object: 'terminal.reader', id: 'tmr_A/?', location: 'tml_A/?' };
const input = { amount: 1250, currency: 'AUD', metadata: { tally_client_payment_id: 'pay-1', tally_client_order_id: 'ord-1' } };
const intent = { object: 'payment_intent', id: 'pi_A', status: 'requires_payment_method', amount: 1250,
  amount_capturable: 0, amount_received: 0, currency: 'aud', capture_method: 'manual', metadata: input.metadata };
const unexpected = { message: 'Stripe answered 200 with an unexpected body', uncertain: true };

it.each([
  { call: 'refund list read', request: (client: StripeTerminalClient) => client.listRefunds('pi_1') },
  { call: 'recent refund list read', request: (client: StripeTerminalClient) => client.listRefundsSince(1700000000) },
  { call: 'dispute list read', request: (client: StripeTerminalClient) => client.listDisputes('pi_1') },
  { call: 'refund POST', request: (client: StripeTerminalClient) => client.createRefund('pi_1', 450, 'key-1') },
])('rejects a $call Stripe does not answer in time as uncertain', { timeout: 2_000 }, async ({ request }) => {
  const fetch = vi.fn<FetchLike>(() => new Promise(() => {}));
  await expect(request(new StripeTerminalClient(secret, fetch, 20))).rejects.toMatchObject({
    uncertain: true, status: undefined, message: 'Stripe did not answer within 20 ms',
  });
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
});

it.each(['retrievePaymentIntent', 'listRefunds', 'listDisputes'] as const)('%s honours a deadline of its own', { timeout: 2_000 }, async list => {
  const fetch = vi.fn<FetchLike>(() => new Promise(() => {}));
  await expect(new StripeTerminalClient(secret, fetch)[list]('pi_1', 20)).rejects.toMatchObject({ uncertain: true, message: 'Stripe did not answer within 20 ms' });
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
});

it('lists recent refunds page by page, with or without a PaymentIntent, and refuses a malformed list', async () => {
  const refund = { object: 'refund', id: 're_1', payment_intent: 'pi_1', status: 'succeeded', amount: 300, currency: 'eur', created: 1700000001 };
  const { payment_intent, ...bare } = refund;
  const list = { object: 'list', data: [refund, { ...refund, payment_intent: null }, bare], has_more: true };
  const fetch = vi.fn<FetchLike>().mockImplementation(async () => response(list));
  const client = new StripeTerminalClient(secret, fetch);
  expect([await client.listRefundsSince(1700000000), await client.listRefundsSince(1700000000, 're_A&/?')]).toEqual([list, list]);
  expect(fetch.mock.calls).toEqual(['', '&starting_after=re_A%26%2F%3F'].map(after =>
    [`${base}/refunds?created[gte]=1700000000&limit=100${after}`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]));
  for (const body of [{}, { ...list, object: 'refund' }, { ...list, data: {} }, { ...list, has_more: 'no' }, { ...list, data: [null] },
    ...[{ payment_intent: 1 }, { object: 'dispute' }, { id: 1 }, { status: undefined }, { amount: 1.5 }].map(change => ({ ...list, data: [refund, { ...refund, ...change }] }))]) {
    fetch.mockResolvedValueOnce(response(body));
    await expect(client.listRefundsSince(1700000000)).rejects.toMatchObject(unexpected);
  }
});

it('listRefundsSince honours a deadline of its own', { timeout: 2_000 }, async () => {
  const fetch = vi.fn<FetchLike>(() => new Promise(() => {}));
  await expect(new StripeTerminalClient(secret, fetch).listRefundsSince(1700000000, undefined, 20)).rejects.toMatchObject({ uncertain: true, message: 'Stripe did not answer within 20 ms' });
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
});

it("lists a PaymentIntent's disputes, and refuses another's or a malformed one", async () => {
  const dispute = { object: 'dispute', id: 'du_1', payment_intent: 'pi_A/?', status: 'needs_response', amount: 1000, currency: 'eur' };
  const list = { object: 'list', data: [dispute], has_more: false };
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(list));
  const client = new StripeTerminalClient(secret, fetch);
  expect(await client.listDisputes('pi_A/?')).toEqual(list);
  expect(fetch.mock.calls).toEqual([[`${base}/disputes?payment_intent=pi_A%2F%3F&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
  for (const body of [{}, { ...list, object: 'dispute' }, { ...list, data: {} }, { ...list, has_more: 'no' },
    ...[{ payment_intent: 'pi_B' }, { payment_intent: null }, { object: 'refund' }, { id: 1 }, { status: undefined }, { currency: null }, { amount: 1.5 }]
      .map(change => ({ ...list, data: [dispute, { ...dispute, ...change }] }))]) {
    fetch.mockResolvedValueOnce(response(body));
    await expect(client.listDisputes('pi_A/?')).rejects.toMatchObject(unexpected);
  }
});

it('sets no deadline on other calls', { timeout: 2_000 }, async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(intent));
  await expect(new StripeTerminalClient(secret, fetch, 20).retrievePaymentIntent(intent.id)).resolves.toEqual(intent);
  expect('signal' in fetch.mock.calls[0][1]).toBe(false);
});

it("lists a location's readers", async () => {
  const body = { object: 'list', data: [reader, { ...reader, id: 'tmr_B' }], has_more: false };
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(body));
  expect(await new StripeTerminalClient(secret, fetch).listReaders('tml_A/?')).toEqual(body);
  expect(fetch.mock.calls).toEqual([[`${base}/terminal/readers?location=tml_A%2F%3F&limit=100`, { method: 'GET', headers }]]);
});

it('treats an unexpected reader list as uncertain', async () => {
  const list = { object: 'list', data: [reader], has_more: false };
  const { id, ...noId } = reader;
  for (const body of [{}, { ...list, data: {} }, { ...list, has_more: 'no' },
    { ...list, data: [reader, { ...reader, object: 'charge' }] }, { ...list, data: [reader, noId] },
    { ...list, data: [reader, { ...reader, location: 'tml_B' }] }]) {
    const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(body));
    await expect(new StripeTerminalClient(secret, fetch).listReaders('tml_A/?')).rejects.toMatchObject(unexpected);
  }
});

it('reads one reader by encoded id', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(reader)).mockResolvedValueOnce(response({ ...reader, id: 'tmr_B' }));
  const client = new StripeTerminalClient(secret, fetch);
  expect(await client.retrieveReader('tmr_A/?')).toEqual(reader);
  expect(fetch.mock.calls).toEqual([[`${base}/terminal/readers/tmr_A%2F%3F`, { method: 'GET', headers }]]);
  await expect(client.retrieveReader('tmr_A/?')).rejects.toMatchObject(unexpected);
});

it('creates a manual card-present PaymentIntent with its idempotency key', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(intent));
  expect(await new StripeTerminalClient(secret, fetch).createPaymentIntent(input, 'tally-collect-pay-1')).toEqual(intent);
  expect(fetch.mock.calls).toEqual([[`${base}/payment_intents`, { method: 'POST',
    headers: { ...headers, 'Idempotency-Key': 'tally-collect-pay-1', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'amount=1250&currency=aud&capture_method=manual&payment_method_types%5B0%5D=card_present&metadata%5Btally_client_payment_id%5D=pay-1&metadata%5Btally_client_order_id%5D=ord-1' }]]);
});

it('treats a PaymentIntent that is not the one asked for as uncertain', async () => {
  for (const body of [{ ...intent, metadata: { ...input.metadata, tally_client_payment_id: 'pay-2' } }, { ...intent, object: 'refund' },
    { ...intent, amount: 1251 }, { ...intent, currency: 'usd' }, { ...intent, capture_method: 'automatic' }]) {
    const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(body));
    await expect(new StripeTerminalClient(secret, fetch).createPaymentIntent(input, 'tally-collect-pay-1')).rejects.toMatchObject(unexpected);
  }
});

it('sends a PaymentIntent to a reader with its idempotency key', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(reader)).mockResolvedValueOnce(response({ ...reader, id: 'tmr_B' }));
  const client = new StripeTerminalClient(secret, fetch);
  expect(await client.processPaymentIntent('tmr_A/?', 'pi_A', 'tally-process-pay-1')).toEqual(reader);
  expect(fetch.mock.calls).toEqual([[`${base}/terminal/readers/tmr_A%2F%3F/process_payment_intent`, { method: 'POST',
    headers: { ...headers, 'Idempotency-Key': 'tally-process-pay-1', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'payment_intent=pi_A' }]]);
  await expect(client.processPaymentIntent('tmr_A/?', 'pi_A', 'tally-process-pay-1')).rejects.toMatchObject(unexpected);
});

it("cancels a reader's action without an idempotency key", async () => {
  const body = { ...reader, id: 'tmr_A', action: null };
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(body)).mockResolvedValueOnce(response({ ...body, id: 'tmr_B' }));
  const client = new StripeTerminalClient(secret, fetch);
  expect(await client.cancelReaderAction('tmr_A')).toEqual(body);
  expect(fetch.mock.calls).toEqual([[`${base}/terminal/readers/tmr_A/cancel_action`, { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' }]]);
  await expect(client.cancelReaderAction('tmr_A')).rejects.toMatchObject(unexpected);
});

it('classes reader-call errors and never exposes the secret', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response({ error: { code: 'invalid_key', message: `Invalid key ${secret}` } }, 401))
    .mockResolvedValueOnce(response({ error: { code: 'terminal_reader_busy', message: 'busy' } }, 400))
    .mockResolvedValueOnce(response({}, 429))
    .mockRejectedValueOnce(new Error(`could not send ${secret}`));
  const client = new StripeTerminalClient(secret, fetch);
  await expect(client.listReaders('tml_A/?')).rejects.toMatchObject({ status: 401, code: 'invalid_key', uncertain: false,
    message: expect.not.stringContaining(secret) });
  await expect(client.processPaymentIntent('tmr_A/?', 'pi_A', 'tally-process-pay-1')).rejects.toMatchObject({
    status: 400, code: 'terminal_reader_busy', uncertain: false });
  await expect(client.createPaymentIntent(input, 'tally-collect-pay-1')).rejects.toMatchObject({ status: 429, uncertain: true });
  await expect(client.cancelReaderAction('tmr_A')).rejects.toMatchObject({ status: undefined, uncertain: true,
    message: expect.not.stringContaining(secret) });
});

it('treats a reader timeout as uncertain, since the reader may have taken the command', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response({ error: { type: 'invalid_request_error', code: 'terminal_reader_timeout', message: 'timed out' } }, 400));
  const client = new StripeTerminalClient(secret, fetch);
  await expect(client.processPaymentIntent('tmr_A/?', 'pi_A', 'tally-process-pay-1')).rejects.toMatchObject({
    status: 400, code: 'terminal_reader_timeout', uncertain: true });
});

it("keeps Stripe's error type", async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response({ error: { type: 'idempotency_error',
    message: 'Keys for idempotent requests can only be used with the same parameters' } }, 400));
  await expect(new StripeTerminalClient(secret, fetch).createPaymentIntent(input, 'tally-collect-pay-1')).rejects.toMatchObject({
    status: 400, type: 'idempotency_error', uncertain: false });
});

it("keeps Stripe's request id on an error", async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce({
    ...response({ error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } }, 401),
    headers: { get: (name: string) => name === 'request-id' ? 'req_123' : null },
  });
  await expect(new StripeTerminalClient(secret, fetch).retrievePaymentIntent('pi_A')).rejects.toMatchObject({
    status: 401, requestId: 'req_123', uncertain: false });
});
