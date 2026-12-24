import { randomUUID } from 'node:crypto';
import { EventBus, HistoryService, Logger, Refund, RefundEvent, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Sale = { id: string; pi: string; paymentId: string; lines: Array<{ id: string; quantity: number }> };
type SaleOptions = { cashMinor?: number; createdAt?: string; session?: object; before?: (pi: string) => void };
const MINUTE = 60;
const RECONCILE = 'mutation Run($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { id state checked needsAttention } }';

const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { opened, open }; };

// ADR 0015 decisions 1 to 3. One mug costs 1000 with tax. The row numbers are those of the combination table in the PR.
describe('Stripe refunds that no Refund row stands for (#1294)', () => {
  const stripe: StripeRefund[] = [];
  const intents = new Map<string, StripePaymentIntent>();
  const fake = {
    retrievePaymentIntent: vi.fn(async (pi: string) => intents.get(pi)!),
    /* Newest first, as Stripe lists them. */ listRefunds: vi.fn(async (pi: string) => ({ object: 'list' as const, has_more: false, data: stripe.filter(entry => entry.payment_intent === pi).reverse() })),
    listRefundsSince: vi.fn(async (createdGte: number) => ({ object: 'list' as const, has_more: false, data: stripe.filter(entry => entry.created! >= createdGte).reverse() })),
    listDisputes: vi.fn(async () => ({ object: 'list' as const, has_more: false, data: [] })),
    createRefund: vi.fn(async (pi: string, amount: number, key: string) => atStripe(pi, amount, { key })),
  };
  const clientFor = () => fake as unknown as StripeTerminalClient;
  // One handler per server: Vendure's init binds it to that server's database.
  const override = () => ({ paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const environment = createPluginTestEnvironment(override());
  const { server, adminClient, variantIds, serviceIds, decode, encode } = environment;
  const published: string[] = [];
  let connection: TransactionalConnection;
  let reconciler: PendingRefundReconciler;
  let base: string;

  const seconds = () => Math.floor(Date.now() / 1000);
  function atStripe(pi: string, amount: number, { key, age = 5 * MINUTE, ...more }: Partial<StripeRefund> & { key?: string; age?: number } = {}) {
    const refund: StripeRefund = { object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount, status: 'succeeded', currency: 'eur',
      created: seconds() - age, payment_intent: pi, metadata: key ? { tally_refund_key: key } : {}, ...more };
    stripe.push(refund);
    return refund;
  }
  const headers = () => ({ 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` });
  const send = (command: unknown) => fetch(`${base}/tally/v1/commands`, { method: 'POST', headers: headers(), body: JSON.stringify({ commands: [command] }) });
  async function ok(response: Response) { expect(response.status).toBe(200); return response.json(); }
  const post = async (command: unknown): Promise<CommandResult> => (await ok(await send(command))).results[0];
  const envelope = <Payload>(type: string, payload: Payload) => ({
    id: randomUUID(), type, version: 1, createdAt: new Date().toISOString(), deviceId: 'found-till', attempt: 1, payload });
  async function openSession(session = { registerId: randomUUID(), sessionId: randomUUID() }) {
    expect(await post(envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 5000 }))).toMatchObject({ status: 'applied' });
    return session;
  }
  async function cardSale({ cashMinor = 0, createdAt = new Date().toISOString(), session = {}, before }: SaleOptions = {}): Promise<Sale> {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    const [clientPaymentId, pi, amountMinor] = [randomUUID(), 'pi_' + randomUUID().replaceAll('-', ''), 1000 - cashMinor];
    intents.set(pi, { object: 'payment_intent', id: pi, status: 'succeeded', amount: amountMinor, amount_capturable: 0, amount_received: amountMinor,
      currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId } });
    before?.(pi);
    const result = await post({ ...command, version: 10, createdAt, payload: { ...command.payload, ...session, createdAt, payments: [
      { clientPaymentId, method: 'external', methodId: 'stripe-terminal', amountMinor, reference: pi },
      ...(cashMinor ? [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: cashMinor }] : [])] } });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const { order } = await adminClient.query(parse(`query Order($id: ID!) { order(id: $id) {
      id lines { id quantity } payments { id state amount transactionId } } }`), { id: result.serverRefs!.orderId });
    const payment = order.payments.find((row: { transactionId: string }) => row.transactionId === pi);
    expect(payment).toMatchObject({ state: 'Settled', amount: amountMinor });
    fake.listRefunds.mockClear();
    return { id: order.id, pi, paymentId: decode(payment.id), lines: order.lines };
  }
  const run = async (sale: Sale): Promise<Array<{ id: string; state: string }>> => (await adminClient.query(parse(RECONCILE), { orderId: sale.id })).tallyReconcilePendingRefunds;
  /** Every Refund row of the order, as the database holds it. */
  const rows = async (sale: Sale) => connection.rawConnection.getRepository(Refund).find({
    where: { payment: { order: { id: decode(sale.id) } } }, relations: ['lines'], order: { id: 'ASC' } });
  const brief = async (sale: Sale) => (await rows(sale)).map(row => [row.total, row.state, row.transactionId]);
  async function notes(sale: Sale) {
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { history { items { type data isPublic } } } }'), { id: sale.id });
    const entries = (order.history.items as Array<{ type: string; data: { note: string }; isPublic: boolean }>).filter(entry => entry.type === 'ORDER_NOTE');
    expect(entries.every(entry => !entry.isPublic)).toBe(true);
    return entries.map(entry => entry.data.note);
  }
  const events = (refund: StripeRefund) => published.filter(id => id === refund.id).length;
  async function warnings(work: () => Promise<unknown>) {
    const warn = vi.spyOn(Logger, 'warn');
    try { await work(); return warn.mock.calls.map(([message]) => message); } finally { warn.mockRestore(); }
  }
  const made = (refund: StripeRefund) => new Date(refund.created! * 1000).toISOString();
  const noteOf = (sale: Sale, refund: StripeRefund, money: string) => `${money} of card payment ${sale.pi} was refunded in Stripe on ${
    made(refund).slice(0, 16).replace('T', ' ')} UTC. It is recorded here now. No items were returned and no stock was changed.`;
  const tillRefund = async (sale: Sale, totalMinor: number, withItems = false) =>
    envelope('order.refund', { clientRefundId: randomUUID(), orderId: sale.id, ...await openSession(), cashierRef: 'found-cashier', createdAt: new Date().toISOString(),
      lines: withItems ? sale.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })) : [],
      shippingMinor: 0, adjustmentMinor: withItems ? 0 : totalMinor, destination: 'original_method', reason: 'Returned at till', totalMinor });
  /** Stripe makes the next refund, and its answer is lost. */
  const loseAnswer = () => fake.createRefund.mockImplementationOnce(async (pi, amount, key) => {
    atStripe(pi, amount, { key, age: 120 * MINUTE });
    throw new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
  });
  const stock = async () => (await connection.rawConnection.query('SELECT sum("stockOnHand")::int AS n FROM stock_level WHERE "productVariantId" = $1', [serviceIds.mug[0]]))[0].n;
  const orderRow = async (sale: Sale) => (await connection.rawConnection.query('SELECT xmin::text AS version, "updatedAt" FROM "order" WHERE id = $1', [decode(sale.id)]))[0];

  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse('mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }'), { input: {
      code: 'stripe-terminal', enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Terminal', description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_found' }, { name: 'locationId', value: 'tml_test' }] } } });
    connection = server.app.get(TransactionalConnection);
    reconciler = server.app.get(PendingRefundReconciler);
    reconciler.clientFor = clientFor;
    server.app.get(OrderCreateService).clientFor = clientFor;
    server.app.get(EventBus).registerBlockingEventHandler({ id: 'found-refund-events', event: RefundEvent,
      handler: event => { if (event.type === 'created') published.push(event.refund.transactionId!); } });
    base = await server.app.getUrl();
  });
  afterAll(() => server.destroy());
  beforeEach(() => { stripe.length = 0; vi.clearAllMocks(); });

  it('(1) a refund made in the Stripe dashboard gets one Settled row and a note, and no stock moves', async () => {
    const sale = await cardSale();
    const [before, version] = [await stock(), await orderRow(sale)];
    const refund = atStripe(sale.pi, 300);
    const answer = await run(sale);
    const [row, ...others] = await rows(sale);
    expect([row, ...others]).toMatchObject([{ total: 300, state: 'Settled', reason: 'Refunded in Stripe', method: 'stripe-terminal', transactionId: refund.id,
      items: 0, shipping: 0, adjustment: 0, lines: [] }]);
    expect(row.metadata).toEqual({ stripeRefundId: refund.id, stripeRefundStatus: 'succeeded', stripeCreatedAt: made(refund), tallyFoundAtStripe: expect.any(String) });
    expect(Math.abs(Date.parse(row.metadata.tallyFoundAtStripe) - Date.now())).toBeLessThan(60_000);
    expect(answer).toEqual([{ id: encode(row.id), state: 'Settled', checked: true, needsAttention: false }]);
    expect(await notes(sale)).toEqual([noteOf(sale, refund, '3.00')]);
    expect(await stock()).toBe(before);
    expect(events(refund)).toBe(1);
    // The Order row was written back, so a transaction above READ COMMITTED that read it earlier fails.
    expect(await orderRow(sale)).toEqual({ version: expect.not.stringMatching(`^${version.version}$`), updatedAt: version.updatedAt });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  ['pending', 'requires_action'].forEach(status => ['succeeded', 'failed'].forEach(later =>
    it(`(3, 4) a ${status} refund is recorded Pending, and a later ${later} moves the same row`, async () => {
      const sale = await cardSale();
      const refund = atStripe(sale.pi, 300, { status });
      expect(await run(sale)).toMatchObject([{ state: 'Pending', checked: true }]);
      expect(await brief(sale)).toEqual([[300, 'Pending', refund.id]]);
      expect(await notes(sale)).toEqual([expect.stringMatching(new RegExp(`^A refund of 3\\.00 of card payment ${sale.pi} was ordered in Stripe on `))]);
      refund.status = later;
      const state = later === 'failed' ? 'Failed' : 'Settled';
      expect(await run(sale)).toMatchObject([{ state }]);
      expect(await run(sale)).toEqual([]);
      expect(await brief(sale)).toEqual([[300, state, refund.id]]);
      expect(events(refund)).toBe(1);
    })));

  it('(5, 6, 11) failed, canceled, unknown and foreign refunds get no row; the last two warn', async () => {
    const sale = await cardSale();
    for (const status of ['failed', 'canceled']) atStripe(sale.pi, 300, { status });
    expect(await warnings(() => run(sale))).toEqual([]);
    const odd = [atStripe(sale.pi, 100, { status: 'reversed' }), atStripe(sale.pi, 100, { currency: 'usd' }), atStripe(sale.pi, 100, { currency: undefined })];
    const logged = await warnings(() => run(sale));
    expect(logged).toHaveLength(3);
    for (const { id } of odd) expect(logged).toContainEqual(expect.stringContaining(id));
    const precision = reconciler.moneyPrecision;
    reconciler.moneyPrecision = () => 3;
    const good = atStripe(sale.pi, 100);
    try { expect(await warnings(() => run(sale))).toContainEqual(expect.stringContaining(good.id)); } finally { reconciler.moneyPrecision = precision; }
    expect([await rows(sale), await notes(sale)]).toEqual([[], []]);
  });

  it('(7, 8) a till refund is left to the till for 24 hours; a key that only looks like one is not', async () => {
    const sale = await cardSale();
    atStripe(sale.pi, 300, { key: `tally-refund-any-text-${sale.pi}-${sale.paymentId}`, age: 24 * 60 * MINUTE - MINUTE });
    expect([await run(sale), await rows(sale)]).toEqual([[], []]);
    const start = atStripe(sale.pi, 100, { key: `tally-refund-${randomUUID()}-${sale.pi}`, age: 6 * MINUTE });
    const other = atStripe(sale.pi, 200, { key: `tally-refund-${randomUUID()}-${sale.pi}-1${sale.paymentId}` });
    await run(sale);
    expect((await brief(sale)).sort()).toEqual([[100, 'Settled', start.id], [200, 'Settled', other.id]]);
  });

  it.each(['', '-failed1'])('(9) an admin refund whose row was lost (key suffix "%s") is recorded an hour after Stripe made it', async suffix => {
    const sale = await cardSale();
    const refund = atStripe(sale.pi, 300, { key: `tally-refund-${sale.pi}-${sale.paymentId}-0-300${suffix}`, age: 59 * MINUTE });
    expect(await run(sale)).toEqual([]);
    refund.created = undefined; // No date: taken for young.
    expect(await run(sale)).toEqual([]);
    refund.created = seconds() - 61 * MINUTE;
    await run(sale);
    expect(await brief(sale)).toEqual([[300, 'Settled', refund.id]]);
  });

  it('(10) refunds above the payment: the older gets a row, the other one note', async () => {
    const sale = await cardSale();
    const late = atStripe(sale.pi, 600, { age: MINUTE });
    const old = atStripe(sale.pi, 700, { age: 9 * MINUTE });
    expect(await run(sale)).toHaveLength(1);
    const expected = [noteOf(sale, old, '7.00'), `Stripe's refund ${late.id} is not recorded here: its 6.00 EUR would take the refunds of card payment ${
      sale.pi} above the 10.00 EUR that was paid. Check the payment in Stripe.`];
    expect((await notes(sale)).sort()).toEqual(expected.sort());
    expect(await run(sale)).toEqual([]);
    expect(await brief(sale)).toEqual([[700, 'Settled', old.id]]);
    expect(await notes(sale)).toHaveLength(2);
  });

  it('(12) nothing is recorded from a list Stripe cut off', async () => {
    const sale = await cardSale();
    const refund = atStripe(sale.pi, 300);
    fake.listRefunds.mockResolvedValueOnce({ object: 'list', has_more: true, data: [refund] });
    expect(await warnings(() => run(sale))).toEqual([expect.stringContaining('more than 100 refunds')]);
    expect(await rows(sale)).toEqual([]);
  });

  it.each([[2, 1000], [13, 300]])('(%i) a refund of %i of 1000 gets one Settled row, and a second run adds nothing', async (_row, amount) => {
    const sale = await cardSale();
    const refund = atStripe(sale.pi, amount);
    expect(await run(sale)).toHaveLength(1);
    expect(await run(sale)).toEqual([]);
    expect(await brief(sale)).toEqual([[amount, 'Settled', refund.id]]);
    expect([(await notes(sale)).length, events(refund)]).toEqual([1, 1]);
  });

  it('(14) two runs at once add one row', async () => {
    const [sale, reached, held] = [await cardSale(), gate(), gate()];
    const refund = atStripe(sale.pi, 300);
    const list = fake.listRefunds.getMockImplementation()!;
    fake.listRefunds.mockImplementationOnce(async pi => { reached.open(); await held.opened; return list(pi); });
    const first = run(sale);
    await reached.opened;
    try { expect(await run(sale)).toEqual([]); } finally { held.open(); }
    expect(await first).toHaveLength(1);
    expect(await brief(sale)).toEqual([[300, 'Settled', refund.id]]);
    expect(events(refund)).toBe(1);
  });

  it('(15) an uncertain refund settled by hand under another reference gets no second row', async () => {
    const sale = await cardSale();
    loseAnswer();
    // Only ids are asked for: reading `state` would reconcile the row.
    const { refundOrder } = await adminClient.query(parse('mutation Refund($input: RefundOrderInput!) { refundOrder(input: $input) { ... on Refund { id } } }'),
      { input: { paymentId: encode(sale.paymentId), amount: 300, shipping: 0, adjustment: 0, reason: 'Back office' } });
    await adminClient.query(parse('mutation Settle($id: ID!) { settleRefund(input: { id: $id, transactionId: "BANK-1" }) { ... on Refund { id } } }'), { id: refundOrder.id });
    expect(stripe).toHaveLength(1);
    expect(await run(sale)).toEqual([]);
    expect(await brief(sale)).toEqual([[300, 'Settled', 'BANK-1']]);
  });

  it('a refund that failed at Stripe takes up none of the payment', async () => {
    const sale = await cardSale();
    const failed = atStripe(sale.pi, 1000, { status: 'pending', age: 9 * MINUTE });
    await run(sale);
    failed.status = 'failed';
    await run(sale);
    const paid = atStripe(sale.pi, 1000);
    await run(sale);
    expect(await brief(sale)).toEqual([[1000, 'Failed', failed.id], [1000, 'Settled', paid.id]]);
  });

  it('a row that names its Stripe refund only in its metadata stands for it', async () => {
    const sale = await cardSale();
    const refund = atStripe(sale.pi, 300);
    await run(sale);
    const [row] = await rows(sale);
    await connection.rawConnection.getRepository(Refund).update(row.id, { transactionId: 'BANK-2' });
    expect(row.metadata).toMatchObject({ stripeRefundId: refund.id });
    expect(row.metadata).not.toHaveProperty('tallyRefundKey');
    expect(await run(sale)).toEqual([]);
    expect(await brief(sale)).toEqual([[300, 'Settled', 'BANK-2']]);
  });

  it('(16) on a split sale only the card payment gets the row', async () => {
    const sale = await cardSale({ cashMinor: 400 });
    const refund = atStripe(sale.pi, 300);
    await run(sale);
    expect((await rows(sale)).map(row => [String(row.paymentId), row.total, row.transactionId])).toEqual([[sale.paymentId, 300, refund.id]]);
    expect(fake.listRefunds.mock.calls).toEqual([[sale.pi]]);
  });

  it('(17) a refund made before the sale reached Vendure gets a row, and one above the payment its note', async () => {
    const early: StripeRefund[] = [];
    const sale = await cardSale({ before: pi => early.push(atStripe(pi, 300, { age: 9 * MINUTE }), atStripe(pi, 900)) });
    expect(await rows(sale)).toEqual([]);
    expect(await notes(sale)).toEqual([expect.stringContaining(early[1].id)]);
    await run(sale);
    expect(await brief(sale)).toEqual([[300, 'Settled', early[0].id]]);
    expect(await notes(sale)).toContainEqual(expect.stringContaining(`${early[1].id} is not recorded here`));
  });

  it('(19) a run while a till refund of the payment is paid but not committed doubles nothing', async () => {
    const [sale, paid, held] = [await cardSale(), gate(), gate()];
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => { const refund = atStripe(pi, amount, { key }); paid.open(); await held.opened; return refund; });
    const till = post(await tillRefund(sale, 200));
    await paid.opened;
    const dashboard = atStripe(sale.pi, 300);
    try { expect(await run(sale)).toEqual([]); } finally { held.open(); }
    expect(await till).toMatchObject({ status: 'applied' });
    await run(sale);
    expect(await brief(sale)).toEqual([[200, 'Settled', stripe[0].id], [300, 'Settled', dashboard.id]]);
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
  });

  it('(20) a till refund whose transaction rolled back is still adopted by the till, with its items and session', async () => {
    const sale = await cardSale();
    const command = await tillRefund(sale, 1000, true);
    loseAnswer();
    expect((await send(command)).status).toBe(503);
    expect([await run(sale), await rows(sale)]).toEqual([[], []]);
    expect(await post(command)).toMatchObject({ status: 'applied' });
    expect(await rows(sale)).toMatchObject([{ total: 1000, state: 'Settled', transactionId: stripe[0].id, lines: [{ quantity: 1 }],
      metadata: { tallySessionId: command.payload.sessionId } }]);
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
  });

  it('(21) a till refund records what Stripe has first, and doubles nothing', async () => {
    const sale = await cardSale();
    const refund = atStripe(sale.pi, 300);
    await post(await tillRefund(sale, 200));
    expect(await brief(sale)).toContainEqual([300, 'Settled', refund.id]);
    await run(sale);
    const ids = (await rows(sale)).filter(row => row.state !== 'Failed').map(row => row.transactionId);
    expect(ids.sort()).toEqual(stripe.map(entry => entry.id).sort());
  });

  it('(22) an order read records nothing and asks Stripe no more than before; the scheduled task records', async () => {
    const sale = await cardSale();
    const calls = () => fake.listRefunds.mock.calls.filter(([pi]) => pi === sale.pi).length;
    const read = () => adminClient.query(parse('query Order($id: ID!) { order(id: $id) { payments { refunds { id state } } } }'), { id: sale.id });
    const refund = atStripe(sale.pi, 300);
    await read();
    expect(calls()).toBe(0);
    // With a Pending row the read asks Stripe once, as before, and still leaves the other refund alone.
    refund.status = 'pending';
    await run(sale);
    fake.listRefunds.mockClear();
    const other = atStripe(sale.pi, 200);
    await read();
    expect(calls()).toBe(1);
    expect(await brief(sale)).toEqual([[300, 'Pending', refund.id]]);
    await reconciler.reconcileDue(25);
    expect(calls()).toBe(2);
    expect(await brief(sale)).toEqual([[300, 'Pending', refund.id], [200, 'Settled', other.id]]);
  });

  it('(23) the store report falls on the day it is recorded; the day of the sale, the drawer and the shift stay', async () => {
    const session = await openSession();
    const createdAt = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const sale = await cardSale({ createdAt, session });
    const get = async (path: string) => ok(await fetch(`${base}/tally/v1/${path}`, { headers: headers() }));
    const report = (day: string) => get(`reports/sales/v4?${new URLSearchParams({ timezone: 'UTC', registerId: session.registerId,
      from: `${day}T00:00:00.000Z`, to: new Date(Date.parse(day) + 24 * 3_600_000).toISOString() })}`);
    const shift = async () => (await get(`registers/${session.registerId}`)).session;
    const [saleDay, figures] = [await report(createdAt.slice(0, 10)), await shift()];
    expect(figures.expected).toMatchObject({ cash: 5000 });
    expect(saleDay.byDay).toMatchObject([{ salesMinor: 1000, refundsMinor: 0 }]);
    atStripe(sale.pi, 300, { age: 23 * 60 * MINUTE });
    await run(sale);
    // Postgres turns the stored local time into the UTC day, as the report does: TypeORM's date depends on the zone this test runs in (#1330).
    const [{ day }] = await connection.rawConnection.query(`SELECT to_char("createdAt" AT TIME ZONE current_setting('TimeZone') AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
      FROM refund WHERE "paymentId" = $1`, [sale.paymentId]);
    expect(await report(day)).toMatchObject({ refunds: { count: 1, totalMinor: 300 }, byDay: [{ salesMinor: 0, refundsMinor: 300 }] });
    expect(await report(createdAt.slice(0, 10))).toEqual(saleDay);
    expect((await shift()).expected).toEqual(figures.expected);
  });

  it('a recording that fails half way leaves nothing behind, and the till refund goes on', async () => {
    const sale = await cardSale();
    const refund = atStripe(sale.pi, 300);
    const committed: string[] = [];
    const subscription = server.app.get(EventBus).ofType(RefundEvent).subscribe(event => { committed.push(event.refund.transactionId!); });
    const service = server.app.get(HistoryService);
    const write = service.createHistoryEntryForOrder.bind(service);
    const history = vi.spyOn(service, 'createHistoryEntryForOrder').mockImplementation(async (args, isPublic) =>
      args.type === 'ORDER_NOTE' ? Promise.reject(new Error('no history for sk_test_found')) : write(args, isPublic));
    try {
      const logged = await warnings(async () => expect(await run(sale)).toEqual([]));
      expect(logged).toEqual([expect.stringMatching(/Could not reconcile .*no history for \[redacted\]/)]);
      expect(await rows(sale)).toEqual([]);
      // The refund runs, and the handler refuses it as it does today when Stripe has a refund Vendure lacks.
      expect(JSON.stringify(await post(await tillRefund(sale, 200)))).toContain('refund_mismatch');
    } finally { history.mockRestore(); }
    await run(sale);
    await vi.waitFor(() => expect(committed).toEqual([refund.id]));
    subscription.unsubscribe();
    expect([await brief(sale), (await notes(sale)).length]).toEqual([[[300, 'Settled', refund.id]], 1]);
  });

  // Last in the file: a second server rebinds Vendure's shared strategies, which break when it closes.
  it('(18) nothing is recorded above READ COMMITTED', async () => {
    const sale = await cardSale();
    const refund = atStripe(sale.pi, 300);
    const strict = await bootstrapSecondInstance(connection.rawConnection.options.database as string,
      { ...override(), dbConnectionOptions: { extra: { options: '-c default_transaction_isolation=repeatable\\ read' } } });
    try {
      strict.app.get(PendingRefundReconciler).clientFor = clientFor;
      const logged = await warnings(async () => {
        const response = await fetch(`${strict.url}/admin-api`, { method: 'POST', headers: headers(), body: JSON.stringify({ query: RECONCILE, variables: { orderId: sale.id } }) });
        expect(await response.json()).toEqual({ data: { tallyReconcilePendingRefunds: [] } });
      });
      expect(logged).toEqual([expect.stringMatching(/READ COMMITTED.*repeatable read/)]);
    } finally { await strict.app.close(); }
    expect(await rows(sale)).toEqual([]);
    await run(sale);
    expect(await brief(sale)).toEqual([[300, 'Settled', refund.id]]);
  });
});
