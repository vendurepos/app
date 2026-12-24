import { Channel, ConfigService, CurrencyCode, Logger, Order, Payment, PaymentMethod, RequestContext } from '@vendure/core';
import type { Injector } from '@vendure/core';
import { In, Not } from 'typeorm';
import { expect, it, vi } from 'vitest';
import { markTallyRoute, withTallyRefund } from '../src/config/strategies';
import { createStripeTerminalHandler, tallyStripeTerminalHandler, type StripeTerminalDeps } from '../src/config/stripe-terminal-handler';
import { TallyPosPlugin } from '../src/plugin';
import { pluginTestConfig } from './env';
import { ConvergenceAbortError } from '../src/service/pending-refund-reconciler';
import { StripeConfigurationError, StripeRequestError, StripeTerminalClient, type FetchLike, type StripePaymentIntent } from '../src/service/stripe-terminal-client';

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
  object: 'payment_intent',
  id: tender.reference, amount: 1250, amount_capturable: 1250, amount_received: 0, status: 'requires_capture',
  currency: 'usd', metadata: { tally_client_payment_id: tender.clientPaymentId },
  latest_charge: { payment_method_details: { card_present: { brand: 'visa', last4: '1234' } } },
};
const captured = { ...intent, status: 'succeeded', amount_received: payment.amount };
const till = { clientRefundId: 'refund-abc', registerId: 'reg', sessionId: 'session', cashierRef: 'cashier',
  destination: 'original_method' as const, lines: [{ orderLineId: '14', quantity: 1 }], cashRoundingMinor: -1 };
const response = (body: unknown, status = 200) => ({ status, json: async () => body });
const refundBody = (id: string, status: string) => ({ object: 'refund', payment_intent: 'pi_A123', id, amount: 450, status });
const refundList = (...data: unknown[]) => response({ object: 'list', data, has_more: false });
const refusal = (status: number) => response({ error: { message: `refused ${status}`, code: 'test_error' } }, status);
const uncertain = [new Error('connection lost'), refusal(409), refusal(429), refusal(500)];

function fixture(...answers: (Awaited<ReturnType<FetchLike>> | Error)[]) {
  return deadlineFixture(undefined, ...answers);
}

function deadlineFixture(deadlineMs?: number, ...answers: (Awaited<ReturnType<FetchLike>> | Error)[]) {
  const fetch = vi.fn<FetchLike>();
  for (const answer of answers) {
    if (answer instanceof Error) fetch.mockRejectedValueOnce(answer);
    else fetch.mockResolvedValueOnce(answer);
  }
  const ctx = markTallyRoute(context());
  const lockPaymentIntent = vi.fn(async (_ctx: RequestContext, _id: string) => {});
  const transactionIdInUse = vi.fn(async (_ctx: RequestContext, _id: string) => false);
  const paymentIntentHeldElsewhere = vi.fn<StripeTerminalDeps['paymentIntentHeldElsewhere']>(async () => undefined);
  const moneyPrecision = vi.fn(() => 2);
  const convergePendingRefunds = vi.fn<StripeTerminalDeps['convergePendingRefunds']>(async () => {});
  const recordedRefunds = vi.fn<StripeTerminalDeps['recordedRefunds']>(async (_ctx: RequestContext, payment: Payment) => payment.refunds ?? []);
  const handler = createStripeTerminalHandler({ clientFor: key => new StripeTerminalClient(key, fetch, deadlineMs), lockPaymentIntent, transactionIdInUse, paymentIntentHeldElsewhere, convergePendingRefunds, recordedRefunds, moneyPrecision });
  return {
    fetch, ctx, lockPaymentIntent, transactionIdInUse, paymentIntentHeldElsewhere, convergePendingRefunds, recordedRefunds, moneyPrecision,
    create: (metadata: { tender: Partial<typeof tender> } = { tender }, route = ctx, orderFor = order) =>
      handler.createPayment(route, orderFor, payment.amount, args, metadata, method),
    settle: (paymentFor = payment) => handler.settlePayment(ctx, order, paymentFor, args, method),
    cancel: () => handler.cancelPayment(ctx, order, payment, args, method),
    refund: (route = ctx, paymentFor = payment, amount = 450) => handler.createRefund(route, { paymentId: paymentFor.id }, amount, order, paymentFor, args, method),
  };
}

const base = 'https://api.stripe.com/v1';
const piPath = `${base}/payment_intents/${intent.id}`;
const headers = { Authorization: `Bearer ${secret}`, 'Stripe-Version': '2024-06-20' };
const postHeaders = { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' };
const declined = { amount: payment.amount, state: 'Declined', errorMessage: expect.stringMatching(/^payment_unverified: /) };

it('createPayment authorizes a matching PaymentIntent', async () => {
  const run = fixture(response(intent), response(intent));
  expect(await run.create()).toEqual({ amount: 1250, method: 'tally-stripe-terminal', state: 'Authorized',
    transactionId: intent.id, metadata: { tender, stripe: { paymentIntentId: intent.id, brand: 'visa', last4: '1234' } } });
  expect(run.transactionIdInUse).toHaveBeenCalledWith(run.ctx, intent.id);
  expect(run.lockPaymentIntent.mock.calls).toEqual([[run.ctx, intent.id]]);
  expect(run.lockPaymentIntent.mock.invocationCallOrder[0]).toBeLessThan(run.transactionIdInUse.mock.invocationCallOrder[0]);
  expect(run.fetch).toHaveBeenCalledTimes(2);
  const [url, init] = run.fetch.mock.calls[0];
  expect(decodeURIComponent(url)).toBe(`${piPath}?expand[]=latest_charge`);
  expect(init).toEqual({ method: 'GET', headers, body: undefined });

  for (const latest_charge of [null, 'ch_1', { payment_method_details: { card_present: { brand: null } } }]) {
    const result = await fixture(response({ ...intent, latest_charge }), response({ ...intent, latest_charge })).create();
    expect(result.metadata.stripe).toStrictEqual({ paymentIntentId: intent.id });
  }
});

it('(t1019) R1 declines a PaymentIntent cancelled before the lock', async () => {
  const run = fixture(response(intent), response({ ...intent, status: 'canceled' }));
  expect(await run.create()).toMatchObject({ state: 'Declined', errorMessage: 'payment_unverified: PaymentIntent pi_A123 is canceled' });
  expect(run.lockPaymentIntent).toHaveBeenCalledTimes(1);
  expect(run.transactionIdInUse).not.toHaveBeenCalled();
  expect(run.fetch).toHaveBeenCalledTimes(2);
  expect(run.lockPaymentIntent.mock.invocationCallOrder[0]).toBeLessThan(run.fetch.mock.invocationCallOrder[1]);
});

it('(t1019) R2 reports an uncertain second read', async () => {
  const run = fixture(response(intent), new Error('connection lost'));
  expect(await run.create()).toMatchObject({ state: 'Error', errorMessage: expect.stringMatching(/^payment_uncertain: /) });
  expect(run.transactionIdInUse).not.toHaveBeenCalled();
});

it('(t1019) R3 declines a changed capturable amount', async () => {
  const run = fixture(response(intent), response({ ...intent, amount_capturable: 1000 }));
  expect(await run.create()).toMatchObject({ state: 'Declined', errorMessage: 'payment_unverified: PaymentIntent pi_A123 has 1000 capturable, expected 1250' });
});

it('(t1019) R4 reads under the lock and records the fresh card details', async () => {
  const latest_charge = { payment_method_details: { card_present: { brand: 'mastercard', last4: '9999' } } };
  const run = fixture(response(intent), response({ ...intent, latest_charge }));
  const result = await run.create();
  expect(run.fetch).toHaveBeenCalledTimes(2);
  const [first, second] = run.fetch.mock.calls;
  expect(decodeURIComponent(first[0])).toBe(`${piPath}?expand[]=latest_charge`);
  expect(first[1]).toEqual({ method: 'GET', headers, body: undefined });
  expect(second).toEqual(first);
  const [firstRead, secondRead] = run.fetch.mock.invocationCallOrder;
  const [lock] = run.lockPaymentIntent.mock.invocationCallOrder;
  expect(firstRead).toBeLessThan(lock);
  expect(lock).toBeLessThan(secondRead);
  expect(secondRead).toBeLessThan(run.transactionIdInUse.mock.invocationCallOrder[0]);
  expect(result).toMatchObject({ state: 'Authorized', metadata: { stripe: { brand: 'mastercard', last4: '9999' } } });
});

it('createPayment does not take the lock before Stripe verifies the PaymentIntent', async () => {
  const run = fixture(response({ ...intent, status: 'canceled' }));
  expect(await run.create()).toMatchObject(declined);
  expect(run.lockPaymentIntent).not.toHaveBeenCalled();
});

it('createPayment declines off the POS route', async () => {
  for (const ctx of [context(), markTallyRoute(context('admin'))]) {
    const run = fixture();
    expect(await run.create({ tender }, ctx)).toMatchObject({ amount: 1250, state: 'Declined', metadata: { tender },
      errorMessage: 'Stripe Terminal tender is only available to the POS route' });
    expect(run.fetch).not.toHaveBeenCalled();
  }
});

it("createPayment declines every payment when Vendure's money precision is not 2", async () => {
  for (const precision of [0, 1, 3]) {
    const run = fixture();
    run.moneyPrecision.mockReturnValue(precision);
    expect(await run.create()).toMatchObject({ amount: payment.amount, state: 'Declined', metadata: { tender },
      errorMessage: `store_configuration: Stripe Terminal needs Vendure's money precision of 2; this server uses ${precision}` });
    expect(run.fetch).not.toHaveBeenCalled();
    expect(run.lockPaymentIntent).not.toHaveBeenCalled();
  }
});

it("settlePayment refuses to capture when Vendure's money precision is not 2", async () => {
  for (const precision of [0, 1, 3]) {
    const run = fixture();
    run.moneyPrecision.mockReturnValue(precision);
    expect(await run.settle()).toEqual({ success: false, state: 'Authorized', metadata: { stripeCapture: 'refused' },
      errorMessage: `capture_refused: Stripe Terminal needs Vendure's money precision of 2; this server uses ${precision}; capture in Stripe` });
    expect(run.fetch).not.toHaveBeenCalled();
  }
});

it("createRefund refuses when Vendure's money precision is not 2", async () => {
  for (const precision of [0, 1, 3]) {
    const run = fixture();
    run.moneyPrecision.mockReturnValue(precision);
    expect(await run.refund(context('admin'))).toEqual({ state: 'Failed', metadata: {
      stripeRefundError: `refund_refused: Stripe Terminal needs Vendure's money precision of 2; this server uses ${precision}; refund in Stripe` } });
    expect(run.fetch).not.toHaveBeenCalled();
    expect(run.lockPaymentIntent).not.toHaveBeenCalled();
  }
});

it('(h704) cancelPayment refuses without calling Stripe when another order holds the PaymentIntent', async () => {
  const run = fixture();
  run.paymentIntentHeldElsewhere.mockResolvedValueOnce({ paymentId: 9, orderId: 2, orderCode: 'B2' });
  expect(await run.cancel()).toEqual({ success: false, state: payment.state,
    errorMessage: `cancel_held_elsewhere: PaymentIntent ${intent.id} is held by order B2 (payment 9); it was not cancelled` });
  expect(run.fetch).not.toHaveBeenCalled();
  expect(run.lockPaymentIntent.mock.calls).toEqual([[run.ctx, intent.id]]);
  expect(run.paymentIntentHeldElsewhere.mock.calls).toEqual([[run.ctx, intent.id, order.id]]);
  expect(run.lockPaymentIntent.mock.invocationCallOrder[0]).toBeLessThan(run.paymentIntentHeldElsewhere.mock.invocationCallOrder[0]);
});

it('cancelPayment releases a hold at any money precision', async () => {
  const run = fixture(response({ ...intent, status: 'canceled' }));
  run.moneyPrecision.mockReturnValue(3);
  expect(await run.cancel()).toEqual({ success: true });
  expect(run.fetch).toHaveBeenCalledTimes(1);
});

it('an off-route payment is declined before the money precision is read', async () => {
  const run = fixture();
  run.moneyPrecision.mockReturnValue(3);
  expect(await run.create({ tender }, context())).toMatchObject({ amount: payment.amount, state: 'Declined', metadata: { tender },
    errorMessage: 'Stripe Terminal tender is only available to the POS route' });
  expect(run.moneyPrecision).not.toHaveBeenCalled();
  expect(run.fetch).not.toHaveBeenCalled();
});

it("createPayment declines a currency whose minor unit differs from Vendure's", async () => {
  for (const currencyCode of [CurrencyCode.JPY, CurrencyCode.KWD, CurrencyCode.ISK, CurrencyCode.UGX]) {
    const run = fixture();
    expect(await run.create({ tender }, run.ctx, new Order({ currencyCode }))).toMatchObject({ ...declined,
      errorMessage: `store_configuration: Stripe Terminal cannot take ${currencyCode}: its minor unit differs from Vendure's` });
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
  for (const status of ['canceled', 'requires_payment_method']) {
    expect(await fixture(response({ ...intent, status })).create()).toMatchObject({ ...declined,
      errorMessage: `payment_unverified: PaymentIntent ${intent.id} is ${status}` });
  }
});

it('(s2) createPayment settles a PaymentIntent this till payment already captured', async () => {
  const run = fixture(response(captured), response(captured));
  expect(await run.create()).toEqual({ amount: 1250, method: 'tally-stripe-terminal', state: 'Settled',
    transactionId: 'pi_A123', metadata: { tender, stripe: { paymentIntentId: 'pi_A123', brand: 'visa', last4: '1234' } } });
  expect(run.lockPaymentIntent.mock.calls).toEqual([[run.ctx, 'pi_A123']]);
  expect(run.transactionIdInUse.mock.calls).toEqual([[run.ctx, 'pi_A123']]);
  expect(run.fetch.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET']);
});

it('(s3) createPayment declines a captured PaymentIntent that is short, for another payment, in another currency or already recorded', async () => {
  for (const [pi, recorded, reason] of [
    [{ ...captured, amount_received: 1249 }, false, 'has 1249 captured, expected 1250'],
    [{ ...captured, metadata: { tally_client_payment_id: 'another' } }, false, 'is for another payment'],
    [{ ...captured, currency: 'eur' }, false, 'has currency eur, expected USD'],
    [captured, true, 'is already recorded'],
  ] as const) {
    const run = recorded ? fixture(response(pi), response(pi)) : fixture(response(pi));
    run.transactionIdInUse.mockResolvedValue(recorded);
    expect(await run.create()).toMatchObject({ ...declined, errorMessage: `payment_unverified: PaymentIntent pi_A123 ${reason}` });
  }
});

it('createPayment declines an amount mismatch', async () => {
  expect(await fixture(response({ ...intent, amount_capturable: 1249 })).create()).toMatchObject(declined);
});

it('createPayment compares currency case-insensitively and declines a mismatch', async () => {
  expect((await fixture(response(intent), response(intent)).create()).state).toBe('Authorized');
  expect(await fixture(response({ ...intent, currency: 'eur' })).create()).toMatchObject(declined);
});

it('createPayment declines a PaymentIntent made for another payment', async () => {
  for (const metadata of [{}, { tally_client_payment_id: 'another' }]) {
    expect(await fixture(response({ ...intent, metadata })).create()).toMatchObject(declined);
  }
});

it('createPayment declines a PaymentIntent already recorded', async () => {
  const run = fixture(response(intent), response(intent));
  run.transactionIdInUse.mockResolvedValue(true);
  expect(await run.create()).toMatchObject(declined);
  expect(run.fetch).toHaveBeenCalledTimes(2);
});

it('createPayment separates a definite Stripe refusal from an uncertain one', async () => {
  expect(await fixture(refusal(404)).create()).toMatchObject({ ...declined, errorMessage: 'payment_unverified: refused 404' });
  for (const answer of uncertain) {
    expect(await fixture(answer).create()).toMatchObject({ amount: 1250, metadata: { tender }, state: 'Error',
      errorMessage: expect.stringMatching(/^payment_uncertain: /) });
  }
});

it('(s7) createPayment answers store_configuration for store-wide Stripe setup', async () => {
  const misconfigured = { ...declined, errorMessage: expect.stringMatching(/^store_configuration: /) };
  for (const status of [401, 403]) expect(await fixture(refusal(status)).create()).toMatchObject(misconfigured);
  expect(await fixture(refusal(404)).create()).toMatchObject(declined);

  const run = fixture(response(intent));
  const handler = createStripeTerminalHandler({ moneyPrecision: run.moneyPrecision, clientFor: key => new StripeTerminalClient(key, run.fetch) });
  const query = vi.fn(async (sql: string) => sql === 'SHOW transaction_isolation' ? [{ transaction_isolation: 'repeatable read' }] : []);
  const connection = { getRepository: () => ({ query, manager: { queryRunner: { isTransactionActive: true } } }) };
  await handler.init({ get: () => connection } as unknown as Injector);
  const badArgs = [{ name: 'secretKey', value: 'pk_test_1' }, args[1]];
  expect(await handler.createPayment(run.ctx, order, payment.amount, badArgs, { tender }, method)).toMatchObject(misconfigured);
  expect(await handler.createPayment(run.ctx, order, payment.amount, args, { tender }, method)).toMatchObject(misconfigured);
  expect(query).toHaveBeenCalledWith('SHOW transaction_isolation');
});

it('settlePayment captures once with one idempotency key per PaymentIntent', async () => {
  const run = fixture(response(captured));
  expect(await run.settle()).toEqual({ success: true });
  expect(run.fetch).toHaveBeenCalledTimes(1);
  const [url, init] = run.fetch.mock.calls[0];
  expect(decodeURIComponent(url)).toBe(`${piPath}/capture?expand[]=latest_charge`);
  expect(init).toEqual({ method: 'POST', headers: { ...postHeaders, 'Idempotency-Key': 'tally-capture-pi_A123' }, body: 'amount_to_capture=1250' });
});

it('(s1) settlePayment sends the same capture key for two Payment rows of one PaymentIntent', async () => {
  const run = fixture(response(captured), response(captured));
  for (const id of [37, 38]) expect(await run.settle(new Payment({ ...payment, id }))).toEqual({ success: true });
  const capturePost = ['POST', `${piPath}/capture?expand[]=latest_charge`, 'tally-capture-pi_A123'];
  expect(run.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url), init.headers['Idempotency-Key']]))
    .toEqual([capturePost, capturePost]);
});

it('settlePayment counts a capture the read shows for the full amount', async () => {
  const run = fixture(refusal(400), response(captured));
  expect(await run.settle()).toEqual({ success: true });
  expect(run.fetch).toHaveBeenCalledTimes(2);
  const [url, init] = run.fetch.mock.calls[1];
  expect(decodeURIComponent(url)).toBe(`${piPath}?expand[]=latest_charge`);
  expect(init.method).toBe('GET');
});

it('settlePayment reports a definite capture failure', async () => {
  const canceled = response({ ...intent, status: 'canceled' });
  for (const [replay, release] of [[response(intent), [canceled]], [response({ ...captured, amount_received: 1249 }), []], [canceled, []]] as const) {
    const run = fixture(refusal(400), replay, ...release);
    expect(await run.settle()).toEqual({ success: false, state: 'Error', errorMessage: 'capture_failed: refused 400',
      metadata: { stripeCapture: 'failed', ...(release.length ? { stripeHold: 'released' } : {}) } });
    expect(run.fetch).toHaveBeenCalledTimes(2 + release.length);
  }
});

it('(s4) settlePayment releases the hold after a definite capture failure', async () => {
  const run = fixture(refusal(400), response(intent), response({ ...intent, status: 'canceled' }));
  expect(await run.settle()).toEqual({ success: false, state: 'Error', errorMessage: 'capture_failed: refused 400',
    metadata: { stripeCapture: 'failed', stripeHold: 'released' } });
  expect(run.fetch.mock.calls[2]).toEqual([`${piPath}/cancel`, { method: 'POST', body: '',
    headers: { ...postHeaders, 'Idempotency-Key': expect.stringMatching(/^tally-release-pi_A123-[0-9a-f-]{36}$/) } }]);
});

it('(s5) settlePayment reports a hold it could not release, and never throws', async () => {
  for (const cancel of [refusal(400), new Error('offline'), response(intent)]) {
    const run = fixture(refusal(400), response(intent), cancel);
    expect(await run.settle()).toEqual({ success: false, state: 'Error', metadata: { stripeCapture: 'failed', stripeHold: 'release_failed' },
      errorMessage: 'capture_failed: refused 400; the card hold was not released, cancel PaymentIntent pi_A123 in Stripe' });
  }
});

it('(s6) settlePayment never releases a hold after an uncertain capture, a partial capture or a canceled PaymentIntent', async () => {
  for (const answers of [
    ...uncertain.map(answer => [answer, response(intent)]),
    [response({ ...captured, amount_received: 740 })],
    [refusal(400), response({ ...intent, status: 'canceled' })],
  ]) {
    const run = fixture(...answers);
    const result = await run.settle();
    expect(result.metadata ?? {}).not.toHaveProperty('stripeHold');
    expect(run.fetch.mock.calls.some(([url, init]) => init.method === 'POST' && url.endsWith('/cancel'))).toBe(false);
  }
});

it('settlePayment stays authorized when the read after a refusal fails', async () => {
  const run = fixture(refusal(400), new Error('offline'));
  expect(await run.settle()).toEqual({ success: false, state: 'Authorized', errorMessage: 'capture_uncertain: refused 400',
    metadata: { stripeCapture: 'uncertain' } });
  expect(run.fetch).toHaveBeenCalledTimes(2);
});

it('settlePayment resolves an uncertain capture by reading the PaymentIntent', async () => {
  const unresolved = { success: false, state: 'Authorized', metadata: { stripeCapture: 'uncertain' }, errorMessage: expect.stringMatching(/^capture_uncertain: /) };
  for (const answer of uncertain) {
    for (const [read, expected] of [
      [response(captured), { success: true }], [response(intent), unresolved], [new Error('offline'), unresolved],
      [response({ ...intent, status: 'canceled' }), { success: false, state: 'Error', metadata: { stripeCapture: 'failed' }, errorMessage: expect.stringMatching(/^capture_failed: /) }],
    ] as const) {
      const run = fixture(answer, read);
      expect(await run.settle()).toEqual(expected);
      expect(run.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url)])).toEqual([
        ['POST', `${piPath}/capture?expand[]=latest_charge`], ['GET', `${piPath}?expand[]=latest_charge`],
      ]);
    }
  }
});

const uncertainPayment = new Payment({ ...payment });
uncertainPayment.metadata = { stripeCapture: 'uncertain' };
const freshCaptureKey = /^tally-capture-pi_A123-[0-9a-f-]{36}$/;

it('(U1) settlePayment reads an uncertain payment and skips capture when already settled', async () => {
  const run = fixture(response(captured));
  expect(await run.settle(uncertainPayment)).toEqual({ success: true });
  expect(run.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url)])).toEqual([
    ['GET', `${piPath}?expand[]=latest_charge`],
  ]);
});

it('(U2) settlePayment uses a fresh key each time an uncertain payment still requires capture', async () => {
  const keys: string[] = [];
  for (const run of [fixture(response(intent), response(captured)), fixture(response(intent), response(captured))]) {
    expect(await run.settle(uncertainPayment)).toEqual({ success: true });
    expect(run.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url)])).toEqual([
      ['GET', `${piPath}?expand[]=latest_charge`], ['POST', `${piPath}/capture?expand[]=latest_charge`],
    ]);
    const key = run.fetch.mock.calls[1][1].headers['Idempotency-Key'];
    expect(key).toMatch(freshCaptureKey);
    keys.push(key);
  }
  expect(keys[0]).not.toBe(keys[1]);
});

it('(U3) settlePayment reads again after a fresh-key capture returns 500', async () => {
  const run = fixture(response(intent), refusal(500), response(intent));
  expect(await run.settle(uncertainPayment)).toEqual({ success: false, state: 'Authorized',
    errorMessage: 'capture_uncertain: refused 500', metadata: { stripeCapture: 'uncertain' } });
  expect(run.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url)])).toEqual([
    ['GET', `${piPath}?expand[]=latest_charge`], ['POST', `${piPath}/capture?expand[]=latest_charge`], ['GET', `${piPath}?expand[]=latest_charge`],
  ]);
  expect(run.fetch.mock.calls[1][1].headers['Idempotency-Key']).toMatch(freshCaptureKey);
});

it('(U4) settlePayment keeps the fixed key when the first read fails or shows a canceled intent', async () => {
  const canceled = { ...intent, status: 'canceled' };
  for (const read of [new Error('offline'), refusal(500), response(canceled)]) {
    const run = fixture(read, refusal(400), response(canceled));
    expect(await run.settle(uncertainPayment)).toEqual({ success: false, state: 'Error',
      errorMessage: 'capture_failed: refused 400', metadata: { stripeCapture: 'failed' } });
    expect(run.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url)])).toEqual([
      ['GET', `${piPath}?expand[]=latest_charge`], ['POST', `${piPath}/capture?expand[]=latest_charge`], ['GET', `${piPath}?expand[]=latest_charge`],
    ]);
    expect(run.fetch.mock.calls[1][1].headers['Idempotency-Key']).toBe('tally-capture-pi_A123');
  }
});

it('(U6) settlePayment fails a marked payment Stripe captured for another amount without capturing again', async () => {
  for (const amount_received of [payment.amount - 250, payment.amount + 250]) {
    const run = fixture(response({ ...captured, amount_received }));
    expect(await run.settle(uncertainPayment)).toEqual({ success: false, state: 'Error',
      errorMessage: `capture_failed: PaymentIntent ${intent.id} is succeeded, received ${amount_received} of ${payment.amount}`,
      metadata: { stripeCapture: 'failed' } });
    expect(run.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url)])).toEqual([
      ['GET', `${piPath}?expand[]=latest_charge`],
    ]);
  }
});

it('(U5) settlePayment reads first only for an uncertain mark and money precision 2', async () => {
  const failed = fixture(response(captured));
  const failedPayment = new Payment({ ...payment });
  failedPayment.metadata = { stripeCapture: 'failed' };
  expect(await failed.settle(failedPayment)).toEqual({ success: true });
  expect(failed.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url), init.headers['Idempotency-Key']])).toEqual([
    ['POST', `${piPath}/capture?expand[]=latest_charge`, 'tally-capture-pi_A123'],
  ]);
  for (const precision of [0, 1, 3]) {
    const run = fixture();
    run.moneyPrecision.mockReturnValue(precision);
    expect(await run.settle(uncertainPayment)).toEqual({ success: false, state: 'Authorized', metadata: { stripeCapture: 'refused' },
      errorMessage: `capture_refused: Stripe Terminal needs Vendure's money precision of 2; this server uses ${precision}; capture in Stripe` });
    expect(run.fetch).not.toHaveBeenCalled();
  }
});

it('settlePayment treats an unreadable capture answer as uncertain', async () => {
  const unreadable = { status: 200, json: async () => { throw new TypeError('terminated ' + secret); } };
  const capture = fixture(unreadable, new Error('offline'));
  expect(await capture.settle()).toEqual({ success: false, state: 'Authorized', metadata: { stripeCapture: 'uncertain' },
    errorMessage: expect.stringMatching(/^capture_uncertain: /) });
  expect(capture.fetch).toHaveBeenCalledTimes(2);

  const cancel = fixture(unreadable, new Error('offline'));
  expect(await cancel.cancel()).toEqual({ success: false, state: 'Authorized', errorMessage: expect.stringMatching(/^cancel_uncertain: /) });
  expect(cancel.fetch).toHaveBeenCalledTimes(2);

  const client = new StripeTerminalClient(secret, async () => unreadable);
  const answer = client.capturePaymentIntent(intent.id, 1250, 'key');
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
    headers: { ...postHeaders, 'Idempotency-Key': expect.stringMatching(/^tally-cancel-pi_A123-37-[0-9a-f-]{36}$/) } }]]);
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

it('cancelPayment resolves an uncertain cancel by reading the PaymentIntent', async () => {
  const unresolved = { success: false, state: 'Authorized', errorMessage: expect.stringMatching(/^cancel_uncertain: /) };
  for (const answer of uncertain) {
    for (const [read, expected] of [
      [response({ ...intent, status: 'canceled' }), { success: true }], [response(captured), alreadyCaptured],
      [response(intent), unresolved], [new Error('offline'), unresolved],
    ] as const) {
      const run = fixture(answer, read);
      expect(await run.cancel()).toEqual(expected);
      expect(run.fetch.mock.calls.map(([url, init]) => [init.method, decodeURIComponent(url)])).toEqual([
        ['POST', `${piPath}/cancel`], ['GET', `${piPath}?expand[]=latest_charge`],
      ]);
    }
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

const refundDeadlineError = /^refund_uncertain: Stripe did not answer within 20 ms; the outcome at Stripe is unknown, so retry the same amount to resolve$/;

it('createRefund answers refund_uncertain when the refund list read hangs', { timeout: 2_000 }, async () => {
  const run = deadlineFixture(20);
  run.fetch.mockImplementationOnce(() => new Promise(() => {}));
  const refund = run.refund(context('admin'));
  await expect(refund).rejects.toThrow(refundDeadlineError);
  await expect(refund).rejects.not.toThrow(/failed/i);
  expect(run.fetch).toHaveBeenCalledTimes(1);
  expect(run.fetch.mock.calls[0][1].method).toBe('GET');
  expect(run.fetch.mock.calls[0][1].signal?.aborted).toBe(true);
});

async function hungRefundPost(route: RequestContext) {
  const first = deadlineFixture(20, refundList());
  first.fetch.mockImplementationOnce(() => new Promise(() => {}));
  await expect(first.refund(route)).rejects.toThrow(refundDeadlineError);
  const post = first.fetch.mock.calls[1][1];
  expect(post.method).toBe('POST');
  const key = post.headers['Idempotency-Key'];
  expect(new URLSearchParams(post.body).get('metadata[tally_refund_key]')).toBe(key);
  return key;
}

it('a hung admin refund POST is recorded Pending with its key', { timeout: 2_000 }, async () => {
  const run = deadlineFixture(20, refundList());
  run.fetch.mockImplementationOnce(() => new Promise(() => {}));
  const before = Date.now();
  const result = await run.refund(context('admin'));
  const after = Date.now();
  const post = run.fetch.mock.calls[1][1];
  const key = post.headers['Idempotency-Key'];
  expect(new URLSearchParams(post.body).get('metadata[tally_refund_key]')).toBe(key);
  expect(result).toEqual({ state: 'Pending', metadata: { tallyRefundKey: key, stripeRefundStatus: 'uncertain',
    tallyUncertainAt: expect.any(String),
    stripeRefundError: "refund_uncertain: Stripe did not answer within 20 ms; the outcome at Stripe is unknown. The POS records it from Stripe's refund list, or marks it as not reached if Stripe shows no refund with its key an hour after the request. Do not refund it again while it is pending." } });
  const stamped = result && Date.parse(result.metadata?.tallyUncertainAt);
  expect(stamped).toBeGreaterThanOrEqual(before);
  expect(stamped).toBeLessThanOrEqual(after);
});

it.each(['till'])('a hung refund POST that landed is adopted on retry, exactly once (%s)', { timeout: 2_000 }, async name => {
  const route = name === 'admin' ? context('admin') : withTallyRefund(markTallyRoute(context()), till);
  const key = await hungRefundPost(route);
  const retry = deadlineFixture(20, refundList({ ...refundBody('re_landed', 'succeeded'), metadata: { tally_refund_key: key } }));
  await expect(retry.refund(route)).resolves.toMatchObject({ state: 'Settled', transactionId: 're_landed' });
  expect(retry.fetch).toHaveBeenCalledTimes(1);
  expect(retry.fetch.mock.calls[0][1].method).toBe('GET');
});

it.each(['till'])('a hung refund POST that did not land is sent again with the same key (%s)', { timeout: 2_000 }, async name => {
  const route = name === 'admin' ? context('admin') : withTallyRefund(markTallyRoute(context()), till);
  const key = await hungRefundPost(route);
  const retry = deadlineFixture(20, refundList(), response(refundBody('re_new', 'succeeded')));
  await expect(retry.refund(route)).resolves.toMatchObject({ state: 'Settled', transactionId: 're_new' });
  expect(retry.fetch).toHaveBeenCalledTimes(2);
  expect(retry.fetch.mock.calls[1][1]).toMatchObject({ method: 'POST', headers: { 'Idempotency-Key': key } });
});

it('createRefund refunds the PaymentIntent for the amount', async () => {
  for (const status of ['succeeded', 'pending']) {
    const run = fixture(refundList(), response(refundBody('re_123', status)));
    withTallyRefund(run.ctx, till);
    expect(await run.refund()).toMatchObject({ state: status === 'pending' ? 'Pending' : 'Settled', transactionId: 're_123', metadata: { stripeRefundStatus: status } });
    expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }],
      [`${base}/refunds`, { method: 'POST', signal: expect.any(AbortSignal), body: 'payment_intent=pi_A123&amount=450&metadata%5Btally_refund_key%5D=tally-refund-refund-abc-pi_A123-37',
      headers: { ...postHeaders, 'Idempotency-Key': 'tally-refund-refund-abc-pi_A123-37' } }]]);
  }
  const run = fixture(refundList(), response(refundBody('re_124', 'pending')));
  expect(await run.refund()).toEqual({ state: 'Pending', transactionId: 're_124', metadata: { stripeRefundStatus: 'pending', stripeRefundId: 're_124' } });
  expect(run.fetch.mock.calls[1][1].headers['Idempotency-Key']).toBe('tally-refund-pi_A123-37-0-450');
});

it('createRefund keys an admin refund by the amount already refunded', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [{ total: 100, state: 'Settled' }, { total: 200, state: 'Pending' }, { total: 200, state: 'Failed' }] });
  for (const route of [context('admin'), withTallyRefund(context('admin'), till)]) {
    const run = fixture(refundList(), response(refundBody('re_123', 'succeeded')));
    expect(await run.refund(route, paymentFor)).toEqual({ state: 'Settled', transactionId: 're_123', metadata: { stripeRefundStatus: 'succeeded', stripeRefundId: 're_123' } });
    expect(run.fetch.mock.calls[1][1].headers['Idempotency-Key']).toBe('tally-refund-pi_A123-37-300-450');
  }
});

it('createRefund fails on a definite Stripe refusal', async () => {
  expect(await fixture(refundList(), refusal(400)).refund()).toEqual({ state: 'Failed', metadata: { stripeRefundError: 'refused 400' } });
  for (const status of ['failed', 'canceled']) {
    expect(await fixture(refundList(), response(refundBody('re_123', status))).refund()).toEqual({ state: 'Failed', metadata: {
      stripeRefundError: status, tallyRefundKey: 'tally-refund-pi_A123-37-0-450', stripeRefundId: 're_123' } });
  }
});

it('createRefund records an uncertain admin refund POST as Pending', async () => {
  for (const answer of [...uncertain, new Error(`connection lost: ${secret}`)]) {
    const result = await fixture(refundList(), answer).refund();
    expect(result).not.toHaveProperty('transactionId');
    expect(result).toMatchObject({ state: 'Pending', metadata: { tallyRefundKey: 'tally-refund-pi_A123-37-0-450',
      tallyUncertainAt: expect.any(String),
      stripeRefundStatus: 'uncertain', stripeRefundError: expect.stringMatching(/^refund_uncertain: .*the outcome at Stripe is unknown\. The POS records it/) } });
    expect(result).toMatchObject({ metadata: { stripeRefundError: expect.not.stringContaining(secret) } });
  }
  await expect(fixture(refundList(), response(refundBody('re_123', 'requires_action'))).refund()).rejects.toThrow(/^refund_uncertain: Stripe refund re_123 is requires_action$/);
});

it('createRefund still throws for a till refund Stripe may have made', async () => {
  for (const answer of [...uncertain, new Error(`connection lost: ${secret}`), response(refundBody('re_123', 'requires_action'))]) {
    const refund = fixture(refundList(), answer).refund(withTallyRefund(markTallyRoute(context()), till));
    await expect(refund).rejects.toThrow(/^refund_uncertain: /);
    await expect(refund).rejects.toMatchObject({ message: expect.not.stringContaining(secret) });
  }
});

it('createRefund carries the till refund metadata', async () => {
  const run = fixture(refundList(), response(refundBody('re_123', 'succeeded')), refundList(), refusal(400));
  withTallyRefund(run.ctx, till);
  const metadata = { tallyClientRefundId: 'refund-abc', tallyRegisterId: 'reg', tallySessionId: 'session',
    tallyCashierRef: 'cashier', tallyDestination: 'original_method', tallyMethod: 'external',
    tallyLines: [{ orderLineId: '14', quantity: 1 }], tallyCashRoundingMinor: -1 };
  expect(await run.refund()).toEqual({ state: 'Settled', transactionId: 're_123', metadata: { ...metadata, stripeRefundStatus: 'succeeded', stripeRefundId: 're_123' } });
  expect(await run.refund()).toEqual({ state: 'Failed', metadata: { ...metadata, stripeRefundError: 'refused 400' } });
});

it("createRefund lists Stripe's refunds, then posts with the key in metadata", async () => {
  const key = 'tally-refund-pi_A123-37-0-450';
  const run = fixture(refundList(), response(refundBody('re_new', 'succeeded')));
  expect(await run.refund(context('admin'))).toEqual({ state: 'Settled', transactionId: 're_new', metadata: { stripeRefundStatus: 'succeeded', stripeRefundId: 're_new' } });
  expect(run.fetch.mock.calls).toEqual([
    [`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }],
    [`${base}/refunds`, { method: 'POST', signal: expect.any(AbortSignal), headers: { ...postHeaders, 'Idempotency-Key': key },
      body: `payment_intent=pi_A123&amount=450&metadata%5Btally_refund_key%5D=${key}` }],
  ]);
});

it("(h3) createRefund takes the PaymentIntent lock before it lists Stripe's refunds", async () => {
  const sibling = refundBody('re_failed', 'failed');
  const run = fixture(refundList(sibling), response(refundBody('re_new', 'succeeded')));
  await run.refund();
  expect(run.lockPaymentIntent.mock.calls).toEqual([[run.ctx, 'pi_A123']]);
  expect(run.lockPaymentIntent.mock.invocationCallOrder[0]).toBeLessThan(run.fetch.mock.invocationCallOrder[0]);
  expect(run.recordedRefunds.mock.calls).toEqual([[run.ctx, payment]]);
  expect(run.recordedRefunds.mock.invocationCallOrder[0]).toBeGreaterThan(run.lockPaymentIntent.mock.invocationCallOrder[0]);
  expect(run.convergePendingRefunds.mock.calls).toEqual([[run.ctx, order, payment, { object: 'list', data: [sibling], has_more: false }, secret]]);
  expect(run.fetch.mock.invocationCallOrder[0]).toBeLessThan(run.convergePendingRefunds.mock.invocationCallOrder[0]);
  expect(run.convergePendingRefunds.mock.invocationCallOrder[0]).toBeLessThan(run.recordedRefunds.mock.invocationCallOrder[0]);
});

it.each(['succeeded', 'pending'])('(h1) records the Stripe id for a new %s refund', async status => {
  const id = `re_${status}`;
  const run = fixture(refundList(), response(refundBody(id, status)));
  expect(await run.refund()).toMatchObject({ metadata: { stripeRefundId: id } });
});

it('(h2) recognizes a hand-settled refund by its Stripe id', async () => {
  const old = { ...refundBody('re_old', 'succeeded'), metadata: { tally_refund_key: 'another-key' } };
  const run = fixture(refundList(old), response(refundBody('re_new', 'succeeded')));
  run.recordedRefunds.mockResolvedValueOnce([{ state: 'Settled', transactionId: 'typed-by-admin', metadata: { stripeRefundId: 're_old' } }]);
  expect(await run.refund(context('admin'))).toMatchObject({ state: 'Settled', transactionId: 're_new' });
});

it('(h2b) refuses a hand-settled legacy refund with no Stripe id', async () => {
  const old = { ...refundBody('re_old', 'succeeded'), metadata: { tally_refund_key: 'another-key' } };
  const run = fixture(refundList(old), response(refundBody('re_new', 'succeeded')));
  run.recordedRefunds.mockResolvedValueOnce([{ state: 'Settled', transactionId: 'typed-by-admin', metadata: {} }]);
  expect(await run.refund(context('admin'))).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: expect.stringMatching(/^refund_mismatch: Stripe refund re_old/) } });
  expect(run.fetch).toHaveBeenCalledTimes(1);
});

it('(h4) redacts a convergence error and continues the refund', async () => {
  const run = fixture(refundList(), response(refundBody('re_new', 'succeeded')));
  run.convergePendingRefunds.mockRejectedValueOnce(new Error('boom ' + secret));
  const warn = vi.spyOn(Logger, 'warn');
  try {
    expect(await run.refund()).toMatchObject({ state: 'Settled', transactionId: 're_new' });
    expect(warn).toHaveBeenCalledWith('Could not converge Pending refunds on pi_A123: boom [redacted]', expect.any(String));
    expect(warn.mock.calls.flat().join(' ')).not.toContain(secret);
  } finally { warn.mockRestore(); }
});

it('(h4b) redacts a convergence abort and refuses the refund before any POST', async () => {
  const run = fixture(refundList());
  run.convergePendingRefunds.mockRejectedValueOnce(new ConvergenceAbortError('convergence_incomplete: boom ' + secret));
  const refund = run.refund();
  const reference = tender.reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await expect(refund).rejects.toThrow(new RegExp(`^convergence_incomplete: boom \\[redacted\\]; payment ${reference} was not refunded, retry the refund$`));
  await expect(refund).rejects.not.toThrow(secret);
  expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it('createRefund refuses a key match that Vendure already records', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [] });
  const run = fixture(refundList({ ...refundBody('re_1', 'succeeded'), metadata: { tally_refund_key: 'tally-refund-pi_A123-37-0-450' } }));
  run.recordedRefunds.mockResolvedValueOnce([{ transactionId: 're_1', state: 'Settled', metadata: {} }]);
  expect(await run.refund(context('admin'), paymentFor)).toEqual({ state: 'Failed', metadata: {
    stripeRefundError: 'refund_already_recorded: Stripe refund re_1 for 450 is already recorded in Vendure; reload the order before refunding again' } });
  expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it('createRefund refuses a key match that Vendure records as Pending', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [] });
  const run = fixture(refundList({ ...refundBody('re_1', 'pending'), metadata: { tally_refund_key: 'tally-refund-pi_A123-37-0-450' } }));
  run.recordedRefunds.mockResolvedValueOnce([{ transactionId: 're_1', state: 'Pending', metadata: {} }]);
  expect(await run.refund(context('admin'), paymentFor)).toEqual({ state: 'Failed', metadata: {
    stripeRefundError: 'refund_already_recorded: Stripe refund re_1 for 450 is already recorded in Vendure; reload the order before refunding again' } });
  expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it('createRefund adopts a key match that only a Failed Vendure refund names', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [] });
  const run = fixture(refundList({ ...refundBody('re_1', 'succeeded'), metadata: { tally_refund_key: 'tally-refund-pi_A123-37-0-450' } }));
  run.recordedRefunds.mockResolvedValueOnce([{ transactionId: 're_1', state: 'Failed', metadata: {} }]);
  expect(await run.refund(context('admin'), paymentFor)).toMatchObject({ state: 'Settled', transactionId: 're_1' });
  expect(run.fetch).toHaveBeenCalledTimes(1);
});

it('createRefund builds the recorded set from the refunds read under the lock', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [] });
  const run = fixture(refundList({ ...refundBody('re_old', 'succeeded'), amount: 300 }), response(refundBody('re_new', 'succeeded')));
  run.recordedRefunds.mockResolvedValueOnce([{ transactionId: 're_old', state: 'Settled', metadata: {} }]);
  expect(await run.refund(context('admin'), paymentFor)).toMatchObject({ state: 'Settled', transactionId: 're_new' });
  expect(run.fetch).toHaveBeenCalledTimes(2);
  expect(run.fetch.mock.calls[1][1].method).toBe('POST');
});

it('createRefund refuses a refund the fresh read does not record, even if the loaded payment does', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [{ total: 300, state: 'Settled', transactionId: 're_old' }] });
  const run = fixture(refundList({ ...refundBody('re_old', 'succeeded'), amount: 300 }));
  run.recordedRefunds.mockResolvedValueOnce([]);
  expect(await run.refund(context('admin'), paymentFor)).toEqual({ state: 'Failed', metadata: {
    stripeRefundError: 'refund_mismatch: Stripe refund re_old for 300 is not recorded in Vendure; reconcile in Stripe before refunding' } });
  expect(run.fetch).toHaveBeenCalledTimes(1);
});

it('createRefund records a refund Stripe already made for this key', async () => {
  for (const status of ['succeeded', 'pending', 'requires_action']) {
    const run = fixture(refundList({ ...refundBody('re_existing', status), metadata: { tally_refund_key: 'tally-refund-pi_A123-37-0-450' } }));
    const refund = run.refund(context('admin'));
    if (status === 'requires_action') await expect(refund).rejects.toThrow(/^refund_uncertain: Stripe refund re_existing is requires_action$/);
    else expect(await refund).toEqual({ state: status === 'pending' ? 'Pending' : 'Settled', transactionId: 're_existing', metadata: { stripeRefundStatus: status, stripeRefundId: 're_existing' } });
    expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
  }
});

it('createRefund refuses when Stripe holds a refund Vendure has not recorded', async () => {
  for (const [key, amount] of [['tally-refund-pi_A123-37-0-450', 300], ['another-key', 300], ['another-key', 450]] as const) {
    const run = fixture(refundList({ ...refundBody('re_existing', 'succeeded'), amount, metadata: { tally_refund_key: key } }));
    expect(await run.refund(context('admin'))).toEqual({ state: 'Failed', metadata: {
      stripeRefundError: `refund_mismatch: Stripe refund re_existing for ${amount} is not recorded in Vendure; reconcile in Stripe before refunding` } });
    expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
  }
});

it("createRefund posts when Stripe's refunds match Vendure's", async () => {
  const key = 'tally-refund-pi_A123-37-300-450';
  const paymentFor = new Payment({ ...payment, refunds: [{ total: 300, state: 'Settled', transactionId: 're_old' }] });
  const run = fixture(refundList({ ...refundBody('re_old', 'succeeded'), amount: 300 }), response(refundBody('re_new', 'succeeded')));
  expect(await run.refund(context('admin'), paymentFor)).toEqual({ state: 'Settled', transactionId: 're_new', metadata: { stripeRefundStatus: 'succeeded', stripeRefundId: 're_new' } });
  expect(run.fetch.mock.calls).toEqual([
    [`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }],
    [`${base}/refunds`, { method: 'POST', signal: expect.any(AbortSignal), headers: { ...postHeaders, 'Idempotency-Key': key },
      body: `payment_intent=pi_A123&amount=450&metadata%5Btally_refund_key%5D=${key}` }],
  ]);
});

it('createRefund does not count failed or canceled Stripe refunds', async () => {
  const run = fixture(refundList({ ...refundBody('re_failed', 'failed'), amount: 300 }, { ...refundBody('re_canceled', 'canceled'), amount: 300 },
    { ...refundBody('re_failed_key', 'failed'), metadata: { tally_refund_key: 'tally-refund-pi_A123-37-0-450' } }),
    response(refundBody('re_new', 'succeeded')));
  expect(await run.refund(context('admin'))).toMatchObject({ state: 'Settled', transactionId: 're_new' });
  expect(run.fetch.mock.calls[1]).toMatchObject([`${base}/refunds`, { method: 'POST' }]);
});

it('createRefund posts when Stripe has refunded less than Vendure records', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [{ total: 300, state: 'Settled', transactionId: 're_old' }] });
  const run = fixture(refundList({ ...refundBody('re_old', 'succeeded'), amount: 100 }), response(refundBody('re_new', 'succeeded')));
  expect(await run.refund(context('admin'), paymentFor)).toMatchObject({ state: 'Settled', transactionId: 're_new' });
  expect(run.fetch.mock.calls[1]).toMatchObject([`${base}/refunds`, { method: 'POST' }]);
});

it('createRefund refuses a lost refund that a failed pending refund hides', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [{ total: 400, state: 'Settled', transactionId: 're_pending' }] });
  const run = fixture(refundList({ ...refundBody('re_pending', 'failed'), amount: 400 },
    { ...refundBody('re_lost', 'succeeded'), amount: 300, metadata: { tally_refund_key: 'tally-refund-pi_A123-37-400-300' } }));
  expect(await run.refund(context('admin'), paymentFor, 250)).toEqual({ state: 'Failed', metadata: {
    stripeRefundError: 'refund_mismatch: Stripe refund re_lost for 300 is not recorded in Vendure; reconcile in Stripe before refunding' } });
  expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it('createRefund refuses when two live Stripe refunds are not both recorded', async () => {
  const paymentFor = new Payment({ ...payment, refunds: [{ total: 300, state: 'Settled', transactionId: 're_a' }] });
  const run = fixture(refundList({ ...refundBody('re_a', 'succeeded'), amount: 200 }, { ...refundBody('re_b', 'succeeded'), amount: 200 }));
  expect(await run.refund(context('admin'), paymentFor)).toEqual({ state: 'Failed', metadata: {
    stripeRefundError: 'refund_mismatch: Stripe refund re_b for 200 is not recorded in Vendure; reconcile in Stripe before refunding' } });
  expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it("createRefund does not treat a Failed Vendure refund as recording Stripe's", async () => {
  const paymentFor = new Payment({ ...payment, refunds: [{ total: 300, state: 'Failed', transactionId: 're_x' }] });
  const run = fixture(refundList({ ...refundBody('re_x', 'succeeded'), amount: 300 }));
  expect(await run.refund(context('admin'), paymentFor)).toEqual({ state: 'Failed', metadata: {
    stripeRefundError: 'refund_mismatch: Stripe refund re_x for 300 is not recorded in Vendure; reconcile in Stripe before refunding' } });
  expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it("createRefund throws without posting when Stripe's list is uncertain", async () => {
  const incomplete = response({ object: 'list', data: [], has_more: true });
  const wrongIntent = refundList({ ...refundBody('re_other', 'succeeded'), payment_intent: 'pi_Other' });
  for (const answer of [...uncertain, wrongIntent, incomplete]) {
    const run = fixture(answer);
    await expect(run.refund(context('admin'))).rejects.toThrow(answer === incomplete
      ? /^refund_uncertain: Stripe lists more than 100 refunds for pi_A123$/ : /^refund_uncertain: .*retry the same amount to resolve$/);
    expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
  }
});

it('createRefund fails without posting when Stripe refuses the list', async () => {
  const run = fixture(refusal(400));
  expect(await run.refund(context('admin'))).toEqual({ state: 'Failed', metadata: { stripeRefundError: 'refused 400' } });
  expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it('createRefund asks the till to wait when Stripe refuses the list, and still fails for the dashboard (#1321)', async () => {
  const revoked = response({ error: { message: `Expired API Key provided: ${secret}` } }, 401);
  const gone = response({ error: { message: "No such payment_intent: 'pi_A123'", code: 'resource_missing' } }, 404);
  for (const [answer, message] of [[revoked, 'Expired API Key provided: [redacted]'], [gone, "No such payment_intent: 'pi_A123'"]] as const) {
    const run = fixture(answer);
    await expect(run.refund(withTallyRefund(run.ctx, till))).rejects.toThrow(new Error(`refund_uncertain: could not read the refunds of pi_A123: ${message}`));
    expect(run.fetch).toHaveBeenCalledTimes(1);
    expect(await fixture(answer).refund(context('admin'))).toEqual({ state: 'Failed', metadata: { stripeRefundError: message } });
  }
});

it("createRefund asks the till to wait when its key already reached Stripe, and still fails on any other 400 (#1321)", async () => {
  const send = (type: string) => {
    const run = fixture(refundList(), response({ error: { message: `Keys for idempotent requests ${secret}`, type } }, 400));
    return run.refund(withTallyRefund(run.ctx, till));
  };
  await expect(send('idempotency_error')).rejects.toThrow(
    new Error('refund_uncertain: Keys for idempotent requests [redacted]; the outcome at Stripe is unknown, so retry the same amount to resolve'));
  expect(await send('invalid_request_error')).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: 'Keys for idempotent requests [redacted]' } });
});

it('createRefund records a till refund Stripe already made for its key', async () => {
  const run = fixture(refundList({ ...refundBody('re_existing', 'succeeded'), metadata: { tally_refund_key: 'tally-refund-refund-abc-pi_A123-37' } }));
  expect(await run.refund(withTallyRefund(run.ctx, till))).toEqual({ state: 'Settled', transactionId: 're_existing', metadata: {
    stripeRefundStatus: 'succeeded', stripeRefundId: 're_existing', tallyClientRefundId: 'refund-abc', tallyRegisterId: 'reg', tallySessionId: 'session',
    tallyCashierRef: 'cashier', tallyDestination: 'original_method', tallyMethod: 'external',
    tallyLines: [{ orderLineId: '14', quantity: 1 }], tallyCashRoundingMinor: -1 } });
  expect(run.fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A123&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it('the client lists refunds for a PaymentIntent', async () => {
  const body = { object: 'list', data: [{ ...refundBody('re_1', 'pending'), payment_intent: 'pi_A/?' }], has_more: false };
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response(body));
  expect(await new StripeTerminalClient(secret, fetch).listRefunds('pi_A/?')).toEqual(body);
  expect(fetch.mock.calls).toEqual([[`${base}/refunds?payment_intent=pi_A%2F%3F&limit=100`, { method: 'GET', headers, signal: expect.any(AbortSignal) }]]);
});

it('the client treats an unexpected refund list as uncertain', async () => {
  const body = { ...refundBody('re_1', 'succeeded') };
  const { amount, ...noAmount } = body;
  const { id, ...noId } = body;
  const { status, ...noStatus } = body;
  for (const answer of [response({}), response({ object: 'list', data: {}, has_more: false }), response({ object: 'list', data: [], has_more: 'no' }),
    refundList({ ...refundBody('re_other', 'succeeded'), payment_intent: 'pi_Other' }), refundList({ ...body, object: 'charge' }),
    refundList(noAmount), refundList({ ...body, amount: '450' }), refundList(noId), refundList(noStatus)]) {
    const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(answer);
    await expect(new StripeTerminalClient(secret, fetch).listRefunds('pi_A123')).rejects.toMatchObject({
      message: 'Stripe answered 200 with an unexpected body', uncertain: true });
  }
});

it('encodes path ids and does not expose a secret in Stripe errors', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response({ error: { message: `Invalid key ${secret}`, code: 'invalid_key' } }, 401))
    .mockRejectedValueOnce(new Error(`could not send ${secret}`))
    .mockResolvedValueOnce({ status: 503, json: async () => { throw new SyntaxError('not JSON'); } });
  const client = new StripeTerminalClient(secret, fetch);
  await expect(client.retrievePaymentIntent('pi_A/?')).rejects.toMatchObject({ status: 401, code: 'invalid_key', uncertain: false,
    message: expect.not.stringContaining(secret) });
  await expect(client.capturePaymentIntent('pi_A/?', 1250, 'key')).rejects.toMatchObject({ status: undefined, code: undefined,
    uncertain: true, message: expect.not.stringContaining(secret) });
  await expect(client.cancelPaymentIntent('pi_A/?', 'key')).rejects.toMatchObject({ status: 503, code: undefined,
    uncertain: true, message: 'Stripe answered 503' });
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/v1/payment_intents/pi_A%2F%3F', '/v1/payment_intents/pi_A%2F%3F/capture', '/v1/payment_intents/pi_A%2F%3F/cancel',
  ]);
});

it('the client treats a 2xx body for another object as uncertain', async () => {
  const fetch = vi.fn<FetchLike>();
  const client = new StripeTerminalClient(secret, fetch);
  const retrieve = () => client.retrievePaymentIntent('pi_A123');
  const capture = () => client.capturePaymentIntent('pi_A123', 1250, 'k');
  const cancel = () => client.cancelPaymentIntent('pi_A123', 'k');
  const refund = () => client.createRefund('pi_A123', 450, 'k');
  for (const [call, body] of [
    [retrieve, { ...intent, id: 'pi_Other' }],
    [retrieve, { ...intent, object: 'charge' }],
    [capture, { ...captured, id: 'pi_Other' }],
    [capture, { ...captured, object: 'charge' }],
    [cancel, { ...intent, status: 'canceled', id: 'pi_Other' }],
    [cancel, { ...intent, status: 'canceled', object: 'charge' }],
    [refund, { ...refundBody('re_1', 'succeeded'), payment_intent: 'pi_Other' }],
    [refund, { ...refundBody('re_1', 'succeeded'), object: 'charge' }],
  ] as const) {
    fetch.mockResolvedValueOnce(response(body));
    const result = call();
    await expect(result).rejects.toBeInstanceOf(StripeRequestError);
    await expect(result).rejects.toMatchObject({ message: 'Stripe answered 200 with an unexpected body', uncertain: true });
  }
});

it('the client refuses a secret key with nothing or whitespace after the prefix', () => {
  const fetch = vi.fn<FetchLike>();
  for (const key of ['sk_', 'sk_test_1\n', 'rk_test 1', ' sk_test_1']) {
    expect(() => new StripeTerminalClient(key, fetch)).toThrow(new StripeConfigurationError('Stripe secret key must start with sk_ or rk_'));
  }
  for (const key of ['sk_test_1', 'rk_test_1']) {
    expect(() => new StripeTerminalClient(key, fetch)).not.toThrow();
  }
});

it("the plugin registers the Stripe Terminal handler once, keeping a store's own", () => {
  const configure = Reflect.getMetadata('configuration', TallyPosPlugin);
  for (const own of [undefined, createStripeTerminalHandler()]) {
    const config = pluginTestConfig({ paymentOptions: { paymentMethodHandlers: own ? [own] : [] } });
    configure(config);
    const handlers = config.paymentOptions.paymentMethodHandlers.filter(handler => handler.code === 'tally-stripe-terminal');
    expect(handlers).toHaveLength(1);
    expect(handlers[0]).toBe(own ?? tallyStripeTerminalHandler);
  }
});

it('createPayment declines when neither side carries a client payment id', async () => {
  const run = fixture(response({ ...intent, metadata: {} }));
  const { clientPaymentId, ...withoutId } = tender;
  expect(await run.create({ tender: withoutId })).toMatchObject(declined);
  expect(run.transactionIdInUse).not.toHaveBeenCalled();
});

it('createPayment rethrows an error that is not a Stripe answer', async () => {
  const boom = new TypeError('boom');
  const handler = createStripeTerminalHandler({ moneyPrecision: () => 2, clientFor: () => ({
    retrievePaymentIntent: async () => { throw boom; },
  }) as unknown as StripeTerminalClient });
  const ctx = markTallyRoute(context());
  await expect(handler.createPayment(ctx, order, payment.amount, args, { tender }, method)).rejects.toBe(boom);
});

it('createPayment treats an unreadable or unexpected answer as uncertain', async () => {
  const unreadable = { status: 200, json: async () => { throw new SyntaxError('not JSON'); } };
  for (const answer of [unreadable, response({}), response({ ...intent, id: 'pi_Other' })]) {
    expect(await fixture(answer).create()).toMatchObject({ state: 'Error', errorMessage: expect.stringMatching(/^payment_uncertain: /) });
  }
});

it("the default money precision reads Vendure's money strategy", async () => {
  const count = vi.fn().mockResolvedValue(0);
  const query = vi.fn(async (sql: string) => sql === 'SHOW transaction_isolation' ? [{ transaction_isolation: 'read committed' }] : []);
  const connection = { getRepository: () => ({ count, query, manager: { queryRunner: { isTransactionActive: true } } }) };
  const ctx = markTallyRoute(context());
  for (const moneyStrategy of [{ precision: 3 }, {}]) {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(response(intent));
    const handler = createStripeTerminalHandler({ clientFor: key => new StripeTerminalClient(key, fetch) });
    await handler.init({ get: (token: unknown) => token === ConfigService ? { entityOptions: { moneyStrategy } } : connection } as unknown as Injector);
    const result = await handler.createPayment(ctx, order, payment.amount, args, { tender }, method);
    if (moneyStrategy.precision === 3) {
      expect(result).toMatchObject({ state: 'Declined',
        errorMessage: "store_configuration: Stripe Terminal needs Vendure's money precision of 2; this server uses 3" });
      expect(fetch).not.toHaveBeenCalled();
    } else {
      expect(result.state).toBe('Authorized');
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  }
});

it('the default in-use check counts live Payments with the PaymentIntent id', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValue(response(intent));
  const handler = createStripeTerminalHandler({ clientFor: key => new StripeTerminalClient(key, fetch) });
  const count = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0);
  const query = vi.fn(async (sql: string) => sql === 'SHOW transaction_isolation' ? [{ transaction_isolation: 'read committed' }] : []);
  const connection = { getRepository: () => ({ count, query, manager: { queryRunner: { isTransactionActive: true } } }) };
  await handler.init({ get: (token: unknown) => token === ConfigService ? { entityOptions: { moneyStrategy: { precision: 2 } } } : connection } as unknown as Injector);
  const ctx = markTallyRoute(context());
  const create = () => handler.createPayment(ctx, order, payment.amount, args, { tender }, method);
  expect(await create()).toMatchObject(declined);
  expect(count).toHaveBeenCalledWith({ where: { transactionId: 'pi_A123', state: Not(In(['Declined', 'Cancelled', 'Error'])) } });
  expect(await create()).toMatchObject({ state: 'Authorized' });
  expect(query).toHaveBeenCalledTimes(4);
  for (const index of [0, 1]) {
    expect(query).toHaveBeenNthCalledWith(2 * index + 1, 'SHOW transaction_isolation');
    expect(query).toHaveBeenNthCalledWith(2 * index + 2, 'SELECT pg_advisory_xact_lock($1, hashtext($2))', [0x7a14, 'pi_A123']);
    expect(query.mock.invocationCallOrder[2 * index + 1]).toBeLessThan(count.mock.invocationCallOrder[index]);
  }
  expect(count.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[2]);
});

it('the default lock refuses to run outside a transaction', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValue(response(intent));
  const handler = createStripeTerminalHandler({ clientFor: key => new StripeTerminalClient(key, fetch) });
  const count = vi.fn();
  const query = vi.fn(async (sql: string) => sql === 'SHOW transaction_isolation' ? [{ transaction_isolation: 'read committed' }] : []);
  const connection = { getRepository: () => ({ count, query, manager: {} }) };
  await handler.init({ get: (token: unknown) => token === ConfigService ? { entityOptions: { moneyStrategy: { precision: 2 } } } : connection } as unknown as Injector);
  const ctx = markTallyRoute(context());
  const create = () => handler.createPayment(ctx, order, payment.amount, args, { tender }, method);
  await expect(create()).rejects.toThrow('stripe_lock_outside_transaction: PaymentIntent pi_A123 must be locked inside a transaction');
  expect(query).not.toHaveBeenCalled();
  expect(count).not.toHaveBeenCalled();
});

it('the default lock refuses a transaction that is not READ COMMITTED', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValue(response(intent));
  for (const isolation of ['repeatable read', 'serializable']) {
    const handler = createStripeTerminalHandler({ clientFor: key => new StripeTerminalClient(key, fetch) });
    const count = vi.fn();
    const query = vi.fn(async (sql: string) => sql === 'SHOW transaction_isolation' ? [{ transaction_isolation: isolation }] : []);
    const connection = { getRepository: () => ({ count, query, manager: { queryRunner: { isTransactionActive: true } } }) };
    await handler.init({ get: (token: unknown) => token === ConfigService ? { entityOptions: { moneyStrategy: { precision: 2 } } } : connection } as unknown as Injector);
    const ctx = markTallyRoute(context());
    expect(await handler.createPayment(ctx, order, payment.amount, args, { tender }, method)).toMatchObject({ state: 'Declined',
      errorMessage: `store_configuration: stripe_isolation_unsupported: PaymentIntent pi_A123 needs READ COMMITTED; this transaction is ${isolation}` });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith('SHOW transaction_isolation');
    expect(count).not.toHaveBeenCalled();
  }
});

it('createPayment still throws an error from the lock that is not a configuration error', async () => {
  const run = fixture(response(intent));
  run.lockPaymentIntent.mockRejectedValueOnce(new Error('lock_boom'));
  await expect(run.create()).rejects.toThrow('lock_boom');
  expect(run.transactionIdInUse).not.toHaveBeenCalled();
});

it('settlePayment reads after a capture answer that is not the PaymentIntent', async () => {
  const run = fixture(response({}), response(captured));
  expect(await run.settle()).toEqual({ success: true });
  expect(run.fetch).toHaveBeenCalledTimes(2);
});

it('createRefund throws on an unexpected refund body', async () => {
  const run = fixture(refundList(), response({ id: 're_1', status: 'succeeded' }));
  await expect(run.refund(withTallyRefund(run.ctx, till))).rejects.toThrow(/^refund_uncertain: /);
});

it('createRefund redacts the secret from a refusal it records', async () => {
  const handler = createStripeTerminalHandler({ moneyPrecision: () => 2, lockPaymentIntent: async () => {}, convergePendingRefunds: async () => {}, recordedRefunds: async (_ctx, payment) => payment.refunds ?? [], clientFor: () => ({
    listRefunds: async () => ({ object: 'list', data: [], has_more: false }),
    createRefund: async () => { throw new StripeRequestError('bad ' + secret, 400, undefined, false); },
  }) as unknown as StripeTerminalClient });
  const ctx = withTallyRefund(markTallyRoute(context()), till);
  expect(await handler.createRefund(ctx, { paymentId: payment.id }, 450, order, payment, args, method)).toMatchObject({
    state: 'Failed', metadata: { stripeRefundError: 'bad [redacted]' },
  });
});

it('the client refuses a key that is not a Stripe secret key', async () => {
  const fetch = vi.fn<FetchLike>();
  const expected = new StripeConfigurationError('Stripe secret key must start with sk_ or rk_');
  for (const key of ['', 'pk_test_1', 'test']) expect(() => new StripeTerminalClient(key, fetch)).toThrow(expected);
  expect(() => new StripeTerminalClient('pk_test_1', fetch)).toThrow(StripeConfigurationError);
  const handler = createStripeTerminalHandler({ moneyPrecision: () => 2, clientFor: key => new StripeTerminalClient(key, fetch) });
  const ctx = markTallyRoute(context());
  const emptyKeyArgs = [{ name: 'secretKey', value: '' }, args[1]];
  expect(await handler.createPayment(ctx, order, payment.amount, emptyKeyArgs, { tender }, method)).toMatchObject(
    { state: 'Declined', errorMessage: 'store_configuration: Stripe secret key must start with sk_ or rk_' });
  await expect(handler.settlePayment(ctx, order, payment, emptyKeyArgs, method)).rejects.toThrow(expected);
  expect(fetch).not.toHaveBeenCalled();
});

it('the client redacts and types Stripe error fields', async () => {
  const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(response({ error: { message: 'bad', code: 'c_' + secret } }, 400))
    .mockResolvedValueOnce(response({ error: { message: { nested: true }, code: 7 } }, 400));
  const client = new StripeTerminalClient(secret, fetch);
  await expect(client.retrievePaymentIntent(intent.id)).rejects.toMatchObject({ code: 'c_[redacted]' });
  const malformed = client.retrievePaymentIntent(intent.id);
  await expect(malformed).rejects.toBeInstanceOf(StripeRequestError);
  await expect(malformed).rejects.toMatchObject({ message: 'Stripe answered 400', code: undefined, uncertain: false });
});

it('createRefund adds the marked-failed count to an admin key (ADR 0010 d4)', async () => {
  const settled = { total: 100, state: 'Settled' } as const;
  const metadata: Payment['metadata'] = { tallyFailedObservedAt: '2026-12-01T00:00:00.000Z' };
  const marked = { total: 200, state: 'Failed', metadata } as const;
  for (const [route, failed, key] of [
    [context('admin'), [marked], 'tally-refund-pi_A123-37-100-450-failed1'],
    [withTallyRefund(context('admin'), till), [marked], 'tally-refund-pi_A123-37-100-450-failed1'],
    [withTallyRefund(markTallyRoute(context()), till), [marked], 'tally-refund-refund-abc-pi_A123-37'],
    [context('admin'), [{ ...marked, metadata: {} }], 'tally-refund-pi_A123-37-100-450'],
    [context('admin'), [marked, marked], 'tally-refund-pi_A123-37-100-450-failed2'],
  ] as const) {
    const run = fixture(refundList(), response(refundBody('re_123', 'succeeded')));
    expect(await run.refund(route, new Payment({ ...payment, refunds: [settled, ...failed] }))).toMatchObject({ state: 'Settled' });
    expect(run.fetch.mock.calls[1][1].headers['Idempotency-Key']).toBe(key);
  }
});
