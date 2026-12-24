import { randomUUID } from 'node:crypto';
import { ModuleRef } from '@nestjs/core';
import { Injector, Logger, Order, PaymentMethod, Refund, RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { In } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECONCILE_TASK_MAX_PAYMENTS, tallyReconcilePendingRefundsTask } from '../src/config/pending-refund-task';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { SHOP_REFUND_REASON } from '../src/service/constants';
import { OrderCreateService } from '../src/service/order-create.service';
import { FOUND_LIST_DEADLINE_MS, FOUND_TASK_MAX_PAYMENTS, PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type ListedStripeRefund, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Paid = { id: string; pi: string; encoded: string };
type Sale = { id: string; code: string; clientOrderId: string; cards: Paid[]; cash?: Paid; lines: Array<{ id: string; quantity: number }> };
type Session = { registerId: string; sessionId: string };
type SaleOptions = { session?: Session; methodId?: string; before?: (pi: string) => void };
type RefundOptions = { version?: number; confirm?: number; withItems?: boolean; session?: Session };
type AtStripe = Partial<Omit<ListedStripeRefund, 'metadata'>> & { key?: string; age?: number; account?: string };
const [MINUTE, DAY] = [60, 24 * 3600];
// Not taken from LOST_TILL_REFUND_SECONDS: the 24 hours are what these tests prove.
const [YOUNG, LOST] = [DAY - MINUTE, DAY + MINUTE];
const [KEY, OTHER_KEY] = ['sk_test_found', 'sk_test_other'];

const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { opened, open }; };

// ADR 0015 decisions 4 and 5. One mug costs 1000 with tax. The names are those of the combination table in the PR.
describe('the hourly task and refunds made in Stripe (#1294)', () => {
  const stripe: ListedStripeRefund[] = [];
  const accounts = new Map<string, string>();
  const intents = new Map<string, StripePaymentIntent>();
  let pageSize = 100;
  const listOf = async (pi: string) => ({ object: 'list' as const, has_more: false, data: stripe.filter(entry => entry.payment_intent === pi).reverse() as StripeRefund[] });
  const pay = async (pi: string, amount: number, key: string) => atStripe(pi, amount, { key }) as StripeRefund;
  const fake = {
    retrievePaymentIntent: vi.fn(async (pi: string) => intents.get(pi)!),
    listRefunds: vi.fn(listOf),
    listDisputes: vi.fn(async () => ({ object: 'list' as const, has_more: false, data: [] })),
    createRefund: vi.fn(pay),
    /** The whole list of one account, newest first. A refund with no `created` is always in it. */
    listRefundsSince: vi.fn(async (account: string, createdGte: number, startingAfter?: string, _deadlineMs?: number) => {
      const all = stripe.filter(entry => (accounts.get(entry.id) ?? KEY) === account && (entry.created ?? Infinity) >= createdGte)
        .sort((left, right) => (right.created ?? 0) - (left.created ?? 0));
      const start = startingAfter === undefined ? 0 : all.findIndex(entry => entry.id === startingAfter) + 1;
      return { object: 'list' as const, has_more: all.length > start + pageSize, data: all.slice(start, start + pageSize) };
    }),
  };
  const clientFor = (account: string) => ({ ...fake, listRefundsSince: (createdGte: number, startingAfter?: string, deadlineMs?: number) =>
    fake.listRefundsSince(account, createdGte, startingAfter, deadlineMs) }) as unknown as StripeTerminalClient;
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const { server, adminClient, shopClient, variantIds, decode, encode } = environment;
  let connection: TransactionalConnection;
  let reconciler: PendingRefundReconciler;
  let base: string;

  const seconds = () => Math.floor(Date.now() / 1000);
  function atStripe(pi: string | null | undefined, amount: number, { key, age = 5 * MINUTE, account = KEY, ...more }: AtStripe = {}) {
    const refund: ListedStripeRefund = { object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount, status: 'succeeded', currency: 'eur',
      created: seconds() - age, payment_intent: pi, metadata: key ? { tally_refund_key: key } : {}, ...more };
    accounts.set(refund.id, account);
    stripe.push(refund);
    return refund;
  }
  const headers = () => ({ 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` });
  const send = (command: unknown) => fetch(`${base}/tally/v1/commands`, { method: 'POST', headers: headers(), body: JSON.stringify({ commands: [command] }) });
  const get = async (path: string) => { const response = await fetch(`${base}/tally/v1/${path}`, { headers: headers() }); expect(response.status).toBe(200); return response.json(); };
  async function post(command: unknown): Promise<CommandResult> {
    const response = await send(command);
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  const envelope = <Payload>(type: string, version: number, payload: Payload) => ({
    id: randomUUID(), type, version, createdAt: new Date().toISOString(), deviceId: 'found-till', attempt: 1, payload });
  async function openSession(): Promise<Session> {
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post(envelope('register.session.open', 1, { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 5000 }))).toMatchObject({ status: 'applied' });
    return session;
  }
  /** A sale paid with these tenders, in this order. */
  async function sell(tenders: Array<['card' | 'cash', number]>, { session, methodId = 'stripe-terminal', before }: SaleOptions = {}): Promise<Sale> {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: tenders.reduce((sum, [, amount]) => sum + amount, 0) / 1000, unitPriceMinor: 800 }]);
    const createdAt = new Date().toISOString();
    const payments = tenders.map(([method, amountMinor]) => {
      const clientPaymentId = randomUUID();
      if (method === 'cash') return { clientPaymentId, method, amountMinor };
      const pi = 'pi_' + randomUUID().replaceAll('-', '');
      intents.set(pi, { object: 'payment_intent', id: pi, status: 'succeeded', amount: amountMinor, amount_capturable: 0, amount_received: amountMinor,
        currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId } });
      before?.(pi);
      return { clientPaymentId, method: 'external', methodId, amountMinor, reference: pi };
    });
    const result = await post({ ...command, version: 10, createdAt, payload: { ...command.payload, ...session, createdAt, payments } });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { id code lines { id quantity } payments { id transactionId } } }'), { id: result.serverRefs!.orderId });
    const paid: Paid[] = order.payments.map((row: { id: string; transactionId: string }) => ({ id: decode(row.id), encoded: row.id, pi: row.transactionId }))
      .sort((left: Paid, right: Paid) => Number(left.id) - Number(right.id));
    fake.listRefunds.mockClear();
    return { ...order, clientOrderId: command.payload.clientOrderId, cards: paid.filter(({ pi }) => intents.has(pi)), cash: paid.find(({ pi }) => !intents.has(pi)) };
  }
  const cardSale = (options?: SaleOptions) => sell([['card', 1000]], options);
  async function tillRefund(sale: Sale, totalMinor: number, { version = 4, confirm, withItems = false, session }: RefundOptions = {}) {
    return envelope('order.refund', version, { clientRefundId: randomUUID(), orderId: sale.id, ...session ?? await openSession(), cashierRef: 'found-cashier',
      createdAt: new Date().toISOString(), lines: withItems ? sale.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })) : [],
      shippingMinor: 0, adjustmentMinor: withItems ? 0 : totalMinor, destination: 'original_method', reason: 'Returned at till', totalMinor,
      ...(confirm === undefined ? {} : { foundRefundsMinor: confirm }) });
  }
  /** Stripe pays the refund (`paidBefore` cards first), the last answer is lost and the transaction rolls back; `age` is how long ago that was. */
  async function lose(command: unknown, age: number | undefined, { paidBefore = 0, lands = true } = {}) {
    const first = stripe.length;
    for (let sent = 0; sent < paidBefore; sent++) fake.createRefund.mockImplementationOnce(pay);
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => {
      if (lands) atStripe(pi, amount, { key });
      throw new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
    });
    expect((await send(command)).status).toBe(503);
    fake.createRefund.mockClear();
    const paid = stripe.slice(first);
    for (const refund of paid) refund.created = age === undefined ? undefined : seconds() - age;
    return paid;
  }
  const task = (maxPayments = RECONCILE_TASK_MAX_PAYMENTS) => reconciler.reconcileDue(maxPayments);
  const run = async (sale: Sale) => (await adminClient.query(parse('mutation Run($id: ID!) { tallyReconcilePendingRefunds(orderId: $id) { state } }'), { id: sale.id })).tallyReconcilePendingRefunds;
  /** Every Refund row of the order, as the database holds it. */
  const rows = (sale: Sale) => connection.rawConnection.getRepository(Refund).find({ where: { payment: { order: { id: decode(sale.id) } } }, relations: ['lines'], order: { id: 'ASC' } });
  const brief = async (sale: Sale) => (await rows(sale)).map(row => [row.total, row.state, row.transactionId]);
  async function notes(sale: Sale): Promise<string[]> {
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { history { items { type data } } } }'), { id: sale.id });
    return order.history.items.filter((entry: { type: string }) => entry.type === 'ORDER_NOTE').map((entry: { data: { note: string } }) => entry.data.note);
  }
  async function warnings(work: () => Promise<unknown>) {
    const warn = vi.spyOn(Logger, 'warn');
    try { await work(); return warn.mock.calls.map(([message]) => message); } finally { warn.mockRestore(); }
  }
  const made = (refund: ListedStripeRefund) => new Date(refund.created! * 1000).toISOString();
  const noteOf = (card: Paid, refund: ListedStripeRefund, money: string, more = '') => `${money} of card payment ${card.pi} was refunded in Stripe on ${
    made(refund).slice(0, 16).replace('T', ' ')} UTC. It is recorded here now. No items were returned and no stock was changed.${more}`;
  const posts = () => fake.createRefund.mock.calls.length;
  const listedPayments = () => fake.listRefunds.mock.calls.map(([pi]) => pi);
  type Command = Awaited<ReturnType<typeof tillRefund>>;
  const refused = ({ id }: Command, code: string, message: string, data?: object) => ({ id, status: 'rejected', error: { code, message, ...(data && { data }) } });
  const recorded = (command: Command, row: Refund, refundedMinor: number) => refused(command, 'refund_recorded',
    `clientRefundId: ${command.payload.clientRefundId} was already refunded in Stripe and is refund ${encode(row.id)}; nothing more was refunded`, { refundedMinor });

  const addMethod = async (code: string, secretKey: string): Promise<string> => (await adminClient.query(
    parse('mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }'), { input: {
      code, enabled: true, translations: [{ languageCode: 'en', name: code, description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: secretKey }, { name: 'locationId', value: 'tml_test' }] } } })).createPaymentMethod.id;
  /** A second Stripe Terminal payment method, there only while `work` runs. */
  async function withSecondMethod(secretKey: string, work: (code: string) => Promise<void>) {
    const id = await addMethod('stripe-terminal-2', secretKey);
    try { await work('stripe-terminal-2'); } finally {
      await adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id, force: true) { result } }'), { id });
    }
  }

  beforeAll(async () => {
    await environment.init();
    await addMethod('stripe-terminal', KEY);
    await adminClient.query(parse('mutation Stock($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }'),
      { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    reconciler = server.app.get(PendingRefundReconciler);
    reconciler.clientFor = clientFor;
    server.app.get(OrderCreateService).clientFor = clientFor;
    base = await server.app.getUrl();
  });
  afterAll(() => server.destroy());
  beforeEach(() => { stripe.length = 0; pageSize = 100; vi.clearAllMocks(); });

  it('(t1) a dashboard refund of an order nobody touches gets one Settled row and one note', async () => {
    const sale = await cardSale();
    const refund = atStripe(sale.cards[0].pi, 300);
    const scheduledContext = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    expect(await tallyReconcilePendingRefundsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext,
      params: { maxPayments: RECONCILE_TASK_MAX_PAYMENTS } })).toEqual({ payments: 1 });
    const [row, ...others] = await rows(sale);
    expect(others).toEqual([]);
    expect(row).toMatchObject({ total: 300, state: 'Settled', reason: 'Refunded in Stripe', transactionId: refund.id, items: 0, lines: [] });
    expect(row.metadata).toEqual({ stripeRefundId: refund.id, stripeRefundStatus: 'succeeded', stripeCreatedAt: made(refund), tallyFoundAtStripe: expect.any(String) });
    expect(await notes(sale)).toEqual([noteOf(sale.cards[0], refund, '3.00')]);
  });

  it('(t2) two runs, one after the other or at once, add one row and one note', async () => {
    const [sale, reached, held] = [await cardSale(), gate(), gate()];
    const refund = atStripe(sale.cards[0].pi, 300);
    fake.listRefunds.mockImplementationOnce(async pi => { reached.open(); await held.opened; return listOf(pi); });
    const first = task();
    try {
      await reached.opened;
      expect(await task()).toEqual({ payments: 1 });
      expect(await rows(sale)).toEqual([]);
      expect(fake.listRefunds).toHaveBeenCalledTimes(1);
    } finally {
      held.open();
      await first;
    }
    expect(await task()).toEqual({ payments: 0 });
    expect(await brief(sale)).toEqual([[300, 'Settled', refund.id]]);
    expect(await notes(sale)).toHaveLength(1);
  });

  it('(t3) a refund made before the sale reached Vendure is recorded by the next run', async () => {
    let refund: ListedStripeRefund;
    const sale = await cardSale({ before: pi => { refund = atStripe(pi, 300); } });
    expect(await rows(sale)).toEqual([]);
    await task();
    expect(await brief(sale)).toEqual([[300, 'Settled', refund!.id]]);
  });

  it('(t4) refunds of charges that are not ours are ignored without a warning and take no place', async () => {
    for (const pi of [null, undefined, 'pi_of_another_shop']) atStripe(pi, 300);
    expect(await warnings(async () => expect(await task()).toEqual({ payments: 0 }))).toEqual([]);
    expect(listedPayments()).toEqual([]);
  });

  it('(t5) a payment whose refunds failed or already have a row is not read and takes no place', async () => {
    const [failed, one, two] = [await cardSale(), await cardSale(), await cardSale()];
    for (const status of ['failed', 'canceled']) atStripe(failed.cards[0].pi, 300, { status });
    const byId = atStripe(one.cards[0].pi, 100);
    const [byMetadata, byKey] = [atStripe(two.cards[0].pi, 200, { age: 9 * MINUTE }), atStripe(two.cards[0].pi, 300, { key: 'a-key' })];
    expect(await task()).toEqual({ payments: 2 });
    // One row keeps the Stripe id only in its metadata, the other only the key of its Stripe refund.
    const table = connection.rawConnection.getRepository(Refund);
    await table.update({ transactionId: byMetadata.id }, { transactionId: 'BANK-1' });
    await table.update({ transactionId: byKey.id }, { transactionId: 'BANK-2', metadata: { tallyRefundKey: 'a-key' } as object });
    fake.listRefunds.mockClear();
    expect(await task()).toEqual({ payments: 0 });
    expect(listedPayments()).toEqual([]);
    expect([await rows(failed), await brief(one), await brief(two)]).toEqual([[], [[100, 'Settled', byId.id]], [[200, 'Settled', 'BANK-1'], [300, 'Settled', 'BANK-2']]]);
  });

  it('(t6) the list asks only for the last 7 days', async () => {
    const [old, recent] = [await cardSale(), await cardSale()];
    atStripe(old.cards[0].pi, 300, { age: 7 * DAY + MINUTE });
    const refund = atStripe(recent.cards[0].pi, 300, { age: 7 * DAY - MINUTE });
    expect(await task()).toEqual({ payments: 1 });
    const [[, since]] = fake.listRefundsSince.mock.calls;
    expect(Number.isInteger(since)).toBe(true);
    expect(Math.abs(seconds() - 7 * DAY - since)).toBeLessThan(30);
    expect([await rows(old), await brief(recent)]).toEqual([[], [[300, 'Settled', refund.id]]]);
  });

  it('(t7) every page is read, up to ten; after that one warning, and what was read is recorded', async () => {
    pageSize = 1;
    const sales = [await cardSale(), await cardSale(), await cardSale()];
    const refunds = sales.map((sale, index) => atStripe(sale.cards[0].pi, 300, { age: (index + 1) * MINUTE }));
    expect(await warnings(() => task())).toEqual([]);
    expect(fake.listRefundsSince.mock.calls.map(([, , after]) => after)).toEqual([undefined, refunds[0].id, refunds[1].id]);
    for (const [index, sale] of sales.entries()) expect(await brief(sale)).toEqual([[300, 'Settled', refunds[index].id]]);
    const [last, beyond] = [await cardSale(), await cardSale()];
    for (let count = 3; count < 10; count++) atStripe(last.cards[0].pi, 10, { age: (count + 1) * MINUTE });
    atStripe(beyond.cards[0].pi, 300, { age: 20 * MINUTE });
    fake.listRefundsSince.mockClear();
    expect(await warnings(() => task())).toEqual([expect.stringMatching(/Could not read all recent refunds from Stripe.*more than 10 pages/)]);
    expect(fake.listRefundsSince).toHaveBeenCalledTimes(10);
    expect([(await rows(last)).length, await rows(beyond)]).toEqual([7, []]);
  });

  it('(t8) a read that fails on page 2 keeps page 1, and the other key and the Pending refunds still run', () => withSecondMethod(OTHER_KEY, async methodId => {
    pageSize = 1;
    const [first, second, other, waiting] = [await cardSale(), await cardSale(), await cardSale({ methodId }), await cardSale()];
    const pending = atStripe(waiting.cards[0].pi, 300, { status: 'pending', age: 6 * DAY });
    await run(waiting);
    pending.status = 'succeeded';
    const [read] = [atStripe(first.cards[0].pi, 300, { age: MINUTE }), atStripe(second.cards[0].pi, 300, { age: 2 * MINUTE })];
    const elsewhere = atStripe(other.cards[0].pi, 300, { account: OTHER_KEY });
    const page = fake.listRefundsSince.getMockImplementation()!;
    fake.listRefundsSince.mockImplementation(async (account, since, after) => {
      if (account === KEY && after) throw new StripeRequestError(`no page for ${KEY}`, undefined, undefined, true);
      return page(account, since, after);
    });
    try {
      const logged = await warnings(async () => expect(await task()).toEqual({ payments: 3 }));
      expect(logged).toEqual([expect.stringMatching(/Could not read all recent refunds from Stripe.*no page for \[redacted\]/)]);
    } finally { fake.listRefundsSince.mockImplementation(page); }
    expect([await brief(first), await rows(second), await brief(other), await brief(waiting)]).toEqual([
      [[300, 'Settled', read.id]], [], [[300, 'Settled', elsewhere.id]], [[300, 'Settled', pending.id]]]);
  }));

  it('(t8) a search that breaks, or runs out of time, does not stop the Pending refunds', async () => {
    const [waiting, found] = [await cardSale(), await cardSale()];
    const pending = atStripe(waiting.cards[0].pi, 300, { status: 'pending', age: 6 * DAY });
    await run(waiting);
    const broken = vi.spyOn(connection.rawConnection, 'query').mockRejectedValueOnce(new Error('no clock'));
    try {
      expect(await warnings(async () => expect(await task()).toEqual({ payments: 1 }))).toEqual([expect.stringMatching(/Could not look for refunds made in Stripe: .*no clock/)]);
    } finally { broken.mockRestore(); }
    pending.status = 'succeeded';
    pageSize = 1;
    const [first] = [atStripe(found.cards[0].pi, 300, { age: MINUTE }), atStripe(found.cards[0].pi, 200, { age: 2 * MINUTE })];
    const page = fake.listRefundsSince.getMockImplementation()!;
    const clock = Date.now.bind(Date);
    let late = 0;
    const time = vi.spyOn(Date, 'now').mockImplementation(() => clock() + late);
    fake.listRefundsSince.mockClear();
    fake.listRefundsSince.mockImplementationOnce(async (...args) => { late = FOUND_LIST_DEADLINE_MS; return page(...args); });
    try { expect(await warnings(() => task())).toEqual([expect.stringMatching(/Could not read all recent refunds from Stripe.*60000 ms/)]); } finally { time.mockRestore(); }
    expect(fake.listRefundsSince.mock.calls.map(([, , , deadlineMs]) => deadlineMs)).toEqual([reconciler.deadlineMs]);
    expect(await brief(found)).toContainEqual([300, 'Settled', first.id]);
    expect(await brief(waiting)).toEqual([[300, 'Settled', pending.id]]);
  });

  it('(t9) two payment methods with one secret key are read once', () => withSecondMethod(KEY, async methodId => {
    const sale = await cardSale({ methodId });
    const refund = atStripe(sale.cards[0].pi, 300);
    await task();
    expect(fake.listRefundsSince).toHaveBeenCalledTimes(1);
    expect(await brief(sale)).toEqual([[300, 'Settled', refund.id]]);
  }));

  it('(t10) at most ten found payments, the oldest refund first, then the Pending ones; a payment in both groups counts once', async () => {
    const waiting = [await cardSale(), await cardSale(), await cardSale()];
    const pending = waiting.map(sale => atStripe(sale.cards[0].pi, 100, { status: 'pending' }));
    for (const sale of waiting) await run(sale);
    for (const refund of pending) refund.status = 'succeeded';
    const found: Sale[] = [];
    for (let count = 0; count < 10; count++) found.push(await cardSale());
    // The first payment has the youngest refund, so the order of the payments is not the order to follow.
    const refunds = found.map((sale, index) => atStripe(sale.cards[0].pi, 300, { age: (index + 1) * MINUTE }));
    const both = atStripe(waiting[0].cards[0].pi, 200, { age: 60 * MINUTE });
    fake.listRefunds.mockClear();
    expect(FOUND_TASK_MAX_PAYMENTS).toBe(10);
    expect(await task(12)).toEqual({ payments: 12 });
    const [youngest, ...older] = found;
    expect(listedPayments()).toEqual([waiting[0], ...older.reverse(), waiting[1], waiting[2]].map(sale => sale.cards[0].pi));
    expect(await brief(waiting[0])).toEqual([[100, 'Settled', pending[0].id], [200, 'Settled', both.id]]);
    expect([await brief(waiting[1]), await brief(waiting[2])]).toEqual([[[100, 'Settled', pending[1].id]], [[100, 'Settled', pending[2].id]]]);
    expect(await rows(youngest)).toEqual([]);
    expect(await task(1)).toEqual({ payments: 1 });
    expect(await brief(youngest)).toEqual([[300, 'Settled', refunds[0].id]]);
  });

  it('(t11) on a split sale only the card payment gets the row', async () => {
    const sale = await sell([['cash', 1000], ['card', 1000]]);
    const refund = atStripe(sale.cards[0].pi, 300);
    await task();
    expect((await rows(sale)).map(row => [String(row.paymentId), row.total, row.transactionId])).toEqual([[String(sale.cards[0].id), 300, refund.id]]);
  });

  it('(t12) a store that keeps money with other than two decimals does not ask Stripe for the list', async () => {
    const sale = await cardSale();
    atStripe(sale.cards[0].pi, 300);
    const precision = reconciler.moneyPrecision;
    reconciler.moneyPrecision = () => 3;
    try { expect(await task()).toEqual({ payments: 0 }); } finally { reconciler.moneyPrecision = precision; }
    expect(fake.listRefundsSince).not.toHaveBeenCalled();
    expect(await rows(sale)).toEqual([]);
  });

  it('(t13) a dashboard refund is recorded in the shop channel when the default channel has two methods of the same code', async () => {
    const sale = await cardSale();
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { token defaultTaxZone { id } defaultShippingZone { id } } }'));
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { id token } ... on ErrorResult { message } }
    }`), { input: { code: 'found-shop', token: 'found-shop-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: activeChannel.defaultTaxZone.id,
      defaultShippingZoneId: activeChannel.defaultShippingZone.id } });
    expect(createChannel.token).toBe('found-shop-token');
    let twin: string;
    adminClient.setChannelToken(createChannel.token);
    try { twin = await addMethod('stripe-terminal', KEY); } finally { adminClient.setChannelToken(activeChannel.token); }
    try {
      await connection.rawConnection.createQueryBuilder().relation(Order, 'channels').of(decode(sale.id)).add(decode(createChannel.id));
      const refund = atStripe(sale.cards[0].pi, 300);
      expect(await task(1)).toEqual({ payments: 1 });
      expect(await brief(sale)).toEqual([[300, 'Settled', refund.id]]);
    } finally { await connection.rawConnection.getRepository(PaymentMethod).delete(decode(twin)); }
  });

  it('(t14) an ambiguous found refund takes no place and leaves the same payment its Pending turn', () => withSecondMethod(OTHER_KEY, async methodId => {
    const [sale, other] = [await cardSale(), await cardSale({ methodId })];
    const [card] = sale.cards;
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { token defaultTaxZone { id } defaultShippingZone { id } } }'));
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { token } ... on ErrorResult { message } }
    }`), { input: { code: 'found-ambiguous', token: 'found-ambiguous-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: activeChannel.defaultTaxZone.id,
      defaultShippingZoneId: activeChannel.defaultShippingZone.id } });
    expect(createChannel.token).toBe('found-ambiguous-token');
    let twin: string;
    adminClient.setChannelToken(createChannel.token);
    try { twin = await addMethod('stripe-terminal', KEY); } finally { adminClient.setChannelToken(activeChannel.token); }
    try {
      atStripe(card.pi, 300, { age: 10 * MINUTE });
      const refund = atStripe(other.cards[0].pi, 200, { account: OTHER_KEY });
      const logged = await warnings(async () => expect(await task(1)).toEqual({ payments: 1 }));
      expect(logged).toEqual([`No channel of the order for payment ${card.id} has exactly one Stripe Terminal method for stripe-terminal, so its refunds made in Stripe are not recorded`]);
      expect(listedPayments()).toEqual([other.cards[0].pi]);
      expect(await rows(sale)).toEqual([]);
      expect(await brief(other)).toEqual([[200, 'Settled', refund.id]]);

      const pending = atStripe(card.pi, 100, { status: 'pending' });
      const table = connection.rawConnection.getRepository(Refund);
      const row = await table.save(new Refund({ items: 0, total: 100, shipping: 0, adjustment: 100, reason: 'test',
        method: 'stripe-terminal', state: 'Pending', transactionId: pending.id, metadata: {}, paymentId: card.id }));
      try {
        expect(await task(1)).toEqual({ payments: 1 });
        expect(await rows(sale)).toMatchObject([{ id: row.id, state: 'Pending', metadata: { tallyAttemptedAt: expect.any(String) } }]);
        expect(listedPayments()).toEqual([other.cards[0].pi]);
      } finally { await table.delete(row.id); }
    } finally { await connection.rawConnection.getRepository(PaymentMethod).delete(decode(twin)); }
  }));

  it('(h1) a lost till refund of 23 h 59 min is left to the till, which adopts it with its items and session', async () => {
    const sale = await cardSale();
    const command = await tillRefund(sale, 1000, { withItems: true });
    const [refund] = await lose(command, YOUNG);
    expect([await task(), await run(sale), await rows(sale)]).toEqual([{ payments: 0 }, [], []]);
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await rows(sale)).toMatchObject([{ total: 1000, state: 'Settled', transactionId: refund.id, lines: [{ quantity: 1 }],
      metadata: { tallySessionId: command.payload.sessionId, tallyClientRefundId: command.payload.clientRefundId } }]);
    expect(posts()).toBe(0);
  });

  it('(h2) a lost till refund of 24 h 1 min gets one row with its refund id and method, and a note that says so', async () => {
    const sale = await cardSale();
    const command = await tillRefund(sale, 1000, { withItems: true });
    const [refund] = await lose(command, LOST);
    expect(await task()).toEqual({ payments: 1 });
    const [row, ...others] = await rows(sale);
    expect(others).toEqual([]);
    expect(row).toMatchObject({ total: 1000, state: 'Settled', reason: 'Refunded in Stripe', transactionId: refund.id, items: 0, lines: [] });
    // The till reads these as its own refund: a1 in apps/pos/lib/refund-versions.test.ts.
    expect(row.metadata).toEqual({ stripeRefundId: refund.id, stripeRefundStatus: 'succeeded', stripeCreatedAt: made(refund), tallyFoundAtStripe: expect.any(String),
      tallyClientRefundId: command.payload.clientRefundId, tallyMethod: 'external' });
    expect(await notes(sale)).toEqual([noteOf(sale.cards[0], refund, '10.00',
      ' It belongs to a till refund that Vendure never recorded: check its items, and any part of it that was not paid to this card.')]);
  });

  it.each(['tally-refund-', 'other-'])('(h2) a till key that starts with "%s" and names no refund gives a row without the till\'s fields', async start => {
    const sale = await cardSale();
    const [{ pi, id }] = sale.cards;
    const refund = atStripe(pi, 300, { age: LOST, key: `${start}-${pi}-${id}` });
    await task();
    const [row] = await rows(sale);
    expect(Object.keys(row.metadata).sort()).toEqual(['stripeCreatedAt', 'stripeRefundId', 'stripeRefundStatus', 'tallyFoundAtStripe']);
    expect(await notes(sale)).toEqual([noteOf(sale.cards[0], refund, '3.00')]);
  });

  it('(h3) a lost till refund with no date gets no row', async () => {
    const sale = await cardSale();
    await lose(await tillRefund(sale, 1000), undefined);
    expect([await task(), await run(sale), await rows(sale)]).toEqual([{ payments: 0 }, [], []]);
  });

  it('(h4) after the recording version 4 is refused with refund_recorded on every resend, and nothing is paid or stored', async () => {
    const sale = await cardSale();
    const command = await tillRefund(sale, 1000, { withItems: true });
    await lose(command, LOST);
    await task();
    const [row] = await rows(sale);
    const again = { ...command, id: randomUUID() };
    for (const sent of [command, command, again]) expect(await post(sent)).toEqual(recorded(sent, row, 1000));
    expect(posts()).toBe(0);
    expect(await rows(sale)).toEqual([row]);
    expect(await connection.rawConnection.getRepository(TallyCommand).findBy({ id: In([command.id, again.id]) })).toEqual([]);
  });

  it.each([1, 2, 3])('(h5) version %i gets the refusal it has always had', async version => {
    const sale = await cardSale();
    const command = await tillRefund(sale, 1000, { version });
    await lose(command, LOST);
    await task();
    const [row] = await rows(sale);
    expect(await post(command)).toEqual(refused(command, 'invalid_payload', `clientRefundId: ${command.payload.clientRefundId} is already refund ${encode(row.id)}`));
    expect([posts(), await rows(sale)]).toEqual([0, [row]]);
  });

  it('(h6) with no run in between the resend records the row first and is then refused', async () => {
    const sale = await cardSale();
    const command = await tillRefund(sale, 1000);
    const [refund] = await lose(command, LOST);
    const answer = await post(command);
    const [row] = await rows(sale);
    expect(answer).toEqual(recorded(command, row, 1000));
    expect([posts(), await brief(sale)]).toEqual([0, [[1000, 'Settled', refund.id]]]);
  });

  it('(h7) a resend while the task records at the same moment pays nothing and adds no second row', async () => {
    const [sale, reached, held] = [await cardSale(), gate(), gate()];
    const command = await tillRefund(sale, 1000);
    const [refund] = await lose(command, LOST);
    fake.listRefunds.mockImplementationOnce(async pi => { reached.open(); await held.opened; return listOf(pi); });
    const recording = task();
    await Promise.race([reached.opened, recording]);
    const resend = post(command);
    held.open();
    await recording;
    const answer = await resend;
    const [row] = await rows(sale);
    expect(answer).toEqual(recorded(command, row, 1000));
    expect([posts(), await brief(sale)]).toEqual([0, [[1000, 'Settled', refund.id]]]);
  });

  it('(h8) a lost refund over two cards gets a row on each, and refundedMinor is their sum', async () => {
    const sale = await sell([['card', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 1500);
    const paid = await lose(command, LOST, { paidBefore: 1 });
    expect(await task()).toEqual({ payments: 2 });
    const found = await rows(sale);
    expect(new Map(found.map(row => [row.transactionId, row.total]))).toEqual(new Map(paid.map(({ id, amount }) => [id, amount])));
    expect(found.map(row => row.total).sort()).toEqual([1000, 500]);
    for (const row of found) expect(row.metadata).toMatchObject({ tallyClientRefundId: command.payload.clientRefundId, tallyMethod: 'external' });
    fake.listRefunds.mockClear();
    expect(await post(command)).toEqual(recorded(command, found[0], 1500));
    for (const card of sale.cards) expect(listedPayments().filter(pi => pi === card.pi).length).toBeLessThanOrEqual(1);
    expect(posts()).toBe(0);
  });

  it("(h9) of a lost refund over cash and card only the card's part is recorded, and no cash is paid", async () => {
    const sale = await sell([['cash', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 1500);
    const [refund] = await lose(command, LOST);
    await task();
    const [row, ...others] = await rows(sale);
    expect([String(row.paymentId), row.total, row.transactionId, others]).toEqual([String(sale.cards[0].id), refund.amount, refund.id, []]);
    expect(refund.amount).toBeLessThan(1500);
    expect(await post(command)).toEqual(recorded(command, row, refund.amount));
    expect([posts(), (await rows(sale)).length]).toEqual([0, 1]);
  });

  it('(h10) a refund that was held because the order no longer allows it is recorded, and the resend gets refund_recorded', async () => {
    const sale = await sell([['card', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 1500);
    const [landed] = await lose(command, YOUNG, { paidBefore: 1, lands: false });
    const dashboard = atStripe(sale.cards[1].pi, 700);
    const response = await send(command);
    expect([response.status, await response.json()]).toMatchObject([409, { code: 'needs_admin', reason: 'held_at_stripe' }]);
    landed.created = seconds() - LOST;
    await task();
    const row = (await rows(sale)).find(({ transactionId }) => transactionId === landed.id)!;
    expect(await brief(sale)).toEqual([[700, 'Settled', dashboard.id], [1000, 'Settled', landed.id]]);
    expect(await post(command)).toEqual(recorded(command, row, 1000));
    expect(posts()).toBe(0);
  });

  it("(h11) the till's drawer, shift and closure do not change, and the store report falls once", async () => {
    const session = await openSession();
    const sale = await cardSale({ session });
    const shift = async () => (await get(`registers/${session.registerId}`)).session;
    const report = () => get(`reports/sales/v4?${new URLSearchParams({ timezone: 'UTC', registerId: session.registerId,
      from: new Date(Date.now() - DAY * 1000).toISOString(), to: new Date(Date.now() + DAY * 1000).toISOString() })}`);
    const [before, sold] = [await shift(), await report()];
    expect([before.expected, sold.refunds]).toMatchObject([{ cash: 5000, external: 1000 }, { count: 0, totalMinor: 0 }]);
    await lose(await tillRefund(sale, 300, { session }), LOST);
    for (let count = 0; count < 2; count++) {
      await task();
      expect(await shift()).toEqual(before);
      expect((await report()).refunds).toMatchObject({ count: 1, totalMinor: 300 });
    }
    const at = new Date().toISOString();
    expect(await post(envelope('register.closure.submit', 1, { ...session, closureId: randomUUID(), number: 1, openedAt: at, closedAt: at, tillExpected: { cash: 5000 },
      counted: { cash: 5000 }, periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 1000, perpetualRefundsTotalMinor: 0, unsyncedCount: 0,
      unsyncedTotalMinor: 0, softwareVersion: '3.0.0-next.1', orderIds: [sale.clientOrderId], movementIds: [] }))).toMatchObject({ status: 'applied', register: { closure: { expected: before.expected } } });
  });

  it('(h12) a new till refund has to confirm the recorded amount like any found refund', async () => {
    const sale = await cardSale();
    await lose(await tillRefund(sale, 300), LOST);
    await task();
    expect(await post(await tillRefund(sale, 400))).toMatchObject({ status: 'rejected',
      error: { code: 'found_refunds_unconfirmed', data: { foundRefundsMinor: 300, requestedFoundRefundsMinor: 0 } } });
    expect(posts()).toBe(0);
    expect(await post(await tillRefund(sale, 400, { confirm: 300 }))).toMatchObject({ status: 'applied', refund: { totalMinor: 400 } });
    expect(posts()).toBe(1);
  });

  it('(h13) the Shop API hides the reason and the metadata of the recorded row', async () => {
    const sale = await cardSale();
    await lose(await tillRefund(sale, 300), LOST);
    await task();
    await shopClient.asAnonymousUser();
    const { orderByCode } = await shopClient.query(parse('query Order($code: String!) { orderByCode(code: $code) { payments { refunds { total reason metadata } } } }'), { code: sale.code });
    expect(orderByCode.payments).toEqual([{ refunds: [{ total: 300, reason: SHOP_REFUND_REASON, metadata: {} }] }]);
  });

  it('(h14) a recorded refund that is Pending is refused with refund_recorded, and once Stripe failed it no longer', async () => {
    const sale = await cardSale();
    const command = await tillRefund(sale, 1000);
    const [refund] = await lose(command, LOST);
    refund.status = 'pending';
    await task();
    const [row] = await rows(sale);
    expect(await brief(sale)).toEqual([[1000, 'Pending', refund.id]]);
    expect(await post(command)).toEqual(recorded(command, row, 1000));
    refund.status = 'failed';
    expect(await run(sale)).toEqual([{ state: 'Failed' }]);
    expect(await brief(sale)).toEqual([[1000, 'Failed', refund.id]]);
    expect(await post(command)).toEqual(refused(command, 'invalid_payload', `clientRefundId: ${command.payload.clientRefundId} is already refund ${encode(row.id)}`));
    expect([posts(), await brief(sale)]).toEqual([0, [[1000, 'Failed', refund.id]]]);
  });

  it('(h15) of a recorded refund over two cards whose first row failed, refund_recorded names the second row and its amount only', async () => {
    const sale = await sell([['card', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 1500);
    const [first, second] = await lose(command, LOST, { paidBefore: 1 });
    first.status = 'pending';
    first.created! -= MINUTE; // The task goes by the oldest refund, so this one gets the first row.
    await task();
    expect(await brief(sale)).toEqual([[first.amount, 'Pending', first.id], [second.amount, 'Settled', second.id]]);
    first.status = 'failed';
    await run(sale);
    const states = [[first.amount, 'Failed', first.id], [second.amount, 'Settled', second.id]];
    expect(await brief(sale)).toEqual(states);
    expect(await post(command)).toEqual(recorded(command, (await rows(sale))[1], second.amount));
    expect([posts(), await brief(sale)]).toEqual([0, states]);
  });

  it('(h16) refundedMinor counts the second card before and after the task records it, naming the same first row', async () => {
    const sale = await sell([['card', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 1500);
    const [first, second] = await lose(command, LOST, { paidBefore: 1 });
    second.created = seconds() - YOUNG;
    await task();
    expect(await brief(sale)).toEqual([[first.amount, 'Settled', first.id]]);
    const [row] = await rows(sale);
    expect(await post(command)).toEqual(recorded(command, row, 1500));
    expect([posts(), await rows(sale)]).toEqual([0, [row]]);
    second.created = seconds() - LOST;
    await task();
    expect(await brief(sale)).toEqual([[first.amount, 'Settled', first.id], [second.amount, 'Settled', second.id]]);
    expect(await post(command)).toEqual(recorded(command, row, 1500));
    expect([posts(), (await rows(sale)).length]).toEqual([0, 2]);
  });

  it('(h17) the resend gets 503 while the second card cannot be read, then refund_recorded for both cards', async () => {
    const sale = await sell([['card', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 1500);
    const [first, second] = await lose(command, LOST, { paidBefore: 1 });
    fake.listRefunds.mockImplementation(async pi => {
      if (pi === second.payment_intent) throw new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
      return listOf(pi);
    });
    try {
      expect((await send(command)).status).toBe(503);
      expect([posts(), await brief(sale)]).toEqual([0, [[first.amount, 'Settled', first.id]]]);
    } finally { fake.listRefunds.mockImplementation(listOf); }
    const [row] = await rows(sale);
    expect(await post(command)).toEqual(recorded(command, row, 1500));
    expect([posts(), await brief(sale)]).toEqual([0, [[first.amount, 'Settled', first.id], [second.amount, 'Settled', second.id]]]);
  });

  it('(h18) refund_recorded counts only the first card when the second refund failed at Stripe', async () => {
    const sale = await sell([['card', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 1500);
    const [first, second] = await lose(command, LOST, { paidBefore: 1 });
    second.status = 'failed';
    const answer = await post(command);
    const [row] = await rows(sale);
    expect(answer).toEqual(recorded(command, row, first.amount));
    expect([posts(), await brief(sale)]).toEqual([0, [[first.amount, 'Settled', first.id]]]);
  });

  it.each([
    ['does not answer', new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true)],
    ['does not know the payment', new StripeRequestError('No such payment_intent', 404, 'resource_missing', false)],
  ])('(h19) the whole refund is recorded on the first card and Stripe %s for the second card', async (_, error) => {
    const sale = await sell([['card', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 800);
    const [first] = await lose(command, LOST);
    await task();
    expect(await brief(sale)).toEqual([[800, 'Settled', first.id]]);
    const [row] = await rows(sale);
    fake.listRefunds.mockImplementation(async pi => {
      if (pi === sale.cards[1].pi) throw error;
      return listOf(pi);
    });
    try {
      expect(await post(command)).toEqual(recorded(command, row, 800));
      expect(posts()).toBe(0);
    } finally { fake.listRefunds.mockImplementation(listOf); }
  });

  it('(h20) a partially recorded refund gets 503 naming the second payment when two methods share its code', async () => {
    const sale = await sell([['card', 1000], ['card', 1000]]);
    const command = await tillRefund(sale, 1500);
    const [first] = await lose(command, LOST, { paidBefore: 1, lands: false });
    await task();
    expect(await brief(sale)).toEqual([[first.amount, 'Settled', first.id]]);
    const twin = await addMethod('stripe-terminal', KEY);
    try {
      const logged = await warnings(async () => expect((await send(command)).status).toBe(503));
      expect(logged.join('\n')).toContain(`refund_uncertain: payment ${sale.cards[1].encoded} has no single Stripe Terminal method`);
      expect(posts()).toBe(0);
    } finally { await connection.rawConnection.getRepository(PaymentMethod).delete(decode(twin)); }
  });
});
