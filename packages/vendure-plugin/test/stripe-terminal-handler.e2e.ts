import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Channel, CurrencyCode, Order, Payment, PaymentMethod, RequestContext } from '@vendure/core';
import { expect, it, vi } from 'vitest';
import { markTallyRoute, withTallyRefund } from '../src/config/strategies';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { StripeRequestError, StripeTerminalClient, type FetchLike, type StripePaymentIntent } from '../src/service/stripe-terminal-client';

const channel = new Channel({ id: 1, code: 'default', token: 't' });
const context = (apiType: 'custom' | 'admin' = 'custom') => new RequestContext({
  apiType, isAuthorized: true, authorizedAsOwnerOnly: false, channel,
});
const order = new Order({ currencyCode: CurrencyCode.USD });
const method = new PaymentMethod();
const secret = 'sk_test_terminal';
const args = [{ name: 'secretKey', value: secret }, { name: 'locationId', value: 'tml_demo' }];
const tender = { reference: 'pi_A123', clientPaymentId: 'till-123', amountMinor: 1250, method: 'external' };
const payment = new Payment({ id: 37, transactionId: tender.reference, amount: 1250 });
payment.metadata = { tender };
const intent: StripePaymentIntent = {
  id: tender.reference, amount: 1250, amount_capturable: 1250, amount_received: 0, status: 'requires_capture',
  currency: 'usd', metadata: { tally_client_payment_id: tender.clientPaymentId },
  latest_charge: { payment_method_details: { card_present: { brand: 'visa', last4: '1234' } } },
};
const captured = { ...intent, status: 'succeeded', amount_received: payment.amount };
const till = { clientRefundId: 'refund-abc', registerId: 'reg', sessionId: 'session', cashierRef: 'cashier',
  destination: 'original_method' as const, lines: [{ orderLineId: '14', quantity: 1 }], cashRoundingMinor: -1 };
const response = (body: unknown, status = 200) => ({ status, json: async () => body });
const refusal = (status: number) => response({ error: { message: `refused ${status}`, code: 'test_error' } }, status);
const uncertain = [new Error('connection lost'), refusal(409), refusal(429), refusal(500)];

function fixture(...answers: (Awaited<ReturnType<FetchLike>> | Error)[]) {
  const fetch = vi.fn<FetchLike>();
  for (const answer of answers) {
    if (answer instanceof Error) fetch.mockRejectedValueOnce(answer);
    else fetch.mockResolvedValueOnce(answer);
  }
  const ctx = markTallyRoute(context());
  const transactionIdInUse = vi.fn(async (_ctx: RequestContext, _id: string) => false);
  const handler = createStripeTerminalHandler({ clientFor: key => new StripeTerminalClient(key, fetch), transactionIdInUse });
  return {
    fetch, ctx, transactionIdInUse,
    create: (metadata: { tender: Partial<typeof tender> } = { tender }, route = ctx) =>
      handler.createPayment(route, order, payment.amount, args, metadata, method),
    settle: () => handler.settlePayment(ctx, order, payment, args, method),
    cancel: () => handler.cancelPayment(ctx, order, payment, args, method),
    refund: () => handler.createRefund(ctx, { paymentId: payment.id }, 450, order, payment, args, method),
  };
}

const base = 'https://api.stripe.com/v1';
const piPath = `${base}/payment_intents/${intent.id}`;
const headers = { Authorization: `Bearer ${secret}`, 'Stripe-Version': '2024-06-20' };
const postHeaders = { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' };
const declined = { amount: payment.amount, state: 'Declined', errorMessage: expect.stringMatching(/^payment_unverified: /) };

it('createPayment authorizes a matching PaymentIntent', async () => {
  const run = fixture(response(intent));
  expect(await run.create()).toEqual({ amount: 1250, method: 'tally-stripe-terminal', state: 'Authorized',
    transactionId: intent.id, metadata: { tender, stripe: { paymentIntentId: intent.id, brand: 'visa', last4: '1234' } } });
  expect(run.transactionIdInUse).toHaveBeenCalledWith(run.ctx, intent.id);
  expect(run.fetch).toHaveBeenCalledTimes(1);
  const [url, init] = run.fetch.mock.calls[0];
  expect(decodeURIComponent(url)).toBe(`${piPath}?expand[]=latest_charge`);
  expect(init).toEqual({ method: 'GET', headers, body: undefined });

  for (const latest_charge of [null, 'ch_1', { payment_method_details: { card_present: { brand: null } } }]) {
    const result = await fixture(response({ ...intent, latest_charge })).create();
    expect(result.metadata.stripe).toStrictEqual({ paymentIntentId: intent.id });
  }
});

it('createPayment declines off the POS route', async () => {
  for (const ctx of [context(), markTallyRoute(context('admin'))]) {
    const run = fixture();
    expect(await run.create({ tender }, ctx)).toMatchObject({ amount: 1250, state: 'Declined', metadata: { tender },
      errorMessage: 'Stripe Terminal tender is only available to the POS route' });
    expect(run.fetch).not.toHaveBeenCalled();
  }
});

it('createPayment declines a missing or malformed PaymentIntent id', async () => {
  const run = fixture();
  for (const reference of [undefined, '', 'pi_', 'pi_abc/../x', 'ch_123', 'pi_' + 'a'.repeat(256)]) {
    expect(await run.create({ tender: { ...tender, reference } })).toMatchObject({ ...declined,
      errorMessage: 'payment_unverified: no Stripe PaymentIntent id on the payment' });
  }
  expect(run.fetch).not.toHaveBeenCalled();
});

it('createPayment declines a PaymentIntent that is not awaiting capture', async () => {
  for (const status of ['succeeded', 'canceled', 'requires_payment_method']) {
    expect(await fixture(response({ ...intent, status })).create()).toMatchObject({ ...declined,
      errorMessage: `payment_unverified: PaymentIntent ${intent.id} is ${status}` });
  }
});

it('createPayment declines an amount mismatch', async () => {
  expect(await fixture(response({ ...intent, amount_capturable: 1249 })).create()).toMatchObject(declined);
});

it('createPayment compares currency case-insensitively and declines a mismatch', async () => {
  expect((await fixture(response(intent)).create()).state).toBe('Authorized');
  expect(await fixture(response({ ...intent, currency: 'eur' })).create()).toMatchObject(declined);
});

it('createPayment declines a PaymentIntent made for another payment', async () => {
  for (const metadata of [{}, { tally_client_payment_id: 'another' }]) {
    expect(await fixture(response({ ...intent, metadata })).create()).toMatchObject(declined);
  }
});

it('createPayment declines a PaymentIntent already recorded', async () => {
  const run = fixture(response(intent));
  run.transactionIdInUse.mockResolvedValue(true);
  expect(await run.create()).toMatchObject(declined);
  expect(run.fetch).toHaveBeenCalledTimes(1);
});

it('createPayment separates a definite Stripe refusal from an uncertain one', async () => {
  expect(await fixture(refusal(404)).create()).toMatchObject({ ...declined, errorMessage: 'payment_unverified: refused 404' });
  for (const answer of uncertain) {
    expect(await fixture(answer).create()).toMatchObject({ amount: 1250, metadata: { tender }, state: 'Error',
      errorMessage: expect.stringMatching(/^payment_uncertain: /) });
  }
});

it('settlePayment captures once with an idempotency key per payment', async () => {
  const run = fixture(response(captured));
  expect(await run.settle()).toEqual({ success: true });
  expect(run.fetch).toHaveBeenCalledTimes(1);
  const [url, init] = run.fetch.mock.calls[0];
  expect(decodeURIComponent(url)).toBe(`${piPath}/capture?expand[]=latest_charge`);
  expect(init).toEqual({ method: 'POST', headers: { ...postHeaders, 'Idempotency-Key': 'tally-capture-37' }, body: '' });
});

it('settlePayment treats an already captured PaymentIntent as settled', async () => {
  const run = fixture(refusal(400), response(captured));
  expect(await run.settle()).toEqual({ success: true });
  expect(run.fetch).toHaveBeenCalledTimes(2);
  const [url, init] = run.fetch.mock.calls[1];
  expect(decodeURIComponent(url)).toBe(`${piPath}?expand[]=latest_charge`);
  expect(init.method).toBe('GET');
});

it('settlePayment reports a definite capture failure', async () => {
  for (const replay of [response(intent), response({ ...captured, amount_received: 1249 }), new Error('offline')]) {
    const run = fixture(refusal(400), replay);
    expect(await run.settle()).toEqual({ success: false, state: 'Error', errorMessage: 'capture_failed: refused 400',
      metadata: { stripeCapture: 'failed' } });
    expect(run.fetch).toHaveBeenCalledTimes(2);
  }
});

it('settlePayment reports an uncertain capture and never cancels', async () => {
  for (const answer of uncertain) {
    const run = fixture(answer, response(captured));
    expect(await run.settle()).toEqual({ success: false, state: 'Authorized', metadata: { stripeCapture: 'uncertain' },
      errorMessage: expect.stringMatching(/^capture_uncertain: /) });
    expect(run.fetch).toHaveBeenCalledTimes(1);
    expect(await run.settle()).toEqual({ success: true });
    expect(run.fetch.mock.calls[1]).toEqual(run.fetch.mock.calls[0]);
  }
});

it('settlePayment treats an unreadable capture answer as uncertain', async () => {
  const unreadable = { status: 200, json: async () => { throw new TypeError('terminated ' + secret); } };
  const capture = fixture(unreadable);
  expect(await capture.settle()).toEqual({ success: false, state: 'Authorized', metadata: { stripeCapture: 'uncertain' },
    errorMessage: expect.stringMatching(/^capture_uncertain: /) });
  expect(capture.fetch).toHaveBeenCalledTimes(1);

  const cancel = fixture(unreadable);
  expect(await cancel.cancel()).toEqual({ success: false, state: 'Authorized', errorMessage: expect.stringMatching(/^cancel_uncertain: /) });
  expect(cancel.fetch).toHaveBeenCalledTimes(1);

  const client = new StripeTerminalClient(secret, async () => unreadable);
  const answer = client.capturePaymentIntent(intent.id, 'key');
  await expect(answer).rejects.toBeInstanceOf(StripeRequestError);
  await expect(answer).rejects.toMatchObject({ status: 200, code: undefined, uncertain: true, message: expect.not.stringContaining(secret) });
});

it('settlePayment reports a partial capture as failed', async () => {
  for (const pi of [{ ...captured, amount_received: 740 }, { ...captured, status: 'processing' }]) {
    const run = fixture(response(pi));
    expect(await run.settle()).toEqual({ success: false, state: 'Error', metadata: { stripeCapture: 'failed' },
      errorMessage: `capture_failed: PaymentIntent ${intent.id} is ${pi.status}, received ${pi.amount_received} of 1250` });
    expect(run.fetch).toHaveBeenCalledTimes(1);
  }
});

it('cancelPayment releases the hold', async () => {
  const run = fixture(response({ ...intent, status: 'canceled' }));
  expect(await run.cancel()).toEqual({ success: true });
  expect(run.fetch.mock.calls).toEqual([[`${piPath}/cancel`, { method: 'POST', body: '',
    headers: { ...postHeaders, 'Idempotency-Key': 'tally-cancel-37' } }]]);
});

const alreadyCaptured = { success: false, state: 'Error', errorMessage: `cancel_refused: PaymentIntent ${intent.id} was captured; refund it instead` };
it('cancelPayment never reports a captured PaymentIntent as released', async () => {
  const failed = { success: false, state: 'Authorized', errorMessage: 'cancel_failed: refused 400' };
  for (const [replay, expected] of [
    [response({ ...intent, status: 'canceled' }), { success: true }], [response(captured), alreadyCaptured],
    [response(intent), failed], [new Error('offline'), failed],
  ] as const) {
    const run = fixture(refusal(400), replay);
    expect(await run.cancel()).toEqual(expected);
    expect(run.fetch).toHaveBeenCalledTimes(2);
    const [url, init] = run.fetch.mock.calls[1];
    expect(decodeURIComponent(url)).toBe(`${piPath}?expand[]=latest_charge`);
    expect(init.method).toBe('GET');
  }
});

it('cancelPayment reports an uncertain cancel', async () => {
  for (const answer of uncertain) {
    const run = fixture(answer);
    expect(await run.cancel()).toEqual({ success: false, state: 'Authorized', errorMessage: expect.stringMatching(/^cancel_uncertain: /) });
    expect(run.fetch).toHaveBeenCalledTimes(1);
  }
});

it('cancelPayment reads a 2xx answer that is not canceled', async () => {
  for (const status of ['succeeded', 'requires_capture', 'processing']) {
    const run = fixture(response({ ...intent, status }));
    expect(await run.cancel()).toEqual(status === 'succeeded' ? alreadyCaptured : { success: false, state: 'Authorized',
      errorMessage: `cancel_failed: PaymentIntent ${intent.id} is ${status}` });
    expect(run.fetch).toHaveBeenCalledTimes(1);
  }
});

it('createRefund refunds the PaymentIntent for the amount', async () => {
  for (const status of ['succeeded', 'pending']) {
    const run = fixture(response({ id: 're_123', amount: 450, status }));
    withTallyRefund(run.ctx, till);
    expect(await run.refund()).toMatchObject({ state: 'Settled', transactionId: 're_123', metadata: { stripeRefundStatus: status } });
    expect(run.fetch.mock.calls).toEqual([[`${base}/refunds`, { method: 'POST', body: 'payment_intent=pi_A123&amount=450',
      headers: { ...postHeaders, 'Idempotency-Key': 'tally-refund-refund-abc-37' } }]]);
  }
  const run = fixture(response({ id: 're_124', amount: 450, status: 'pending' }));
  expect(await run.refund()).toEqual({ state: 'Settled', transactionId: 're_124', metadata: { stripeRefundStatus: 'pending' } });
  expect(run.fetch.mock.calls[0][1].headers).not.toHaveProperty('Idempotency-Key');
});

it('createRefund fails on a Stripe error', async () => {
  for (const [answer, message] of [[refusal(400), 'refused 400'], [refusal(500), 'refused 500'], [new Error('offline'), 'offline'],
    [response({ id: 're_123', amount: 450, status: 'canceled' }), 'canceled']] as const) {
    expect(await fixture(answer).refund()).toEqual({ state: 'Failed', metadata: { stripeRefundError: message } });
  }
});

it('createRefund carries the till refund metadata', async () => {
  const run = fixture(response({ id: 're_123', amount: 450, status: 'succeeded' }), refusal(400));
  withTallyRefund(run.ctx, till);
  const metadata = { tallyClientRefundId: 'refund-abc', tallyRegisterId: 'reg', tallySessionId: 'session',
    tallyCashierRef: 'cashier', tallyDestination: 'original_method', tallyMethod: 'external',
    tallyLines: [{ orderLineId: '14', quantity: 1 }], tallyCashRoundingMinor: -1 };
  expect(await run.refund()).toEqual({ state: 'Settled', transactionId: 're_123', metadata: { ...metadata, stripeRefundStatus: 'succeeded' } });
  expect(await run.refund()).toEqual({ state: 'Failed', metadata: { ...metadata, stripeRefundError: 'refused 400' } });
});

it('encodes path ids and does not expose a secret in Stripe errors', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response({ error: { message: `Invalid key ${secret}`, code: 'invalid_key' } }, 401))
    .mockRejectedValueOnce(new Error(`could not send ${secret}`))
    .mockResolvedValueOnce({ status: 503, json: async () => { throw new SyntaxError('not JSON'); } });
  const client = new StripeTerminalClient(secret, fetch);
  await expect(client.retrievePaymentIntent('pi_A/?')).rejects.toMatchObject({ status: 401, code: 'invalid_key', uncertain: false,
    message: expect.not.stringContaining(secret) });
  await expect(client.capturePaymentIntent('pi_A/?', 'key')).rejects.toMatchObject({ status: undefined, code: undefined,
    uncertain: true, message: expect.not.stringContaining(secret) });
  await expect(client.cancelPaymentIntent('pi_A/?', 'key')).rejects.toMatchObject({ status: 503, code: undefined,
    uncertain: true, message: 'Stripe answered 503' });
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/v1/payment_intents/pi_A%2F%3F', '/v1/payment_intents/pi_A%2F%3F/capture', '/v1/payment_intents/pi_A%2F%3F/cancel',
  ]);
});

it('the plugin does not register the handler', () => {
  expect(readFileSync(join(__dirname, '../src/plugin.ts'), 'utf8')).not.toContain('tallyStripeTerminalHandler');
});
