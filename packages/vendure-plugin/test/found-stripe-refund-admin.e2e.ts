import { randomUUID } from 'node:crypto';
import { EventBus, OrderService, Payment, Refund, RefundEvent, RequestContext, RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { STRIPE_INTENT_LOCK_NAMESPACE } from '../src/service/constants';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler, REFUND_RUNNING } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Paid = { id: string; pi: string; encoded: string };
type Sale = { id: string; cards: Paid[]; cash?: Paid; lineId: string };

const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { opened, open }; };
const stopped = (money: string) => `${money} of this order was already refunded in Stripe. The refund is recorded on the order now. If you still want to pay back more, wait a minute, then refund again.`;

// ADR 0015 decision 7. One mug costs 1000 with tax. The row numbers are those of the combination table in the PR.
describe('admin refunds on an order with refunds found at Stripe (#1294)', () => {
  const stripe: StripeRefund[] = [];
  const intents = new Map<string, StripePaymentIntent>();
  const list = async (pi: string) => ({ object: 'list' as const, has_more: false as boolean, data: stripe.filter(entry => entry.payment_intent === pi).reverse() });
  const pay = async (pi: string, amount: number, key: string) => atStripe(pi, amount, { metadata: { tally_refund_key: key } });
  const fake = {
    retrievePaymentIntent: vi.fn(async (pi: string) => intents.get(pi)!),
    listRefunds: vi.fn(list),
    listDisputes: vi.fn(async () => ({ object: 'list' as const, has_more: false, data: [] })),
    createRefund: vi.fn(pay),
  };
  const clientFor = () => fake as unknown as StripeTerminalClient;
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const { server, adminClient, variantIds, decode } = environment;
  let connection: TransactionalConnection;
  let base: string;
  /** Awaited inside the transaction of each Failed refund, after its row is saved. */
  let onFailed: (ctx: RequestContext) => Promise<void> = async () => undefined;

  function atStripe(pi: string, amount: number, more: Partial<StripeRefund> = {}) {
    const refund: StripeRefund = { object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount, status: 'succeeded', currency: 'eur',
      created: Math.floor(Date.now() / 1000) - 300 + stripe.length, payment_intent: pi, metadata: {}, ...more };
    stripe.push(refund);
    return refund;
  }
  const headers = () => ({ 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` });
  const get = async (path: string) => (await fetch(`${base}/tally/v1/${path}`, { headers: headers() })).json();
  async function post(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST', headers: headers(), body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  const envelope = <Payload>(type: string, version: number, payload: Payload) => ({
    id: randomUUID(), type, version, createdAt: new Date().toISOString(), deviceId: 'found-till', attempt: 1, payload });
  async function openSession() {
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post(envelope('register.session.open', 1, { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 5000 }))).toMatchObject({ status: 'applied' });
    return session;
  }
  let sold = 0;
  /** A sale paid with these tenders, in this order; each PaymentIntent id sorts after the one before it. */
  async function sell(tenders: Array<['card' | 'cash', number]>, session = {}): Promise<Sale> {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: tenders.reduce((sum, [, amount]) => sum + amount, 0) / 1000, unitPriceMinor: 800 }]);
    const payments = tenders.map(([method, amountMinor]) => {
      const clientPaymentId = randomUUID();
      if (method === 'cash') return { clientPaymentId, method, amountMinor };
      const pi = `pi_${1000 + sold++}${randomUUID().replaceAll('-', '')}`;
      intents.set(pi, { object: 'payment_intent', id: pi, status: 'succeeded', amount: amountMinor, amount_capturable: 0, amount_received: amountMinor,
        currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId } });
      return { clientPaymentId, method: 'external', methodId: 'stripe-terminal', amountMinor, reference: pi };
    });
    const result = await post(envelope('order.create', 10, { ...command.payload, createdAt: new Date().toISOString(), ...session, payments }));
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { id lines { id } payments { id transactionId } } }'), { id: result.serverRefs!.orderId });
    const paid: Paid[] = order.payments.map((row: { id: string; transactionId: string }) => ({ id: decode(row.id), encoded: row.id, pi: row.transactionId }))
      .sort((left: Paid, right: Paid) => Number(left.id) - Number(right.id));
    fake.listRefunds.mockClear();
    return { id: order.id, cards: paid.filter(({ pi }) => intents.has(pi)), cash: paid.find(({ pi }) => !intents.has(pi)), lineId: order.lines[0].id };
  }
  const named = (sale: Sale) => ({ sale, a: sale.cards[0], b: sale.cards[1] });
  const cardSale = async (session = {}) => named(await sell([['card', 2000]], session));
  const twoCards = async () => named(await sell([['card', 1000], ['card', 2000]]));
  /** Only ids are asked for: reading `state` would reconcile the row. */
  const admin = async (input: object) => (await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
    refundOrder(input: $input) { ... on Refund { id } ... on ErrorResult { errorCode } } }`), { input: { reason: 'Back office', shipping: 0, adjustment: 0, ...input } })).refundOrder;
  const refund = (payment: Paid, amount = 300) => admin({ paymentId: payment.encoded, amount });
  const refundItems = (sale: Sale, payment: Paid, quantity: number) => admin({ paymentId: payment.encoded, lines: [{ orderLineId: sale.lineId, quantity }] });
  async function direct(payment: Paid, amount = 300) {
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    return connection.withTransaction(ctx, async tx => {
      await connection.getRepository(tx, Payment).query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      return server.app.get(OrderService).refundOrder(tx, { paymentId: payment.id, amount, shipping: 0, adjustment: 0, reason: 'Back office' });
    });
  }
  async function directItems(sale: Sale, payment: Paid, quantity: number) {
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    return connection.withTransaction(ctx, async tx => {
      await connection.getRepository(tx, Payment).query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      return server.app.get(OrderService).refundOrder(tx, { paymentId: payment.id, lines: [{ orderLineId: decode(sale.lineId), quantity }],
        shipping: 0, adjustment: 0, reason: 'Back office' });
    });
  }
  const run = (sale: Sale) => adminClient.query(parse('mutation Run($id: ID!) { tallyReconcilePendingRefunds(orderId: $id) { id } }'), { id: sale.id });
  const rows = (sale: Sale) => connection.rawConnection.getRepository(Refund).find({ where: { payment: { order: { id: decode(sale.id) } } }, order: { id: 'ASC' } });
  const brief = async (sale: Sale) => (await rows(sale)).map(row => [String(row.paymentId), row.total, row.state]);
  const reasons = async (sale: Sale) => (await rows(sale)).filter(row => row.state === 'Failed').map(row => row.metadata.stripeRefundError);
  const posts = () => fake.createRefund.mock.calls.map(([pi, amount]) => [pi, amount]);
  /** Makes the marks of the sale's refunds older, by the database's own reading of them; with `ctx`, inside its transaction. */
  const ageMarks = (sale: Sale, seconds: number, ctx?: RequestContext) => (ctx ? connection.getRepository(ctx, Refund) : connection.rawConnection).query(`UPDATE refund SET metadata = CAST(jsonb_set(CAST(metadata AS jsonb), '{tallySeenInAdminAt}',
    to_jsonb(CAST(CAST(metadata AS jsonb) ->> 'tallySeenInAdminAt' AS timestamptz) - make_interval(secs => $1))) AS text)
    WHERE CAST(metadata AS jsonb) ->> 'tallySeenInAdminAt' IS NOT NULL AND "paymentId" IN (SELECT id FROM payment WHERE "orderId" = $2)`, [seconds, decode(sale.id)]);
  /** Sets the mark of the sale's found refunds to this JSON, as a hand edit in the database would. */
  const setMark = (sale: Sale, json: string) => connection.rawConnection.query(`UPDATE refund SET metadata = CAST(jsonb_set(CAST(metadata AS jsonb), '{tallySeenInAdminAt}', CAST($1 AS jsonb)) AS text)
    WHERE CAST(metadata AS jsonb) ->> 'tallyFoundAtStripe' IS NOT NULL AND "paymentId" IN (SELECT id FROM payment WHERE "orderId" = $2)`, [json, decode(sale.id)]);
  const createMethod = async (code: string) => (await adminClient.query(parse('mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }'), { input: {
    code, enabled: true, translations: [{ languageCode: 'en', name: code, description: '' }],
    handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_found' }, { name: 'locationId', value: 'tml_test' }] } } })).createPaymentMethod.id;

  beforeAll(async () => {
    await environment.init();
    await createMethod('stripe-terminal');
    await adminClient.query(parse('mutation Stock($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }'),
      { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    server.app.get(PendingRefundReconciler).clientFor = clientFor;
    server.app.get(OrderCreateService).clientFor = clientFor;
    server.app.get(EventBus).registerBlockingEventHandler({ id: 'failed-refund-gate', event: RefundEvent,
      handler: async event => { if (event.type === 'created' && event.refund.state === 'Failed') await onFailed(event.ctx); } });
    base = await server.app.getUrl();
  });
  afterAll(() => server.destroy());
  beforeEach(() => { stripe.length = 0; vi.clearAllMocks(); onFailed = async () => undefined; });

  it('(1, 2) the first refund is stopped and records the found one; the second is paid', async () => {
    const { sale, a: card } = await cardSale();
    const dashboard = atStripe(card.pi, 500);
    await refund(card);
    expect(await brief(sale)).toEqual([[card.id, 500, 'Settled'], [card.id, 300, 'Failed']]);
    const [found, failed] = await rows(sale);
    expect(found).toMatchObject({ transactionId: dashboard.id, metadata: { stripeRefundId: dashboard.id, stripeCreatedAt: expect.any(String),
      tallyFoundAtStripe: expect.any(String), tallySeenInAdminAt: expect.any(String) } });
    expect(failed.metadata).toEqual({ stripeRefundError: stopped('5.00') });
    expect(posts()).toEqual([]);
    await ageMarks(sale, 31);
    const [aged] = await rows(sale);
    await refund(card);
    expect(await brief(sale)).toEqual([[card.id, 500, 'Settled'], [card.id, 300, 'Failed'], [card.id, 300, 'Settled']]);
    expect(posts()).toEqual([[card.pi, 300]]);
    expect((await rows(sale))[0]).toEqual(aged);
  });

  it('(5, 6) one refund of items that needs both cards pays neither; sent again it pays both', async () => {
    const { sale, a, b } = await twoCards();
    atStripe(a.pi, 500);
    await refundItems(sale, a, 2);
    expect(posts()).toEqual([]);
    expect(await brief(sale)).toEqual([[a.id, 500, 'Settled'], [a.id, 1000, 'Failed'], [b.id, 1000, 'Failed']]);
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00')]);
    await ageMarks(sale, 31);
    await refundItems(sale, a, 2);
    expect(posts()).toEqual([[a.pi, 500], [b.pi, 1500]]);
  });

  it('(7) a refund found on card B stops a refund of card A', async () => {
    const { sale, a, b } = await twoCards();
    atStripe(b.pi, 500);
    await refund(a);
    expect(await brief(sale)).toEqual([[b.id, 500, 'Settled'], [a.id, 300, 'Failed']]);
    expect(await reasons(sale)).toEqual([stopped('5.00')]);
    expect((await rows(sale))[0].metadata).toHaveProperty('tallySeenInAdminAt');
    expect(posts()).toEqual([]);
    await ageMarks(sale, 31);
    await refund(a);
    expect(posts()).toEqual([[a.pi, 300]]);
  });

  it('(3, 4) a refund the mutation recorded stops the first refund too, and so does a second dashboard refund', async () => {
    const { sale, a: card } = await cardSale();
    atStripe(card.pi, 500);
    await run(sale);
    for (const paid of [0, 1]) { await ageMarks(sale, 31); await refund(card); expect(posts()).toHaveLength(paid); }
    atStripe(card.pi, 200);
    for (const paid of [1, 2]) { await ageMarks(sale, 31); await refund(card); expect(posts()).toHaveLength(paid); }
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('2.00')]);
    expect((await brief(sale)).map(([, total, state]) => [total, state])).toEqual([[500, 'Settled'], [300, 'Failed'], [300, 'Settled'],
      [200, 'Settled'], [300, 'Failed'], [300, 'Settled']]);
  });

  /** Resolves once a request waits for the order. pg_stat_activity cuts a long query off, so this matches how it begins. */
  const waiting = () => vi.waitFor(async () => expect(await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
    AND wait_event_type = 'Lock' AND (query LIKE 'UPDATE "order"%' OR query LIKE 'SELECT "order".%')`)).toHaveLength(1), { timeout: 10_000 });
  /** Runs `work` while another connection's transaction holds what `sql` locks. */
  async function whileHeld(sql: string, value: unknown, work: () => Promise<void>) {
    const other = connection.rawConnection.createQueryRunner();
    await other.startTransaction();
    try { await other.query(sql, [value]); await work(); } finally { await other.rollbackTransaction(); await other.release(); }
  }
  const holdIntent = `SELECT pg_advisory_xact_lock(${STRIPE_INTENT_LOCK_NAMESPACE}, hashtext($1))`;

  it.each(['before', 'after'])('(8, 8b) a second click while the first is held %s it writes the mark is stopped too; a third is paid', async moment => {
    const [{ sale, a: card }, reached, held] = [await cardSale(), gate(), gate()];
    atStripe(card.pi, 500);
    const hold = async () => { onFailed = async () => undefined; reached.open(); await held.opened; };
    if (moment === 'after') onFailed = hold;
    else fake.listRefunds.mockImplementationOnce(async pi => { await hold(); return list(pi); });
    const first = refund(card);
    await reached.opened;
    const second = refund(card);
    try { await waiting(); } finally { held.open(); }
    await Promise.all([first, second]);
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00')]);
    expect(posts()).toEqual([]);
    await ageMarks(sale, 31);
    await refund(card);
    expect(posts()).toEqual([[card.pi, 300]]);
  });

  it.each([1, -1])("(8c) the app server's clock %i hour off changes nothing", async hours => {
    const { sale, a, b } = await twoCards();
    atStripe(a.pi, 500);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + hours * 3_600_000 });
    try {
      await refundItems(sale, a, 2);
      expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00')]);
      expect(posts()).toEqual([]);
      await ageMarks(sale, 31);
      await refundItems(sale, a, 2);
      expect(posts()).toEqual([[a.pi, 500], [b.pi, 1500]]);
    } finally { vi.useRealTimers(); }
  });

  it('(9) while another transaction holds the Order row both dashboard refunds time out without recording anything', async () => {
    const { sale, a, b } = await twoCards();
    atStripe(a.pi, 500);
    const ORDER_BUSY = 'Another change to this order is running. Nothing was saved and nothing was paid back. Reload the order and try again.';
    await whileHeld('SELECT id FROM "order" WHERE id = $1 FOR NO KEY UPDATE', decode(sale.id), async () => {
      await Promise.all([expect(refund(a)).rejects.toThrow(ORDER_BUSY), expect(refund(b)).rejects.toThrow(ORDER_BUSY)]);
    });
    expect(await brief(sale)).toEqual([]);
    expect(posts()).toEqual([]);
    await refund(a);
    expect(await reasons(sale)).toEqual([stopped('5.00')]);
    expect(await brief(sale)).toEqual([[a.id, 500, 'Settled'], [a.id, 300, 'Failed']]);
  });

  it('(9b) while another transaction holds the Order row nothing is recorded and nothing waits', async () => {
    const { sale, a, b } = await twoCards();
    const dashboard = atStripe(a.pi, 500);
    await whileHeld('SELECT id FROM "order" WHERE id = $1 FOR NO KEY UPDATE', decode(sale.id), async () => {
      await direct(a);
      expect(await brief(sale)).toEqual([[a.id, 300, 'Failed']]);
      expect(await reasons(sale)).toEqual([expect.stringContaining(`refund_mismatch: Stripe refund ${dashboard.id} for 500`)]);
      await direct(b);
      expect(await reasons(sale)).toEqual([expect.any(String), REFUND_RUNNING]);
    });
    expect(posts()).toEqual([]);
    await refund(a);
    expect((await reasons(sale))[2]).toBe(stopped('5.00'));
    expect((await brief(sale))[2]).toEqual([a.id, 500, 'Settled']);
  });

  it("(10) while another transaction holds card B's lock a refund of card A, or of both, is stopped at once", async () => {
    const { sale, a, b } = await twoCards();
    const CARD_BUSY = 'Another change to a card payment of this order is running. Nothing was paid back. Reload the order and try again.';
    await whileHeld(holdIntent, b.pi, async () => {
      const start = performance.now();
      await expect(refund(a)).rejects.toThrow(CARD_BUSY);
      await expect(refundItems(sale, a, 2)).rejects.toThrow(CARD_BUSY);
      expect(performance.now() - start).toBeLessThan(4000);
    });
    expect(await brief(sale)).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it("(10b) while another transaction holds card B's lock a refund of card A, or of both, is stopped at once", async () => {
    const { sale, a, b } = await twoCards();
    await whileHeld(holdIntent, b.pi, async () => {
      await direct(a);
      await directItems(sale, a, 2);
    });
    expect(await brief(sale)).toEqual([[a.id, 300, 'Failed'], [a.id, 1000, 'Failed'], [b.id, 1000, 'Failed']]);
    expect(await reasons(sale)).toEqual([REFUND_RUNNING, REFUND_RUNNING, REFUND_RUNNING]);
    expect(posts()).toEqual([]);
  });

  it.each([
    ['Stripe does not answer', new StripeRequestError('no answer for sk_test_found', undefined, undefined, true), 'no answer for [redacted]', 'Try again. If it keeps failing, make the refund in Stripe.'],
    ['Stripe does not know the card', new StripeRequestError('No such payment_intent for sk_test_found', 404, 'resource_missing', false), 'No such payment_intent for [redacted]', 'Make the refund in Stripe.'],
    ['it has more than 100', undefined, 'Stripe lists more than 100 refunds', 'Make the refund in Stripe.'],
  ])("(11) when card B's refunds cannot be read because %s, a refund of card A is stopped with the reason", async (_, error, why, ending) => {
    const { sale, a, b } = await twoCards();
    fake.listRefunds.mockImplementationOnce(list).mockImplementationOnce(async pi => { if (error) throw error; return { ...await list(pi), has_more: true }; });
    await refund(a);
    expect(await reasons(sale)).toEqual([`The refunds of card payment ${b.pi} of this order could not be read from Stripe (${why}), so this payment was not refunded. ${ending}`]);
    expect(posts()).toEqual([]);
  });

  it('(11) when no payment method can read card B, a refund of card A is stopped with the reason', async () => {
    const { sale, a, b } = await twoCards();
    // With two Stripe Terminal methods in the channel, none can stand in for the code that is gone.
    const spare = await createMethod('stripe-spare');
    try {
      await connection.rawConnection.getRepository(Payment).update(b.id, { method: 'stripe-gone' });
      await refund(a);
    } finally { await adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id) { result } }'), { id: spare }); }
    expect(await reasons(sale)).toEqual([expect.stringContaining('the code stripe-gone, then refund again')]);
    expect(posts()).toEqual([]);
  });

  const tillRefund = async (sale: Sale, totalMinor: number, more = {}) => envelope('order.refund', 4, { clientRefundId: randomUUID(), orderId: sale.id, ...await openSession(),
    cashierRef: 'superadmin', createdAt: new Date().toISOString(), lines: [], shippingMinor: 0, adjustmentMinor: totalMinor, destination: 'original_method',
    reason: 'Returned at till', totalMinor, ...more });

  it('(12) a till refund of card B in flight lets a refund of card A wait, and both are paid once', async () => {
    const [{ sale, a: b, b: a }, reached, held] = [await twoCards(), gate(), gate()];
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => { reached.open(); await held.opened; return pay(pi, amount, key); });
    const till = post(await tillRefund(sale, 300));
    await reached.opened;
    const office = refund(a);
    try { await waiting(); } finally { held.open(); }
    expect(await till).toMatchObject({ status: 'applied' });
    await office;
    expect(posts()).toEqual([[b.pi, 300], [a.pi, 300]]);
    expect(await brief(sale)).toEqual([[b.id, 300, 'Settled'], [a.id, 300, 'Settled']]);
  });

  it.each(['card A', 'both cards'])('(12) the till waits for the order while the office holds both cards and refunds %s', async which => {
    const [{ sale, a: b, b: a }, reached, held] = [await twoCards(), gate(), gate()];
    const command = await tillRefund(sale, 300);
    fake.listRefunds.mockImplementationOnce(async pi => { reached.open(); await held.opened; return list(pi); });
    const office = which === 'card A' ? refund(a) : refundItems(sale, a, 3);
    await reached.opened;
    const till = post(command);
    try { await waiting(); } finally { held.open(); }
    await office;
    if (which === 'card A') {
      expect(await till).toMatchObject({ status: 'applied' });
      expect(posts()).toEqual([[a.pi, 300], [b.pi, 300]]);
      expect(await brief(sale)).toEqual([[a.id, 300, 'Settled'], [b.id, 300, 'Settled']]);
    } else {
      expect(await till).toMatchObject({ status: 'rejected' });
      expect(posts()).toEqual([[a.pi, 2000], [b.pi, 1000]]);
      expect(await brief(sale)).toEqual([[a.id, 2000, 'Settled'], [b.id, 1000, 'Settled']]);
    }
  });

  it('(13, 14) after the stop only the found refund counts in the reports, and the till still has to confirm it', async () => {
    const session = await openSession();
    const { sale, a: card } = await cardSale(session);
    const [from, to] = [-1, 1].map(hours => new Date(Date.now() + hours * 3_600_000).toISOString());
    const report = () => get(`reports/sales/v4?${new URLSearchParams({ timezone: 'UTC', registerId: session.registerId, from, to })}`);
    const shift = async () => (await get(`registers/${session.registerId}`)).session;
    atStripe(card.pi, 500);
    await run(sale);
    const before = [await report(), await shift()];
    expect(before).toMatchObject([{ refunds: { count: 1, totalMinor: 500 }, orders: { count: 1, salesMinor: 2000 } }, { expected: { cash: 5000 } }]);
    await refund(card);
    expect(await reasons(sale)).toEqual([stopped('5.00')]);
    expect([await report(), await shift()]).toEqual(before);
    expect((await post(await tillRefund(sale, 300))).error).toMatchObject({ code: 'found_refunds_unconfirmed', data: { foundRefundsMinor: 500 } });
    expect(posts()).toEqual([]);
  });

  it('(15) a found refund confirmed at the till still stops the first refund in the admin', async () => {
    const { sale, a: card } = await cardSale();
    atStripe(card.pi, 500);
    expect(await post(await tillRefund(sale, 300, { foundRefundsMinor: 500 }))).toMatchObject({ status: 'applied' });
    for (const paid of [1, 2]) { await ageMarks(sale, 31); await refund(card, 200); expect(posts()).toHaveLength(paid); }
    expect(await reasons(sale)).toEqual([stopped('5.00')]);
  });

  it('(16, 20) a found refund that failed at Stripe stops nothing, and its note says the money did not arrive', async () => {
    const { sale, a, b } = await twoCards();
    const pending = [atStripe(a.pi, 500, { status: 'pending' }), atStripe(b.pi, 500, { status: 'pending' })];
    await run(sale);
    for (const entry of pending) entry.status = 'failed';
    await refund(a);
    expect(posts()).toEqual([[a.pi, 300]]);
    expect(new Set(await brief(sale))).toEqual(new Set([[a.id, 500, 'Failed'], [b.id, 500, 'Failed'], [a.id, 300, 'Settled']]));
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => atStripe(pi, amount, { status: 'pending', metadata: { tally_refund_key: key } }));
    expect(await post(await tillRefund(sale, 200))).toMatchObject({ status: 'applied' });
    stripe.at(-1)!.status = 'failed';
    await run(sale);
    const notes = (await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { history { items { type data } } } }'), { id: sale.id })).order.history.items.map((entry: { data: { note?: string } }) => entry.data.note).filter((note?: string) => note?.includes('was observed failed'));
    expect(notes).toHaveLength(3);
    for (const { id } of pending) expect(notes).toContainEqual(expect.stringMatching(new RegExp(`${id} .*\\(failed\\)\\. The money did not reach the customer\\. Check it in Stripe\\.$`)));
    expect(notes).toContainEqual(expect.stringMatching(new RegExp(`${stripe.at(-1)!.id} .*\\(failed\\)\\. Its units stay refunded; retry the refund or pay the customer another way\\.$`)));
  });

  it('(17) a dashboard refund of the whole payment is named first; after that nothing is left to refund', async () => {
    const { sale, a: card } = await cardSale();
    atStripe(card.pi, 2000);
    await refund(card);
    expect(await reasons(sale)).toEqual([stopped('20.00')]);
    expect(await refund(card)).toEqual({ errorCode: 'REFUND_AMOUNT_ERROR' });
    expect(posts()).toEqual([]);
  });

  it('(18, 19) without a found refund it takes one list and one refund at Stripe; a refund of the cash payment takes none', async () => {
    const { sale, a: card } = await cardSale();
    await refund(card);
    expect(await brief(sale)).toEqual([[card.id, 300, 'Settled']]);
    expect([fake.listRefunds.mock.calls.length, posts().length]).toEqual([1, 1]);
    const mixed = await sell([['cash', 1000], ['card', 1000]]);
    atStripe(mixed.cards[0].pi, 500);
    await refund(mixed.cash!);
    expect(await brief(mixed)).toEqual([[mixed.cash!.id, 300, 'Settled']]);
    expect(fake.listRefunds).not.toHaveBeenCalled();
  });

  // Vendure's dashboard sends one refundOrder mutation for each ticked payment, one after the other, and goes on after a Failed one.
  it.each([[2, 0], [2, 1], [3, 2]])('(24, 25) one mutation for each of %i cards, the refund made in Stripe on card index %i: all are stopped; 31 seconds later all are paid', async (count, found) => {
    const sale = await sell([['card', 1000], ['card', 2000], ['card', 1000]].slice(0, count) as Array<['card', number]>);
    atStripe(sale.cards[found].pi, 500);
    for (const card of sale.cards) await refund(card, 500);
    expect((await brief(sale)).filter(([, , state]) => state === 'Failed')).toEqual(sale.cards.map(card => [card.id, 500, 'Failed']));
    expect(await reasons(sale)).toEqual(sale.cards.map(() => stopped('5.00')));
    expect(posts()).toEqual([]);
    await ageMarks(sale, 31);
    for (const card of sale.cards) await refund(card, 500);
    expect(posts()).toEqual(sale.cards.map(card => [card.pi, 500]));
    expect((await brief(sale)).slice(-count)).toEqual(sale.cards.map(card => [card.id, 500, 'Settled']));
  });

  it('(26) two refunds in one document are both stopped', async () => {
    const { sale, a, b } = await twoCards();
    atStripe(a.pi, 500);
    const input = (card: Paid) => ({ paymentId: card.encoded, amount: 300, reason: 'Back office', shipping: 0, adjustment: 0 });
    await adminClient.query(parse(`mutation Both($a: RefundOrderInput!, $b: RefundOrderInput!) {
      a: refundOrder(input: $a) { ... on Refund { id } } b: refundOrder(input: $b) { ... on Refund { id } } }`), { a: input(a), b: input(b) });
    expect(await brief(sale)).toEqual([[a.id, 500, 'Settled'], [a.id, 300, 'Failed'], [b.id, 300, 'Failed']]);
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00')]);
    expect(posts()).toEqual([]);
  });

  it('(27) a request that begins after the mark is written and before it is committed, and looks after the commit, is stopped too', async () => {
    const { sale, a: card } = await cardSale();
    atStripe(card.pi, 500);
    const [marked, commit, began, look] = [gate(), gate(), gate(), gate()];
    onFailed = async () => { onFailed = async () => undefined; marked.open(); await commit.opened; };
    const first = refund(card);
    await marked.opened;
    const reconciler = server.app.get(PendingRefundReconciler);
    const real = reconciler.lookBeforeLock.bind(reconciler);
    const spy = vi.spyOn(reconciler, 'lookBeforeLock').mockImplementationOnce(async (...args) => { began.open(); await look.opened; return real(...args); });
    try {
      const second = refund(card);
      await began.opened;
      commit.open();
      await first;
      look.open();
      await second;
    } finally { commit.open(); look.open(); spy.mockRestore(); }
    expect(await brief(sale)).toEqual([[card.id, 500, 'Settled'], [card.id, 300, 'Failed'], [card.id, 300, 'Failed']]);
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00')]);
    expect(posts()).toEqual([]);
  });

  it('(28) each stop starts the 30 seconds again', async () => {
    const { sale, a: card } = await cardSale();
    atStripe(card.pi, 500);
    for (const seconds of [0, 20, 20]) {
      await ageMarks(sale, seconds);
      await refund(card);
      expect(posts()).toEqual([]);
    }
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00'), stopped('5.00')]);
    await ageMarks(sale, 31);
    await refund(card);
    expect(posts()).toEqual([[card.pi, 300]]);
  });

  it('(29) a request that looked at an old mark, and waited while another stop wrote it again, is stopped too', async () => {
    const [{ sale, a: card }, marked, commit] = [await cardSale(), gate(), gate()];
    atStripe(card.pi, 500);
    await refund(card);
    const found = String((await rows(sale))[0].id);
    const look = vi.spyOn(server.app.get(PendingRefundReconciler) as unknown as { seenInAdmin(): Promise<Set<string>> }, 'seenInAdmin');
    try {
      fake.listRefunds.mockImplementationOnce(async pi => { await ageMarks(sale, 31); return list(pi); });
      onFailed = async () => { onFailed = async () => undefined; marked.open(); await commit.opened; };
      const second = refund(card);
      await Promise.race([marked.opened, second]);
      const beforeThird = look.mock.results.length;
      const third = refund(card);
      try {
        await waiting();
        // This fails if the third request looks after waiting for the order (app#1399, ADR 0015 decision 7).
        const results = await Promise.all(look.mock.results.map(({ value }) => value));
        expect(results[0]).toEqual(new Set());
        expect(results.length).toBeGreaterThan(beforeThird);
        expect(results.at(-1)).toEqual(new Set([found]));
      } finally { commit.open(); }
      await Promise.all([second, third]);
    } finally { look.mockRestore(); }
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00'), stopped('5.00')]);
    expect(posts()).toEqual([]);
    await ageMarks(sale, 31);
    await refund(card);
    expect(posts()).toEqual([[card.pi, 300]]);
  });

  it('(30) a mark that is old by the time it is committed does not count for a request that looked before the commit', async () => {
    const [{ sale, a: card }, marked, commit] = [await cardSale(), gate(), gate()];
    atStripe(card.pi, 500);
    await run(sale);
    onFailed = async ctx => { onFailed = async () => undefined; await ageMarks(sale, 31, ctx); marked.open(); await commit.opened; };
    const first = refund(card);
    await Promise.race([marked.opened, first]);
    const look = vi.spyOn(server.app.get(PendingRefundReconciler) as unknown as { seenInAdmin(): Promise<Set<string>> }, 'seenInAdmin');
    try {
      const second = refund(card);
      try {
        await waiting();
        expect(await look.mock.results[0].value).toEqual(new Set());
      } finally { commit.open(); }
      await Promise.all([first, second]);
    } finally { look.mockRestore(); }
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00')]);
    expect(posts()).toEqual([]);
  });

  it.each(['"not a date"', '5', '{}', '"2026-13-45T00:00:00Z"', '"infinity"', '"2020-01-01"', 'one hour in the future',
    '"2026-02-30T00:00:00Z"', '"2026-04-31T00:00:00+00:00"', '"2026-01-01T00:00:00+20:00"'])('(31) the mark %s does not count: stopped and marked new; 31 seconds later paid', async mark => {
    const { sale, a: card } = await cardSale();
    atStripe(card.pi, 500);
    await run(sale);
    await setMark(sale, mark.startsWith('one hour') ? JSON.stringify(new Date(Date.now() + 3_600_000).toISOString()) : mark);
    await refund(card);
    expect(await reasons(sale)).toEqual([stopped('5.00')]);
    const written = (await rows(sale))[0].metadata.tallySeenInAdminAt;
    expect(written).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Math.abs(Date.now() - Date.parse(written))).toBeLessThan(60_000);
    expect(posts()).toEqual([]);
    await ageMarks(sale, 31);
    await refund(card);
    expect(posts()).toEqual([[card.pi, 300]]);
  });

  it("(32) another order's mark that is no date does not touch this order's refund", async () => {
    const [{ sale: other, a: otherCard }, { sale, a: card }] = [await cardSale(), await cardSale()];
    atStripe(otherCard.pi, 500);
    atStripe(card.pi, 500);
    await run(other);
    await setMark(other, '"not a date"');
    const before = await rows(other);
    await refund(card);
    expect(await reasons(sale)).toEqual([stopped('5.00')]);
    await ageMarks(sale, 31);
    await refund(card);
    expect(posts()).toEqual([[card.pi, 300]]);
    expect(await rows(other)).toEqual(before);
  });

  it.each(['2026-01-01T05:45:00+05:45', '2026-01-01T00:00:00Z', '2024-02-29T12:00:00.123456-03:30'])('(33) the old mark %s counts: paid at once', async mark => {
    const { sale, a: card } = await cardSale();
    atStripe(card.pi, 500);
    await run(sale);
    await setMark(sale, JSON.stringify(mark));
    await refund(card);
    expect(await brief(sale)).toEqual([[card.id, 500, 'Settled'], [card.id, 300, 'Settled']]);
    expect(posts()).toEqual([[card.pi, 300]]);
  });

  it('(34) a change of the order that looked at an old mark, and waited while a stop wrote it again, pays nothing', async () => {
    const [{ sale, a: card }, marked, commit] = [await cardSale(), gate(), gate()];
    atStripe(card.pi, 500);
    await refund(card);
    const found = String((await rows(sale))[0].id);
    await connection.rawConnection.query(`UPDATE "order" SET state = 'Modifying' WHERE id = $1`, [decode(sale.id)]);
    const look = vi.spyOn(server.app.get(PendingRefundReconciler) as unknown as { seenInAdmin(): Promise<Set<string>> }, 'seenInAdmin');
    try {
      fake.listRefunds.mockImplementationOnce(async pi => { await ageMarks(sale, 31); return list(pi); });
      onFailed = async () => { onFailed = async () => undefined; marked.open(); await commit.opened; };
      const second = refund(card);
      await Promise.race([marked.opened, second]);
      const beforeThird = look.mock.results.length;
      const third = adminClient.query(parse(`mutation Modify($input: ModifyOrderInput!) { modifyOrder(input: $input) {
        ... on Order { state totalWithTax } ... on ErrorResult { errorCode message } } }`), { input: { dryRun: false, orderId: sale.id,
        surcharges: [{ description: 'Less', price: -300, priceIncludesTax: true }], refunds: [{ paymentId: card.encoded, amount: 300, reason: 'Less' }] } });
      try {
        await waiting();
        // This fails if modifyOrder looks after waiting for the order (app#1399, ADR 0015 decision 7).
        const results = await Promise.all(look.mock.results.map(({ value }) => value));
        expect(results.length).toBeGreaterThan(beforeThird);
        expect(results.at(-1)).toEqual(new Set([found]));
      } finally { commit.open(); }
      expect((await Promise.all([second, third]))[1].modifyOrder).toEqual({ state: 'Modifying', totalWithTax: 1700 });
    } finally { look.mockRestore(); }
    expect(await brief(sale)).toEqual([[card.id, 500, 'Settled'], [card.id, 300, 'Failed'], [card.id, 300, 'Failed'], [card.id, 300, 'Failed']]);
    expect(await reasons(sale)).toEqual([stopped('5.00'), stopped('5.00'), stopped('5.00')]);
    expect(posts()).toEqual([]);
  });
});
