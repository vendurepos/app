import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { LanguageCode, Order, OrderService, PaymentMethodHandler, Refund, TransactionalConnection } from '@vendure/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { STRIPE_INTENT_LOCK_NAMESPACE } from '../src/service/constants';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const LEVELS = ['read committed', 'repeatable read', 'serializable'];

const refused = (message: string) => ({ errors: [message] });
const ENTER_AMOUNT = refused('Nothing was paid back. Enter the amount of each refund and try again.');
const BELOW_ZERO = refused('Nothing was paid back. An amount of this refund is below zero. Correct it and try again.');
const TOOK_NO_MONEY = refused('Nothing was paid back. A part of this refund would go to a payment that took no money. '
  + 'Reload the order and enter an amount for each payment.');
const ORDER_BUSY = refused('Another change to this order is running. Nothing was saved and nothing was paid back. Reload the order and try again.');
const REFUND_LOST = refused('The database stopped this change, so it was not saved. If it paid money back, the refund may already be paid: '
  + 'check the payment provider first. If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. '
  + 'If it is not paid, reload the order and try again.');
const maybePaid = (stoppedOn: string) => refused('This change was not saved, but a refund of it may already be paid. Check the payment provider first. '
  + `If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. The change stopped on: ${stoppedOn}`);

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
  let hostRefuses: number | undefined;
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
    listRefundsSince: async (since: number) => ({ object: 'list' as const, has_more: false,
      data: stripe.filter(entry => entry.created! >= since).reverse() }),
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

  // A gateway of the host's own, which sends no idempotency key. It throws on a payment that took no money and on an amount below zero.
  const hostGateway = new PaymentMethodHandler({
    code: 'host-gateway', description: [{ languageCode: LanguageCode.en, value: 'Host' }], args: {},
    createPayment: async (_ctx, _order, amount) => ({ amount, state: 'Settled' as const, transactionId: randomUUID(), metadata: {} }),
    settlePayment: async () => ({ success: true as const }),
    createRefund: async (_ctx, _input, amount, _order, payment) => {
      if (payment.state !== 'Settled') throw new Error('Host gateway: this payment has no charge');
      if (amount < 0) throw new Error('Host gateway: amount must be positive');
      if (amount === hostRefuses) throw new Error('Host refund failed');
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
  beforeEach(() => { stripe = []; paidByHost = []; atHost = atCancel = hostRefuses = undefined; captureFails = readFails = false; });

  // Three mugs at 10.00 each leave 20.00 on the card. Shrinking to one lets the other payment cover the order when the card is cancelled.
  async function sell(first: 'cash' | 'host-gateway', captured: boolean, shrink = false, discountMinor = 0) {
    const clientPaymentId = randomUUID(), pi = `pi_${randomUUID().replaceAll('-', '')}`;
    intents.set(pi, { object: 'payment_intent', id: pi, status: 'requires_capture', amount: 2000, amount_capturable: 2000, amount_received: 0,
      currency: 'eur', capture_method: 'manual', metadata: { tally_client_payment_id: clientPaymentId } });
    captureFails = !captured;
    const { results: [result] } = await send('tally/v1/commands', { commands: [{ id: randomUUID(), type: 'order.create', version: 10,
      createdAt: new Date().toISOString(), deviceId: 'refund-till', attempt: 1,
      payload: { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 3, unitPriceMinor: 800, ...(discountMinor && { discountMinor }) }]).payload, createdAt: new Date().toISOString(),
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 - discountMinor * 1.25 },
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

  async function webOrder(sale: Sale) {
    await sql(`UPDATE "order" SET "customFieldsTallyclientorderid" = NULL, "customFieldsTallysnapshot" = NULL,
      "customFieldsTallyrejectedclientorderid" = NULL, "customFieldsTallyrejected" = NULL WHERE id = $1`, [decode(sale.id)]);
    return sale;
  }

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
  const refundOrder = (sale: Sale, id: string, amount: number | undefined, level?: string, more: object = {}) => admin(`
    mutation($input: RefundOrderInput!) { refundOrder(input: $input) {
    ... on Refund { state total } ... on ErrorResult { errorCode message } } }`,
    { input: { paymentId: id, amount, reason: 'Dash', shipping: 0, adjustment: 0, lines: [], ...more } }, level);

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

  const quantityOf = async (sale: Sale) => (await sql('SELECT quantity::int FROM order_line WHERE id = $1', [decode(sale.line)]))[0].quantity;
  // A payment of 30.00 at the host's gateway that took no money.
  const declined = async (sale: Sale) => environment.encode((await sql(`INSERT INTO payment (method, amount, state, "transactionId", metadata, "orderId")
    VALUES ('host-gateway', 3000, 'Declined', 'none', '{}', $1) RETURNING id`, [decode(sale.id)]))[0].id);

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
    const sale = await webOrder(await sell('host-gateway', true));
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

  it.each(['40P01', '23514'])('6: named limit, %s: the task records a card refund lost after payout even when the next change refunds another amount', async code => {
    const sale = await sell('cash', true);
    const result = await sentTwice(sale,
      () => stopping('order_modification', 'INSERT', code, false, () => less(sale, [[sale.card, 100]])),
      () => less(sale, [[sale.card, 300]]));
    console.log('ROW 6 read committed: ' + JSON.stringify(result));
    expect(result.answers[0]).toEqual({ errors: [(code === '40P01' ? 'Another change was running at the same moment, so this change was not saved. '
      : 'The database stopped this change, so it was not saved. ')
      + 'If it paid money back, the refund may already be paid: check the payment provider first. '
      + 'If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. If it is not paid, reload the order and try again.'] });
    expect(result.answers).toHaveLength(2);
    expect(result.notRecorded).toEqual([100, 100]);
    expect(stripe.map(r => r.amount)).toEqual([100]);
    expect(paidByHost).toEqual([]);
    expect(await sql(`SELECT metadata::jsonb ->> 'stripeRefundError' AS reason FROM refund WHERE "paymentId" = $1 AND state = 'Failed'`,
      [decode(sale.card)])).toEqual([{ reason: `refund_mismatch: Stripe refund ${stripe[0].id} for 100 is not recorded in Vendure; reconcile in Stripe before refunding` }]);
    stripe[0].created = Math.floor(Date.now() / 1000) - 2 * 3600;
    await server.app.get(PendingRefundReconciler).reconcileDue(25);
    expect(paid(sale)).toBe(100);
    expect(await recorded(sale)).toBe(paid(sale));
  }, 60_000);

  it('a payment handler keeps its own error', async () => {
    const sale = await sell('host-gateway', true);
    atHost = async () => { throw new Error('Host refund failed'); };
    expect(await refundOrder(sale, sale.other, 100)).toEqual({ errors: ['Host refund failed'] });
  });

  it('a negative refund frees nothing for the next refund', async () => {
    const sale = await sell('host-gateway', true);
    expect(await less(sale, [[sale.other, -100], [sale.other, 1100]])).toEqual(BELOW_ZERO);
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
  });

  it('Vendure answers an empty refund on a fully refunded order', async () => {
    const sale = await sell('host-gateway', true);
    expect(await refundOrder(sale, sale.other, 1000)).toEqual({ state: 'Settled', total: 1000 });
    expect(await refundOrder(sale, sale.card, 2000)).toEqual({ state: 'Settled', total: 2000 });
    expect(await refundOrder(sale, sale.other, undefined)).toMatchObject({ errorCode: 'NOTHING_TO_REFUND_ERROR' });
    expect(paid(sale)).toBe(3000);
  });

  it('Vendure answers a change outside the channel without disclosing the payment amount or paying', async () => {
    const sale = await sell('host-gateway', true);
    await sql('DELETE FROM order_channels_channel WHERE "orderId" = $1', [decode(sale.id)]);
    expect(await less(sale, [[sale.other, 1100]])).toEqual({ errors: [`No Order with the id "${decode(sale.id)}" could be found`] });
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
  });

  it('7: two refunds together must fit on the payment they name', async () => {
    const sale = await sell('host-gateway', true);
    expect(await less(sale, [[sale.other, 600], [sale.other, 500]])).toEqual({ errors: [
      'Nothing was paid back. A refund of 5.00 EUR is more than the 4.00 EUR its payment has left. Correct the amounts and try again.'] });
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
    expect(await recorded(sale)).toBe(0);
    expect(await less(sale, [[sale.other, 600], [sale.other, 400]])).toMatchObject({ totalWithTax: 2000 });
    expect(paidByHost).toEqual([600, 400]);
    expect(paid(sale)).toBe(1000);
    expect(await recorded(sale)).toBe(1000);
    expect(await sql('SELECT total::int FROM refund WHERE "paymentId" = $1 ORDER BY id', [decode(sale.other)])).toEqual([{ total: 600 }, { total: 400 }]);
  }, 60_000);

  it.each(['amount', 'shipping', 'adjustment'])('8: a fraction in %s stops the refund before payout', async field => {
    const sale = await sell('host-gateway', true);
    const refusal = { errors: ["Nothing was paid back. An amount of this refund is not a whole number of the currency's smallest unit. Correct it and try again."] };
    expect(await refundOrder(sale, sale.other, 100, undefined, { [field]: 100.5 })).toEqual(refusal);
    if (field === 'amount') expect(await less(sale, [[sale.other, 100], [sale.card, 100.5]])).toEqual(refusal);
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
    expect(await recorded(sale)).toBe(0);
  }, 60_000);

  it.each(['whole order', 'part refunded', 'second refund'])('9: a change without a refund amount, %s', async which => {
    const sale = await webOrder(await sell('host-gateway', true));
    const earlier = which === 'part refunded';
    if (earlier) expect(await refundOrder(sale, sale.other, 100)).toEqual({ state: 'Settled', total: 100 });
    const answer = await modify(sale, {
      adjustOrderLines: [{ orderLineId: sale.line, quantity: 2 }],
      refunds: [{ paymentId: sale.other }, ...(which === 'second refund' ? [{ paymentId: sale.card, amount: 100 }] : [])],
    });
    if (which === 'whole order') {
      expect(answer).toMatchObject({ totalWithTax: 2000, lines: [{ quantity: 2 }] });
      expect(paidByHost).toEqual([3000 - answer.totalWithTax]);
      expect(paid(sale)).toBe(1000);
    } else {
      expect(answer).toEqual({ errors: ['Nothing was paid back. Enter the amount of each refund and try again.'] });
      expect(paidByHost).toEqual(earlier ? [100] : []);
      expect(paid(sale)).toBe(earlier ? 100 : 0);
      expect(await sql(`SELECT o."subTotalWithTax"::int AS total, l.quantity::int FROM "order" o JOIN order_line l ON l."orderId" = o.id
        WHERE o.id = $1`, [decode(sale.id)])).toEqual([{ total: 3000, quantity: 3 }]);
    }
    expect(await recorded(sale)).toBe(paid(sale));
  }, 60_000);

  it('10: a refund without an amount above what all payments have left pays nothing', async () => {
    const sale = await webOrder(await sell('host-gateway', true));
    expect(await refundOrder(sale, sale.other, undefined, undefined, {
      lines: [{ orderLineId: sale.line, quantity: 3 }], adjustment: 1,
    })).toEqual({ errors: ['Nothing was paid back. The payments of this order have too little left for this refund. Reload the order and enter a lower amount.'] });
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
    expect(await recorded(sale)).toBe(0);
  }, 60_000);

  it('11: a missing line stops a refund even with an explicit amount', async () => {
    const sale = await sell('host-gateway', true);
    expect(await refundOrder(sale, sale.other, 100, undefined, { lines: [{ orderLineId: environment.encode(999999), quantity: 1 }] }))
      .toEqual({ errors: ['Nothing was paid back. An item of this refund does not exist. Reload the order and try again.'] });
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
    expect(await recorded(sale)).toBe(0);
  }, 60_000);

  it("12: a change naming another order's payment pays nothing on either order", async () => {
    const sale = await sell('host-gateway', true);
    const other = await sell('host-gateway', true);
    expect(await less(sale, [[sale.other, 100], [other.card, 100]])).toEqual({ errors: [
      'Nothing was paid back. A payment of this refund does not belong to this order. Reload the order and try again.'] });
    expect(paidByHost).toEqual([]);
    for (const order of [sale, other]) {
      expect(paid(order)).toBe(0);
      expect(await recorded(order)).toBe(0);
    }
  }, 60_000);

  it('13: a dry run ignores a busy card and a refund above its payment', async () => {
    const sale = await sell('host-gateway', true);
    const change = { adjustOrderLines: [{ orderLineId: sale.line, quantity: 2 }], refunds: [{ paymentId: sale.other, amount: 1100 }] };
    await connection.rawConnection.transaction(async holder => {
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, sale.pi]);
      expect(await bounded(modify(sale, { ...change, dryRun: true }))).toMatchObject({ totalWithTax: 2000 });
      expect(await bounded(modify(sale, change))).toEqual({ errors: [
        'Another change to a card payment of this order is running. Nothing was paid back. Reload the order and try again.'] });
    });
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
    expect(await recorded(sale)).toBe(0);
  }, 60_000);

  it('14: a web refund restores the lock timeout and leaves the order unchanged', async () => {
    const sale = await webOrder(await sell('host-gateway', true));
    const order = () => sql('SELECT state, "updatedAt"::text FROM "order" WHERE id = $1', [decode(sale.id)]);
    const before = await order();
    const setting = "SELECT current_setting('lock_timeout') AS timeout";
    const outside = await sql(setting);
    const orders = server.app.get(OrderService);
    const original = orders.refundOrder.bind(orders);
    let inside;
    const spy = vi.spyOn(orders, 'refundOrder').mockImplementation(async (ctx, input) => {
      inside = await connection.getRepository(ctx, Order).query(setting);
      return original(ctx, input);
    });
    try {
      expect(await refundOrder(sale, sale.other, 100)).toEqual({ state: 'Settled', total: 100 });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(inside).toEqual(outside);
    } finally { spy.mockRestore(); }
    expect(await order()).toEqual(before);
    expect(await sql('SELECT r.state, r.total::int FROM refund r JOIN payment p ON p.id = r."paymentId" WHERE p."orderId" = $1',
      [decode(sale.id)])).toEqual([{ state: 'Settled', total: 100 }]);
    expect(paidByHost).toEqual([100]);
    expect(paid(sale)).toBe(100);
    expect(await recorded(sale)).toBe(100);
  }, 60_000);

  it.each(['modifyOrder', 'refundOrder', 'cancelOrder'])('15: %s waits at most five seconds for a web order', async mutation => {
    const sale = await webOrder(await sell('host-gateway', true));
    const request = () => mutation === 'modifyOrder' ? less(sale, [[sale.other, 100]])
      : mutation === 'refundOrder' ? refundOrder(sale, sale.other, 100) : cancel(sale);
    await connection.rawConnection.transaction(async holder => {
      await holder.query('SELECT id FROM "order" WHERE id = $1 FOR NO KEY UPDATE', [decode(sale.id)]);
      const start = Date.now();
      const answer = await bounded(request());
      const elapsed = Date.now() - start;
      expect(answer).toEqual({ errors: ['Another change to this order is running. Nothing was saved and nothing was paid back. Reload the order and try again.'] });
      expect(elapsed).toBeGreaterThanOrEqual(4000);
      expect(elapsed).toBeLessThan(9000);
      expect(paidByHost).toEqual([]);
      expect(paid(sale)).toBe(0);
      expect(await recorded(sale)).toBe(0);
    });
    const answer = await request();
    if (mutation === 'modifyOrder') expect(answer).toMatchObject({ totalWithTax: 2900 });
    else if (mutation === 'refundOrder') expect(answer).toEqual({ state: 'Settled', total: 100 });
    else expect(answer).toMatchObject({ lines: [{ quantity: 2 }] });
    expect(paidByHost).toEqual(mutation === 'cancelOrder' ? [] : [100]);
    expect(paid(sale)).toBe(mutation === 'cancelOrder' ? 0 : 100);
    expect(await recorded(sale)).toBe(paid(sale));
  }, 60_000);

  it('16: a failed Stripe read stops the host refund named first, then each pays once', async () => {
    const sale = await sell('host-gateway', true);
    const request = () => less(sale, [[sale.other, 100], [sale.card, 200]]);
    const list = vi.spyOn(fake, 'listRefunds').mockRejectedValueOnce(uncertain());
    try {
      expect(await request()).toEqual({ errors: ['refund_uncertain: connection lost; the outcome at Stripe is unknown, so retry the same amount to resolve'] });
    } finally { list.mockRestore(); }
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
    expect(await recorded(sale)).toBe(0);
    expect(await request()).toMatchObject({ totalWithTax: 2700 });
    expect(paidByHost).toEqual([100]);
    expect(stripe.map(r => r.amount)).toEqual([200]);
    expect(paid(sale)).toBe(300);
    expect(await recorded(sale)).toBe(300);
  }, 60_000);

  it('17: at repeatable read the card refusal stops the host refund named first', async () => {
    const sale = await sell('host-gateway', true);
    expect(await less(sale, [[sale.other, 100], [sale.card, 200]], 'repeatable read')).toEqual({ errors: [
      `stripe_isolation_unsupported: PaymentIntent ${sale.pi} needs READ COMMITTED; this transaction is repeatable read`] });
    expect(paidByHost).toEqual([]);
    expect(paid(sale)).toBe(0);
    expect(await recorded(sale)).toBe(0);
  }, 60_000);

  it.each(['part refunded', 'second refund', 'part paid'])('18: a raise with a refund without an amount goes through and pays nothing, %s', async which => {
    const sale = await webOrder(await sell('host-gateway', true));
    const earlier = which === 'part refunded', quantity = which === 'part paid' ? 5 : 4;
    if (earlier) expect(await refundOrder(sale, sale.other, 100)).toEqual({ state: 'Settled', total: 100 });
    if (which === 'part paid') expect(await modify(sale, { adjustOrderLines: [{ orderLineId: sale.line, quantity: 4 }] })).toMatchObject({ totalWithTax: 4000 });
    expect(await modify(sale, {
      adjustOrderLines: [{ orderLineId: sale.line, quantity }],
      refunds: [{ paymentId: sale.other }, ...(which === 'second refund' ? [{ paymentId: sale.card, amount: 100 }] : [])],
    })).toMatchObject({ totalWithTax: quantity * 1000, lines: [{ quantity }] });
    expect(paidByHost).toEqual(earlier ? [100] : []);
    expect(paid(sale)).toBe(earlier ? 100 : 0);
    expect(await recorded(sale)).toBe(paid(sale));
  }, 60_000);

  it('19: a negative surcharge with a refund without an amount is refused alone and goes through with a raise', async () => {
    const sale = await webOrder(await sell('host-gateway', true));
    const change = { surcharges: [{ description: 'Less', price: -100, priceIncludesTax: true }], refunds: [{ paymentId: sale.other }] };
    expect(await modify(sale, change)).toEqual({ errors: ['Nothing was paid back. Enter the amount of each refund and try again.'] });
    expect(await sql(`SELECT o."subTotalWithTax"::int AS total, l.quantity::int FROM "order" o JOIN order_line l ON l."orderId" = o.id
      WHERE o.id = $1`, [decode(sale.id)])).toEqual([{ total: 3000, quantity: 3 }]);
    expect(await sql('SELECT id FROM surcharge WHERE "orderId" = $1', [decode(sale.id)])).toEqual([]);
    expect(paid(sale)).toBe(0);
    expect(await modify(sale, { ...change, adjustOrderLines: [{ orderLineId: sale.line, quantity: 4 }] }))
      .toMatchObject({ totalWithTax: 3900, lines: [{ quantity: 4 }] });
    expect(paid(sale)).toBe(0);
    expect(await recorded(sale)).toBe(0);
  }, 60_000);

  it('20: a card refund that fails just before the change locks the card leaves its money for the change', async () => {
    const sale = await sell('host-gateway', true);
    const { id } = await connection.rawConnection.getRepository(Refund).save(new Refund({ paymentId: decode(sale.card), items: 0, shipping: 0, adjustment: 1500,
      total: 1500, method: 'stripe-terminal', reason: 'Earlier', state: 'Pending', transactionId: `re_${randomUUID().replaceAll('-', '')}`, metadata: {} }));
    const reconciler = server.app.get(PendingRefundReconciler);
    const real = reconciler.tryIntentLock.bind(reconciler);
    const lock = vi.spyOn(reconciler, 'tryIntentLock').mockImplementationOnce(async (...args) => {
      await sql(`UPDATE refund SET state = 'Failed' WHERE id = $1`, [id]);
      return real(...args);
    });
    try {
      // This is refused if the pre-check reads the refunds before it locks the card: it still counts the 15.00 (#1399).
      expect(await less(sale, [[sale.card, 600]])).toEqual({ state: 'Modifying', totalWithTax: 2400, lines: [{ quantity: 3 }] });
    } finally { lock.mockRestore(); }
    expect(stripe.map(r => r.amount)).toEqual([600]);
    expect(paidByHost).toEqual([]);
    expect(await sql('SELECT state, total::int FROM refund WHERE "paymentId" = $1 ORDER BY id', [decode(sale.card)]))
      .toEqual([{ state: 'Failed', total: 1500 }, { state: 'Settled', total: 600 }]);
  }, 60_000);

  // The 10.00 of goodwill was refunded on the card. The till discount is 2.40 without tax, 3.00 with it.
  const discounted = async (kind: string) => {
    if (kind === 'a line discount from the till') return { sale: await sell('host-gateway', true, false, 240), before: 0, raised: 3700 };
    const sale = await webOrder(await sell('host-gateway', true));
    expect(await less(sale, [[sale.card, 1000]])).toMatchObject({ totalWithTax: 2000 });
    return { sale, before: 1000, raised: 3000 };
  };
  const DISCOUNTS = [['21', '23a', 'an earlier goodwill'], ['22', '23b', 'a line discount from the till']] as const;
  const toQuantity = (sale: Sale, quantity: number) => modify(sale, {
    adjustOrderLines: [{ orderLineId: sale.line, quantity }], refunds: [{ paymentId: sale.other }] });

  it.each(DISCOUNTS)('%s (%s): all items off an order with %s, with a refund without an amount, asks for the amounts', async (_row, _raise, kind) => {
    const { sale, before } = await discounted(kind);
    expect(await toQuantity(sale, 0)).toEqual(ENTER_AMOUNT);
    expect(await quantityOf(sale)).toBe(3);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: before, recorded: before });
  }, 60_000);

  it.each(DISCOUNTS)('(%s) %s: an item more on an order with %s, with a refund without an amount, goes through', async (_row, _raise, kind) => {
    const { sale, before, raised } = await discounted(kind);
    expect(await toQuantity(sale, 4)).toMatchObject({ totalWithTax: raised, lines: [{ quantity: 4 }] });
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: before, recorded: before });
  }, 60_000);

  it.each(['modifyOrder', 'refundOrder'])('24: %s warns when the database connection is closed while the gateway pays', async action => {
    const sale = await sell('host-gateway', true);
    let closed = 0;
    atHost = async () => {
      [{ closed }] = await sql(`SELECT count(pg_terminate_backend(pid))::int AS closed FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'idle in transaction' AND pid <> pg_backend_pid()`);
      await delay(300);
    };
    expect(await bounded(action === 'modifyOrder' ? less(sale, [[sale.other, 100]]) : refundOrder(sale, sale.other, 100))).toEqual(REFUND_LOST);
    expect(closed).toBe(1);
    expect(paidByHost).toEqual([100]);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 100, recorded: 0 });
  }, 60_000);

  it.each([[25, 'modifyOrder', 900], [26, 'refundOrder', 100]] as const)('%i: %s without an amount never goes on to a payment that took no money', async (_row, action, earlier) => {
    const sale = await webOrder(await sell('host-gateway', true));
    expect(await refundOrder(sale, sale.card, 2000)).toEqual({ state: 'Settled', total: 2000 });
    expect(await refundOrder(sale, sale.other, earlier)).toEqual({ state: 'Settled', total: earlier });
    await declined(sale);
    if (action === 'modifyOrder') expect(await toQuantity(sale, 2)).toEqual(ENTER_AMOUNT);
    else expect(await refundOrder(sale, sale.other, undefined, undefined, { lines: [{ orderLineId: sale.line, quantity: 1 }] })).toEqual(TOOK_NO_MONEY);
    expect(await quantityOf(sale)).toBe(3);
    expect(paidByHost).toEqual([earlier]);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 2000 + earlier, recorded: 2000 + earlier });
  }, 60_000);

  it('27: a payment that took no money, named second, stops the change before the first is paid', async () => {
    const sale = await webOrder(await sell('host-gateway', true));
    expect(await less(sale, [[sale.other, 100], [await declined(sale), 50]])).toEqual(TOOK_NO_MONEY);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 0, recorded: 0 });
  }, 60_000);

  it('28: one refund that names a payment that took no money gets the answer of the gateway', async () => {
    const sale = await webOrder(await sell('host-gateway', true));
    expect(await refundOrder(sale, await declined(sale), 50)).toEqual(refused('Host gateway: this payment has no charge'));
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 0, recorded: 0 });
  }, 60_000);

  it('29: an amount below zero next to another refund is refused before paying, and alone gets the answer of the gateway', async () => {
    const sale = await sell('host-gateway', true);
    expect(await less(sale, [[sale.other, 100], [sale.other, -50]])).toEqual(BELOW_ZERO);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 0, recorded: 0 });
    expect(await refundOrder(sale, sale.other, -50)).toEqual(refused('Host gateway: amount must be positive'));
    expect(await less(sale, [[sale.other, 100]])).toMatchObject({ totalWithTax: 2900 });
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 100, recorded: 100 });
  }, 60_000);

  it('30: a gateway that throws on the second refund of a change warns that the first may be paid', async () => {
    const sale = await sell('host-gateway', true);
    hostRefuses = 200;
    expect(await less(sale, [[sale.other, 100], [sale.other, 200]])).toEqual(maybePaid('Host refund failed'));
    expect(paidByHost).toEqual([100]);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 100, recorded: 0 });
  }, 60_000);

  it('30b: refundOrder warns when it paid at the gateway and then cannot read the card at Stripe', async () => {
    const sale = await webOrder(await sell('host-gateway', true));
    const list = vi.spyOn(fake, 'listRefunds').mockRejectedValueOnce(uncertain());
    try {
      expect(await refundOrder(sale, sale.other, undefined, undefined, { lines: [{ orderLineId: sale.line, quantity: 3 }] }))
        .toEqual(maybePaid('refund_uncertain: connection lost; the outcome at Stripe is unknown, so retry the same amount to resolve'));
    } finally { list.mockRestore(); }
    expect(paidByHost).toEqual([1000]);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 1000, recorded: 0 });
  }, 60_000);

  it('31: a late till refund found in the middle of a change warns, and the task records what was paid', async () => {
    const sale = await sell('host-gateway', true);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await sql(`INSERT INTO refund (method, reason, state, "transactionId", metadata, "paymentId", items, shipping, adjustment, total)
      VALUES ('stripe-terminal', 'Till', 'Failed', '', $1, $2, 0, 0, 1500, 1500)`, [JSON.stringify({ tallyRefundKey: 'late-key',
      tallyUncertainAt: ago(120).toISOString(), tallyFailedObservedAt: ago(50).toISOString(), stripeRefundStatus: 'uncertain',
      stripeRefundError: 'never_reached: Stripe lists no refund with key late-key' }), decode(sale.card)]);
    stripe.push({ object: 'refund', id: 're_late', amount: 1500, status: 'succeeded', currency: 'eur', created: Math.floor(ago(120).getTime() / 1000),
      payment_intent: sale.pi, metadata: { tally_refund_key: 'late-key' } });
    expect(await less(sale, [[sale.card, 400], [sale.card, 300]])).toEqual(maybePaid('REFUND_AMOUNT_ERROR'));
    expect(stripe.map(r => r.amount)).toEqual([1500, 400]);
    expect(await recorded(sale)).toBe(0);
    stripe[1].created = Math.floor(ago(120).getTime() / 1000);
    await server.app.get(PendingRefundReconciler).reconcileDue(25);
    expect(await sql('SELECT state, total::int FROM refund WHERE "paymentId" = $1 ORDER BY total', [decode(sale.card)]))
      .toEqual([{ state: 'Settled', total: 400 }, { state: 'Settled', total: 1500 }]);
  }, 60_000);

  it.each(LEVELS.slice(1))('32: a refund that only waited for the order says that nothing was paid back, %s', async level => {
    const sale = await sell('host-gateway', true);
    let second!: Promise<unknown>;
    atHost = async () => {
      second = refundOrder(sale, sale.other, 50, level);
      await delay(1_500);
    };
    expect(await less(sale, [[sale.other, 100]], level)).toMatchObject({ totalWithTax: 2900 });
    expect(await bounded(second)).toEqual(ORDER_BUSY);
    expect(paidByHost).toEqual([100]);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 100, recorded: 100 });
  }, 60_000);

  // Its answer was lost and it never reached Stripe, so the next card refund sets it to Failed.
  const oldPending = (sale: Sale) => sql(`INSERT INTO refund ("createdAt", method, reason, state, "transactionId", metadata, "paymentId", items, shipping, adjustment, total)
    VALUES (now() - interval '2 hours', 'stripe-terminal', 'Till', 'Pending', '', $1, $2, 0, 0, 500, 500)`, [JSON.stringify({ tallyRefundKey: 'lost-key',
    tallyUncertainAt: new Date(Date.now() - 120 * 60_000).toISOString(), stripeRefundStatus: 'uncertain', stripeRefundError: 'refund_uncertain: connection lost' }), decode(sale.card)]);
  const refundsOf = (sale: Sale) => sql('SELECT r.state, r.total::int FROM refund r JOIN payment p ON p.id = r."paymentId" WHERE p."orderId" = $1', [decode(sale.id)]);

  it('33: warns when an old refund turns Failed in the change that paid at the gateway', async () => {
    const sale = await sell('host-gateway', true);
    await oldPending(sale);
    hostRefuses = 200;
    const card = vi.spyOn(fake, 'createRefund').mockRejectedValue(new StripeRequestError('Card refund refused', 400, 'charge_disputed', false));
    try {
      expect(await less(sale, [[sale.card, 300], [sale.other, 100], [sale.other, 200]])).toEqual(maybePaid('Host refund failed'));
      expect(card).toHaveBeenCalled();
    } finally { card.mockRestore(); }
    expect(paidByHost).toEqual([100]);
    expect(paid(sale)).toBe(100);
    expect(await refundsOf(sale)).toEqual([{ state: 'Pending', total: 500 }]);
  }, 60_000);

  it('34: warns when an old refund turns Failed in the change that paid on the card', async () => {
    const sale = await sell('host-gateway', true);
    await oldPending(sale);
    hostRefuses = 100;
    expect(await less(sale, [[sale.card, 300], [sale.other, 100]])).toEqual(maybePaid('Host refund failed'));
    expect(stripe.map(r => r.amount)).toEqual([300]);
    expect(paid(sale)).toBe(300);
    expect(await refundsOf(sale)).toEqual([{ state: 'Pending', total: 500 }]);
  }, 60_000);

  it('35: warns when the gateway aborted the transaction with a query of its own after the first refund was paid', async () => {
    const sale = await sell('host-gateway', true);
    hostRefuses = 200;
    const original = hostGateway.createRefund.bind(hostGateway);
    let aborted: unknown;
    const gateway = vi.spyOn(hostGateway, 'createRefund').mockImplementation(async (...args) => {
      if (args[2] === 200) await connection.getRepository(args[0], Order).query('SELECT 1/0').catch(error => { aborted = error; });
      return original(...args);
    });
    try {
      expect(await less(sale, [[sale.other, 100], [sale.other, 200]])).toEqual(maybePaid('Host refund failed'));
    } finally { gateway.mockRestore(); }
    expect(aborted).toMatchObject({ message: 'division by zero' });
    expect(paidByHost).toEqual([100]);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 100, recorded: 0 });
  }, 60_000);

  it('36: does not warn when the refund before the error ended Failed, so nothing was paid', async () => {
    const sale = await sell('host-gateway', true);
    hostRefuses = 200;
    const original = hostGateway.createRefund.bind(hostGateway);
    const gateway = vi.spyOn(hostGateway, 'createRefund').mockImplementation(async (...args) =>
      args[2] === 100 ? { state: 'Failed' as const, metadata: {} } : original(...args));
    try {
      expect(await less(sale, [[sale.other, 100], [sale.other, 200]])).toEqual(refused('Host refund failed'));
      expect(gateway.mock.calls.map(call => call[2])).toEqual([100, 200]);
    } finally { gateway.mockRestore(); }
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 0, recorded: 0 });
  }, 60_000);

  it('37: does not warn about a refund that an earlier change paid and recorded', async () => {
    const sale = await sell('host-gateway', true);
    expect(await less(sale, [[sale.other, 100]])).toMatchObject({ totalWithTax: 2900 });
    hostRefuses = 200;
    expect(await less(sale, [[sale.other, 200]])).toEqual(refused('Host refund failed'));
    expect(paidByHost).toEqual([100]);
    expect({ paid: paid(sale), recorded: await recorded(sale) }).toEqual({ paid: 100, recorded: 100 });
  }, 60_000);
});
