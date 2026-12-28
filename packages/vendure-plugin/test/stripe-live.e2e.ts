import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SUPER_ADMIN_USER_IDENTIFIER, SUPER_ADMIN_USER_PASSWORD } from '@vendure/common/lib/shared-constants';
import { Order, RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrderCreateService, TallyCommand } from '../src';
import { tillRefundKey } from '../src/service/pending-refund-reconciler';
import { STRIPE_API_BASE, STRIPE_API_VERSION, StripeRequestError, StripeTerminalClient,
  type StripePaymentIntent, type StripeRefund } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import type { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const key = process.env.STRIPE_TEST_SECRET_KEY ?? '';
const addresses: Record<string, Record<string, string>> = {
  // Australia: Sydney, New South Wales.
  AU: { line1: '1 George Street', city: 'Sydney', state: 'NSW', postal_code: '2000' },
  // United States: San Francisco, California.
  US: { line1: '1 Market Street', city: 'San Francisco', state: 'CA', postal_code: '94105' },
  // United Kingdom: London.
  GB: { line1: '10 Downing Street', city: 'London', postal_code: 'SW1A 2AA' },
  // New Zealand: Auckland.
  NZ: { line1: '1 Queen Street', city: 'Auckland', postal_code: '1010' },
  // Canada: Toronto, Ontario.
  CA: { line1: '100 Queen Street West', city: 'Toronto', state: 'ON', postal_code: 'M5H 2N2' },
};

async function stripe<Result>(method: 'GET' | 'POST' | 'DELETE', path: string, form?: Record<string, string>): Promise<Result> {
  const response = await fetch(`${STRIPE_API_BASE}${path}`, { method,
    signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': STRIPE_API_VERSION },
    body: form && new URLSearchParams(form),
  });
  if (!response.ok) {
    const { status } = response;
    const stripeError = (await response.json().catch(() => ({}))).error ?? {};
    throw new Error(`Stripe ${method} ${path}: ${status} ${stripeError.type ?? ''} ${stripeError.message ?? ''}`.replaceAll(key, '[redacted]'));
  }
  return response.json();
}

describe.skipIf(!/^sk_test_[A-Za-z0-9]+$/.test(key))('live Stripe Terminal', { timeout: 90_000, shuffle: false }, () => {
  const runId = randomUUID(), session = { registerId: randomUUID(), sessionId: randomUUID() };
  const methodId = 'stripe-terminal', deviceId = 'stripe-live-till';
  const intents: string[] = [];
  let environment: ReturnType<typeof createPluginTestEnvironment>;
  let base: string, currency: string, locationId: string, readerId: string, methodEntityId: string;
  let capturedOrderId: string, capturedIntentId: string;
  const handler = (secretKey: string) => ({ code: 'tally-stripe-terminal', arguments: [
    { name: 'secretKey', value: secretKey }, { name: 'locationId', value: locationId },
  ] });
  const paymentIntent = (id: string) => stripe<StripePaymentIntent>('GET', `/payment_intents/${id}`);
  const repository = () => environment.server.app.get(TransactionalConnection).rawConnection;
  const readOrder = (id: string) => repository().getRepository(Order).findOneOrFail({
    where: { id: environment.decode(id) }, relations: ['payments', 'lines'],
  });

  async function post(command: unknown): Promise<CommandResult> {
    const response = await environment.adminClient.fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'X-Tally-Protocol': '1' }, body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  const envelope = (type: string, payload: unknown) => ({ id: randomUUID(), type, version: 1,
    createdAt: new Date().toISOString(), deviceId, attempt: 1, payload });

  beforeAll(async () => {
    const account = await stripe<{ country: string; default_currency: string }>('GET', '/account');
    const address = addresses[account.country];
    if (!address) throw new Error(`live Stripe e2e has no test address for country ${account.country}`);
    currency = account.default_currency.toUpperCase();
    environment = (await import('./env.js')).createPluginTestEnvironment();
    await environment.init();
    const { adminClient, server, variantIds } = environment;
    base = await server.app.getUrl();
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }'));
    const { updateChannel } = await adminClient.query(parse(`mutation Currency($input: UpdateChannelInput!) {
      updateChannel(input: $input) { ... on Channel { defaultCurrencyCode } }
    }`), { input: { id: activeChannel.id, defaultCurrencyCode: currency, availableCurrencyCodes: [currency] } });
    expect(updateChannel.defaultCurrencyCode).toBe(currency);
    await adminClient.query(parse(`mutation Price($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [{ id: variantIds.mug[0], prices: [{ currencyCode: currency, price: 240 }] }] });

    const label = `vendurepos-e2e-${runId}`;
    locationId = (await stripe<{ id: string }>('POST', '/terminal/locations', { display_name: label,
      'metadata[vendurepos_e2e]': runId, 'address[country]': account.country,
      ...Object.fromEntries(Object.entries(address).map(([field, value]) => [`address[${field}]`, value])),
    })).id;
    readerId = (await stripe<{ id: string }>('POST', '/terminal/readers', {
      registration_code: 'simulated-wpe', location: locationId, label,
    })).id;
    const response = await adminClient.fetch(`${base}/admin-api`, { method: 'POST', body: JSON.stringify({
      query: 'mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }',
      variables: { input: { code: methodId, enabled: true, checker: { code: 'tally-pos', arguments: [] }, handler: handler(key),
        translations: [{ languageCode: 'en', name: 'Reader', description: '' }] } },
    }) });
    methodEntityId = (await response.json()).data?.createPaymentMethod?.id;
    expect(methodEntityId).toBeTruthy();
    expect((await post(envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 }))).status).toBe('applied');
  }, 120_000);

  afterEach(async () => {
    if (readerId) await stripe('POST', `/terminal/readers/${readerId}/cancel_action`).catch(() => {});
  });

  afterAll(async () => {
    let firstError: unknown;
    async function clean(step: () => Promise<unknown>) {
      try { await step(); } catch (error) { firstError ??= error; }
    }
    if (environment) await clean(async () => {
      const { paymentMethods } = await environment.adminClient.query(parse(`query {
        paymentMethods(options: { filter: { code: { eq: "stripe-terminal" } } }) { items { id } }
      }`));
      methodEntityId = paymentMethods.items[0]?.id;
    });
    if (methodEntityId) {
      const update = (fields: object) => environment.adminClient.query(parse(`mutation Update($input: UpdatePaymentMethodInput!) {
        updatePaymentMethod(input: $input) { id }
      }`), { input: { id: methodEntityId, ...fields } });
      await clean(() => update({ handler: handler('sk_test_removed') }));
      let deleted = false;
      await clean(async () => {
        const { deletePaymentMethod } = await environment.adminClient.query(parse(`mutation Delete($id: ID!) {
          deletePaymentMethod(id: $id, force: true) { result }
        }`), { id: methodEntityId });
        deleted = deletePaymentMethod.result === 'DELETED';
      });
      if (!deleted) await clean(() => update({ enabled: false }));
    }
    for (const id of intents) await clean(async () => {
      if (['requires_capture', 'requires_payment_method', 'requires_confirmation', 'requires_action', 'processing'].includes((await paymentIntent(id)).status)) {
        await stripe('POST', `/payment_intents/${id}/cancel`);
      }
    });
    if (readerId) await clean(() => stripe('DELETE', `/terminal/readers/${readerId}`));
    if (locationId) await clean(() => stripe('DELETE', `/terminal/locations/${locationId}`));
    if (environment) await clean(() => environment.server.destroy());
    if (firstError !== undefined) throw firstError;
  }, 120_000);

  async function route(path: string, fields: object) {
    const response = await environment.adminClient.fetch(`${base}/tally/v1/terminal/${path}`, { method: 'POST',
      body: JSON.stringify({ methodId, readerId, ...fields }) });
    return { status: response.status, body: await response.json() };
  }
  async function collect(amountMinor: number) {
    const clientOrderId = orderCommand([]).id, clientPaymentId = orderCommand([]).id;
    const answer = await route('collect', { amountMinor, currency, clientOrderId, clientPaymentId });
    const paymentIntentId: string = answer.body.paymentIntentId;
    if (paymentIntentId) intents.push(paymentIntentId);
    expect(answer).toMatchObject({ status: 200, body: { state: 'pending', paymentIntentId: expect.any(String) } });
    return { amountMinor, clientOrderId, clientPaymentId, paymentIntentId };
  }
  type Leg = Awaited<ReturnType<typeof collect>>;
  const owned = ({ clientPaymentId, paymentIntentId }: Leg) => ({ clientPaymentId, paymentIntentId });
  async function present(leg: Leg, number?: string) {
    await stripe('POST', `/test_helpers/terminal/readers/${readerId}/present_payment_method`,
      number ? { type: 'card_present', 'card_present[number]': number } : {});
    const expected = number ? 'requires_payment_method' : 'requires_capture';
    let status: string | undefined;
    for (let attempt = 0; attempt < 30; attempt++) {
      await delay(500);
      status = (await paymentIntent(leg.paymentIntentId)).status;
      if (status === expected) return;
    }
    expect(status).toBe(expected);
  }
  function sale({ amountMinor, clientOrderId, clientPaymentId, paymentIntentId }: Leg) {
    const command = orderCommand([{ variantId: environment.variantIds.mug[0], quantity: amountMinor / 300, unitPriceMinor: 240 }]);
    const payments = [{ method: 'external' as const, methodId, clientPaymentId, amountMinor, reference: paymentIntentId }];
    const createdAt = new Date().toISOString();
    return { ...command, deviceId, createdAt, version: 10, payload: { ...command.payload, ...session, clientOrderId, createdAt, currency, payments,
      display: { ...command.payload.display!, currency } } };
  }

  it('(L1) captures a reader hold for a settled sale', async () => {
    const leg = await collect(300);
    await present(leg);
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    capturedOrderId = result.serverRefs!.orderId;
    capturedIntentId = leg.paymentIntentId;
    expect((await readOrder(capturedOrderId)).payments).toMatchObject([{ state: 'Settled' }]);
    expect(await paymentIntent(capturedIntentId)).toMatchObject({ status: 'succeeded', amount_received: 300 });
  });

  it('(L2) refunds the full captured sale at the till', async () => {
    const order = await readOrder(capturedOrderId);
    const result = await post(envelope('order.refund', { clientRefundId: randomUUID(), orderId: capturedOrderId, ...session,
      cashierRef: 'vp1-cashier', createdAt: new Date().toISOString(), destination: 'original_method', reason: 'Returned at till',
      lines: order.lines.map(line => ({ orderLineId: environment.encode(line.id), quantity: line.quantity, restock: true })),
      shippingMinor: order.shippingWithTax, adjustmentMinor: 0, totalMinor: 300 }));
    expect(result.status).toBe('applied');
    const { data } = await stripe<{ data: StripeRefund[] }>('GET', `/refunds?payment_intent=${capturedIntentId}`);
    expect(data).toHaveLength(1);
    expect(data[0].amount).toBe(300);
    expect(['succeeded', 'pending']).toContain(data[0].status);
  });

  it('(L3) cancels an authorized hold at the reader', async () => {
    const leg = await collect(400);
    await present(leg);
    expect(await route('cancel', owned(leg))).toMatchObject({ status: 200, body: { state: 'cancelled' } });
    expect((await paymentIntent(leg.paymentIntentId)).status).toBe('canceled');
  });

  it('(L4) reports a declined card and cancels the intent', async () => {
    const leg = await collect(500);
    await present(leg, '4000000000000002');
    await expect.poll(() => route('status', owned(leg)), { interval: 500, timeout: 15_000 })
      .toMatchObject({ status: 200, body: { state: 'declined', failureReason: expect.any(String) } });
    expect(await route('cancel', owned(leg))).toMatchObject({ status: 200, body: { state: 'cancelled' } });
    expect((await paymentIntent(leg.paymentIntentId)).status).toBe('canceled');
  });

  it('(L5) releases a hold when the store rejects an uncertain capture', async () => {
    const leg = await collect(600);
    await present(leg);
    const command = sale(leg), uncertain = new StripeRequestError('connection lost', undefined, undefined, true);
    const retrieve = vi.spyOn(StripeTerminalClient.prototype, 'retrievePaymentIntent');
    const capture = vi.spyOn(StripeTerminalClient.prototype, 'capturePaymentIntent').mockImplementationOnce(async () => {
      retrieve.mockRejectedValueOnce(uncertain);
      throw uncertain;
    });
    let result: CommandResult;
    try { result = await post(command); } finally { capture.mockRestore(); retrieve.mockRestore(); }
    expect(result.status).toBe('applied');
    expect(result.warnings).toEqual(expect.arrayContaining([{ code: 'payment_capture_uncertain', ...owned(leg) }]));
    const rows = repository().getRepository(TallyCommand);
    await rows.update(command.id, { status: 'needs_admin' });
    const { app } = environment.server;
    const adminCtx = await app.get(RequestContextService).create({ apiType: 'admin' });
    await app.get(OrderCreateService).resolveNeedsAdmin(adminCtx, command.id, 'rejected', 'live e2e');
    expect(await readOrder(result.serverRefs!.orderId)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Cancelled' }] });
    expect((await rows.findOneByOrFail({ id: command.id })).status).toBe('rejected');
    expect((await paymentIntent(leg.paymentIntentId)).status).toBe('canceled');
  });

  it('(L6) notes a refund Stripe already shows when the sale of a captured card is recorded', async () => {
    const leg = await collect(300);
    await present(leg);
    await stripe('POST', `/payment_intents/${leg.paymentIntentId}/capture`);
    const refund = await stripe<StripeRefund>('POST', '/refunds', { payment_intent: leg.paymentIntentId, amount: '100' });
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    expect((await readOrder(result.serverRefs!.orderId)).payments).toMatchObject([{ state: 'Settled', amount: 300 }]);
    const { order } = await environment.adminClient.query<{ order: { history: { items: Array<{ type: string; isPublic: boolean; data: { note?: string } }> } } }>(
      parse('query Notes($id: ID!) { order(id: $id) { history { items { type isPublic data } } } }'), { id: result.serverRefs!.orderId });
    const notes = order.history.items.filter(item => item.type === 'ORDER_NOTE' && !item.isPublic).map(item => item.data.note);
    expect(notes).toEqual([expect.stringContaining(`refund ${refund.id} of 1.00 ${currency} (`)]);
  });

  it('(L7) gets a 404, never an empty refund list, for an intent Stripe does not know', async () => {
    // This proves the answer for an id Stripe does not know, not for a real id of another account.
    const error = await new StripeTerminalClient(key).listRefunds('pi_3TallyUnknownIntent00000').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StripeRequestError);
    expect(error).toMatchObject({ status: 404, code: 'resource_missing', uncertain: false });
  });

  it('(L8) a refund made directly at Stripe is in the list of recent refunds', async () => {
    const leg = await collect(300);
    await present(leg);
    await stripe('POST', `/payment_intents/${leg.paymentIntentId}/capture`);
    const refund = await stripe<StripeRefund>('POST', '/refunds', { payment_intent: leg.paymentIntentId, amount: '100' });
    const { data } = await new StripeTerminalClient(key).listRefundsSince(Math.floor(Date.now() / 1000) - 3600);
    expect(data.find(entry => entry.id === refund.id)).toMatchObject({ payment_intent: leg.paymentIntentId, amount: 100, created: expect.any(Number) });
  });

  it('(L9) finds a refund that reached Stripe after the store refused it, and pays nothing after a release', async () => {
    const leg = await collect(300);
    await present(leg);
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    const orderId = result.serverRefs!.orderId;
    const payment = (await readOrder(orderId)).payments[0];
    const refundsPath = `/refunds?payment_intent=${leg.paymentIntentId}`;
    function refund() {
      const payload = { clientRefundId: randomUUID(), orderId, registerId: session.registerId, sessionId: randomUUID(),
        cashierRef: 'vp1-cashier', createdAt: new Date().toISOString(), destination: 'original_method', reason: 'Returned at till',
        lines: [], shippingMinor: 0, adjustmentMinor: 300, totalMinor: 300 };
      return { ...envelope('order.refund', payload), version: 4, payload };
    }
    async function release(command: ReturnType<typeof refund>) {
      const response = await environment.adminClient.fetch(`${base}/tally/v1/register-approvals`, { method: 'POST',
        body: JSON.stringify({ refundRelease: command, releasedBy: command.payload.cashierRef,
          username: SUPER_ADMIN_USER_IDENTIFIER, password: SUPER_ADMIN_USER_PASSWORD }) });
      return { status: response.status, body: await response.json() };
    }

    const first = refund();
    const firstResult = await post(first);
    expect(firstResult).toMatchObject({ status: 'rejected', error: { code: 'no_open_session' } });
    expect(firstResult).not.toHaveProperty('released');
    expect(await release(first)).toMatchObject({ status: 200, body: { release: { commandId: first.id } } });
    expect(await post(first)).toMatchObject({ status: 'rejected', error: { code: 'released_by_manager' }, released: true });
    expect((await stripe<{ data: StripeRefund[] }>('GET', refundsPath)).data).toHaveLength(0);

    const second = refund();
    const secondResult = await post(second);
    expect(secondResult).toMatchObject({ status: 'rejected', error: { code: 'no_open_session' } });
    expect(secondResult).not.toHaveProperty('released');
    const paid = await new StripeTerminalClient(key).createRefund(leg.paymentIntentId, 300, tillRefundKey(second.payload.clientRefundId, payment));
    const response = await environment.adminClient.fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'X-Tally-Protocol': '1' }, body: JSON.stringify({ commands: [second] }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'needs_admin', id: second.id, reason: 'held_at_stripe',
      message: expect.stringContaining(paid.id) });
    expect(await release(second)).toMatchObject({ status: 409, body: { code: 'refund_paid' } });
    const { data } = await stripe<{ data: StripeRefund[] }>('GET', refundsPath);
    expect(data).toHaveLength(1);
    expect(data[0].id).toBe(paid.id);
  });

  it('(L10) a card refund of the item from the dashboard is paid at Stripe, and a second one is not', async () => {
    const leg = await collect(300);
    await present(leg);
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    const order = await readOrder(result.serverRefs!.orderId);
    const mutation = parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { total state } ... on ErrorResult { errorCode message } } }`);
    const input = { paymentId: environment.encode(order.payments[0].id), amount: 300,
      lines: [{ orderLineId: environment.encode(order.lines[0].id), quantity: 1 }], shipping: 0, adjustment: 0, reason: 'Dashboard' };
    type Answer = { refundOrder: { total?: number; state?: string } };
    const { refundOrder } = await environment.adminClient.query<Answer>(mutation, { input });
    expect(refundOrder.total).toBe(300);
    expect(['Settled', 'Pending']).toContain(refundOrder.state);
    const refundsPath = `/refunds?payment_intent=${leg.paymentIntentId}`;
    const { data } = await stripe<{ data: StripeRefund[] }>('GET', refundsPath);
    expect(data).toHaveLength(1);
    expect(data[0].amount).toBe(300);
    expect(['succeeded', 'pending']).toContain(data[0].status);

    const second = await environment.adminClient.query<Answer>(mutation, { input });
    expect(['Settled', 'Pending']).not.toContain(second.refundOrder.state);
    expect((await stripe<{ data: StripeRefund[] }>('GET', refundsPath)).data.map(refund => refund.id)).toEqual([data[0].id]);
  });
});
