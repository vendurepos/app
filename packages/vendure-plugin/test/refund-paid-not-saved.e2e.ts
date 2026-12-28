import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { LanguageCode, PaymentMethodHandler, TransactionalConnection } from '@vendure/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const LEVELS = ['read committed', 'repeatable read', 'serializable'];

const bounded = <T>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => {
  setTimeout(() => reject(new Error('Timed out after 15 s')), 15_000).unref();
})]);

describe('#1399: money that a stopped order change or refund paid back is recorded, and is paid once', () => {
  let stripe: StripeRefund[] = [];
  let paidByHost: number[] = [];
  let atHost: (() => Promise<void>) | undefined;
  let atCancel: (() => Promise<void>) | undefined;
  const intents = new Map<string, StripePaymentIntent>();
  let captureFails = false, readFails = false;
  const uncertain = () => new StripeRequestError('connection lost', undefined, undefined, true);
  const fake = {
    retrievePaymentIntent: async (pi: string) => {
      if (readFails) { readFails = false; throw uncertain(); }
      return intents.get(pi)!;
    },
    capturePaymentIntent: async (id: string, amount: number) => {
      if (captureFails) { captureFails = false; readFails = true; throw uncertain(); }
      return Object.assign(intents.get(id)!, { status: 'succeeded', amount_received: amount, amount_capturable: 0 });
    },
    cancelPaymentIntent: async (id: string) => {
      const run = atCancel;
      atCancel = undefined;
      await run?.();
      return Object.assign(intents.get(id)!, { status: 'canceled', amount_capturable: 0 });
    },
    listRefunds: async (pi: string) => ({ object: 'list' as const, has_more: false,
      data: stripe.filter(entry => entry.payment_intent === pi).reverse() }),
    listDisputes: async () => ({ object: 'list' as const, has_more: false, data: [] }),
    createRefund: async (pi: string, amount: number, key: string) => {
      if (intents.get(pi)!.status !== 'succeeded') {
        throw new StripeRequestError('This PaymentIntent does not have a successful charge to refund.', undefined, undefined, false);
      }
      const known = stripe.find(entry => entry.metadata?.tally_refund_key === key);
      if (known) return known;
      const refund: StripeRefund = { object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount, status: 'succeeded', currency: 'eur',
        created: Math.floor(Date.now() / 1000), payment_intent: pi, metadata: { tally_refund_key: key } };
      stripe.push(refund);
      return refund;
    },
  };
  const clientFor = () => fake as unknown as StripeTerminalClient;

  // A gateway of the host's own, which sends no idempotency key.
  const hostGateway = new PaymentMethodHandler({
    code: 'host-gateway', description: [{ languageCode: LanguageCode.en, value: 'Host' }], args: {},
    createPayment: async (_ctx, _order, amount) => ({ amount, state: 'Settled' as const, transactionId: randomUUID(), metadata: {} }),
    settlePayment: async () => ({ success: true as const }),
    createRefund: async (_ctx, _input, amount) => {
      paidByHost.push(amount);
      const run = atHost;
      atHost = undefined;
      await run?.();
      return { state: 'Settled' as const, transactionId: randomUUID(), metadata: {} };
    },
  });
  const paymentOptions = { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor }), hostGateway] };
  const environment = createPluginTestEnvironment({ paymentOptions });
  const { server, adminClient, variantIds, decode } = environment;
  const instances: Record<string, any> = {};
  let connection: TransactionalConnection;
  const sql = (query: string, parameters: unknown[] = []) => connection.rawConnection.query(query, parameters);
  const send = async (path: string, body: unknown, level = LEVELS[0]) => (await fetch(`${instances[level].url}/${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` },
  })).json();
  const admin = async (query: string, variables: Record<string, unknown> = {}, level?: string): Promise<any> => {
    const { data, errors } = await send('admin-api', { query, variables }, level);
    return errors ? { errors: errors.map((error: { message: string }) => error.message) } : Object.values(data)[0];
  };

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    instances[LEVELS[0]] = { app: server.app, url: await server.app.getUrl() };
    for (const level of LEVELS.slice(1)) {
      instances[level] = await bootstrapSecondInstance(connection.rawConnection.options.database as string, {
        paymentOptions, dbConnectionOptions: { extra: { options: `-c default_transaction_isolation=${level.replace(' ', '\\ ')}` } } });
    }
    for (const { app } of Object.values(instances)) {
      app.get(PendingRefundReconciler).clientFor = clientFor;
      app.get(OrderCreateService).clientFor = clientFor;
    }
    const methods = [
      ['stripe-terminal', 'tally-stripe-terminal', [{ name: 'secretKey', value: 'sk_test_x' }, { name: 'locationId', value: 'tml_test' }]],
      ['host-gateway', 'host-gateway', []],
    ] as const;
    for (const [code, handler, args] of methods) {
      expect(await admin('mutation($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }', { input: {
        code, enabled: true, translations: [{ languageCode: 'en', name: code, description: '' }],
        handler: { code: handler, arguments: args } } })).toHaveProperty('id');
    }
    await sql('UPDATE stock_level SET "stockOnHand" = 100000');
    await sql(`CREATE FUNCTION zz_stop() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'raw database text' USING ERRCODE = TG_ARGV[0]; END $$`);
  });
  afterAll(async () => {
    for (const level of LEVELS.slice(1)) await instances[level]?.app.close();
    await server.destroy();
  });
  beforeEach(() => { stripe = []; paidByHost = []; atHost = atCancel = undefined; captureFails = readFails = false; });

  // Three mugs at 10.00 each leave 20.00 on the card. Shrinking to one lets the other payment cover the order when the card is cancelled.
  async function sell(first: 'cash' | 'host-gateway', captured: boolean, shrink = false) {
    const clientPaymentId = randomUUID(), pi = `pi_${randomUUID().replaceAll('-', '')}`;
    intents.set(pi, { object: 'payment_intent', id: pi, status: 'requires_capture', amount: 2000, amount_capturable: 2000, amount_received: 0,
      currency: 'eur', capture_method: 'manual', metadata: { tally_client_payment_id: clientPaymentId } });
    captureFails = !captured;
    const { results: [result] } = await send('tally/v1/commands', { commands: [{ id: randomUUID(), type: 'order.create', version: 10,
      createdAt: new Date().toISOString(), deviceId: 'refund-till', attempt: 1,
      payload: { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 3, unitPriceMinor: 800 }]).payload, createdAt: new Date().toISOString(),
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 },
          { clientPaymentId, method: 'external', methodId: 'stripe-terminal', amountMinor: 2000, reference: pi }] } }] });
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied' });
    const order = await admin('query($id: ID!) { order(id: $id) { id lines { id } payments { id transactionId } } }',
      { id: result.serverRefs.orderId });
    const card = order.payments.find((p: { transactionId: string }) => p.transactionId === pi).id as string;
    const other = order.payments.find((p: { transactionId: string }) => p.transactionId !== pi).id as string;
    if (first === 'host-gateway') await sql(`UPDATE payment SET method = 'host-gateway' WHERE id = $1`, [decode(other)]);
    const sale = { id: order.id as string, line: order.lines[0].id as string, card, other, pi };
    await sql(`UPDATE "order" SET state = 'Modifying' WHERE id = $1`, [decode(sale.id)]);
    if (shrink) await modify(sale, { adjustOrderLines: [{ orderLineId: sale.line, quantity: 1 }],
      refunds: [{ paymentId: card, amount: 2000, reason: 'Fewer' }] });
    return sale;
  }
  type Sale = Awaited<ReturnType<typeof sell>>;

  const modify = (sale: Sale, more: object, level?: string) => admin(`mutation($input: ModifyOrderInput!) { modifyOrder(input: $input) {
    ... on Order { state totalWithTax lines { quantity } } ... on ErrorResult { errorCode message } } }`,
    { input: { dryRun: false, orderId: sale.id, ...more } }, level);
  const less = (sale: Sale, parts: Array<[string, number]>, level?: string) => modify(sale, {
    surcharges: [{ description: 'Less', price: -parts.reduce((sum, [, amount]) => sum + amount, 0), priceIncludesTax: true }],
    refunds: parts.map(([paymentId, amount]) => ({ paymentId, amount, reason: 'Less' })) }, level);
  const cancelPayment = (id: string) => admin(`mutation($id: ID!) { cancelPayment(id: $id) { ... on Payment { state }
    ... on CancelPaymentError { errorCode paymentErrorMessage } ... on ErrorResult { errorCode message } } }`, { id });
  const cancel = (sale: Sale) => admin(`mutation($input: CancelOrderInput!) { cancelOrder(input: $input) {
    ... on Order { state lines { quantity } } ... on ErrorResult { errorCode message } } }`,
    { input: { orderId: sale.id, lines: [{ orderLineId: sale.line, quantity: 1 }] } });
  const refundOrder = (sale: Sale, id: string, amount: number, level?: string) => admin(`
    mutation($input: RefundOrderInput!) { refundOrder(input: $input) {
    ... on Refund { state total } ... on ErrorResult { errorCode message } } }`,
    { input: { paymentId: id, amount, reason: 'Dash', shipping: 0, adjustment: 0, lines: [] } }, level);

  async function stopping(table: string, event: string, code: string, deferred: boolean, work: () => Promise<unknown>) {
    await sql(deferred
      ? `CREATE CONSTRAINT TRIGGER zz AFTER ${event} ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zz_stop('${code}')`
      : `CREATE TRIGGER zz AFTER ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION zz_stop('${code}')`);
    try { return await work(); } finally { await sql(`DROP TRIGGER zz ON ${table}`); }
  }

  const paid = (sale: Sale) => paidByHost.reduce((sum, amount) => sum + amount, 0)
    + stripe.filter(entry => entry.payment_intent === sale.pi).reduce((sum, entry) => sum + entry.amount, 0);
  const recorded = async (sale: Sale) => (await sql(`SELECT COALESCE(SUM(r.total), 0)::int AS total
    FROM refund r JOIN payment p ON p.id = r."paymentId" WHERE p."orderId" = $1 AND r.state <> 'Failed'`, [decode(sale.id)]))[0].total;

  // Sends it, and once more when it was answered with an error, as an admin would.
  async function sentTwice(sale: Sale, first: () => Promise<any>, again: () => Promise<any> = first,
    settled?: () => Promise<unknown>) {
    const answers = [await bounded(first())];
    await settled?.();
    const notRecorded = [paid(sale) - await recorded(sale)];
    if (answers[0].errors || answers[0].errorCode) {
      await sql(`UPDATE "order" SET state = 'Modifying' WHERE id = $1 AND state <> 'Modifying'`, [decode(sale.id)]);
      answers.push(await bounded(again()));
      await settled?.();
      notRecorded.push(paid(sale) - await recorded(sale));
    }
    return { answers, notRecorded, paid: paid(sale) };
  }

  it('0: an uninterrupted change pays once and records the refund', async () => {
    const sale = await sell('host-gateway', true);
    const result = await sentTwice(sale, () => less(sale, [[sale.other, 100]]));
    console.log('ROW 0 read committed: ' + JSON.stringify(result));
    expect(result).toMatchObject({ notRecorded: result.answers.map(() => 0), paid: 100 });
  }, 60_000);

  // The cancel holds the card while the change pays through the host gateway and then waits for the card.
  it('1: a change stopped by a payment cancel pays the host refund once', async () => {
    const sale = await sell('host-gateway', false, true);
    let change!: Promise<unknown>;
    atCancel = async () => {
      change = less(sale, [[sale.other, 100], [sale.card, 100]]);
      await delay(800);
    };
    let cancelled: unknown;
    const result = await sentTwice(sale, async () => {
      cancelled = await bounded(cancelPayment(sale.card));
      return change;
    }, () => less(sale, [[sale.other, 100]]));
    console.log('ROW 1 read committed: ' + JSON.stringify(result));
    expect(cancelled).toEqual({ state: 'Cancelled' });
    expect(result).toMatchObject({ notRecorded: result.answers.map(() => 0), paid: 100 });
  }, 60_000);

  // A web order has no till lock, so another admin can cancel one mug while the gateway pays.
  // The provider answers after 2 seconds at the latest, so a request waiting for this change can proceed afterward.
  it.each(LEVELS.slice(1))('2: a change to a web order pays once when an item is cancelled, %s', async level => {
    const sale = await sell('host-gateway', true);
    await sql(`UPDATE "order" SET "customFieldsTallyclientorderid" = NULL, "customFieldsTallysnapshot" = NULL,
      "customFieldsTallyrejectedclientorderid" = NULL, "customFieldsTallyrejected" = NULL WHERE id = $1`, [decode(sale.id)]);
    let second!: Promise<any>;
    atHost = async () => {
      second = cancel(sale);
      await Promise.race([second, delay(2_000)]);
    };
    const result = await sentTwice(sale, () => less(sale, [[sale.other, 100]], level), undefined, () => bounded(second));
    const other = await bounded(second);
    console.log(`ROW 2 ${level}: ` + JSON.stringify({ ...result, other }));
    if (!other.errors) expect(other).toEqual({ state: expect.any(String), lines: [{ quantity: 2 }] });
    expect(result).toMatchObject({ notRecorded: result.answers.map(() => 0), paid: 100 });
  }, 60_000);

  it.each([[3, 'modifyOrder'], [4, 'refundOrder']] as const)('%i: %s pays once when another refund is saved', async (row, action) => {
    const level = 'serializable';
    const sale = await sell('host-gateway', true);
    let second!: Promise<any>;
    atHost = async () => {
      second = refundOrder(sale, sale.other, 50, level);
      await Promise.race([second, delay(2_000)]);
    };
    const result = await sentTwice(sale, action === 'modifyOrder'
      ? () => less(sale, [[sale.other, 100]], level)
      : () => refundOrder(sale, sale.other, 100, level), undefined, () => bounded(second));
    const other = await bounded(second);
    console.log(`ROW ${row} ${level}: ` + JSON.stringify({ ...result, other }));
    if (!other.errors) expect(other).toEqual({ state: 'Settled', total: 50 });
    expect(result).toMatchObject({ notRecorded: result.answers.map(() => 0), paid: other.errors ? 100 : 150 });
  }, 60_000);

  it('5: correcting a refund above the card payment pays the host refund once', async () => {
    const sale = await sell('host-gateway', true);
    const result = await sentTwice(sale, () => less(sale, [[sale.other, 100], [sale.card, 2100]]),
      () => less(sale, [[sale.other, 100], [sale.card, 100]]));
    console.log('ROW 5 read committed: ' + JSON.stringify(result));
    expect(result).toMatchObject({ notRecorded: result.answers.map(() => 0), paid: 200 });
  }, 60_000);

  it('6: a stopped card refund is recorded even when the next change refunds another amount', async () => {
    const sale = await sell('cash', true);
    const result = await sentTwice(sale,
      () => stopping('order_modification', 'INSERT', '40P01', false, () => less(sale, [[sale.card, 100]])),
      () => less(sale, [[sale.card, 300]]));
    console.log('ROW 6 read committed: ' + JSON.stringify(result));
    expect(result.notRecorded).toEqual(result.answers.map(() => 0));
  }, 60_000);
});
