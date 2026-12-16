import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Payment, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { In } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { STRIPE_INTENT_LOCK_NAMESPACE } from '../src/service/constants';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type ReadOrder = {
  id: string; shippingWithTax: number;
  lines: Array<{ id: string; quantity: number; proratedLinePriceWithTax: number }>;
  payments: Array<{ id: string; refunds: Array<{ state: string; method: string; transactionId: string; metadata: Record<string, unknown> }> }>;
};

describe('order.refund on Stripe Terminal tenders', () => {
  const stripe: StripeRefund[] = [];
  let status = 'succeeded';
  const fake = {
    listRefunds: vi.fn(async (pi: string) => ({ object: 'list' as const, has_more: false, data: stripe.filter(entry => entry.payment_intent === pi) })),
    createRefund: vi.fn(async (pi: string, amount: number, key?: string) => {
      const refund: StripeRefund = { object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount, status,
        payment_intent: pi, metadata: { tally_refund_key: key! } };
      stripe.push(refund);
      return refund;
    }),
  };
  const clientFor = () => fake as unknown as StripeTerminalClient;
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const { server, adminClient, variantIds, encode, decode } = environment;
  let connection: TransactionalConnection;
  let base: string;
  let refunder: Record<string, string>;

  async function createMethod(code: string, handler = 'tally-stripe-terminal', enabled = true) {
    const tally = handler === 'tally-pos';
    const { createPaymentMethod } = await adminClient.query<{ createPaymentMethod: { id: string } }>(parse(`
      mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: { code, enabled,
      handler: { code: handler, arguments: tally ? [{ name: 'tender', value: 'card' }] : [
        { name: 'secretKey', value: 'sk_test_refund' }, { name: 'locationId', value: 'tml_test' }] },
      ...(tally ? { checker: { code: 'tally-pos', arguments: [] } } : {}),
      translations: [{ languageCode: 'en', name: code === 'stripe-terminal' ? 'Stripe Terminal' : code, description: '' }] } });
    return createPaymentMethod.id;
  }
  const removeMethod = (id: string) => adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id, force: true) { result } }'), { id });
  beforeAll(async () => {
    await environment.init();
    await createMethod('stripe-terminal');
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }`),
      { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    server.app.get(PendingRefundReconciler).clientFor = clientFor;
    base = await server.app.getUrl();
    refunder = await tokenWith(['TallyPosSell', 'TallyPosRefund']);
  });
  afterAll(() => server.destroy());
  beforeEach(() => { stripe.length = 0; status = 'succeeded'; vi.clearAllMocks(); });

  async function post(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...refunder }, body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function tokenWith(permissions: Array<'TallyPosSell' | 'TallyPosRefund'>) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `refund-${randomUUID()}`, description: 'Till refund test', permissions, channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse('mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }'),
      { input: { firstName: 'Till', lastName: 'Refund', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") {
        ... on CurrentUser { id } ... on ErrorResult { errorCode } } }` }) });
    expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    return { Authorization: `Bearer ${token}` };
  }
  const envelope = <Payload>(type: string, payload: Payload) => ({
    id: randomUUID(), type, version: 1, createdAt: new Date().toISOString(), deviceId: 'refund-till', attempt: 1, payload,
  });
  async function openSession() {
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post(envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 })))
      .toMatchObject({ status: 'applied' });
    return session;
  }
  async function readOrder(id: string) {
    const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      id shippingWithTax lines { id quantity proratedLinePriceWithTax } payments { id refunds { state method transactionId metadata } }
    } }`), { id });
    return order;
  }
  async function refundFor(order: ReadOrder) {
    return envelope('order.refund', { clientRefundId: randomUUID(), orderId: order.id, ...await openSession(), cashierRef: 'refund-cashier',
      createdAt: new Date().toISOString(), lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
      shippingMinor: order.shippingWithTax, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till',
      totalMinor: order.lines.reduce((sum, line) => sum + line.proratedLinePriceWithTax, order.shippingWithTax) });
  }
  const payments = () => connection.rawConnection.getRepository(Payment);
  async function sell(split = false) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    command.payload.payments = split ? [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 500 }] : [];
    command.payload.payments.push({ clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: command.payload.totalMinor - (split ? 500 : 0) });
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    const rows = await payments().findBy({ id: In(order.payments.map(row => decode(row.id))) });
    return { order, payment: rows.find(row => row.metadata.tender.method === 'external')! };
  }
  async function stripeSale(split = false) {
    const { order, payment } = await sell(split);
    const pi = 'pi_' + randomUUID().replaceAll('-', '');
    const metadata: Payment['metadata'] = { ...payment.metadata, tender: { ...payment.metadata.tender, reference: pi },
      stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
    await payments().update(payment.id, { method: 'stripe-terminal', transactionId: pi, metadata });
    return { order: await readOrder(order.id), pi, paymentId: payment.id, encoded: encode(payment.id) };
  }
  const missing = (code: string) => `Payment method ${code} is not a Stripe Terminal payment method in this channel; this payment was taken by Stripe Terminal, so give a Stripe Terminal payment method the code ${code}, then refund again`;
  async function refused(command: Awaited<ReturnType<typeof refundFor>>, code: string, message: string, paymentId: string, method: string) {
    const result = await post(command);
    expect(result).toEqual({ id: command.id, status: 'rejected', error: { code, message, data: { paymentId, method } } });
    // A Stripe Terminal tender's refusal may name a Tally POS method holding its code, but never advises adding or enabling one (app#623, app#625).
    expect(result.error!.message).not.toMatch(/(add a|make sure an enabled) Tally POS payment method/);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect((await readOrder(command.payload.orderId)).payments.flatMap(row => row.refunds)).toEqual([]);
  }

  [
    { name: '(s1) a Stripe Terminal tender is refunded through Stripe.', answer: 'succeeded', state: 'Settled' },
    { name: '(s2) a refund Stripe answers pending stays Pending.', answer: 'pending', state: 'Pending' },
  ].forEach(({ name, answer, state }) => it(name, async () => {
    status = answer;
    const { order, pi, paymentId, encoded } = await stripeSale();
    const command = await refundFor(order);
    const { totalMinor, clientRefundId } = command.payload;
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor, byMethod: { external: totalMinor },
      refunds: [{ paymentId: encoded, totalMinor, state }] } });
    expect(fake.createRefund.mock.calls).toEqual([[pi, totalMinor, `tally-refund-${clientRefundId}-${pi}-${paymentId}`]]);
    expect((await readOrder(order.id)).payments[0].refunds).toMatchObject([{ state, method: 'stripe-terminal',
      transactionId: stripe[0].id, metadata: { stripeRefundId: stripe[0].id } }]);
  }));

  [
    { name: '(s3) a Stripe Terminal tender whose method is gone is refused, and the refusal names a Stripe Terminal method.', split: false },
    { name: '(s8) a split whose Stripe method is gone refunds neither leg.', split: true },
  ].forEach(({ name, split }) => it(name, async () => {
    const { order, paymentId, encoded } = await stripeSale(split);
    const code = `stripe-gone-${randomUUID().slice(0, 8)}`;
    await payments().update(paymentId, { method: code });
    await refused(await refundFor(order), 'payment_method_unavailable', missing(code), encoded, code);
  }));

  it("(s4) the refusal names the Tally POS method holding a Stripe Terminal tender's code.", async () => {
    const { order, paymentId, encoded } = await stripeSale();
    const code = `stripe-renamed-${randomUUID().slice(0, 8)}`;
    const method = await createMethod(code, 'tally-pos');
    try {
      await payments().update(paymentId, { method: code });
      await refused(await refundFor(order), 'payment_method_unavailable',
        `Payment method ${code} is the code of an enabled Tally POS payment method in this channel, but this payment needs a Stripe Terminal one; give that Tally POS method another code, make sure an enabled Stripe Terminal payment method has the code ${code}, then refund again`, encoded, code);
    } finally { await removeMethod(method); }
  });

  it('(s5) a disabled Stripe Terminal method is refused as disabled.', async () => {
    const { order, paymentId, encoded } = await stripeSale();
    const code = `stripe-off-${randomUUID().slice(0, 8)}`;
    const method = await createMethod(code, 'tally-stripe-terminal', false);
    try {
      await payments().update(paymentId, { method: code });
      await refused(await refundFor(order), 'payment_method_disabled', `Payment method ${code} is disabled; enable it in the store, then refund again`, encoded, code);
    } finally { await removeMethod(method); }
  });

  it("(s5b) a disabled Stripe Terminal method does not hide the Tally POS method holding a Stripe tender's code.", async () => {
    const { order, paymentId, encoded } = await stripeSale();
    const code = `stripe-held-${randomUUID().slice(0, 8)}`;
    const methods = [await createMethod(code, 'tally-stripe-terminal', false)];
    try {
      methods.push(await createMethod(code, 'tally-pos'));
      await payments().update(paymentId, { method: code });
      await refused(await refundFor(order), 'payment_method_unavailable',
        `Payment method ${code} is the code of an enabled Tally POS payment method in this channel, but this payment needs a Stripe Terminal one; give that Tally POS method another code, make sure an enabled Stripe Terminal payment method has the code ${code}, then refund again`, encoded, code);
    } finally { for (const id of methods) await removeMethod(id); }
  });

  it("(s6) two enabled methods sharing a Stripe tender's code are refused.", async () => {
    const { order, paymentId, encoded } = await stripeSale();
    const code = `stripe-dup-${randomUUID().slice(0, 8)}`;
    const methods = [await createMethod(code)];
    try {
      methods.push(await createMethod(code));
      await payments().update(paymentId, { method: code });
      await refused(await refundFor(order), 'payment_method_unavailable',
        `Payment method ${code} shares its code with another payment method in this channel; give one a unique code, then refund again`, encoded, code);
    } finally { for (const id of methods) await removeMethod(id); }
  });

  it("(s6b) an enabled Stripe Terminal method and an enabled Tally POS method sharing a Stripe tender's code are refused.", async () => {
    const { order, paymentId, encoded } = await stripeSale();
    const code = `stripe-mixed-${randomUUID().slice(0, 8)}`;
    const methods = [await createMethod(code)];
    try {
      methods.push(await createMethod(code, 'tally-pos'));
      await payments().update(paymentId, { method: code });
      await refused(await refundFor(order), 'payment_method_unavailable',
        `Payment method ${code} shares its code with another payment method in this channel; give one a unique code, then refund again`, encoded, code);
    } finally { for (const id of methods) await removeMethod(id); }
  });

  it('(s7) a cash and Stripe split refunds each leg its own way.', async () => {
    const { order, pi } = await stripeSale(true);
    const command = await refundFor(order);
    const external = command.payload.totalMinor - 500;
    const result = await post(command);
    expect(result.status).toBe('applied');
    expect(result.refund!.byMethod).toEqual({ cash: 500, external });
    expect(result.refund!.refunds.map(leg => leg.state)).toEqual(['Settled', 'Settled']);
    expect(fake.createRefund.mock.calls).toEqual([[pi, external, expect.stringMatching(/^tally-refund-/)]]);
  });

  it('(s9) unmarked card tenders still refund through the Tally POS handler.', async () => {
    for (const piReference of [false, true]) {
      const { order, payment } = await sell();
      if (piReference) {
        const pi = 'pi_' + randomUUID().replaceAll('-', '');
        await payments().update(payment.id, { transactionId: pi, metadata: { ...payment.metadata, tender: { ...payment.metadata.tender, reference: pi } } });
      }
      expect(await post(await refundFor(order))).toMatchObject({ status: 'applied', refund: { refunds: [{ state: 'Settled' }] } });
    }
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(fake.listRefunds).not.toHaveBeenCalled();
  });

  it("(s10) the refusal names the Stripe Terminal method holding an unmarked tender's code.", async () => {
    const { order, payment } = await sell();
    await payments().update(payment.id, { method: 'stripe-terminal' });
    expect(await post(await refundFor(order))).toMatchObject({ status: 'rejected', error: { code: 'payment_method_unavailable',
      message: 'Payment method stripe-terminal is the code of an enabled Stripe Terminal payment method in this channel, but this payment needs a Tally POS one; give that Stripe Terminal method another code, make sure an enabled Tally POS payment method has the code stripe-terminal, then refund again' } });
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it("(s10b) a disabled Stripe Terminal method does not hold an unmarked tender's code.", async () => {
    const { order, payment } = await sell();
    const code = `stripe-off-${randomUUID().slice(0, 8)}`;
    const method = await createMethod(code, 'tally-stripe-terminal', false);
    try {
      await payments().update(payment.id, { method: code });
      expect(await post(await refundFor(order))).toMatchObject({ status: 'rejected', error: { code: 'payment_method_unavailable',
        message: `Payment method ${code} no longer exists in this channel; add a Tally POS payment method with code ${code}, then refund again` } });
    } finally { await removeMethod(method); }
  });

  it('(s11) a refund Stripe fails is refused and records nothing.', async () => {
    status = 'failed';
    const { order } = await stripeSale();
    expect(await post(await refundFor(order))).toMatchObject({ status: 'rejected', error: { code: 'payment_method_unavailable',
      message: 'Vendure did not settle the refund under payment method stripe-terminal (failed); nothing was refunded' } });
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
  });

  it('(s12) a cash refund of a Stripe Terminal tender is refused and refunds nothing.', async () => {
    const { order, encoded } = await stripeSale();
    const command = await refundFor(order);
    command.payload.destination = 'cash';
    const rejection = { id: command.id, status: 'rejected', error: { code: 'invalid_payload',
      message: `destination: cash cannot refund Stripe Terminal payment ${encoded}; refund it to original_method` } };
    expect(await post(command)).toEqual(rejection);
    expect(await post(command)).toEqual(rejection);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
  });

  it('(s13) on a cash and Stripe split, a cash refund planned on the cash leg alone applies, and one reaching the card leg is refused.', async () => {
    const first = await stripeSale(true);
    const partial = await refundFor(first.order);
    partial.payload = { ...partial.payload, lines: [], shippingMinor: 0, adjustmentMinor: 300, totalMinor: 300, destination: 'cash' };
    const result = await post(partial);
    expect(result.status).toBe('applied');
    expect(result.refund!.byMethod).toEqual({ cash: 300 });
    expect(fake.createRefund).not.toHaveBeenCalled();

    const { order, pi, encoded } = await stripeSale(true);
    const command = await refundFor(order);
    command.payload.destination = 'cash';
    expect(await post(command)).toEqual({ id: command.id, status: 'rejected', error: { code: 'invalid_payload',
      message: `destination: cash cannot refund Stripe Terminal payment ${encoded}; refund it to original_method` } });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);

    command.payload.destination = 'original_method';
    command.payload.clientRefundId = randomUUID();
    expect((await post(command)).status).toBe('applied');
    expect(fake.createRefund.mock.calls).toEqual([[pi, command.payload.totalMinor - 500, expect.stringMatching(/^tally-refund-/)]]);
  });

  it('(s15) a till refund whose Stripe answer timed out after it landed answers transient, and the resend records it once', async () => {
    const { order } = await stripeSale();
    const command = await refundFor(order);
    const landRefund = fake.createRefund.getMockImplementation()!;
    fake.createRefund.mockImplementationOnce(async (...args) => {
      await landRefund(...args);
      throw new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
    });
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...refunder }, body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: 'transient', id: command.id, message: 'Temporary failure, retry later.' });
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ state: 'Settled' }] } });
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toMatchObject([{ state: 'Settled', transactionId: stripe[0].id }]);
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
    expect(stripe).toHaveLength(1);
  });

  it('(s16) a split of two Stripe legs locks their PaymentIntents in sorted order (#1046)', async () => {
    const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    sale.payload.payments = [
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: 500 },
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-2', amountMinor: sale.payload.totalMinor - 500 },
    ];
    const result = await post(sale);
    expect(result).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    const rows = await payments().find({ where: { id: In(order.payments.map(row => decode(row.id))) }, order: { id: 'ASC' } });
    const [lo, hi] = [randomUUID(), randomUUID()].map(id => 'pi_' + id.replaceAll('-', '')).sort((left, right) => left < right ? -1 : 1);
    for (const [index, pi] of [hi, lo].entries()) {
      const payment = rows[index];
      const metadata: Payment['metadata'] = { ...payment.metadata, tender: { ...payment.metadata.tender, reference: pi },
        stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
      await payments().update(payment.id, { method: 'stripe-terminal', transactionId: pi, metadata });
    }

    const refund = await refundFor(order);
    const holder = connection.rawConnection.createQueryRunner();
    let posted: Promise<unknown> | undefined;
    await holder.startTransaction();
    try {
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, lo]);
      posted = post(refund).catch(error => ({ error }));
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [{ n }] = await holder.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (n >= 1) { waiting = true; break; }
        await delay(50);
      }
      expect(waiting).toBe(true);
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, hi]);
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
      await posted;
    }
    expect(await posted).toMatchObject({ status: 'applied', refund: { refunds: [{ state: 'Settled' }, { state: 'Settled' }] } });
    expect(fake.createRefund.mock.calls.map(([pi]) => pi)).toEqual([hi, lo]);
  });
});
