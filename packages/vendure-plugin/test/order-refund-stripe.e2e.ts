import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger, Order, OrderLine, OrderService, Payment, Refund, RequestContextService, TransactionalConnection, defaultRefundProcess } from '@vendure/core';
import type { RefundProcess } from '@vendure/core/dist/config/refund/refund-process';
import { RefundAmountError } from '@vendure/core/dist/common/error/generated-graphql-admin-errors';
import { parse } from 'graphql';
import { In, Repository } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { tallyPaymentHandler } from '../src/config/strategies';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { TallyRegisterClosure } from '../src/entities/register.entities';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { STRIPE_INTENT_LOCK_NAMESPACE } from '../src/service/constants';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import type { RefundResult } from '../src/service/refund.service';
import { StripeRequestError, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type ReadOrder = {
  id: string; shippingWithTax: number;
  lines: Array<{ id: string; quantity: number; proratedLinePriceWithTax: number; productVariant: { stockOnHand: number } }>;
  payments: Array<{ id: string; refunds: Array<{ total: number; state: string; method: string; transactionId: string; metadata: Record<string, unknown> }> }>;
};

// A store's own refund rule (#1309): Vendure asks it after the payment handler has paid. It refuses these amounts; empty unless a test fills it.
const vetoed = new Set<number>();
const veto: RefundProcess<never> = { onTransitionStart: (_from, _to, { refund }) => (vetoed.has(refund.total) ? 'The store refuses this refund' : true) };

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
  const clientFor = vi.fn((_secretKey: string) => fake as unknown as StripeTerminalClient);
  const environment = createPluginTestEnvironment({ paymentOptions: { refundProcess: [defaultRefundProcess, veto], paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const { server, adminClient, variantIds, encode, decode } = environment;
  let connection: TransactionalConnection;
  let base: string;
  let stripeMethod: string;
  let refunder: Record<string, string>;

  async function createMethod(code: string, handler = 'tally-stripe-terminal', enabled = true, secretKey = 'sk_test_refund') {
    const tally = handler === 'tally-pos';
    const { createPaymentMethod } = await adminClient.query<{ createPaymentMethod: { id: string } }>(parse(`
      mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: { code, enabled,
      handler: { code: handler, arguments: tally ? [{ name: 'tender', value: 'card' }] : [
        { name: 'secretKey', value: secretKey }, { name: 'locationId', value: 'tml_test' }] },
      ...(tally ? { checker: { code: 'tally-pos', arguments: [] } } : {}),
      translations: [{ languageCode: 'en', name: code === 'stripe-terminal' ? 'Stripe Terminal' : code, description: '' }] } });
    return createPaymentMethod.id;
  }
  const removeMethod = (id: string) => adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id, force: true) { result } }'), { id });
  const enableMethod = (id: string, enabled: boolean) => adminClient.query(parse('mutation Enable($input: UpdatePaymentMethodInput!) { updatePaymentMethod(input: $input) { id } }'), { input: { id, enabled } });
  beforeAll(async () => {
    await environment.init();
    stripeMethod = await createMethod('stripe-terminal');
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
  async function tokenWith(permissions: Array<'TallyPosSell' | 'TallyPosRefund' | 'ReadOrder'>) {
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
      id shippingWithTax lines { id quantity proratedLinePriceWithTax productVariant { stockOnHand } } payments { id refunds { total state method transactionId metadata } }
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
  async function sell(split = false, quantity = 1) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity, unitPriceMinor: 800 }]);
    command.payload.payments = split ? [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 500 }] : [];
    command.payload.payments.push({ clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: command.payload.totalMinor - (split ? 500 : 0) });
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    const rows = await payments().findBy({ id: In(order.payments.map(row => decode(row.id))) });
    return { order, payment: rows.find(row => row.metadata.tender.method === 'external')! };
  }
  async function stripeSale(split = false, quantity = 1) {
    const { order, payment } = await sell(split, quantity);
    const pi = 'pi_' + randomUUID().replaceAll('-', '');
    const metadata: Payment['metadata'] = { ...payment.metadata, tender: { ...payment.metadata.tender, reference: pi },
      stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
    await payments().update(payment.id, { method: 'stripe-terminal', transactionId: pi, metadata });
    return { order: await readOrder(order.id), pi, paymentId: payment.id, encoded: encode(payment.id) };
  }
  const missing = (code: string) => `Payment method ${code} is not a Stripe Terminal payment method in this channel; this payment was taken by Stripe Terminal, so give a Stripe Terminal payment method the code ${code}, then refund again`;
  type Card = { id: string; pi: string; encoded: string };
  type Row = [paymentId: string, total: number, state: string];
  /** One mug costs 1000 with tax: card A pays 500, card B the rest. */
  async function twoCardSale(quantity = 2, pis = [0, 1].map(() => 'pi_' + randomUUID().replaceAll('-', '')), more: Parameters<typeof orderCommand>[0] = []) {
    const sale = orderCommand([{ variantId: variantIds.mug[0], quantity, unitPriceMinor: 800 }, ...more]);
    sale.payload.payments = [
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: 500 },
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-2', amountMinor: sale.payload.totalMinor - 500 },
    ];
    const result = await post(sale);
    expect(result).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    const rows = await payments().find({ where: { id: In(order.payments.map(row => decode(row.id))) }, order: { id: 'ASC' } });
    const cards: Card[] = [];
    for (const [index, pi] of pis.entries()) {
      const payment = rows[index];
      const metadata: Payment['metadata'] = { ...payment.metadata, tender: { ...payment.metadata.tender, reference: pi },
        stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
      await payments().update(payment.id, { method: 'stripe-terminal', transactionId: pi, metadata });
      cards.push({ id: String(payment.id), pi, encoded: encode(payment.id) });
    }
    return { order, a: cards[0], b: cards[1] };
  }
  async function moneyRefund(order: ReadOrder, totalMinor: number, clientRefundId: string = randomUUID()) {
    const command = await refundFor(order);
    return { ...command, payload: { ...command.payload, clientRefundId, lines: [] as typeof command.payload.lines, shippingMinor: 0, adjustmentMinor: totalMinor, totalMinor } };
  }
  /** A till refund that Stripe answers pending takes `amount` of card A; `free` makes Stripe list it as failed. */
  async function occupy(order: ReadOrder, a: Card, amount: number) {
    status = 'pending';
    expect(await post(await moneyRefund(order, amount))).toMatchObject({ refund: { refunds: [{ paymentId: a.encoded, totalMinor: amount, state: 'Pending' }] } });
    status = 'succeeded';
    const pending = stripe.at(-1)!;
    return () => { pending.status = 'failed'; };
  }
  async function transient(command: unknown) {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...refunder }, body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(503);
  }
  /** Sends the command; after `before` normal answers the next POST at Stripe times out, landed or not. */
  async function lose(command: unknown, { before = 0, lands = true } = {}) {
    const land = fake.createRefund.getMockImplementation()!;
    for (let sent = 0; sent < before; sent++) fake.createRefund.mockImplementationOnce(land);
    fake.createRefund.mockImplementationOnce(async (...args) => {
      if (lands) await land(...args);
      throw new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
    });
    await transient(command);
    fake.createRefund.mockClear();
  }
  /** Card A is full, 300 lands on card B with its answer lost, then card A is free again. */
  async function lostOnB(build = (order: ReadOrder) => moneyRefund(order, 300)) {
    const sale = await twoCardSale();
    const free = await occupy(sale.order, sale.a, 500);
    const command = await build(sale.order);
    await lose(command);
    expect(stripe.at(-1)).toMatchObject({ payment_intent: sale.b.pi, amount: command.payload.totalMinor });
    free();
    return { ...sale, command, landed: stripe.at(-1)! };
  }
  /** Records card A's failed filler, so A is free in Vendure too; done before a second method makes the reconciler skip the order. */
  const freeA = async (order: ReadOrder) => {
    const { tallyReconcilePendingRefunds: rows } = await adminClient.query(parse('mutation Free($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { state } }'), { orderId: order.id });
    expect(rows).toEqual([{ state: 'Failed' }]);
  };
  const paidBy = (clientRefundId: string) => stripe.filter(entry => entry.status !== 'failed' && entry.metadata!.tally_refund_key.startsWith(`tally-refund-${clientRefundId}-pi_`))
    .map(entry => [entry.payment_intent, entry.amount]);
  /** The refund rows Vendure holds for a card, without the Failed ones. */
  const recorded = async (order: ReadOrder, card: Card) => (await readOrder(order.id)).payments.find(row => row.id === card.encoded)!.refunds
    .filter(row => row.state !== 'Failed').map(row => [row.total, row.state, row.transactionId]);
  /** Sends a dashboard refund on the card and holds its POST at Stripe, sends the till's refund, and lets Stripe answer once the till waits for the order row or the PaymentIntent lock.
   * With `spread`, the dashboard refund names no amount, so Vendure refunds the lines over all payments, the card (its share is `amount`) first. */
  async function whileInFlight(card: Card, command: unknown, { amount = 50, lines = [] as Array<{ orderLineId: string; quantity: number }>, answer = 'succeeded', spread = false, send = post as (command: unknown) => Promise<unknown> } = {}) {
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { reached = resolve; });
    const land = fake.createRefund.getMockImplementation()!;
    fake.createRefund.mockImplementationOnce(async (...args) => {
      reached();
      await held;
      return Object.assign(await land(...args), { status: answer });
    });
    const dashboard = adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) { refundOrder(input: $input) {
      ... on Refund { total state } ... on ErrorResult { errorCode message } } }`),
    { input: { paymentId: card.encoded, ...(spread ? {} : { amount }), lines, shipping: 0, adjustment: 0, reason: 'Dashboard' } });
    let till: Promise<unknown> | undefined;
    try {
      await Promise.race([started, dashboard]);
      expect(fake.createRefund.mock.calls.map(([pi, sent]) => [pi, sent])).toEqual([[card.pi, amount]]);
      till = send(command);
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        await delay(50);
        const [{ n }] = await connection.rawConnection.query("SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'transactionid' AND NOT l.granted AND a.datname = current_database()");
        waiting = n >= 1;
      }
      expect(waiting).toBe(true);
    } finally {
      release();
      await Promise.allSettled([dashboard, till]);
    }
    expect(await dashboard).toEqual({ refundOrder: { total: amount, state: answer === 'failed' ? 'Failed' : answer === 'pending' ? 'Pending' : 'Settled' } });
    return till;
  }
  /** The refunds this till refund sent to Stripe since the last mockClear. */
  const postedBy = (clientRefundId: string) => fake.createRefund.mock.calls.filter(([, , key]) => key!.startsWith(`tally-refund-${clientRefundId}-pi_`)).map(([pi, amount]) => [pi, amount]);
  /** Vendure has exactly one row for each refund Stripe has on the card, and they are `expected`, smallest first. */
  async function booked(order: ReadOrder, card: Card, expected: Array<[number, string]>) {
    const bySize = (left: unknown[], right: unknown[]) => Number(left[0]) - Number(right[0]);
    const atStripe = stripe.filter(entry => entry.payment_intent === card.pi).map(entry => [entry.amount, entry.id]).sort(bySize);
    const rows = (await readOrder(order.id)).payments.find(row => row.id === card.encoded)!.refunds.map(row => [row.total, row.state, row.metadata.stripeRefundId]).sort(bySize);
    expect(rows).toEqual(expected.map(([total, state], index) => [total, state, atStripe[index]?.[1]]));
    expect(atStripe).toHaveLength(expected.length);
  }
  const raw = async (command: unknown) => {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...refunder }, body: JSON.stringify({ commands: [command] }) });
    return { status: response.status, body: await response.json() };
  };
  const eur = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;
  /** The whole answer to a refund that Stripe holds and that cannot be applied (#1326, #1327). */
  const holdOf = (command: { id: string }, refunds: StripeRefund[]) => ({ status: 409, body: { code: 'needs_admin', id: command.id, reason: 'held_at_stripe',
    message: `Stripe already has ${eur(refunds.reduce((sum, refund) => sum + refund.amount, 0))} of this refund: ${refunds.map(refund => `${refund.id} for ${eur(refund.amount)}`).join(', ')}. It is not recorded in Vendure.` } });
  /** Sends the refund and expects the hold: the hold is stored, no cash is paid (`others` are all the order's refunds), and only `posts` go to Stripe. */
  async function held(order: ReadOrder, command: Awaited<ReturnType<typeof refundFor | typeof moneyRefund>>, refunds: StripeRefund[], others: Row[] = [], posts: Array<[string, number]> = []) {
    const before = postedBy(command.payload.clientRefundId).length;
    expect(await raw(command)).toEqual(holdOf(command, refunds));
    expect(postedBy(command.payload.clientRefundId).slice(before)).toEqual(posts);
    await noRefundStored(order, command, others, 'needs_admin');
  }
  async function refused(command: Awaited<ReturnType<typeof refundFor | typeof moneyRefund>>, code: string, message: string, paymentId: string, method: string) {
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
    expect(fake.listRefunds).toHaveBeenCalledTimes(3);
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
    expect(fake.listRefunds).toHaveBeenCalledTimes(3);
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
    const [lo, hi] = [randomUUID(), randomUUID()].map(id => 'pi_' + id.replaceAll('-', '')).sort((left, right) => left < right ? -1 : 1);
    const { order } = await twoCardSale(1, [hi, lo]);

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

  it('(t1) a resend finds the refund it already made on card B, although card A is free again (#1306)', async () => {
    const { order, a, b, command, landed } = await lostOnB();
    const result = await post(command);
    expect({ paid: paidBy(command.payload.clientRefundId), posted: fake.createRefund.mock.calls }).toEqual({ paid: [[b.pi, 300]], posted: [] });
    expect(result).toMatchObject({ status: 'applied', refund: { totalMinor: 300, refunds: [{ paymentId: b.encoded, totalMinor: 300, state: 'Settled' }] } });
    const rows = (await readOrder(order.id)).payments;
    expect(rows.find(row => row.id === a.encoded)!.refunds).toMatchObject([{ state: 'Failed' }]);
    expect(rows.find(row => row.id === b.encoded)!.refunds).toMatchObject([{ state: 'Settled', transactionId: landed.id }]);
  });

  it('(t2) the same with an order line and restock: the line is refunded once and its stock comes back once', async () => {
    const { order, a, b, command, landed } = await lostOnB(async sold => {
      const full = await refundFor(sold);
      const lines = [{ ...full.payload.lines[0], quantity: 1 }];
      return { ...full, payload: { ...full.payload, lines, totalMinor: 1000 } };
    });
    const stock = (await readOrder(order.id)).lines[0].productVariant.stockOnHand;
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied', refund: { totalMinor: 1000, refunds: [{ paymentId: b.encoded, state: 'Settled' }] } });
    expect(await post(command)).toEqual({ ...result, status: 'duplicate' });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(paidBy(command.payload.clientRefundId)).toEqual([[b.pi, 1000]]);
    expect(await recorded(order, a)).toEqual([]);
    expect(await recorded(order, b)).toEqual([[1000, 'Settled', landed.id]]);
    expect((await readOrder(order.id)).lines[0].productVariant.stockOnHand).toBe(stock + 1);
    const rows = await payments().findOneOrFail({ where: { id: decode(b.encoded) }, relations: ['refunds', 'refunds.lines'] });
    expect(rows.refunds.flatMap(row => row.lines.map(line => line.quantity))).toEqual([1]);
  });

  [
    { name: "(t3) a refund split over both cards whose second answer was lost adopts both legs, at the amounts they were paid", lands: true },
    { name: '(t4) a refund split over both cards whose second leg never landed adopts the first and pays the second once', lands: false },
  ].forEach(({ name, lands }) => it(name, async () => {
    const { order, a, b } = await twoCardSale();
    const free = await occupy(order, a, 300);
    const command = await moneyRefund(order, 700);
    await lose(command, { before: 1, lands });
    const { clientRefundId } = command.payload;
    expect(paidBy(clientRefundId)).toEqual([[a.pi, 200], ...(lands ? [[b.pi, 500]] : [])]);
    free();
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 700,
      refunds: [{ paymentId: a.encoded, totalMinor: 200, state: 'Settled' }, { paymentId: b.encoded, totalMinor: 500, state: 'Settled' }] } });
    expect(fake.createRefund.mock.calls).toEqual(lands ? [] : [[b.pi, 500, `tally-refund-${clientRefundId}-${b.pi}-${b.id}`]]);
    expect(paidBy(clientRefundId)).toEqual([[a.pi, 200], [b.pi, 500]]);
    const idOn = (card: Card) => stripe.find(entry => entry.payment_intent === card.pi && entry.status === 'succeeded')!.id;
    expect(await recorded(order, a)).toEqual([[200, 'Settled', idOn(a)]]);
    expect(await recorded(order, b)).toEqual([[500, 'Settled', idOn(b)]]);
  }));

  it('(t5) a refund that never landed on card B is paid once, from card A', async () => {
    const { order, a, b } = await twoCardSale();
    const free = await occupy(order, a, 500);
    const command = await moneyRefund(order, 300);
    await lose(command, { lands: false });
    free();
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: a.encoded, totalMinor: 300 }] } });
    expect(fake.createRefund.mock.calls.map(([pi, amount]) => [pi, amount])).toEqual([[a.pi, 300]]);
    expect(await recorded(order, b)).toEqual([]);
  });

  ['failed', 'canceled'].forEach(gone => it(`(t6) a refund on card B that is ${gone} at Stripe by then is paid once, from card A`, async () => {
    const { order, a, b, command, landed } = await lostOnB();
    landed.status = gone;
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: a.encoded, totalMinor: 300 }] } });
    expect(fake.createRefund.mock.calls.map(([pi, amount]) => [pi, amount])).toEqual([[a.pi, 300]]);
    expect(await recorded(order, b)).toEqual([]);
  }));

  it.each(['timeout', 'has_more'])("(t7) while card B's refunds cannot be read (%s) the resend is asked to try again, and pays nothing", async failure => {
    const { order, b, command, landed } = await lostOnB();
    const list = fake.listRefunds.getMockImplementation()!;
    const warn = vi.spyOn(Logger, 'warn');
    try {
      fake.listRefunds.mockImplementation(async pi => {
        if (pi !== b.pi) return list(pi);
        if (failure === 'timeout') throw new Error('no answer for key sk_test_refund');
        return { ...await list(pi), data: [], has_more: true as false };
      });
      await transient(command);
      expect(fake.createRefund).not.toHaveBeenCalled();
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain(`could not read the refunds of ${b.pi}`);
      expect(logged).not.toContain('sk_test_refund');
    } finally { warn.mockRestore(); fake.listRefunds.mockImplementation(list); }
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: b.encoded, totalMinor: 300 }] } });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await recorded(order, b)).toEqual([[300, 'Settled', landed.id]]);
  });

  // With one Stripe Terminal method in the channel a gone code still leads to it, so card B's refund is found; a refusal would make the till start a new refund.
  [
    { name: "(t8) while no single method answers for card B's code the resend is asked to try again", spare: true },
    { name: "(t8b) with one Stripe Terminal method left, a gone code on card B is asked to try again", spare: false },
  ].forEach(({ name, spare }) => it(name, async () => {
    const { order, b, command, landed } = await lostOnB();
    const code = `stripe-gone-${randomUUID().slice(0, 8)}`;
    const method = spare ? await createMethod(`stripe-spare-${randomUUID().slice(0, 8)}`) : undefined;
    try {
      await payments().update(b.id, { method: code });
      await transient(command);
      expect(fake.createRefund).not.toHaveBeenCalled();
      expect(await recorded(order, b)).toEqual([]);
      await payments().update(b.id, { method: 'stripe-terminal' });
      expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: b.encoded, totalMinor: 300 }] } });
      expect(fake.createRefund).not.toHaveBeenCalled();
      expect(await recorded(order, b)).toEqual([[300, 'Settled', landed.id]]);
    } finally { if (method) await removeMethod(method); }
  }));

  it('(t9) a refund on card B that waits for an action at Stripe is asked to try again, and pays nothing', async () => {
    const { order, a, b, command, landed } = await lostOnB();
    landed.status = 'requires_action';
    await transient(command);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect([...await recorded(order, a), ...await recorded(order, b)]).toEqual([]);
  });

  [
    { name: '(t10) a lower amount under the same clientRefundId', total: 200, found: 300 },
    { name: '(t10b) a higher amount under the same clientRefundId that no other card can take', total: 2000, found: 300 },
    { name: '(t10c) a found refund larger than what is left on its card', total: 2000, found: 1600 },
  ].forEach(({ name, total, found }) => it(`${name} is held before any POST, and names the refund found (#1327, row 19)`, async () => {
    const { order, a, b, command, landed } = await lostOnB();
    landed.amount = found;
    const again = await moneyRefund(order, total, command.payload.clientRefundId);
    await held(order, again, [landed], [[a.encoded, 500, 'Failed']]);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect([...await recorded(order, a), ...await recorded(order, b)]).toEqual([]);
  }));

  it('(t11) cash under the same clientRefundId is refused as a cash refund of a Stripe payment', async () => {
    const { order, b, command } = await lostOnB();
    const cash = await moneyRefund(order, 300, command.payload.clientRefundId);
    cash.payload.destination = 'cash';
    expect(await post(cash)).toEqual({ id: cash.id, status: 'rejected', error: { code: 'invalid_payload',
      message: `destination: cash cannot refund Stripe Terminal payment ${b.encoded}; refund it to original_method` } });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it("(t12) another refund whose id starts with this one's is not taken for it", async () => {
    const { order, a, b } = await twoCardSale();
    const free = await occupy(order, a, 500);
    const command = await moneyRefund(order, 300);
    const { clientRefundId } = command.payload;
    expect(await post(await moneyRefund(order, 300, `${clientRefundId}-pi_2`))).toMatchObject({ refund: { refunds: [{ paymentId: b.encoded, state: 'Settled' }] } });
    const other = stripe.at(-1)!;
    free();
    fake.createRefund.mockClear();
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: a.encoded, totalMinor: 300, state: 'Settled' }] } });
    expect(fake.createRefund.mock.calls).toEqual([[a.pi, 300, `tally-refund-${clientRefundId}-${a.pi}-${a.id}`]]);
    expect(await recorded(order, b)).toEqual([[300, 'Settled', other.id]]);
  });

  it('(t14) when card A fails its share, the refund is held and names the one found on card B (#1327, row 20)', async () => {
    const { order, a, command, landed } = await lostOnB();
    const more = await moneyRefund(order, 500, command.payload.clientRefundId);
    status = 'failed';
    await held(order, more, [landed], [[a.encoded, 500, 'Failed']], [[a.pi, 200]]);
    expect(fake.createRefund.mock.calls.map(([pi, amount]) => [pi, amount])).toEqual([[a.pi, 200]]);
  });

  [
    { name: '(t15) a resend that finds its refund on card B while the one Stripe method is disabled is asked to try again, then records it', own: false },
    { name: "(t15b) the same with the cards on two methods and only card B's disabled", own: true },
  ].forEach(({ name, own }) => it(name, async () => {
    const { order, a, b, command, landed } = await lostOnB();
    const code = own ? `stripe-b-${randomUUID().slice(0, 8)}` : 'stripe-terminal';
    const method = own ? await createMethod(code) : stripeMethod;
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await payments().update(b.id, { method: code });
      await enableMethod(method, false);
      await transient(command);
      expect(fake.createRefund).not.toHaveBeenCalled();
      expect([...await recorded(order, a), ...await recorded(order, b)]).toEqual([]);
      expect(JSON.stringify(warn.mock.calls)).toContain(`refund_uncertain: Payment method ${code} is disabled; enable it in the store, then refund again; already refunded at the card processor and not recorded in Vendure: ${landed.id} for 300`);
      await enableMethod(method, true);
      expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 300, refunds: [{ paymentId: b.encoded, totalMinor: 300, state: 'Settled' }] } });
      expect(paidBy(command.payload.clientRefundId)).toEqual([[b.pi, 300]]);
      expect(await recorded(order, a)).toEqual([]);
      expect(await recorded(order, b)).toEqual([[300, 'Settled', landed.id]]);
    } finally {
      warn.mockRestore();
      if (own) await removeMethod(method); else await enableMethod(method, true);
    }
  }));

  it("(t16) a disabled Stripe Terminal method with the cards' code stops neither a first refund nor a resend", async () => {
    const { order, b, command, landed } = await lostOnB();
    await freeA(order);
    const method = await createMethod('stripe-terminal', 'tally-stripe-terminal', false);
    try {
      const sale = await twoCardSale();
      const first = await moneyRefund(sale.order, 300);
      expect(await post(first)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: sale.a.encoded, totalMinor: 300, state: 'Settled' }] } });
      expect(paidBy(first.payload.clientRefundId)).toEqual([[sale.a.pi, 300]]);
      expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: b.encoded, totalMinor: 300, state: 'Settled' }] } });
      expect(paidBy(command.payload.clientRefundId)).toEqual([[b.pi, 300]]);
      expect(await recorded(order, b)).toEqual([[300, 'Settled', landed.id]]);
    } finally { await removeMethod(method); }
  });

  it('(t17) with nothing refunded at Stripe, a disabled method on the planned card is refused as before', async () => {
    const { order, a } = await twoCardSale();
    const code = `stripe-off-${randomUUID().slice(0, 8)}`;
    const method = await createMethod(code, 'tally-stripe-terminal', false);
    try {
      await payments().update(a.id, { method: code });
      await refused(await moneyRefund(order, 300), 'payment_method_disabled', `Payment method ${code} is disabled; enable it in the store, then refund again`, a.encoded, code);
    } finally { await removeMethod(method); }
  });

  it("(t18) when card B declines its share, the refund is held and names the one found on card A once (#1327, row 20)", async () => {
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 700);
    await lose(command, { before: 1, lands: false });
    const [landed] = stripe;
    status = 'failed';
    await held(order, command, [landed], [], [[b.pi, 200]]);
    expect(landed.payment_intent).toBe(a.pi);
    expect(fake.createRefund.mock.calls.map(([pi, amount]) => [pi, amount])).toEqual([[b.pi, 200]]);
  });

  it("(t19) while two disabled Stripe Terminal methods share the cards' code, a resend whose refund landed on card B is asked to try again, then records it", async () => {
    const { order, a, b, command, landed } = await lostOnB();
    await freeA(order);
    const second = await createMethod('stripe-terminal', 'tally-stripe-terminal', false);
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await enableMethod(stripeMethod, false);
      await transient(command);
      expect(fake.createRefund).not.toHaveBeenCalled();
      expect([...await recorded(order, a), ...await recorded(order, b)]).toEqual([]);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('refund_uncertain: Payment method stripe-terminal is disabled; enable it in the store, then refund again');
      expect(logged).not.toContain('already refunded at the card processor');
      await enableMethod(stripeMethod, true);
      expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 300, refunds: [{ paymentId: b.encoded, totalMinor: 300, state: 'Settled' }] } });
      expect(paidBy(command.payload.clientRefundId)).toEqual([[b.pi, 300]]);
      expect(await recorded(order, a)).toEqual([]);
      expect(await recorded(order, b)).toEqual([[300, 'Settled', landed.id]]);
    } finally { warn.mockRestore(); await enableMethod(stripeMethod, true); await removeMethod(second); }
  });

  it('(t20) the same two disabled methods with nothing refunded: the first send is asked to try again too', async () => {
    const { order } = await twoCardSale();
    const second = await createMethod('stripe-terminal', 'tally-stripe-terminal', false);
    try {
      await enableMethod(stripeMethod, false);
      await transient(await moneyRefund(order, 300));
      expect(fake.createRefund).not.toHaveBeenCalled();
      expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
    } finally { await enableMethod(stripeMethod, true); await removeMethod(second); }
  });

  it("(t21) a refund found on card B while an enabled Tally POS method holds the disabled Stripe method's code is asked to try again, then recorded", async () => {
    const { order, a, b, command, landed } = await lostOnB();
    let other: string | undefined = await createMethod('stripe-terminal', 'tally-pos');
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await enableMethod(stripeMethod, false);
      await transient(command);
      expect(fake.createRefund).not.toHaveBeenCalled();
      expect([...await recorded(order, a), ...await recorded(order, b)]).toEqual([]);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('refund_uncertain: Payment method stripe-terminal is the code of an enabled Tally POS payment method in this channel');
      expect(logged).toContain(`already refunded at the card processor and not recorded in Vendure: ${landed.id} for 300`);
      await removeMethod(other);
      other = undefined;
      await enableMethod(stripeMethod, true);
      expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 300, refunds: [{ paymentId: b.encoded, totalMinor: 300, state: 'Settled' }] } });
      expect(paidBy(command.payload.clientRefundId)).toEqual([[b.pi, 300]]);
      expect(await recorded(order, b)).toEqual([[300, 'Settled', landed.id]]);
    } finally { warn.mockRestore(); if (other) await removeMethod(other); await enableMethod(stripeMethod, true); }
  });

  it("(t22) a resend that finds card A's share while only card B's own method is disabled is asked to try again, then pays card B once", async () => {
    const { order, a, b } = await twoCardSale();
    const code = `stripe-b-${randomUUID().slice(0, 8)}`;
    const method = await createMethod(code);
    try {
      await payments().update(b.id, { method: code });
      const command = await moneyRefund(order, 700);
      await lose(command, { before: 1, lands: false });
      await enableMethod(method, false);
      await transient(command);
      expect(paidBy(command.payload.clientRefundId)).toEqual([[a.pi, 500]]);
      await enableMethod(method, true);
      expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 700 } });
      expect(paidBy(command.payload.clientRefundId)).toEqual([[a.pi, 500], [b.pi, 200]]);
    } finally { await removeMethod(method); }
  });

  it("(t23) of two Stripe Terminal methods with the cards' code only the enabled one's key is used, whichever was made first", async () => {
    const second = await createMethod('stripe-terminal', 'tally-stripe-terminal', false, 'sk_test_second');
    try {
      for (const [on, off, key] of [[stripeMethod, second, 'sk_test_refund'], [second, stripeMethod, 'sk_test_second']]) {
        await enableMethod(off, false);
        await enableMethod(on, true);
        const command = await moneyRefund((await twoCardSale()).order, 700);
        clientFor.mockClear();
        expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 700 } });
        expect([...new Set(clientFor.mock.calls.map(([secretKey]) => secretKey))]).toEqual([key]);
      }
    } finally { await enableMethod(stripeMethod, true); await removeMethod(second); }
  });

  it('(u1) a dashboard refund on card B that was in flight is counted before any POST, and a new refund of the rest is applied (#1309)', async () => {
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 2000);
    const result = await whileInFlight(b, command);
    expect({ posted: postedBy(command.payload.clientRefundId), result }).toMatchObject({ posted: [],
      result: { status: 'rejected', error: { code: 'amount_mismatch', data: { expectedMinor: 2000, serverMinor: 1950 } } } });
    const rest = await moneyRefund(order, 1950);
    expect(await post(rest)).toMatchObject({ status: 'applied', refund: { totalMinor: 1950 } });
    expect(postedBy(rest.payload.clientRefundId)).toEqual([[a.pi, 500], [b.pi, 1450]]);
    await booked(order, a, [[500, 'Settled']]);
    await booked(order, b, [[50, 'Settled'], [1450, 'Settled']]);
  });

  it('(u2) a dashboard refund of one of the two mugs that was in flight on card B counts as refunded for the lines (#1309)', async () => {
    const { order, a, b } = await twoCardSale();
    const command = await refundFor(order);
    const orderLineId = order.lines[0].id;
    expect(await whileInFlight(b, command, { amount: 1000, lines: [{ orderLineId, quantity: 1 }] })).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ orderLineId, quantity: 2, refundableQuantity: 1 }] } } });
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await booked(order, a, []);
    await booked(order, b, [[1000, 'Settled']]);
  });

  [
    { name: '(u3) 50 in flight on card B leaves a refund of 700 as it was planned', on: 'b' as const, total: 700, answer: 'succeeded', paid: [500, 200], booksA: [], booksB: [[50, 'Settled']] },
    { name: '(u4) 50 in flight on card A moves 50 of a refund of 700 to card B', on: 'a' as const, total: 700, answer: 'succeeded', paid: [450, 250], booksA: [[50, 'Settled']], booksB: [] },
    { name: '(u5) 50 in flight on card B that fails at Stripe leaves the whole card to refund', on: 'b' as const, total: 2000, answer: 'failed', paid: [500, 1500], booksA: [], booksB: [[50, 'Failed']] },
  ].forEach(({ name, on, total, answer, paid, booksA, booksB }) => it(`${name} (#1309)`, async () => {
    const sale = await twoCardSale();
    const { order, a, b } = sale;
    const command = await moneyRefund(order, total);
    expect(await whileInFlight(sale[on], command, { answer })).toMatchObject({ status: 'applied', refund: { totalMinor: total,
      refunds: [{ paymentId: a.encoded, totalMinor: paid[0], state: 'Settled' }, { paymentId: b.encoded, totalMinor: paid[1], state: 'Settled' }] } });
    expect(postedBy(command.payload.clientRefundId)).toEqual([[a.pi, paid[0]], [b.pi, paid[1]]]);
    await booked(order, a, [...booksA, [paid[0], 'Settled']] as Array<[number, string]>);
    await booked(order, b, [...booksB, [paid[1], 'Settled']] as Array<[number, string]>);
  }));

  it("(u6) a resend whose 500 landed on card A, with 50 in flight on card B, is held and pays nothing (#1327, row 18), and a new refund of the rest names card A's refund (#1309)", async () => {
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 2000);
    await lose(command);
    const [landed] = stripe;
    expect(landed).toMatchObject({ payment_intent: a.pi, amount: 500 });
    expect(await whileInFlight(b, command, { send: raw })).toEqual(holdOf(command, [landed]));
    await noRefundStored(order, command, [[b.encoded, 50, 'Settled']], 'needs_admin');
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    const rest = await moneyRefund(order, 1950);
    expect(await post(rest)).toMatchObject({ status: 'rejected', error: { code: 'payment_method_unavailable', data: { paymentId: a.encoded },
      message: `Vendure did not settle the refund under payment method stripe-terminal (refund_mismatch: Stripe refund ${landed.id} for 500 is not recorded in Vendure; reconcile in Stripe before refunding); nothing was refunded` } });
    expect(postedBy(rest.payload.clientRefundId)).toEqual([]);
    expect(await recorded(order, a)).toEqual([]);
    await booked(order, b, [[50, 'Settled']]);
  });

  it("(u7) when Vendure refuses card B's leg after card A was paid, the till is asked to try again, and the resend pays only card B (#1309)", async () => {
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 700);
    const orderService = server.app.get(OrderService);
    const original = orderService.refundOrder.bind(orderService);
    const spy = vi.spyOn(orderService, 'refundOrder').mockImplementationOnce(original).mockResolvedValueOnce(new RefundAmountError({ maximumRefundable: 0 }));
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await transient(command);
      expect(spy).toHaveBeenCalledTimes(2);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain(`refund_uncertain: Vendure refused the refund under payment method stripe-terminal (REFUND_AMOUNT_ERROR: REFUND_AMOUNT_ERROR); already refunded at the card processor and not recorded in Vendure: ${stripe[0].id} for 500`);
      expect(logged).not.toContain('nothing else was refunded');
      expect(logged).not.toContain('may already have been refunded');
    } finally { warn.mockRestore(); spy.mockRestore(); }
    expect(paidBy(command.payload.clientRefundId)).toEqual([[a.pi, 500]]);
    expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toBeNull();
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 700,
      refunds: [{ paymentId: a.encoded, totalMinor: 500, state: 'Settled' }, { paymentId: b.encoded, totalMinor: 200, state: 'Settled' }] } });
    expect(postedBy(command.payload.clientRefundId)).toEqual([[a.pi, 500], [b.pi, 200]]);
    await booked(order, a, [[500, 'Settled']]);
    await booked(order, b, [[200, 'Settled']]);
  });

  it("(u8) when Vendure refuses the first leg, the platform_error is stored as before (#1309)", async () => {
    const { order } = await twoCardSale();
    const command = await moneyRefund(order, 700);
    const spy = vi.spyOn(server.app.get(OrderService), 'refundOrder').mockResolvedValueOnce(new RefundAmountError({ maximumRefundable: 0 }));
    const rejection = { id: command.id, status: 'rejected', error: { code: 'platform_error', message: 'REFUND_AMOUNT_ERROR: REFUND_AMOUNT_ERROR',
      data: { platformCode: 'REFUND_AMOUNT_ERROR', platformMessage: 'REFUND_AMOUNT_ERROR' } } };
    try {
      expect(await post(command)).toEqual(rejection);
      expect(await post(command)).toEqual(rejection);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
    expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'rejected' });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
  });

  [
    { name: "(u9) a store rule that refuses card B's refund after both cards were paid", split: true, total: 713, refuses: 213, paid: [500, 213] },
    { name: '(u10) a store rule that refuses the refund of an order with one card after it was paid', split: false, total: 217, refuses: 217, paid: [217] },
    { name: "(u11) a store rule that refuses the first card's refund after it was paid", split: true, total: 217, refuses: 217, paid: [217] },
    { name: '(u14) a store rule that refuses the refund of an order with one card while it is pending at Stripe', split: false, total: 217, refuses: 217, paid: [217], answer: 'pending', state: 'Pending' },
  ].forEach(({ name, split, total, refuses, paid, answer = 'succeeded', state = 'Settled' }) => it(`${name}: the till is asked to try again until the store allows it (#1309)`, async () => {
    const sale = split ? await twoCardSale() : undefined;
    const single = sale ? undefined : await stripeSale();
    const order = (sale ?? single!).order;
    const cards: Card[] = sale ? [sale.a, sale.b] : [{ id: String(single!.paymentId), pi: single!.pi, encoded: single!.encoded }];
    const command = await moneyRefund(order, total);
    const atStripe = paid.map((amount, index) => [cards[index].pi, amount]);
    status = answer;
    const warn = vi.spyOn(Logger, 'warn');
    try {
      vetoed.add(refuses);
      for (let send = 0; send < 2; send++) {
        warn.mockClear();
        await transient(command);
        expect(paidBy(command.payload.clientRefundId)).toEqual(atStripe);
        expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toBeNull();
        expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).toContain('refund_uncertain: Vendure refused the refund under payment method stripe-terminal (REFUND_STATE_TRANSITION_ERROR: The store refuses this refund); this card may already have been refunded at the card processor');
        if (paid.length > 1) expect(logged).toContain(`; already refunded at the card processor and not recorded in Vendure: ${stripe[0].id} for 500`);
        expect(logged).not.toContain('nothing else was refunded');
      }
    } finally { vetoed.clear(); warn.mockRestore(); }
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: total,
      refunds: paid.map((amount, index) => ({ paymentId: cards[index].encoded, totalMinor: amount, state })) } });
    expect(stripe.map(entry => [entry.payment_intent, entry.amount])).toEqual(atStripe);
    for (const [index, card] of cards.entries()) await booked(order, card, index < paid.length ? [[paid[index], state]] : []);
  }));

  it('(u12) a refund that Stripe fails, and whose move to Failed the store refuses, is refused and can be sent again (#1309)', async () => {
    const { order, pi, encoded } = await stripeSale();
    const command = await moneyRefund(order, 217);
    status = 'failed';
    vetoed.add(217);
    try {
      expect(await post(command)).toEqual({ id: command.id, status: 'rejected', error: { code: 'payment_method_unavailable', data: { paymentId: encoded, method: 'stripe-terminal' },
        message: 'Vendure refused the refund under payment method stripe-terminal (REFUND_STATE_TRANSITION_ERROR: The store refuses this refund); nothing was refunded' } });
      expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id }))
        .toMatchObject({ status: 'rejected', result: { retry: expect.any(String) } });
      expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
    } finally { vetoed.clear(); }
    status = 'succeeded';
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 217, refunds: [{ paymentId: encoded, totalMinor: 217, state: 'Settled' }] } });
    expect(paidBy(command.payload.clientRefundId)).toEqual([[pi, 217]]);
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toMatchObject([{ total: 217, state: 'Settled', transactionId: stripe.at(-1)!.id }]);
  });

  it("(u13) when Stripe fails card B's refund after card A was paid, and the store refuses its move to Failed, the till is asked to try again (#1309)", async () => {
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 713);
    const land = fake.createRefund.getMockImplementation()!;
    fake.createRefund.mockImplementationOnce(land).mockImplementationOnce(async (...args) => Object.assign(await land(...args), { status: 'failed' }));
    vetoed.add(213);
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await transient(command);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain(`already refunded at the card processor and not recorded in Vendure: ${stripe[0].id} for 500`);
      expect(logged).not.toContain('may already have been refunded');
      expect(logged).not.toContain('nothing else was refunded');
      expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toBeNull();
      expect((await readOrder(order.id)).payments.flatMap(row => row.refunds)).toEqual([]);
    } finally { vetoed.clear(); warn.mockRestore(); }
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 713,
      refunds: [{ paymentId: a.encoded, totalMinor: 500, state: 'Settled' }, { paymentId: b.encoded, totalMinor: 213, state: 'Settled' }] } });
    expect(paidBy(command.payload.clientRefundId)).toEqual([[a.pi, 500], [b.pi, 213]]);
    expect(postedBy(command.payload.clientRefundId)).toEqual([[a.pi, 500], [b.pi, 213], [b.pi, 213]]);
  });

  it('(u15) a cash refund that the store refuses keeps its stored platform_error (#1309)', async () => {
    const { order } = await stripeSale(true);
    const command = await moneyRefund(order, 217);
    command.payload.destination = 'cash';
    vetoed.add(217);
    try {
      const first = await post(command);
      expect(first).toMatchObject({ status: 'rejected', error: { code: 'platform_error', data: { platformCode: 'REFUND_STATE_TRANSITION_ERROR' } } });
      expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'rejected' });
      expect(await post(command)).toEqual(first);
    } finally { vetoed.clear(); }
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  // #1321: a till refund of an order with one card asks Stripe about itself first. The row numbers are those of the table in the PR.
  type Sale = Awaited<ReturnType<typeof stripeSale>>;
  const cardOf = ({ paymentId, pi, encoded }: Sale): Card => ({ id: String(paymentId), pi, encoded });
  const expired = () => new StripeRequestError('Expired API Key provided: sk_test_refund', 401, undefined, false);
  const timedOut = () => new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
  const missingAt = (pi: string, code?: string, message = `No such payment_intent: '${pi}'`) => new StripeRequestError(message, 404, code, false);
  /** Stripe answers every list of this card with `error` while `during` runs. */
  async function whileUnreadable(pi: string, error: Error, during: () => Promise<void>, when = () => true) {
    const list = fake.listRefunds.getMockImplementation()!;
    fake.listRefunds.mockImplementation(async asked => {
      if (asked === pi && when()) throw error;
      return list(asked);
    });
    try { await during(); } finally { fake.listRefunds.mockImplementation(list); }
  }
  /** The same with a 401, but only from the moment Vendure starts the refund's leg number `leg`: just the handler's own read meets it. */
  async function whileHandlerCannotRead(pi: string, leg: number, during: () => Promise<void>) {
    const orderService = server.app.get(OrderService);
    const original = orderService.refundOrder.bind(orderService);
    let started = 0;
    const spy = vi.spyOn(orderService, 'refundOrder').mockImplementation((...args) => { started++; return original(...args); });
    try { await whileUnreadable(pi, expired(), during, () => started >= leg); } finally { spy.mockRestore(); }
  }
  /** The next POST throws first; calling the answer lets it land. */
  function holdPost() {
    const land = fake.createRefund.getMockImplementation()!;
    let sent!: Parameters<typeof land>;
    fake.createRefund.mockImplementationOnce(async (...args) => { sent = args; throw timedOut(); });
    return () => land(...sent);
  }
  const dashboardRefund = (paymentId: string, amount: number, lines: Array<{ orderLineId: string; quantity: number }> = []) => adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
    refundOrder(input: $input) { ... on Refund { total state } ... on ErrorResult { errorCode message } } }`),
  { input: { paymentId, amount, lines, shipping: 0, adjustment: 0, reason: 'Dashboard' } });
  /** Vendure stored no refund (the order has only the `others`, each [payment, total, state]) and either no command row or one with status `stored`. */
  async function noRefundStored(order: ReadOrder, command: { id: string }, others: Row[] = [], stored?: 'needs_admin' | 'rejected' | 'retry') {
    const row = await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id });
    if (stored === 'retry') expect(row).toMatchObject({ status: 'rejected', result: { retry: expect.any(String) } });
    else if (stored) expect(row).toMatchObject({ status: stored });
    else expect(row).toBeNull();
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds.map(refund => [row.id, refund.total, refund.state]))).toEqual(others);
  }
  const appliedOn = (card: Card, totalMinor: number) => ({ status: 'applied', refund: { totalMinor, refunds: [{ paymentId: card.encoded, totalMinor, state: 'Settled' }] } });

  it('(v1) rows 1, 2: a refund that landed with its answer lost waits while Stripe refuses the list, stores nothing, and is recorded once', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await lose(command);
    await whileUnreadable(sale.pi, expired(), async () => {
      await transient(command);
      await noRefundStored(sale.order, command);
    });
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(v2) row 3: a POST that lands only after Stripe refused the list is recorded by the resend, once', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    const land = holdPost();
    await transient(command);
    await whileUnreadable(sale.pi, expired(), async () => {
      await transient(command);
      await noRefundStored(sale.order, command);
    });
    await land();
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([[sale.pi, 300]]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(v2b) #1495, version 4 today: a refund that Stripe carries out after another till refunded the next item is recorded with its item by the resend, and Stripe is not asked to pay again', async () => {
    const sale = await stripeSale(false, 3);
    const x = await refundFor(sale.order);
    const y = await refundFor(sale.order);
    const item = { lines: [{ orderLineId: sale.order.lines[0].id, quantity: 1, restock: true }], shippingMinor: 0, totalMinor: 1000 };
    const X = { ...x, version: 4, payload: { ...x.payload, ...item } };
    const Y = { ...y, version: 4, payload: { ...y.payload, ...item } };
    const stock = (await readOrder(sale.order.id)).lines[0].productVariant.stockOnHand;
    const land = holdPost();
    await transient(X);
    expect(await post(Y)).toMatchObject({ status: 'applied' });
    await land();
    fake.createRefund.mockClear();
    expect(await post(X)).toMatchObject(appliedOn(cardOf(sale), 1000));
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(paidBy(X.payload.clientRefundId)).toEqual([[sale.pi, 1000]]);
    await booked(sale.order, cardOf(sale), [[1000, 'Settled'], [1000, 'Settled']]);
    const rows = await payments().findOneOrFail({ where: { id: sale.paymentId }, relations: ['refunds', 'refunds.lines'] });
    expect(rows.refunds.flatMap(row => row.lines.map(line => line.quantity))).toEqual([1, 1]);
    expect((await readOrder(sale.order.id)).lines[0].productVariant.stockOnHand).toBe(stock + 2);
  });

  it('#1495 row 7a: Stripe paid the whole refund late, so the resend records its item without paying again', async () => {
    const sale = await stripeSale(false, 3);
    const x = await refundFor(sale.order);
    const y = await refundFor(sale.order);
    const item = { lines: [{ orderLineId: sale.order.lines[0].id, quantity: 1, restock: true }], shippingMinor: 0, totalMinor: 1000, seenRefundIds: [] };
    const X = { ...x, version: 5, payload: { ...x.payload, ...item } };
    const Y = { ...y, version: 5, payload: { ...y.payload, ...item } };
    const stock = (await readOrder(sale.order.id)).lines[0].productVariant.stockOnHand;
    const land = holdPost();
    await transient(X);
    expect(await post(Y)).toMatchObject(appliedOn(cardOf(sale), 1000));
    await land();
    fake.createRefund.mockClear();
    expect(await post(X)).toMatchObject(appliedOn(cardOf(sale), 1000));
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(paidBy(X.payload.clientRefundId)).toEqual([[sale.pi, 1000]]);
    await booked(sale.order, cardOf(sale), [[1000, 'Settled'], [1000, 'Settled']]);
    const rows = await payments().findOneOrFail({ where: { id: sale.paymentId }, relations: ['refunds', 'refunds.lines'] });
    expect(rows.refunds.flatMap(row => row.lines.map(line => line.quantity))).toEqual([1, 1]);
    expect((await readOrder(sale.order.id)).lines[0].productVariant.stockOnHand).toBe(stock + 2);
  });

  it.each([
    { row: '7b', rest: 'card B' },
    { row: '7c', rest: 'cash' },
  ])('#1495 row $row: card A landed late, the resend holds the refund and pays nothing to $rest', async ({ rest }) => {
    const sale = rest === 'cash' ? await cardFirstSale() : await twoCardSale();
    const { order } = sale;
    const a = 'a' in sale ? sale.a : cardOf(sale);
    // #1495: freeing 100 for the other till lets the late 400 still fit on A.
    const free = await occupy(order, a, 100);
    const pending = await connection.rawConnection.getRepository(Refund).findOneByOrFail({ transactionId: stripe[0].id });
    const seenRefundIds = [encode(pending.id)];
    const x = await moneyRefund(order, 600);
    const y = await moneyRefund(order, 100);
    const X = { ...x, version: 5, payload: { ...x.payload, seenRefundIds } };
    const Y = { ...y, version: 5, payload: { ...y.payload, seenRefundIds } };
    const land = holdPost();
    await transient(X);
    expect(postedBy(X.payload.clientRefundId)).toEqual([[a.pi, 400]]);
    free();
    await freeA(order);
    expect(await post(Y)).toMatchObject(appliedOn(a, 100));
    const landed = await land();
    fake.createRefund.mockClear();
    expect(await raw(X)).toEqual(holdOf(X, [landed]));
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await allRefunds(order)).toEqual({
      rows: [[a.encoded, 100, 'Failed'], [a.encoded, 100, 'Settled']],
      stripe: [[a.pi, 100, 'failed'], [a.pi, 100, 'succeeded'], [a.pi, 400, 'succeeded']],
    });
  });

  it('#1495 row 8: the lost refund never landed and another till refunded before the resend', async () => {
    const sale = await stripeSale(false, 3);
    const x = await moneyRefund(sale.order, 1000);
    const y = await moneyRefund(sale.order, 1000);
    const X = { ...x, version: 5, payload: { ...x.payload, seenRefundIds: [] } };
    const Y = { ...y, version: 5, payload: { ...y.payload, seenRefundIds: [] } };
    await lose(X, { lands: false });
    expect(await post(Y)).toMatchObject(appliedOn(cardOf(sale), 1000));
    fake.createRefund.mockClear();
    expect(await post(X)).toMatchObject({ status: 'rejected', error: { code: 'refunds_changed' } });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(paidBy(X.payload.clientRefundId)).toEqual([]);
    await booked(sale.order, cardOf(sale), [[1000, 'Settled']]);
    await noRefundStored(sale.order, X, [[sale.encoded, 1000, 'Settled']], 'rejected');
  });

  it("(v3) row 4: when the card's share changed under a POST in flight, Stripe's idempotency_error waits, and each resend is held and names the refund that landed (#1327, row 9)", async () => {
    const sale = await stripeSale(true);
    const cash = sale.order.payments.find(row => row.id !== sale.encoded)!.id;
    const command = await moneyRefund(sale.order, 700);
    const land = holdPost();
    await transient(command);
    expect(await dashboardRefund(cash, 100)).toEqual({ refundOrder: { total: 100, state: 'Settled' } });
    fake.createRefund.mockImplementationOnce(async () => {
      await land();
      throw new StripeRequestError('Keys for idempotent requests can only be used with the same parameters', 400, undefined, false, 'idempotency_error');
    });
    await transient(command);
    expect(postedBy(command.payload.clientRefundId)).toEqual([[sale.pi, 200], [sale.pi, 300]]);
    for (let send = 0; send < 2; send++) await held(sale.order, command, stripe, [[cash, 100, 'Settled']]);
    expect(postedBy(command.payload.clientRefundId)).toHaveLength(2);
    expect(paidBy(command.payload.clientRefundId)).toEqual([[sale.pi, 200]]);
    expect(stripe).toHaveLength(1);
    // Stripe's one refund is the one named above; Vendure has only the dashboard's cash.
    expect((await readOrder(sale.order.id)).payments.flatMap(row => row.refunds.map(refund => [row.id, refund.total, refund.state]))).toEqual([[cash, 100, 'Settled']]);
  });

  it("(v4) row 5: when only the handler's own read of Stripe is refused, the refund waits, then pays once", async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await whileHandlerCannotRead(sale.pi, 1, () => transient(command));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await noRefundStored(sale.order, command);
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([[sale.pi, 300]]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(v5) row 6: a refund that landed before its method was disabled waits, the log names it, and it is recorded once', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await lose(command);
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await enableMethod(stripeMethod, false);
      await transient(command);
      expect(JSON.stringify(warn.mock.calls)).toContain(`refund_uncertain: Payment method stripe-terminal is disabled; enable it in the store, then refund again; already refunded at the card processor and not recorded in Vendure: ${stripe[0].id} for 300`);
      await noRefundStored(sale.order, command);
    } finally { warn.mockRestore(); await enableMethod(stripeMethod, true); }
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(v6) row 9: when Stripe does not have the payment, the refusal says the till could not check, and the old key finds the refund again', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await lose(command);
    await whileUnreadable(sale.pi, missingAt(sale.pi, 'resource_missing'), async () => {
      const answer = await post(command);
      expect(answer).toEqual({ id: command.id, status: 'rejected', error: { code: 'payment_method_unavailable',
        message: `Stripe no longer has payment ${sale.pi} under the store's account, so the till could not check whether an earlier try of this refund was paid; look in the old Stripe account before refunding another way`,
        data: { paymentId: sale.encoded, method: 'stripe-terminal', stripeCheck: 'payment_unknown' } } });
      expect(answer.error!.message).not.toContain('nothing');
      await noRefundStored(sale.order, command, [], 'retry');
    });
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  [
    { name: 'no code', error: (pi: string) => missingAt(pi) },
    { name: 'another code', error: (pi: string) => missingAt(pi, 'account_invalid') },
    { name: "a message without this payment's id", error: (pi: string) => missingAt(pi, 'resource_missing', "No such payment_intent: 'pi_other'") },
  ].forEach(({ name, error }) => it(`(v6b) row 9b: a 404 with ${name} is a failed read, so the refund waits`, async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await lose(command);
    await whileUnreadable(sale.pi, error(sale.pi), async () => {
      await transient(command);
      await noRefundStored(sale.order, command);
    });
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  }));

  it('(v6c) row 9c: with two cards, one that Stripe does not have makes the refund wait, and nothing is paid', async () => {
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 700);
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await whileUnreadable(b.pi, missingAt(b.pi, 'resource_missing'), () => transient(command));
      expect(JSON.stringify(warn.mock.calls)).toContain(`refund_uncertain: could not read the refunds of ${b.pi}: `);
    } finally { warn.mockRestore(); }
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await noRefundStored(order, command);
    await booked(order, a, []);
    await booked(order, b, []);
  });

  it('(v7) row 10: a refund that the cash covers is paid while Stripe is down, and asks Stripe nothing itself', async () => {
    const sale = await stripeSale(true);
    const cash = sale.order.payments.find(row => row.id !== sale.encoded)!.id;
    await whileUnreadable(sale.pi, timedOut(), async () => {
      expect(await post(await moneyRefund(sale.order, 300))).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 300 }, refunds: [{ paymentId: cash, totalMinor: 300, state: 'Settled' }] } });
    });
    expect(fake.listRefunds).toHaveBeenCalledTimes(1); // The reconcile before the refund.
    expect(fake.createRefund).not.toHaveBeenCalled();
    await booked(sale.order, cardOf(sale), []);
  });

  it('(v8) row 12: a refund that Stripe refuses for good is refused as before', async () => {
    const sale = await stripeSale();
    fake.createRefund.mockRejectedValueOnce(new StripeRequestError('Refund amount is too large', 400, undefined, false, 'invalid_request_error'));
    const command = await moneyRefund(sale.order, 300);
    expect(await post(command)).toEqual({ id: command.id, status: 'rejected', error: { code: 'payment_method_unavailable', data: { paymentId: sale.encoded, method: 'stripe-terminal' },
      message: 'Vendure did not settle the refund under payment method stripe-terminal (Refund amount is too large); nothing was refunded' } });
    expect(postedBy(command.payload.clientRefundId)).toEqual([[sale.pi, 300]]);
    await booked(sale.order, cardOf(sale), []);
  });

  it("(v9) row 13: a dashboard refund whose answer was lost is recorded by the till's refund of the rest, although the reconcile before it could not read Stripe", async () => {
    const sale = await stripeSale();
    const land = holdPost();
    expect(await dashboardRefund(sale.encoded, 50)).toEqual({ refundOrder: { total: 50, state: 'Pending' } });
    const command = await moneyRefund(sale.order, 950);
    await land(); // Only now, so that no read of the order settles the row first.
    fake.listRefunds.mockRejectedValueOnce(timedOut());
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 950));
    expect(postedBy(command.payload.clientRefundId)).toEqual([[sale.pi, 950]]);
    await booked(sale.order, cardOf(sale), [[50, 'Settled'], [950, 'Settled']]);
  });

  it("(v10) row 15: when card B's list is refused after card A was paid, the refund waits, and the resend pays only card B", async () => {
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 700);
    await whileHandlerCannotRead(b.pi, 2, () => transient(command));
    expect(postedBy(command.payload.clientRefundId)).toEqual([[a.pi, 500]]);
    await noRefundStored(order, command);
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 700,
      refunds: [{ paymentId: a.encoded, totalMinor: 500, state: 'Settled' }, { paymentId: b.encoded, totalMinor: 200, state: 'Settled' }] } });
    expect(postedBy(command.payload.clientRefundId)).toEqual([[a.pi, 500], [b.pi, 200]]);
    await booked(order, a, [[500, 'Settled']]);
    await booked(order, b, [[200, 'Settled']]);
  });

  // #1328: a till refund that Stripe already paid, sent again after its register session ended. The row numbers are those of the table in the PR.
  type Command = Awaited<ReturnType<typeof moneyRefund>>;
  type Session = { registerId: string; sessionId: string };
  const sessionOf = ({ payload: { registerId, sessionId } }: Command): Session => ({ registerId, sessionId });
  const noOpenSession = ({ id, payload: { sessionId, registerId } }: Command) => ({ id, status: 'rejected', error: { code: 'no_open_session',
    message: `Session ${sessionId} is not open on register ${registerId}`, data: { sessionId } } });
  const closureOf = (sessionId: string) => connection.rawConnection.getRepository(TallyRegisterClosure).findOneByOrFail({ sessionId });
  /** Closes the session with a closing report and answers with the stored row. */
  async function close(session: Session) {
    const at = new Date().toISOString();
    expect(await post(envelope('register.closure.submit', { ...session, closureId: randomUUID(), number: 1, openedAt: at, closedAt: at, tillExpected: { cash: 0 }, counted: { cash: 0 },
      periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
      softwareVersion: '3.0.0-next.1', orderIds: [], movementIds: [] }))).toMatchObject({ status: 'applied' });
    return closureOf(session.sessionId);
  }
  /** Sends the refund, loses Stripe's answer, and closes its session. */
  async function loseAndClose(command: Command, options?: { lands: boolean }) {
    await lose(command, options);
    const closed = await close(sessionOf(command));
    fake.listRefunds.mockClear();
    return closed;
  }
  async function openVersion2(session: Session, deviceId: string, extra: { supersedes?: string; countedFloatMinor: number }) {
    const command = { ...envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), ...extra }), version: 2, deviceId };
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied' });
    return result;
  }
  async function notesOf(order: ReadOrder) {
    const read = await adminClient.query(parse(`query Notes($id: ID!) { order(id: $id) {
      history(options: { filter: { type: { eq: "ORDER_NOTE" } } }) { items { isPublic data } } } }`), { id: order.id });
    return read.order.history.items;
  }
  const privateNote = (note: string) => [{ isPublic: false, data: { note } }];
  /** Every row of this refund names it, its register and the session it was made in. */
  async function attributed(order: ReadOrder, { payload }: Command, totals: number[], sessionId: string = payload.sessionId) {
    const rows = (await readOrder(order.id)).payments.flatMap(row => row.refunds).filter(row => row.metadata.tallyClientRefundId === payload.clientRefundId);
    expect(rows.map(row => [row.total, row.metadata.tallyRegisterId, row.metadata.tallySessionId]).sort()).toEqual(totals.map(total => [total, payload.registerId, sessionId]).sort());
  }
  const lateResult = (command: Command, byMethod: Record<string, number>, legs: Array<[string, number]>) => ({ id: command.id, status: 'applied', refund: {
    totalMinor: command.payload.totalMinor, byMethod, refunds: legs.map(([paymentId, totalMinor]) => ({ id: expect.any(String), paymentId, totalMinor, state: 'Settled' })),
    afterClose: { paidNow: expect.any(Array) } } });
  const paidNowOf = (result: CommandResult) => (result.refund as RefundResult['refund'])!.afterClose!.paidNow;

  it.each([1, 4])('(w1) rows 1, 2, 16: a version %i refund that Stripe paid before its session was closed is recorded once under that session, and the closure stays as it was', async version => {
    const sale = await stripeSale();
    const command = { ...await moneyRefund(sale.order, 300), version };
    const closed = await loseAndClose(command);
    const result = await post(command);
    expect(result).toEqual(lateResult(command, { external: 300 }, [[sale.encoded, 300]]));
    expect(paidNowOf(result)).toEqual([]);
    expect(await post(command)).toEqual({ ...result, status: 'duplicate' });
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    expect(await closureOf(command.payload.sessionId)).toEqual(closed);
    expect(await notesOf(sale.order)).toEqual(privateNote(`Refund ${command.payload.clientRefundId} was recorded after its register session ${command.payload.sessionId} was closed. `
      + `Already refunded at Stripe: 3.00 EUR (${stripe[0].id}). The register had no open session then.`));
    await attributed(sale.order, command, [300]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(w2) rows 3, 16: a refund that Stripe paid before another till took the register over is recorded under its own session, and the open session is not charged', async () => {
    const sale = await stripeSale(true);
    const command = await moneyRefund(sale.order, 700);
    await lose(command);
    const { registerId, sessionId } = sessionOf(command);
    const next = { registerId, sessionId: randomUUID() };
    await openVersion2(next, 'other-till', { supersedes: sessionId, countedFloatMinor: 2000 });
    const openFigures = async () => {
      const response = await fetch(`${base}/tally/v1/registers/${registerId}`, { headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` } });
      return (await response.json()).session;
    };
    const before = await openFigures();
    expect(before).toMatchObject({ id: next.sessionId, expected: { cash: 2000 } });
    const result = await post(command);
    const cash = sale.order.payments.find(row => row.id !== sale.encoded)!.id;
    expect(result).toEqual(lateResult(command, { cash: 500, external: 200 }, [[cash, 500], [sale.encoded, 200]]));
    expect(await openFigures()).toEqual(before);
    expect((await close(next)).expected).toEqual({ cash: 2000 });
    expect(await notesOf(sale.order)).toEqual(privateNote(`Refund ${command.payload.clientRefundId} was recorded after its register session ${sessionId} was closed. `
      + `Already refunded at Stripe: 2.00 EUR (${stripe[0].id}). Paid now: 5.00 EUR by cash. The register's open session was then ${next.sessionId}.`));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await attributed(sale.order, command, [500, 200]);
    await booked(sale.order, cardOf(sale), [[200, 'Settled']]);
  });

  it("(w3) rows 4, 16: the cash share of a refund whose card share Stripe paid is paid now, and the answer names only the cash", async () => {
    const sale = await stripeSale(true);
    const cash = sale.order.payments.find(row => row.id !== sale.encoded)!.id;
    const command = await moneyRefund(sale.order, 700);
    const closed = await loseAndClose(command);
    const result = await post(command);
    expect(result).toEqual(lateResult(command, { cash: 500, external: 200 }, [[cash, 500], [sale.encoded, 200]]));
    expect(paidNowOf(result)).toEqual([{ refundId: result.refund!.refunds[0].id, method: 'cash', by: 'till' }]);
    expect(await closureOf(command.payload.sessionId)).toEqual(closed);
    expect(await notesOf(sale.order)).toEqual(privateNote(`Refund ${command.payload.clientRefundId} was recorded after its register session ${command.payload.sessionId} was closed. `
      + `Already refunded at Stripe: 2.00 EUR (${stripe[0].id}). Paid now: 5.00 EUR by cash. The register had no open session then.`));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await attributed(sale.order, command, [500, 200]);
    await booked(sale.order, cardOf(sale), [[200, 'Settled']]);
  });

  it('(w4) row 5: with two cards, card A is recorded and card B is paid now, with one POST', async () => {
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 700);
    await loseAndClose(command);
    const result = await post(command);
    expect(result).toEqual(lateResult(command, { external: 700 }, [[a.encoded, 500], [b.encoded, 200]]));
    expect(paidNowOf(result)).toEqual([{ refundId: result.refund!.refunds[1].id, method: 'external', by: 'stripe' }]);
    expect(postedBy(command.payload.clientRefundId)).toEqual([[b.pi, 200]]);
    expect(await notesOf(order)).toEqual(privateNote(`Refund ${command.payload.clientRefundId} was recorded after its register session ${command.payload.sessionId} was closed. `
      + `Already refunded at Stripe: 5.00 EUR (${stripe[0].id}). Paid now: 2.00 EUR by Stripe. The register had no open session then.`));
    await attributed(order, command, [500, 200]);
    await booked(order, a, [[500, 'Settled']]);
    await booked(order, b, [[200, 'Settled']]);
  });

  it('(w5) rows 6, 7: a refund that Stripe never got is refused as before, and a new one from an open session is paid once', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await loseAndClose(command, { lands: false });
    expect(await post(command)).toEqual(noOpenSession(command));
    expect(fake.createRefund).not.toHaveBeenCalled();
    await noRefundStored(sale.order, command, [], 'rejected');
    const again = await moneyRefund(sale.order, 300);
    const result = await post(again);
    expect(result).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(result.refund).not.toHaveProperty('afterClose');
    expect(postedBy(again.payload.clientRefundId)).toEqual([[sale.pi, 300]]);
    expect(await notesOf(sale.order)).toEqual([]);
    await attributed(sale.order, again, [300]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(w6) rows 8, 9: a late refund of an order without a card at Stripe, or in cash, is refused for good at once and asks Stripe nothing itself', async () => {
    const { order } = await sell();
    const plain = await moneyRefund(order, 300);
    await close(sessionOf(plain));
    expect(await post(plain)).toEqual({ ...noOpenSession(plain), released: true });
    expect(fake.listRefunds).not.toHaveBeenCalled();
    await noRefundStored(order, plain, [], 'rejected');
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await loseAndClose(command);
    const cash = { ...command, payload: { ...command.payload, destination: 'cash' } };
    expect(await post(cash)).toEqual({ ...noOpenSession(cash), released: true });
    expect(fake.listRefunds).toHaveBeenCalledTimes(1); // The reconcile before the refund.
    expect(fake.createRefund).not.toHaveBeenCalled();
    await noRefundStored(sale.order, cash, [], 'rejected');
  });

  it('(w7) row 10: a late refund waits while Stripe cannot be read, and is recorded once when it can', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await loseAndClose(command);
    for (const error of [expired(), timedOut()]) {
      await whileUnreadable(sale.pi, error, async () => {
        await transient(command);
        await noRefundStored(sale.order, command);
      });
    }
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await attributed(sale.order, command, [300]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(w8) row 11: when Stripe does not have the payment, a late refund of one card says so, and one of two cards waits', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await loseAndClose(command);
    await whileUnreadable(sale.pi, missingAt(sale.pi, 'resource_missing'), async () => {
      expect(await post(command)).toEqual({ id: command.id, status: 'rejected', error: { code: 'payment_method_unavailable',
        message: `Stripe no longer has payment ${sale.pi} under the store's account, so the till could not check whether an earlier try of this refund was paid; look in the old Stripe account before refunding another way`,
        data: { paymentId: sale.encoded, method: 'stripe-terminal', stripeCheck: 'payment_unknown' } } });
      await noRefundStored(sale.order, command, [], 'retry');
    });
    const { order, a, b } = await twoCardSale();
    const split = await moneyRefund(order, 700);
    await loseAndClose(split);
    await whileUnreadable(b.pi, missingAt(b.pi, 'resource_missing'), () => transient(split));
    await noRefundStored(order, split);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await post(split)).toMatchObject({ status: 'applied' });
    await attributed(order, split, [500, 200]);
    await booked(order, a, [[500, 'Settled']]);
    await booked(order, b, [[200, 'Settled']]);
  });

  it('(w9) row 12: without a single method to read Stripe with, a late refund of one card is refused as before, and one of two cards waits', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await loseAndClose(command);
    const { order, a, b } = await twoCardSale();
    const split = await moneyRefund(order, 700);
    await loseAndClose(split);
    const second = await createMethod('stripe-terminal');
    try {
      expect(await post(command)).toEqual(noOpenSession(command));
      await noRefundStored(sale.order, command, [], 'rejected');
      await transient(split);
      await noRefundStored(order, split);
      expect(fake.createRefund).not.toHaveBeenCalled();
    } finally { await removeMethod(second); }
    expect(await post(split)).toMatchObject({ status: 'applied' });
    await attributed(order, split, [500, 200]);
    await booked(order, a, [[500, 'Settled']]);
    await booked(order, b, [[200, 'Settled']]);
  });

  it('(w10) row 13: another refund for the closed session is refused and does not record the one Stripe paid, which its own resend still records', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await loseAndClose(command);
    const other = { ...command, id: randomUUID(), payload: { ...command.payload, clientRefundId: randomUUID() } };
    expect(await post(other)).toEqual(noOpenSession(other));
    await noRefundStored(sale.order, other, [], 'rejected');
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(fake.createRefund).not.toHaveBeenCalled();
    await attributed(sale.order, command, [300]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(w11) row 14: a refund that names an unknown session, or a closed one of another register, is held, because Stripe has the refund (tallyui#3250)', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await loseAndClose(command);
    for (const elsewhere of [{ sessionId: randomUUID() }, { registerId: randomUUID() }]) {
      fake.listRefunds.mockClear();
      const sent = { ...command, id: randomUUID(), payload: { ...command.payload, ...elsewhere } };
      expect(await raw(sent)).toEqual(holdOf(sent, stripe));
      expect(fake.listRefunds).toHaveBeenCalledTimes(2); // The reconcile and the refusal's own look.
      await noRefundStored(sale.order, sent, [], 'needs_admin');
    }
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(w12) row 15: a late refund that names an alias of the ended session is recorded under the session itself', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    const session = sessionOf(command);
    command.payload.sessionId = randomUUID();
    expect(await openVersion2(sessionOf(command), 'refund-till', { countedFloatMinor: 0 })).toMatchObject({ register: { session: { id: session.sessionId }, resumed: { fromSessionId: command.payload.sessionId } } });
    await lose(command);
    await close(session);
    const result = await post(command);
    expect(result).toEqual(lateResult(command, { external: 300 }, [[sale.encoded, 300]]));
    expect(paidNowOf(result)).toEqual([]);
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await attributed(sale.order, command, [300], session.sessionId);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(w13) row 17: a late refund whose method was disabled waits, and is recorded once it is enabled', async () => {
    const sale = await stripeSale();
    const command = await moneyRefund(sale.order, 300);
    await loseAndClose(command);
    try {
      await enableMethod(stripeMethod, false);
      await transient(command);
      await noRefundStored(sale.order, command);
    } finally { await enableMethod(stripeMethod, true); }
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await attributed(sale.order, command, [300]);
    await booked(sale.order, cardOf(sale), [[300, 'Settled']]);
  });

  it('(w14) row 18: a late version 4 refund that Stripe paid is recorded although a dashboard refund on the order is not confirmed', async () => {
    const sale = await stripeSale();
    const command = { ...await moneyRefund(sale.order, 300), version: 4 };
    await loseAndClose(command);
    stripe.push({ object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount: 50, currency: 'eur', status: 'succeeded', payment_intent: sale.pi, metadata: {} });
    const result = await post(command);
    expect(result).toEqual(lateResult(command, { external: 300 }, [[sale.encoded, 300]]));
    expect(paidNowOf(result)).toEqual([]);
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    await attributed(sale.order, command, [300]);
    await booked(sale.order, cardOf(sale), [[50, 'Settled'], [300, 'Settled']]);
  });

  it('(w15) a refund that Stripe paid before its till marked the session closed is recorded, and the closing report that comes later counts its cash once', async () => {
    const sale = await stripeSale(true);
    const cash = sale.order.payments.find(row => row.id !== sale.encoded)!.id;
    const command = await moneyRefund(sale.order, 700);
    const session = sessionOf(command);
    await lose(command);
    expect(await post(envelope('register.session.transition', { sessionId: session.sessionId, status: 'closed', at: new Date().toISOString() }))).toMatchObject({ status: 'applied' });
    const result = await post(command);
    expect(result).toEqual(lateResult(command, { cash: 500, external: 200 }, [[cash, 500], [sale.encoded, 200]]));
    expect(paidNowOf(result)).toEqual([{ refundId: result.refund!.refunds[0].id, method: 'cash', by: 'till' }]);
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    expect(await notesOf(sale.order)).toEqual(privateNote(`Refund ${command.payload.clientRefundId} was recorded after its register session ${session.sessionId} was closed. `
      + `Already refunded at Stripe: 2.00 EUR (${stripe[0].id}). Paid now: 5.00 EUR by cash. The register had no open session then.`));
    await attributed(sale.order, command, [500, 200]);
    await booked(sale.order, cardOf(sale), [[200, 'Settled']]);
    // The session opened with no cash and the report lists no sale, so these are the refund's own shares, each taken off once.
    expect((await close(session)).expected).toEqual({ cash: -500, external: -200 });
  });

  it('(w16) a late refund whose cash another refund took in the meantime no longer fits what Stripe paid, so it is held and no cash is paid out (#1327, row 24)', async () => {
    const sale = await stripeSale(true);
    const cash = sale.order.payments.find(row => row.id !== sale.encoded)!.id;
    const command = await moneyRefund(sale.order, 700);
    await loseAndClose(command);
    expect(await post(await moneyRefund(sale.order, 300))).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 300 } } });
    await held(sale.order, command, [stripe[0]], [[cash, 300, 'Settled']]);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'needs_admin' });
    expect((await readOrder(sale.order.id)).payments.flatMap(row => row.refunds.map(refund => [row.id, refund.total, refund.state]))).toEqual([[cash, 300, 'Settled']]);
    expect(await notesOf(sale.order)).toEqual([]);
  });

  it('(w17) a late refund that Stripe paid from a card which a dashboard refund has filled in the meantime is held, and no money moves (#1327, row 24)', async () => {
    const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    // The card comes first here, unlike in stripeSale(true), so that the refund is planned on it and cash is left over.
    sale.payload.payments = [{ clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: 500 },
      { clientPaymentId: randomUUID(), method: 'cash', amountMinor: sale.payload.totalMinor - 500 }];
    const order = await readOrder((await post(sale)).serverRefs!.orderId);
    const card = (await payments().findBy({ id: In(order.payments.map(row => decode(row.id))) })).find(row => row.metadata.tender.method === 'external')!;
    const pi = 'pi_' + randomUUID().replaceAll('-', '');
    const metadata: Payment['metadata'] = { ...card.metadata, tender: { ...card.metadata.tender, reference: pi },
      stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
    await payments().update(card.id, { method: 'stripe-terminal', transactionId: pi, metadata });
    const command = await moneyRefund(order, 300);
    const land = holdPost();
    await transient(command);
    fake.createRefund.mockImplementationOnce(async () => { throw timedOut(); });
    expect(await dashboardRefund(encode(card.id), 500)).toEqual({ refundOrder: { total: 500, state: 'Pending' } });
    await land();
    await close(sessionOf(command));
    fake.createRefund.mockClear();
    await held(order, command, [stripe[0]], [[encode(card.id), 500, 'Pending']]);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'needs_admin' });
    expect((await readOrder(order.id)).payments.flatMap(row => row.refunds.map(refund => [row.id, refund.total, refund.state]))).toEqual([[encode(card.id), 500, 'Pending']]);
    expect(await notesOf(order)).toEqual([]);
  });

  // #1326, #1327: Stripe holds money for this refund and the refund cannot be applied. The row numbers are those of the table in the PR.
  /** One mug: the card takes the first 500 and cash the rest, unlike in stripeSale(true), so that a refund is planned on the card and cash is left over. */
  async function cardFirstSale() {
    const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    sale.payload.payments = [{ clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: 500 },
      { clientPaymentId: randomUUID(), method: 'cash', amountMinor: sale.payload.totalMinor - 500 }];
    const order = await readOrder((await post(sale)).serverRefs!.orderId);
    const payment = (await payments().findBy({ id: In(order.payments.map(row => decode(row.id))) })).find(row => row.metadata.tender.method === 'external')!;
    const pi = 'pi_' + randomUUID().replaceAll('-', '');
    const metadata: Payment['metadata'] = { ...payment.metadata, tender: { ...payment.metadata.tender, reference: pi }, stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
    await payments().update(payment.id, { method: 'stripe-terminal', transactionId: pi, metadata });
    return { order, pi, paymentId: payment.id, encoded: encode(payment.id) };
  }
  const cashOf = (sale: { order: ReadOrder; encoded: string }) => sale.order.payments.find(row => row.id !== sale.encoded)!.id;
  /** #1326: while the card's method is disabled, Vendure saves a dashboard refund as Pending and sends Stripe nothing. */
  async function pendingOn(encoded: string, amount: number) {
    await enableMethod(stripeMethod, false);
    try { expect(await dashboardRefund(encoded, amount)).toEqual({ refundOrder: { total: amount, state: 'Pending' } }); } finally { await enableMethod(stripeMethod, true); }
    fake.listRefunds.mockClear();
  }
  /** Rows 1 to 6: 300 for the card first, landed at Stripe unless `lands` is false, then a Pending dashboard refund takes all of the card. */
  async function cardTaken(lands = true) {
    const sale = await cardFirstSale();
    const command = await moneyRefund(sale.order, 300);
    await lose(command, { lands });
    await pendingOn(sale.encoded, 500);
    return { ...sale, command, others: [[sale.encoded, 500, 'Pending']] as Row[] };
  }
  const withSecondMethod = async (during: () => Promise<void>) => {
    const second = await createMethod('stripe-terminal');
    try { await during(); } finally { await removeMethod(second); }
  };
  const paymentUnknown = (command: { id: string }, { pi, encoded }: { pi: string; encoded: string }) => ({ id: command.id, status: 'rejected', error: { code: 'payment_method_unavailable',
    message: `Stripe no longer has payment ${pi} under the store's account, so the till could not check whether an earlier try of this refund was paid; look in the old Stripe account before refunding another way`,
    data: { paymentId: encoded, method: 'stripe-terminal', stripeCheck: 'payment_unknown' } } });
  const cancel = async (order: ReadOrder) => expect(await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
    cancelOrder(input: $input) { ... on Order { id state } ... on ErrorResult { errorCode message } } }`),
  { input: { orderId: order.id, lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity })), reason: 'Back office' } })).toEqual({ cancelOrder: { id: order.id, state: 'Cancelled' } });
  const causes = ['amount_mismatch', 'quantity_exceeds', 'order_state'] as const;
  /** Cash 500 then card 500, all of it refunded; the card's 500 is lost, landed or not, and then the order changes so that Vendure refuses the refund with `cause`. */
  async function spoiled(cause: typeof causes[number], { lands = true, version = 1, card = true } = {}) {
    const sale = card ? await stripeSale(true) : { ...await sell(true), pi: '', paymentId: '', encoded: '' };
    const cash = card ? cashOf(sale) : sale.order.payments[0].id;
    const command = { ...await refundFor(sale.order), version };
    if (card) await lose(command, { before: 0, lands });
    const [line] = command.payload.lines;
    if (cause === 'order_state') await cancel(sale.order);
    else expect(await dashboardRefund(cash, 100, cause === 'quantity_exceeds' ? [{ orderLineId: line.orderLineId, quantity: 1 }] : [])).toEqual({ refundOrder: { total: 100, state: 'Settled' } });
    const [message, data] = {
      amount_mismatch: ["Refund total 1000 does not match the server's 900", { expectedMinor: 1000, serverMinor: 900 }] as const,
      quantity_exceeds: ['A refunded quantity is more than the line has left to refund', { lines: [{ orderLineId: line.orderLineId, quantity: 1, refundableQuantity: 0 }] }] as const,
      order_state: [`Order ${sale.order.id} is Cancelled and cannot be refunded`, { state: 'Cancelled' }] as const,
    }[cause];
    fake.listRefunds.mockClear();
    return { ...sale, command, others: (cause === 'order_state' ? [] : [[cash, 100, 'Settled']]) as Row[], refusal: { id: command.id, status: 'rejected', error: { code: cause, message, data } } };
  }

  it('(x1) rows 1, 2: a refund that landed on a card which a Pending dashboard refund then took is held, not paid in cash, and is recorded once when that refund has failed', async () => {
    const { command, others, ...sale } = await cardTaken();
    await held(sale.order, command, stripe, others);
    const [pending] = await connection.rawConnection.getRepository(Refund).findBy({ paymentId: sale.paymentId });
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    await server.app.get(OrderService).transitionRefundToState(ctx, pending.id, 'Failed');
    expect(await post(command)).toMatchObject(appliedOn(cardOf(sale), 300));
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    expect((await readOrder(sale.order.id)).payments.flatMap(row => row.refunds.map(refund => [row.id, refund.total, refund.state, refund.transactionId])))
      .toEqual([[sale.encoded, 500, 'Failed', null], [sale.encoded, 300, 'Settled', stripe[0].id]]);
  });

  it('(x2) row 3: with nothing at Stripe, a refund whose card a Pending dashboard refund took is paid in cash as before', async () => {
    const { command, ...sale } = await cardTaken(false);
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 300 }, refunds: [{ paymentId: cashOf(sale), totalMinor: 300, state: 'Settled' }] } });
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
  });

  it('(x3) row 4: the same refund waits while Stripe cannot be read, and no cash is paid', async () => {
    const { command, order, pi, others } = await cardTaken();
    await whileUnreadable(pi, expired(), async () => {
      await transient(command);
      await noRefundStored(order, command, others);
    });
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
  });

  it('(x4) rows 5, 6: without the payment at Stripe the same refund is refused as not checked, and without a single method to read with it waits; no cash is paid', async () => {
    const { command, others, ...sale } = await cardTaken();
    await whileUnreadable(sale.pi, missingAt(sale.pi, 'resource_missing'), async () => {
      expect(await post(command)).toEqual(paymentUnknown(command, sale));
      await noRefundStored(sale.order, command, others, 'retry');
    });
    await withSecondMethod(async () => {
      await transient(command);
      await noRefundStored(sale.order, command, others, 'retry');
    });
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
  });

  it('(x5) rows 7, 8: a refund in cash asks Stripe nothing itself when its card comes after the cash, or was given back by settled refunds', async () => {
    const cashFirst = await stripeSale(true);
    await pendingOn(cashFirst.encoded, 500);
    const givenBack = await cardFirstSale();
    expect(await dashboardRefund(givenBack.encoded, 500)).toEqual({ refundOrder: { total: 500, state: 'Settled' } });
    for (const sale of [cashFirst, givenBack]) {
      const command = await moneyRefund(sale.order, 300);
      fake.listRefunds.mockClear();
      expect(await post(command)).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 300 }, refunds: [{ paymentId: cashOf(sale), totalMinor: 300, state: 'Settled' }] } });
      expect(fake.listRefunds).toHaveBeenCalledTimes(1); // The reconcile before the refund.
      expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    }
  });

  ([['(x6) rows 10, 13, 26', 'amount_mismatch'], ['(x7) rows 11, 13', 'quantity_exceeds'], ['(x8) rows 12, 13', 'order_state']] as const)
    .forEach(([rows, cause]) => it(`${rows}: a refund that landed and is now refused with ${cause} is held, and with nothing at Stripe it gets the whole refusal`, async () => {
      for (const version of cause === 'amount_mismatch' ? [1, 4] : [1]) {
        stripe.length = 0;
        const landed = await spoiled(cause, { version });
        await held(landed.order, landed.command, stripe, landed.others);
        const nothing = await spoiled(cause, { version, lands: false });
        if (cause === 'order_state') await close(sessionOf(nothing.command)); // An ended session does not hide the order's state.
        expect(await post(nothing.command)).toEqual(nothing.refusal);
        expect(postedBy(nothing.command.payload.clientRefundId)).toEqual([]);
        await noRefundStored(nothing.order, nothing.command, nothing.others, cause === 'order_state' ? 'retry' : 'rejected');
      }
    }));

  it('(x9) rows 14, 15, 16: with one card those refusals wait while Stripe cannot be read, stay as they are without a single method, and say so when Stripe does not have the payment', async () => {
    for (const cause of causes) {
      const { order, command, others, refusal, ...sale } = await spoiled(cause);
      await whileUnreadable(sale.pi, expired(), async () => {
        await transient(command);
        await noRefundStored(order, command, others);
      });
      await withSecondMethod(async () => expect(await post(command)).toEqual(refusal));
      expect(postedBy(command.payload.clientRefundId)).toEqual([]);
      await noRefundStored(order, command, others, cause === 'order_state' ? 'retry' : 'rejected');
      const missing = await spoiled(cause);
      await whileUnreadable(missing.pi, missingAt(missing.pi, 'resource_missing'), async () => expect(await post(missing.command)).toEqual(paymentUnknown(missing.command, missing)));
      expect(postedBy(missing.command.payload.clientRefundId)).toEqual([]);
      await noRefundStored(missing.order, missing.command, missing.others, 'retry');
    }
    // With two cards, one that cannot be read may have paid, so the refund waits.
    const { order } = await twoCardSale(1);
    const command = await moneyRefund(order, 700);
    await lose(command, { before: 1 });
    await cancel(order);
    await withSecondMethod(() => transient(command));
    await held(order, command, stripe.slice(-2));
  });

  it('(x10) row 17: those refusals ask Stripe nothing themselves, and the stored ones are for good at once, for an order without a card at Stripe and for a refund in cash', async () => {
    for (const cause of causes) {
      const plain = await spoiled(cause, { card: false });
      expect(await post(plain.command)).toEqual(cause === 'order_state' ? plain.refusal : { ...plain.refusal, released: true });
      expect(fake.listRefunds).not.toHaveBeenCalled();
      await noRefundStored(plain.order, plain.command, plain.others, cause === 'order_state' ? 'retry' : 'rejected');
      const { order, command, others, refusal } = await spoiled(cause);
      const cash = { ...command, payload: { ...command.payload, destination: 'cash' } };
      expect(await post(cash)).toEqual(cause === 'order_state' ? refusal : { ...refusal, released: true });
      expect(fake.listRefunds).toHaveBeenCalledTimes(1); // The reconcile before the refund.
      expect(postedBy(command.payload.clientRefundId)).toEqual([]);
      await noRefundStored(order, cash, others, cause === 'order_state' ? 'retry' : 'rejected');
    }
  });

  it("(x11) rows 21, 22: when card B declines after card A was paid by the same send, the refund is held; when card A declines, it is refused and nothing was refunded", async () => {
    const land = fake.createRefund.getMockImplementation()!;
    const decline = async () => { throw new StripeRequestError('Refund amount is too large', 400, undefined, false, 'invalid_request_error'); };
    const { order, a, b } = await twoCardSale();
    const command = await moneyRefund(order, 700);
    fake.createRefund.mockImplementationOnce(land).mockImplementationOnce(decline);
    await held(order, command, stripe, [], [[a.pi, 500], [b.pi, 200]]);
    expect(paidBy(command.payload.clientRefundId)).toEqual([[a.pi, 500]]);
    const other = await twoCardSale();
    const first = await moneyRefund(other.order, 700);
    fake.createRefund.mockImplementationOnce(decline);
    expect(await post(first)).toEqual({ id: first.id, status: 'rejected', error: { code: 'payment_method_unavailable', data: { paymentId: other.a.encoded, method: 'stripe-terminal' },
      message: 'Vendure did not settle the refund under payment method stripe-terminal (Refund amount is too large); nothing was refunded' } });
    await noRefundStored(other.order, first, [], 'retry');
  });

  it('(x12) row 23: when both cards were paid and the total no longer fits, the hold names the sum and each refund', async () => {
    const { order } = await twoCardSale();
    const command = await moneyRefund(order, 700);
    await lose(command, { before: 1 });
    expect(stripe.map(refund => refund.amount)).toEqual([500, 200]);
    for (const total of [900, 600]) await held(order, await moneyRefund(order, total, command.payload.clientRefundId), stripe);
  });

  it('(x13) rows 24, 25: while a refund is held its register sells, refunds another order in cash and closes, and after that the refund is still held', async () => {
    const other = await stripeSale(true);
    const sale = await stripeSale(true);
    const command = await moneyRefund(sale.order, 700);
    const session = sessionOf(command);
    await lose(command);
    expect(await post(await moneyRefund(sale.order, 300))).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 300 } } });
    const others: Row[] = [[cashOf(sale), 300, 'Settled']];
    await held(sale.order, command, stripe, others);
    const next = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }], undefined, undefined, { sessionId: session.sessionId });
    expect(await post({ ...next, payload: { ...next.payload, ...session } })).toMatchObject({ status: 'applied' });
    const cash = await moneyRefund(other.order, 300);
    expect(await post({ ...cash, payload: { ...cash.payload, ...session } })).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 300 } } });
    await close(session);
    await held(sale.order, command, stripe, others);
    expect(await notesOf(sale.order)).toEqual([]);
  });

  it('(x14) row 26: a version 4 refund that landed is held too while a dashboard refund on its card is not confirmed', async () => {
    const sale = await stripeSale(true);
    const command = { ...await moneyRefund(sale.order, 700), version: 4 };
    await lose(command);
    const [landed] = stripe;
    stripe.push({ object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount: 400, currency: 'eur', status: 'succeeded', payment_intent: sale.pi, metadata: {} });
    await held(sale.order, command, [landed], [[sale.encoded, 400, 'Settled']]);
  });

  it('(x15) an empty refund under the clientRefundId of a refund that landed is held, and with nothing at Stripe it is refused with nothing_to_refund', async () => {
    const { order } = await stripeSale();
    const command = await moneyRefund(order, 700);
    await lose(command);
    await held(order, await moneyRefund(order, 0, command.payload.clientRefundId), stripe);
    const other = await stripeSale();
    const empty = await moneyRefund(other.order, 0);
    expect(await post(empty)).toEqual({ id: empty.id, status: 'rejected', error: { code: 'nothing_to_refund', message: 'Nothing to refund' } });
    expect(postedBy(empty.payload.clientRefundId)).toEqual([]);
    await noRefundStored(other.order, empty, [], 'rejected');
  });

  it('(x16) a refund that landed and now names a cash rounding the sale did not take is held, and with nothing at Stripe it is refused with the rounding amount_mismatch', async () => {
    const rounded = async (order: ReadOrder, clientRefundId?: string) => {
      const command = await moneyRefund(order, 700, clientRefundId);
      return { ...command, version: 2, payload: { ...command.payload, cashRoundingMinor: -2 } };
    };
    const { order } = await stripeSale();
    const command = await moneyRefund(order, 700);
    await lose(command);
    await held(order, await rounded(order, command.payload.clientRefundId), stripe);
    const other = await stripeSale();
    const refusedOne = await rounded(other.order);
    expect(await post(refusedOne)).toEqual({ id: refusedOne.id, status: 'rejected', error: { code: 'amount_mismatch',
      message: 'This sale took no cash rounding to hand back.', data: { expectedRoundingMinor: 0, requestedRoundingMinor: -2 } } });
    expect(postedBy(refusedOne.payload.clientRefundId)).toEqual([]);
    await noRefundStored(other.order, refusedOne, [], 'rejected');
  });

  it('(x17) when the dashboard refund that took the card is settled by hand, a refund that landed is still held, waits while Stripe cannot be read, and with nothing at Stripe is paid in cash once', async () => {
    const settledByHand = async (lands = true) => {
      const sale = await cardTaken(lands);
      const pending = await connection.rawConnection.getRepository(Refund).findOneByOrFail({ paymentId: sale.paymentId, state: 'Pending' });
      expect(await adminClient.query(parse(`mutation Settle($input: SettleRefundInput!) {
        settleRefund(input: $input) { ... on Refund { state } ... on ErrorResult { errorCode message } } }`),
      { input: { id: encode(pending.id), transactionId: 'by-hand' } })).toEqual({ settleRefund: { state: 'Settled' } });
      return { ...sale, others: [[sale.encoded, 500, 'Settled']] as Row[] };
    };
    const { command, order, pi, others } = await settledByHand();
    await held(order, command, stripe, others);
    expect(stripe.map(refund => refund.amount)).toEqual([300]);
    await whileUnreadable(pi, expired(), async () => {
      await transient(command);
      await noRefundStored(order, command, others, 'needs_admin');
    });
    stripe.length = 0;
    const nothing = await settledByHand(false);
    for (const status of ['applied', 'duplicate']) {
      expect(await post(nothing.command)).toMatchObject({ status, refund: { byMethod: { cash: 300 }, refunds: [{ paymentId: cashOf(nothing), totalMinor: 300, state: 'Settled' }] } });
    }
    expect(postedBy(nothing.command.payload.clientRefundId)).toEqual([]);
    expect((await readOrder(nothing.order.id)).payments.flatMap(row => row.refunds.map(refund => [row.id, refund.total, refund.state])).sort())
      .toEqual([...nothing.others, [cashOf(nothing), 300, 'Settled']].sort());
  });

  it("(x18) when the dashboard refund that took the card is in a state of the store's own, a refund that landed is still held, and with nothing at Stripe is paid in cash once", async () => {
    const authorized = async (lands = true) => {
      const sale = await cardTaken(lands);
      const { affected } = await connection.rawConnection.getRepository(Refund).update({ paymentId: sale.paymentId, state: 'Pending' }, { state: 'Authorized' as Refund['state'] });
      expect(affected).toBe(1);
      return { ...sale, others: [[sale.encoded, 500, 'Authorized']] as Row[] };
    };
    const { command, order, others } = await authorized();
    await held(order, command, stripe, others);
    expect(stripe.map(refund => refund.amount)).toEqual([300]);
    stripe.length = 0;
    const nothing = await authorized(false);
    for (const status of ['applied', 'duplicate']) {
      expect(await post(nothing.command)).toMatchObject({ status, refund: { byMethod: { cash: 300 }, refunds: [{ paymentId: cashOf(nothing), totalMinor: 300, state: 'Settled' }] } });
    }
    expect(postedBy(nothing.command.payload.clientRefundId)).toEqual([]);
    expect((await readOrder(nothing.order.id)).payments.flatMap(row => row.refunds.map(refund => [row.id, refund.total, refund.state])).sort())
      .toEqual([...nothing.others, [cashOf(nothing), 300, 'Settled']].sort());
  });

  // #1320: an order with one card, alone or beside cash. The row numbers are those of the table in the PR.
  /** One mug (1000 with tax) and one print (5625), so that the card has room for a second refund of the mug. Cash pays 3000, the card the rest. */
  async function mugAndPrintSale(tenders: Array<'card' | 'cash'>, { mugs = 1, discountMinor, taxInclusive, shipping, extra = [] }: {
    mugs?: number; discountMinor?: number; taxInclusive?: boolean; shipping?: number; extra?: Parameters<typeof orderCommand>[0];
  } = {}) {
    const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: mugs, unitPriceMinor: taxInclusive ? 1000 : 800, taxInclusive, discountMinor },
      ...extra, { variantId: variantIds.print[0], quantity: 1, unitPriceMinor: 4500 }]);
    if (shipping) {
      sale.version = 5;
      const { payload } = sale, clientShippingId = randomUUID();
      payload.shipping = [{ clientShippingId, name: 'Delivery', amountMinor: shipping, taxStatus: 'none', taxMinor: 0 }];
      payload.totalMinor += shipping;
      payload.display!.shipping = [{ clientShippingId, amountMinor: shipping }];
      payload.display!.totalMinor = payload.totalMinor;
      payload.taxByRate!.push({ ratePpm: 0, netMinor: shipping, taxMinor: 0, grossMinor: shipping });
    }
    sale.payload.payments = tenders.map(tender => tender === 'cash' ? { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 3000 }
      : { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: sale.payload.totalMinor - (tenders.includes('cash') ? 3000 : 0) });
    const result = await post(sale);
    expect(result).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    const payment = (await payments().findBy({ id: In(order.payments.map(row => decode(row.id))) })).find(row => row.metadata.tender.method === 'external')!;
    const pi = 'pi_' + randomUUID().replaceAll('-', '');
    const metadata: Payment['metadata'] = { ...payment.metadata, tender: { ...payment.metadata.tender, reference: pi }, stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
    await payments().update(payment.id, { method: 'stripe-terminal', transactionId: pi, metadata });
    return { order, pi, paymentId: payment.id, encoded: encode(payment.id) };
  }
  /** The till's refund of the one item that costs `totalMinor`. */
  async function itemRefund(order: ReadOrder, totalMinor: number, destination = 'original_method') {
    const command = await refundFor(order);
    const lines = order.lines.filter(line => line.proratedLinePriceWithTax === totalMinor).map(line => ({ orderLineId: line.id, quantity: 1, restock: true }));
    expect(lines).toHaveLength(1);
    return { ...command, payload: { ...command.payload, lines, destination, totalMinor } };
  }
  /** All refunds of the order: the rows on every payment in Vendure, cash included, and what Stripe holds on the card. */
  async function allRefunds(order: ReadOrder) {
    const rows = (await readOrder(order.id)).payments.flatMap(row => row.refunds.map(refund => [row.id, refund.total, refund.state]));
    return { rows: rows.sort(), stripe: stripe.map(entry => [entry.payment_intent, entry.amount, entry.status]) };
  }

  [
    { name: 'row 1: card', tenders: ['card'] as const },
    { name: 'row 2: cash, then card', tenders: ['cash', 'card'] as const },
    { name: 'row 3: cash, then card, refunded in cash', tenders: ['cash', 'card'] as const, destination: 'cash' },
    { name: 'row 4: card, then cash', tenders: ['card', 'cash'] as const },
    { name: 'row 6: card, and Stripe fails the dashboard refund', tenders: ['card'] as const, answer: 'failed', state: 'Failed' },
    { name: 'row 7: card, and the dashboard refund stays pending', tenders: ['card'] as const, answer: 'pending', state: 'Pending' },
  ].forEach(({ name, tenders, destination, answer = 'succeeded', state = 'Settled' }) => it(`(y1) ${name}: a mug in flight in the dashboard counts for a till refund of the same mug, unless Stripe fails it (#1320)`, async () => {
    const sale = await mugAndPrintSale([...tenders]);
    const { order, pi, encoded } = sale;
    const command = await itemRefund(order, 1000, destination);
    const [{ orderLineId }] = command.payload.lines;
    const result = await whileInFlight(cardOf(sale), command, { amount: 1000, lines: [{ orderLineId, quantity: 1 }], answer });
    const paid = answer === 'failed';
    expect(result).toMatchObject(paid ? appliedOn(cardOf(sale), 1000)
      : { status: 'rejected', error: { code: 'quantity_exceeds', data: { lines: [{ orderLineId, quantity: 1, refundableQuantity: 0 }] } } });
    expect(postedBy(command.payload.clientRefundId)).toEqual(paid ? [[pi, 1000]] : []);
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, state], ...(paid ? [[encoded, 1000, 'Settled']] : [])],
      stripe: [[pi, 1000, answer], ...(paid ? [[pi, 1000, 'succeeded']] : [])] });
  }));

  it('(y2) row 5: an amount in flight on the card is counted before the till refunds the whole order, and a new refund of the rest is paid on the card and in cash (#1320)', async () => {
    const sale = await cardFirstSale();
    const { order, pi, encoded } = sale;
    const command = await moneyRefund(order, 1000);
    expect(await whileInFlight(cardOf(sale), command, { amount: 200 })).toMatchObject({ status: 'rejected',
      error: { code: 'amount_mismatch', data: { expectedMinor: 1000, serverMinor: 800 } } });
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 200, 'Settled']], stripe: [[pi, 200, 'succeeded']] });
    const rest = await moneyRefund(order, 800);
    expect(await post(rest)).toMatchObject({ status: 'applied', refund: { totalMinor: 800, refunds: [
      { paymentId: encoded, totalMinor: 300, state: 'Settled' }, { paymentId: cashOf(sale), totalMinor: 500, state: 'Settled' }] } });
    expect(postedBy(rest.payload.clientRefundId)).toEqual([[pi, 300]]);
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 200, 'Settled'], [encoded, 300, 'Settled'], [cashOf(sale), 500, 'Settled']].sort(),
      stripe: [[pi, 200, 'succeeded'], [pi, 300, 'succeeded']] });
  });

  it('(y3) row 8: with the mug in flight in the dashboard, a till refund of the print is paid too (#1320)', async () => {
    const sale = await mugAndPrintSale(['card']);
    const { order, pi, encoded } = sale;
    const command = await itemRefund(order, 5625);
    const mug = order.lines.find(line => line.proratedLinePriceWithTax === 1000)!;
    expect(await whileInFlight(cardOf(sale), command, { amount: 1000, lines: [{ orderLineId: mug.id, quantity: 1 }] })).toMatchObject(appliedOn(cardOf(sale), 5625));
    expect(postedBy(command.payload.clientRefundId)).toEqual([[pi, 5625]]);
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Settled'], [encoded, 5625, 'Settled']],
      stripe: [[pi, 1000, 'succeeded'], [pi, 5625, 'succeeded']] });
  });

  // #1391: a dashboard refund names more of an item than is left. The row numbers are those of the table in the PR.
  const noneLeft = 'refund_quantity_exceeds: this refund names more than is left to refund: 1 of mug-800 (0 left); nothing was refunded on this payment. Reload the order. To give more money back anyway, refund an amount without choosing items.';
  const itemOf = (order: ReadOrder, price: number, quantity = 1) => [{ orderLineId: order.lines.find(line => line.proratedLinePriceWithTax === price)!.id, quantity }];
  const settled = (total: number) => ({ refundOrder: { total, state: 'Settled' } });
  /** The dashboard's refund of the mug came back Failed with the reason, and beside that row the order and Stripe hold only what is `paid`. */
  async function mugRefused(answer: unknown, order: ReadOrder, encoded: string, paid: { rows: Row[]; stripe: Array<[string, number, string]> }) {
    expect(answer).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    expect(await allRefunds(order)).toEqual({ rows: [...paid.rows, [encoded, 1000, 'Failed']].sort(), stripe: paid.stripe });
    const refused = (await readOrder(order.id)).payments.find(row => row.id === encoded)!.refunds.filter(refund => refund.state === 'Failed');
    expect(refused.map(refund => refund.metadata)).toEqual([{ stripeRefundError: noneLeft }]);
  }
  /** What the dashboard sends first when "return to stock" is ticked. */
  const returnToStock = (order: ReadOrder, lines: Array<{ orderLineId: string; quantity: number }>) => adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
    cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } } }`), { input: { orderId: order.id, lines, reason: 'Dashboard' } });

  it('(z1) rows 1, 13: a mug the till refunded on the card is not paid again from the dashboard, and an amount without items still is (#1391)', async () => {
    const sale = await mugAndPrintSale(['card']);
    const { order, pi, encoded } = sale;
    expect(await post(await itemRefund(order, 1000))).toMatchObject(appliedOn(cardOf(sale), 1000));
    await mugRefused(await dashboardRefund(encoded, 1000, itemOf(order, 1000)), order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
    expect(await dashboardRefund(encoded, 1000)).toEqual(settled(1000));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Failed'], [encoded, 1000, 'Settled'], [encoded, 1000, 'Settled']],
      stripe: [[pi, 1000, 'succeeded'], [pi, 1000, 'succeeded']] });
  });

  it('(z2) row 3: a mug the till refunded in cash is not paid again on the card (#1391)', async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, encoded } = sale;
    expect(await post(await itemRefund(order, 1000))).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: cashOf(sale), totalMinor: 1000, state: 'Settled' }] } });
    await mugRefused(await dashboardRefund(encoded, 1000, itemOf(order, 1000)), order, encoded, { rows: [[cashOf(sale), 1000, 'Settled']], stripe: [] });
  });

  it('(z3) row 4: a mug the till refunded on card A is not paid again on card B (#1391)', async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, encoded } = sale;
    // The cash payment becomes card A.
    const a = cashOf(sale), pi = 'pi_' + randomUUID().replaceAll('-', '');
    const payment = await payments().findOneByOrFail({ id: decode(a) });
    const metadata: Payment['metadata'] = { ...payment.metadata, tender: { ...payment.metadata.tender, method: 'external', reference: pi }, stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
    await payments().update(payment.id, { method: 'stripe-terminal', transactionId: pi, metadata });
    expect(await post(await itemRefund(order, 1000))).toMatchObject(appliedOn({ id: String(payment.id), pi, encoded: a }, 1000));
    await mugRefused(await dashboardRefund(encoded, 1000, itemOf(order, 1000)), order, encoded, { rows: [[a, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z4) row 5: a mug the dashboard refunded on the card is refused at the till as before (#1391)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 1000))).toEqual(settled(1000));
    const command = await itemRefund(order, 1000);
    expect(await post(command)).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ ...itemOf(order, 1000)[0], refundableQuantity: 0 }] } } });
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  async function waitingForOrder() {
    for (const start = performance.now(); performance.now() - start < 4000; await delay(50)) {
      const rows = await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND wait_event_type = 'Lock' AND query LIKE 'UPDATE "order"%'`);
      if (rows.length) return true;
    }
    return false;
  }

  it('(z5) row 7: a dashboard refund of a mug that the till is refunding waits for the till, and is then refused (#1391)', async () => {
    const sale = await mugAndPrintSale(['card']);
    const { order, pi, encoded } = sale;
    const command = await itemRefund(order, 1000);
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { reached = resolve; });
    const land = fake.createRefund.getMockImplementation()!;
    fake.createRefund.mockImplementationOnce(async (...args) => {
      reached();
      await held;
      return land(...args);
    });
    const till = post(command);
    let dashboard: Promise<unknown> | undefined;
    let waiting = false;
    try {
      await Promise.race([started, till]);
      expect(postedBy(command.payload.clientRefundId)).toEqual([[pi, 1000]]);
      dashboard = dashboardRefund(encoded, 1000, itemOf(order, 1000));
      waiting = await waitingForOrder();
    } finally {
      release();
      await Promise.allSettled([till, dashboard]);
    }
    expect(waiting).toBe(true);
    expect(await till).toMatchObject(appliedOn(cardOf(sale), 1000));
    await mugRefused(await dashboard, order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z6) row 9: the dashboard refunds the print on the card and in cash, both naming the print (#1391)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash']);
    const { order, pi, encoded } = sale;
    expect(await dashboardRefund(encoded, 2625, itemOf(order, 5625))).toEqual(settled(2625));
    expect(await dashboardRefund(cashOf(sale), 3000, itemOf(order, 5625))).toEqual(settled(3000));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 2625, 'Settled'], [cashOf(sale), 3000, 'Settled']].sort(), stripe: [[pi, 2625, 'succeeded']] });
  });

  it('(z7) row 10: of two dashboard refunds of the mug on the card, the second is refused (#1391)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 1000))).toEqual(settled(1000));
    await mugRefused(await dashboardRefund(encoded, 1000, itemOf(order, 1000)), order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z8) row 11: a dashboard refund with return to stock is paid (#1391)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    expect(await returnToStock(order, itemOf(order, 1000))).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 1000))).toEqual(settled(1000));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z9) row 12: after a till refund with restock, a dashboard refund with return to stock is refused (#1391)', async () => {
    const sale = await mugAndPrintSale(['card']);
    const { order, pi, encoded } = sale;
    expect(await post(await itemRefund(order, 1000))).toMatchObject(appliedOn(cardOf(sale), 1000));
    expect(await returnToStock(order, itemOf(order, 1000))).toEqual({ cancelOrder: { state: 'Delivered' } });
    await mugRefused(await dashboardRefund(encoded, 1000, itemOf(order, 1000)), order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z10) row 14: a mug whose dashboard refund Stripe failed can be refunded again (#1391)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    status = 'failed';
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 1000))).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    status = 'succeeded';
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 1000))).toEqual(settled(1000));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Failed'], [encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'failed'], [pi, 1000, 'succeeded']] });
  });

  it('(z28) of a card refund and a cash refund of the same mug from two dashboards at once, card first, only one is paid (#1412)', async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, pi, encoded } = sale;
    const cash = cashOf(sale);
    const { answered, first, second } = await refundTwice(
      () => dashboardRefund(encoded, 1000, itemOf(order, 1000)), () => dashboardRefund(cash, 1000, itemOf(order, 1000)), 'card');
    expect(answered).toBe(false);
    expect(await first).toEqual(settled(1000));
    const refunds = await allRefunds(order);
    expect(refunds.rows.filter(row => row[2] !== 'Failed')).toEqual([[encoded, 1000, 'Settled']]);
    expect(refunds.stripe).toEqual([[pi, 1000, 'succeeded']]);
    expect(await second).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    expect((await readOrder(order.id)).payments.find(row => row.id === cash)!.refunds.map(refund => refund.metadata))
      .toEqual([{ tallyRefundError: expect.stringMatching(/^refund_quantity_exceeds: /) }]);
    expect(await dashboardRefund(cash, 1000, itemOf(order, 1000))).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    const newest = await connection.rawConnection.getRepository(Refund).findOneOrFail({ where: { paymentId: decode(cash) }, order: { id: 'DESC' } });
    expect(newest.metadata.tallyRefundError).toMatch(/^refund_quantity_exceeds: /);
    const after = await allRefunds(order);
    expect(after.rows.filter(row => row[2] !== 'Failed')).toEqual([[encoded, 1000, 'Settled']]);
    expect(after.stripe).toEqual([[pi, 1000, 'succeeded']]);
  });

  it('(z29) of a cash refund and a card refund of the same mug from two dashboards at once, cash first, only one is paid (#1412)', async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, encoded } = sale, cash = cashOf(sale);
    const { answered, first, second } = await refundTwice(
      () => dashboardRefund(cash, 1000, itemOf(order, 1000)), () => dashboardRefund(encoded, 1000, itemOf(order, 1000)), 'cash');
    expect(answered).toBe(false);
    expect(await first).toEqual(settled(1000));
    const refunds = await allRefunds(order);
    expect(refunds.rows.filter(row => row[2] !== 'Failed')).toEqual([[cash, 1000, 'Settled']]);
    expect(refunds.stripe).toEqual([]);
    expect(await second).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    expect((await readOrder(order.id)).payments.find(row => row.id === encoded)!.refunds.map(refund => refund.metadata))
      .toEqual([{ stripeRefundError: paidTwice }]);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 1000))).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    const newest = await connection.rawConnection.getRepository(Refund).findOneOrFail({ where: { paymentId: decode(encoded) }, order: { id: 'DESC' } });
    expect(newest.metadata.stripeRefundError).toEqual(paidTwice);
    const after = await allRefunds(order);
    expect(after.rows.filter(row => row[2] !== 'Failed')).toEqual([[cash, 1000, 'Settled']]);
    expect(after.stripe).toEqual([]);
  });

  it("(z29b) Vendure's own service refuses the card while the cash refund of the same mug holds the order (#1412)", async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, encoded } = sale, cash = cashOf(sale), mug = itemOf(order, 1000);
    async function direct(paymentId: string) {
      const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      return connection.withTransaction(admin, async tx => {
        await connection.getRepository(tx, Payment).query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        return server.app.get(OrderService).refundOrder(tx, {
          paymentId: decode(paymentId), amount: 1000, lines: [{ orderLineId: decode(mug[0].orderLineId), quantity: 1 }],
          shipping: 0, adjustment: 0, reason: 'Dashboard',
        });
      });
    }
    const original = tallyPaymentHandler.createRefund.bind(tallyPaymentHandler);
    const spy = vi.spyOn(tallyPaymentHandler, 'createRefund').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      expect(await direct(encoded)).toMatchObject({ total: 1000, state: 'Failed', metadata: {
        stripeRefundError: 'This order is being changed right now, so this payment was not refunded. Nothing was sent to the card. Try again in a moment.',
      } });
      return result;
    });
    try {
      expect(await direct(cash)).toMatchObject({ total: 1000, state: 'Settled' });
    } finally { spy.mockRestore(); }
    expect(await allRefunds(order)).toEqual({ rows: [[cash, 1000, 'Settled'], [encoded, 1000, 'Failed']].sort(), stripe: [] });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(z30) of two refunds of the same mug from two dashboards at once, on two cards, only one is paid (#1412)', async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, encoded } = sale;
    // The cash payment becomes card A.
    const a = cashOf(sale), pi = 'pi_' + randomUUID().replaceAll('-', '');
    const payment = await payments().findOneByOrFail({ id: decode(a) });
    const metadata: Payment['metadata'] = { ...payment.metadata, tender: { ...payment.metadata.tender, method: 'external', reference: pi }, stripe: { paymentIntentId: pi, brand: 'visa', last4: '4242' } };
    await payments().update(payment.id, { method: 'stripe-terminal', transactionId: pi, metadata });
    const { answered, first, second } = await refundTwice(
      () => dashboardRefund(a, 1000, itemOf(order, 1000)), () => dashboardRefund(encoded, 1000, itemOf(order, 1000)), 'card');
    // The second waits for the order until the first refund is saved.
    expect(answered).toBe(false);
    expect(await first).toEqual(settled(1000));
    expect(await second).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    const refunds = await allRefunds(order);
    expect(refunds.rows.filter(row => row[2] !== 'Failed')).toEqual([[a, 1000, 'Settled']]);
    expect(refunds.stripe).toEqual([[pi, 1000, 'succeeded']]);
  });

  async function refundTwice(startFirst: () => Promise<unknown>, startSecond: () => Promise<unknown>, hold: 'card' | 'cash') {
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { reached = resolve; });
    let restore: (() => void) | undefined;
    if (hold === 'card') {
      const land = fake.createRefund.getMockImplementation()!;
      fake.createRefund.mockImplementationOnce(async (...args) => {
        reached();
        await held;
        return land(...args);
      });
    } else {
      const original = tallyPaymentHandler.createRefund.bind(tallyPaymentHandler);
      const spy = vi.spyOn(tallyPaymentHandler, 'createRefund').mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        reached();
        await held;
        return result;
      });
      restore = () => spy.mockRestore();
    }
    const first = startFirst();
    let second: Promise<unknown> | undefined;
    let answered = false;
    try {
      if (await Promise.race([started.then(() => true), first.then(() => false)])) {
        second = startSecond();
        answered = await Promise.race([second.then(() => true, () => true), waitingForOrder().then(waiting => {
          if (!waiting) throw new Error('The second refund neither answered nor waited for the order within 4 seconds');
          return false;
        })]);
      }
    } finally {
      release();
      await Promise.allSettled([first, second]);
      restore?.();
    }
    return { answered, first, second };
  }

  it('(z31) of two refunds of the same mug on the same card from two dashboards at once, the second waits and is not paid (#1412)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['cash', 'card']);
    const card = () => dashboardRefund(encoded, 1000, itemOf(order, 1000));
    const { answered, first, second } = await refundTwice(card, card, 'card');
    expect(answered).toBe(false);
    expect(await first).toEqual(settled(1000));
    expect(await second).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    const refunds = await allRefunds(order);
    expect(refunds.rows.filter(row => row[2] !== 'Failed')).toEqual([[encoded, 1000, 'Settled']]);
    expect(refunds.stripe).toEqual([[pi, 1000, 'succeeded']]);
  });

  it('(z32) a cash refund waits for Stripe to fail the card refund of the same mug and is paid once (#1412)', async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, pi, encoded } = sale, cash = cashOf(sale);
    const mug = itemOf(order, 1000);
    status = 'failed';
    const { answered, first, second } = await refundTwice(() => dashboardRefund(encoded, 1000, mug), () => dashboardRefund(cash, 1000, mug), 'card');
    expect(answered).toBe(false);
    expect(await first).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    expect(await second).toEqual(settled(1000));
    status = 'succeeded';
    expect(await dashboardRefund(cash, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    const refunds = await allRefunds(order);
    expect(refunds.rows.filter(row => row[2] !== 'Failed')).toEqual([[cash, 1000, 'Settled']]);
    expect(refunds.stripe).toEqual([[pi, 1000, 'failed']]);
  });

  (['card', 'cash'] as const).forEach(hold => it(`(z33) two dashboards refund different items at once, ${hold} first: the second waits and is paid without a retry (#1412)`, async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, pi, encoded } = sale, cash = cashOf(sale);
    const onCard = () => dashboardRefund(encoded, 1000, itemOf(order, 1000));
    const inCash = () => dashboardRefund(cash, 3000, itemOf(order, 5625));
    const cardFirst = hold === 'card';
    const { answered, first, second } = await refundTwice(cardFirst ? onCard : inCash, cardFirst ? inCash : onCard, hold);
    expect(answered).toBe(false);
    expect(await first).toEqual(settled(cardFirst ? 1000 : 3000));
    expect(await second).toEqual(settled(cardFirst ? 3000 : 1000));
    expect((await allRefunds(order)).stripe).toEqual([[pi, 1000, 'succeeded']]);
    const refunds = await allRefunds(order);
    expect(refunds.rows.filter(row => row[2] !== 'Failed')).toEqual([[encoded, 1000, 'Settled'], [cash, 3000, 'Settled']].sort());
    expect(refunds.stripe).toEqual([[pi, 1000, 'succeeded']]);
  }));

  (['card', 'cash'] as const).forEach(hold => it(`(z34) an amount without items on the card and an item in cash at once, ${hold} first: both are paid, and together never more than was paid (#1412)`, async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, pi, encoded } = sale, cash = cashOf(sale);
    const onCard = () => dashboardRefund(encoded, 3625);
    const inCash = () => dashboardRefund(cash, 3000, itemOf(order, 5625));
    const cardFirst = hold === 'card';
    const { answered, first, second } = await refundTwice(cardFirst ? onCard : inCash, cardFirst ? inCash : onCard, hold);
    expect(answered).toBe(false);
    expect(await first).toEqual(settled(cardFirst ? 3625 : 3000));
    expect(await second).toEqual(settled(cardFirst ? 3000 : 3625));
    const refunds = await allRefunds(order);
    expect(refunds.rows.filter(row => row[2] !== 'Failed').reduce((sum, row) => sum + Number(row[1]), 0)).toEqual(6625);
    expect(refunds.stripe).toEqual([[pi, 3625, 'succeeded']]);
    expect(await dashboardRefund(encoded, 1)).toMatchObject({ refundOrder: { errorCode: 'REFUND_AMOUNT_ERROR' } });
    expect(await dashboardRefund(cash, 1)).toMatchObject({ refundOrder: { errorCode: 'REFUND_AMOUNT_ERROR' } });
    expect(await allRefunds(order)).toEqual(refunds);
  }));

  it('(z35) a refund over card and cash without an amount pays nothing while a cash refund of the same mug is being saved (#1412)', async () => {
    const sale = await cardFirstSale();
    const { order, encoded } = sale, cash = cashOf(sale);
    const mug = itemOf(order, 1000);
    const { answered, first, second } = await refundTwice(() => dashboardRefund(cash, 500, mug),
      () => adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) { refundOrder(input: $input) {
        ... on Refund { total state } ... on ErrorResult { errorCode message } } }`),
      { input: { paymentId: encoded, lines: mug, shipping: 0, adjustment: 0, reason: 'Dashboard' } }), 'cash');
    expect(answered).toBe(false);
    expect(await first).toEqual(settled(500));
    await expect(second).rejects.toThrow('Nothing was paid back. The payments of this order have too little left for this refund. Reload the order and enter a lower amount.');
    expect(await allRefunds(order)).toEqual({ rows: [[cash, 500, 'Settled']], stripe: [] });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(z36) a cash refund at REPEATABLE READ that began before a card refund of the same mug was saved is stopped (#1412)', async () => {
    const sale = await mugAndPrintSale(['cash', 'card']);
    const { order, pi, encoded } = sale, mug = itemOf(order, 1000);
    const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const original = tallyPaymentHandler.createRefund.bind(tallyPaymentHandler);
    const spy = vi.spyOn(tallyPaymentHandler, 'createRefund').mockImplementationOnce(async (...args) => {
      expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
      return original(...args);
    });
    try {
      await expect(connection.withTransaction(admin, async tx => {
        await connection.getRepository(tx, Payment).query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        return server.app.get(OrderService).refundOrder(tx, {
          paymentId: decode(cashOf(sale)), amount: 1000, lines: [{ orderLineId: decode(mug[0].orderLineId), quantity: 1 }],
          shipping: 0, adjustment: 0, reason: 'Dashboard',
        });
      })).rejects.toThrow(/could not serialize access/);
    } finally { spy.mockRestore(); }
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z13) both parts of a dashboard refund over card and cash are paid while the till waits to refund the same mug, and the till then counts them (#1392, #1412)', async () => {
    const sale = await cardFirstSale();
    const { order, pi, encoded } = sale;
    const cash = cashOf(sale), mug = itemOf(order, 1000);
    // Vendure names the mug on both parts, and the till counts it once (#1425).
    expect(await whileInFlight(cardOf(sale), await itemRefund(order, 1000), { amount: 500, lines: mug, spread: true }))
      .toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds', data: { lines: [{ ...mug[0], refundableQuantity: 0 }] } } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 500, 'Settled'], [cash, 500, 'Settled']].sort(), stripe: [[pi, 500, 'succeeded']] });
  });

  /** The till refunds the mug of a mug and a print, 500 on each card. Stripe answers `pending` for the first parts and then fails them. */
  async function splitRefundFails(pending: number) {
    const { order, a, b } = await twoCardSale(1, undefined, [{ variantId: variantIds.print[0], quantity: 1, unitPriceMinor: 4500 }]);
    const land = fake.createRefund.getMockImplementation()!;
    for (let part = 0; part < pending; part++) fake.createRefund.mockImplementationOnce(async (...args) => Object.assign(await land(...args), { status: 'pending' }));
    expect(await post(await itemRefund(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000, refunds: [
      { paymentId: a.encoded, totalMinor: 500, state: 'Pending' }, { paymentId: b.encoded, totalMinor: 500, state: pending > 1 ? 'Pending' : 'Settled' }] } });
    for (const refund of stripe.slice(0, pending)) refund.status = 'failed';
    await adminClient.query(parse('mutation Free($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { state } }'), { orderId: order.id });
    // Only the first part names the mug.
    const parts = await connection.rawConnection.getRepository(Refund).find({ where: { payment: { order: { id: decode(order.id) } } }, relations: { lines: true }, order: { id: 'ASC' } });
    expect(parts.map(part => [encode(part.paymentId), part.total, part.state, part.lines.length])).toEqual([
      [a.encoded, 500, 'Failed', 1], [b.encoded, 500, pending > 1 ? 'Failed' : 'Settled', 0]]);
    return { order, a, b };
  }

  it('(z14) row 19: a mug the till refunded on two cards is not paid again when the first part failed and the other was paid (#1391)', async () => {
    const { order, a, b } = await splitRefundFails(1);
    const rows: Row[] = [[a.encoded, 500, 'Failed'], [b.encoded, 500, 'Settled']];
    const atStripe: Array<[string, number, string]> = [[a.pi, 500, 'failed'], [b.pi, 500, 'succeeded']];
    await mugRefused(await dashboardRefund(b.encoded, 1000, itemOf(order, 1000)), order, b.encoded, { rows, stripe: atStripe });
    // The part that failed is paid as an amount without items: 500 + 500 is the price of the mug.
    expect(await dashboardRefund(b.encoded, 500)).toEqual(settled(500));
    expect(await allRefunds(order)).toEqual({ rows: [...rows, [b.encoded, 1000, 'Failed'], [b.encoded, 500, 'Settled']].sort(), stripe: [...atStripe, [b.pi, 500, 'succeeded']] });
  });

  it('(z15) row 20: a mug whose till refund failed on both cards can be refunded from the dashboard (#1391)', async () => {
    const { order, a, b } = await splitRefundFails(2);
    expect(await dashboardRefund(b.encoded, 1000, itemOf(order, 1000))).toEqual(settled(1000));
    expect(await allRefunds(order)).toEqual({ rows: [[a.encoded, 500, 'Failed'], [b.encoded, 500, 'Failed'], [b.encoded, 1000, 'Settled']].sort(),
      stripe: [[a.pi, 500, 'failed'], [b.pi, 500, 'failed'], [b.pi, 1000, 'succeeded']] });
  });

  // #1425: the dashboard names an item on every part of a refund that it splits over payments.
  async function tillMugs(order: ReadOrder, linePrice: number, quantity: number, unitMinor = 1000) {
    const command = await refundFor(order);
    const lines = [{ ...itemOf(order, linePrice, quantity)[0], restock: true }];
    return { ...command, payload: { ...command.payload, lines, shippingMinor: 0, totalMinor: quantity * unitMinor } };
  }

  async function itemsLeftOf(order: { id: string }) {
    const result = await adminClient.query<{ tallyRefundItemsLeft: Array<{ orderLineId: string; quantityLeft: number; uncertain: boolean }> }>(
      parse('query Left($id: ID!) { tallyRefundItemsLeft(orderId: $id) { orderLineId quantityLeft uncertain } }'), { id: order.id });
    return result.tallyRefundItemsLeft;
  }

  async function leftAtTill(order: ReadOrder, linePrice: number, left: number, uncertain: boolean, unitMinor = 1000, refundAsAmount = false) {
    const [{ orderLineId }] = itemOf(order, linePrice);
    expect((await itemsLeftOf(order)).find(row => row.orderLineId === orderLineId)).toEqual({ orderLineId, quantityLeft: left, uncertain });
    const refused = await post(await tillMugs(order, linePrice, left + 1, unitMinor));
    expect(refused).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
    expect(refused.error?.data?.lines).toEqual([{ orderLineId, quantity: left + 1, refundableQuantity: left,
      ...(refundAsAmount ? { refundAsAmount: true } : {}) }]);
    if (left > 0) {
      expect(await post(await tillMugs(order, linePrice, left, unitMinor))).toMatchObject({ status: 'applied', refund: { totalMinor: left * unitMinor } });
      expect((await itemsLeftOf(order)).find(row => row.orderLineId === orderLineId)).toEqual({ orderLineId, quantityLeft: 0, uncertain });
    }
  }

  async function cashSale(lines: Parameters<typeof orderCommand>[0], amounts: number[]) {
    const command = orderCommand(lines);
    expect(amounts.reduce((sum, amount) => sum + amount, 0)).toBe(command.payload.totalMinor);
    command.payload.payments = amounts.map(amountMinor => ({ clientPaymentId: randomUUID(), method: 'cash', amountMinor }));
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied' });
    return readOrder(result.serverRefs!.orderId);
  }

  ['card and cash', 'two cards'].forEach(name => it(`(z37) one of two mugs refunded from the dashboard over ${name}: the till refunds the second, and not a third (#1425)`, async () => {
    const sale = name === 'card and cash' ? await mugAndPrintSale(['card', 'cash'], { mugs: 2 }) : await twoCardSale(2);
    const { order } = sale;
    const first = 'a' in sale ? sale.a : cardOf(sale);
    const second = 'b' in sale ? sale.b.encoded : cashOf(sale);
    const remaining = 'b' in sale ? sale.b : first;
    const mug = itemOf(order, 2000);
    expect(await dashboardRefund(first.encoded, 500, mug)).toEqual(settled(500));
    expect(await dashboardRefund(second, 500, mug)).toEqual(settled(500));
    expect(await itemsLeftOf(order)).toContainEqual({ orderLineId: mug[0].orderLineId, quantityLeft: 1, uncertain: true });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(2000);
    expect(paid).toEqual({ rows: [[first.encoded, 500, 'Settled'], [second, 500, 'Settled'], [remaining.encoded, 1000, 'Settled']].sort(),
      stripe: [[first.pi, 500, 'succeeded'], ...('b' in sale ? [[sale.b.pi, 500, 'succeeded']] : []), [remaining.pi, 1000, 'succeeded']] });
    const third = await tillMugs(order, 2000, 1);
    expect(await post(third)).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ ...mug[0], refundableQuantity: 0 }] } } });
    expect(postedBy(third.payload.clientRefundId)).toEqual([]);
    expect(await allRefunds(order)).toEqual(paid);
  }));

  it('(z38) one of two mugs refunded from the dashboard over card and cash: the till refunds everything that is left (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded, pi } = sale;
    const mug = itemOf(order, 2000), cash = cashOf(sale);
    expect(await dashboardRefund(encoded, 500, mug)).toEqual(settled(500));
    expect(await dashboardRefund(cash, 500, mug)).toEqual(settled(500));
    expect(await itemsLeftOf(order)).toContainEqual({ orderLineId: mug[0].orderLineId, quantityLeft: 1, uncertain: true });
    const command = await tillMugs(order, 2000, 1);
    command.payload.lines.push({ ...itemOf(order, 5625)[0], restock: true });
    command.payload.totalMinor = 6625;
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 6625 } });
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(7625);
    expect(paid).toEqual({ rows: [[encoded, 500, 'Settled'], [cash, 500, 'Settled'], [encoded, 4125, 'Settled'], [cash, 2500, 'Settled']].sort(),
      stripe: [[pi, 500, 'succeeded'], [pi, 4125, 'succeeded']] });
  });

  it('(z39) a mug refunded from the dashboard for half its price on one payment still counts as one mug at the till (#1425)', async () => {
    const { order, encoded, pi } = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const mug = itemOf(order, 2000);
    expect(await dashboardRefund(encoded, 500, mug)).toEqual(settled(500));
    expect(await itemsLeftOf(order)).toContainEqual({ orderLineId: mug[0].orderLineId, quantityLeft: 1, uncertain: false });
    expect(await post(await tillMugs(order, 2000, 2))).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ ...mug[0], quantity: 2, refundableQuantity: 1 }] } } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 500, 'Settled']], stripe: [[pi, 500, 'succeeded']] });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ ...mug[0], refundableQuantity: 0 }] } } });
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(1500);
    expect(paid).toEqual({ rows: [[encoded, 500, 'Settled'], [encoded, 1000, 'Settled']].sort(),
      stripe: [[pi, 500, 'succeeded'], [pi, 1000, 'succeeded']] });
  });

  it('(z43) row 4: a mug refunded over three cash payments counts once (#1425)', async () => {
    const order = await cashSale([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }], [800, 700, 500]);
    const mug = itemOf(order, 2000);
    expect(await dashboardRefund(order.payments[0].id, 333, mug)).toEqual(settled(333));
    expect(await dashboardRefund(order.payments[1].id, 333, mug)).toEqual(settled(333));
    expect(await dashboardRefund(order.payments[2].id, 334, mug)).toEqual(settled(334));
    await leftAtTill(order, 2000, 1, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(2000);
  });

  it('(z44) row 5: two mugs named on both payments leave the third mug to refund (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 3 });
    const { order, encoded } = sale, mugs = itemOf(order, 3000, 2);
    expect(await dashboardRefund(encoded, 1000, mugs)).toEqual(settled(1000));
    expect(await dashboardRefund(cashOf(sale), 1000, mugs)).toEqual(settled(1000));
    await leftAtTill(order, 3000, 1, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(3000);
  });

  it('(z45) row 6: a mug refunded at the till and one over two dashboard payments count as two (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 3 });
    const { order, encoded } = sale, mug = itemOf(order, 3000);
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await dashboardRefund(encoded, 500, mug)).toEqual(settled(500));
    expect(await dashboardRefund(cashOf(sale), 500, mug)).toEqual(settled(500));
    await leftAtTill(order, 3000, 1, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(3000);
  });

  it('(z46) row 7: a mug with a linked till discount refunded over two payments counts once (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2, discountMinor: 400 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    expect(await dashboardRefund(encoded, 375, mug)).toEqual(settled(375));
    expect(await dashboardRefund(cashOf(sale), 375, mug)).toEqual(settled(375));
    await leftAtTill(order, 2000, 1, true, 750);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(1500);
  });

  it('(z47) row 8: a mug with an unlinked discount on a one-line order counts once over two payments (#1425)', async () => {
    const order = await cashSale([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800, discountMinor: 400 }], [800, 700]);
    const mug = itemOf(order, 2000);
    const orders = connection.rawConnection.getRepository(Order), id = decode(order.id);
    const { lineDiscounts, ...old } = JSON.parse((await orders.findOneByOrFail({ id })).customFields.tallySnapshot!);
    expect(lineDiscounts[String(decode(mug[0].orderLineId))]).toBeDefined();
    await orders.update(id, { customFields: { tallySnapshot: JSON.stringify(old) } });
    expect(await dashboardRefund(order.payments[0].id, 375, mug)).toEqual(settled(375));
    expect(await dashboardRefund(order.payments[1].id, 375, mug)).toEqual(settled(375));
    await leftAtTill(order, 2000, 1, true, 750);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(1500);
  });

  it('(z48) row 9: shipping included in the split refund of a mug leaves the second mug to refund (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2, shipping: 500 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    expect(await dashboardRefund(encoded, 750, mug)).toEqual(settled(750));
    expect(await dashboardRefund(cashOf(sale), 750, mug)).toEqual(settled(750));
    await leftAtTill(order, 2000, 1, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(2500);
  });

  it('(z49) row 10: two full refunds at the discounted price count as two mugs even with shipping (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2, discountMinor: 800, shipping: 500 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    expect(await dashboardRefund(encoded, 500, mug)).toEqual(settled(500));
    expect(await dashboardRefund(cashOf(sale), 500, mug)).toEqual(settled(500));
    await leftAtTill(order, 2000, 0, false, 500);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(1000);
  });

  [
    { name: '(z50) row 11: two full refunds on different payments count as two mugs', card: 1000, cash: 1000, uncertain: false, sum: 2000 },
    { name: '(z51) row 12: half a mug and a whole mug count as two', card: 500, cash: 1000, uncertain: true, sum: 1500 },
    { name: '(z52) row 13: two goodwill refunds together above the price of a mug count as two', card: 600, cash: 600, uncertain: true, sum: 1200 },
  ].forEach(({ name, card, cash, uncertain, sum }) => it(`${name} (#1425)`, async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    expect(await dashboardRefund(encoded, card, mug)).toEqual(settled(card));
    expect(await dashboardRefund(cashOf(sale), cash, mug)).toEqual(settled(cash));
    await leftAtTill(order, 2000, 0, uncertain);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((total, [, amount]) => total + Number(amount), 0)).toBe(sum);
  }));

  it('(z53) row 14: a mug named on both payments is uncertain and a print named on just the card is not (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded } = sale, mug = itemOf(order, 2000), print = itemOf(order, 5625);
    expect(await dashboardRefund(encoded, 1500, [...mug, ...print])).toEqual(settled(1500));
    expect(await dashboardRefund(cashOf(sale), 500, mug)).toEqual(settled(500));
    expect(await itemsLeftOf(order)).toContainEqual({ orderLineId: print[0].orderLineId, quantityLeft: 0, uncertain: false });
    await leftAtTill(order, 2000, 1, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(3000);
  });

  it('(z54) row 15: a card refund marked failed and then paid in cash counts once (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    status = 'pending';
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    status = 'succeeded';
    stripe.at(-1)!.status = 'failed';
    await adminClient.query(parse('mutation Free($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { state } }'), { orderId: order.id });
    expect(await dashboardRefund(cashOf(sale), 1000, mug)).toEqual(settled(1000));
    await leftAtTill(order, 2000, 1, true, 1000, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(2000);
  });

  it('(z55) a mug at 966.67 refunded as 967 over two payments counts once (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 3, discountMinor: 80 });
    const { order, encoded } = sale, mug = itemOf(order, 3000);
    expect(await dashboardRefund(encoded, 484, mug)).toEqual(settled(484));
    expect(await dashboardRefund(cashOf(sale), 483, mug)).toEqual(settled(483));
    expect(await itemsLeftOf(order)).toContainEqual({ orderLineId: mug[0].orderLineId, quantityLeft: 2, uncertain: true });
    expect(await post(await tillMugs(order, 3000, 2, 1933 / 2))).toMatchObject({ status: 'applied', refund: { totalMinor: 1933 } });
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(2900);
  });

  it('(z56) row 19: two mugs refunded a fraction below their price count as two mugs, even with shipping (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 3, discountMinor: 80, shipping: 1000 });
    const { order, encoded } = sale, mug = itemOf(order, 3000);
    expect(await dashboardRefund(encoded, 966, mug)).toEqual(settled(966));
    expect(await dashboardRefund(cashOf(sale), 966, mug)).toEqual(settled(966));
    await leftAtTill(order, 3000, 1, false, 967);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(2899);
  });

  it('(z57) row 20: a cheap item refunded beside a dearer one less a small fee is still counted (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { shipping: 1000, extra: [{ variantId: variantIds.beans[0], quantity: 3, unitPriceMinor: 80, taxInclusive: true }] });
    const { order, encoded } = sale, beans = itemOf(order, 240), mug = itemOf(order, 1000);
    expect(await dashboardRefund(encoded, 1060, [...mug, ...beans])).toEqual(settled(1060));
    expect(await dashboardRefund(cashOf(sale), 80, beans)).toEqual(settled(80));
    await leftAtTill(order, 240, 1, false, 80);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(1220);
  });

  ['dashboard', 'till'].forEach(by => it(`(z58) row 21: a mug whose refund failed and was paid back as an amount by the ${by} is marked when a second mug is refunded (#1425)`, async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    status = 'pending';
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    status = 'succeeded';
    stripe.at(-1)!.status = 'failed';
    await adminClient.query(parse('mutation Free($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { state } }'), { orderId: order.id });
    if (by === 'till') {
      expect(await post(await moneyRefund(order, 1000))).toMatchObject({ status: 'applied' });
    } else {
      expect(await dashboardRefund(cashOf(sale), 1000)).toEqual(settled(1000));
    }
    expect(await dashboardRefund(cashOf(sale), 1000, mug)).toEqual(settled(1000));
    // The stored refunds cannot tell this from z54, so the line is marked and the till can still refund one.
    await leftAtTill(order, 2000, 1, true, 1000, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(3000);
  }));

  it('(z59) row 22: one dashboard refund that Vendure spreads over card and cash counts each item once (#1425)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const mug = itemOf(order, 2000), print = itemOf(order, 5625);
    expect(await refundOf({ paymentId: encoded, lines: [...mug, ...print], reason: 'Dashboard' })).toEqual(settled(4625));
    expect(await itemsLeftOf(order)).toContainEqual({ orderLineId: print[0].orderLineId, quantityLeft: 0, uncertain: true });
    await leftAtTill(order, 2000, 1, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(7625);
  });

  it('(z60) row 23: shipping is allowed once for the order, not once for each item (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2, shipping: 500, extra: [{ variantId: variantIds.beans[0], quantity: 2, unitPriceMinor: 428 }] });
    const { order, encoded } = sale, mug = itemOf(order, 2000), beans = itemOf(order, 1070);
    expect(await dashboardRefund(encoded, 700, mug)).toEqual(settled(700));
    expect(await dashboardRefund(cashOf(sale), 700, mug)).toEqual(settled(700));
    expect(await dashboardRefund(encoded, 402, beans)).toEqual(settled(402));
    expect(await dashboardRefund(cashOf(sale), 402, beans)).toEqual(settled(402));
    expect(await itemsLeftOf(order)).toContainEqual({ orderLineId: beans[0].orderLineId, quantityLeft: 0, uncertain: true });
    await leftAtTill(order, 2000, 0, true);
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(2204);
  });

  it('(z61) row 24: two free items named on two payments count as one and are marked (#1425)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { extra: [{ variantId: variantIds.beans[0], quantity: 2, unitPriceMinor: 0 }] });
    const { order, encoded } = sale, free = itemOf(order, 0), mug = itemOf(order, 1000), print = itemOf(order, 5625);
    expect(await dashboardRefund(encoded, 1000, [...mug, ...free])).toEqual(settled(1000));
    expect(await dashboardRefund(cashOf(sale), 2000, [...print, ...free])).toEqual(settled(2000));
    const left = await itemsLeftOf(order);
    expect(left).toContainEqual({ orderLineId: free[0].orderLineId, quantityLeft: 1, uncertain: true });
    expect(left).toContainEqual({ orderLineId: mug[0].orderLineId, quantityLeft: 0, uncertain: false });
    expect(left).toContainEqual({ orderLineId: print[0].orderLineId, quantityLeft: 0, uncertain: false });
    const paid = await allRefunds(order);
    expect(paid.rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0)).toBe(3000);
  });

  it('(z16) row 21: a mug whose placed quantity Vendure did not record can be refunded, once (#1391)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    const mug = itemOf(order, 1000);
    // 0 is the column's default.
    await connection.rawConnection.getRepository(OrderLine).update(decode(mug[0].orderLineId), { orderPlacedQuantity: 0 });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await mugRefused(await dashboardRefund(encoded, 1000, mug), order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  /** `quantity` mugs and one print on a card whose capture is uncertain: Vendure lets an admin modify a till order only while it is not delivered. */
  async function authorizedSale(quantity: number, discountMinor?: number) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity, unitPriceMinor: 800, discountMinor }, { variantId: variantIds.print[0], quantity: 1, unitPriceMinor: 4500 }]);
    const pi = 'pi_' + randomUUID().replaceAll('-', ''), clientPaymentId = randomUUID(), amount = command.payload.totalMinor;
    const intent = { object: 'payment_intent', id: pi, status: 'requires_capture', amount, amount_capturable: amount, amount_received: 0, currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId } };
    let lost = false;
    const lose = () => { throw new StripeRequestError('connection lost', undefined, undefined, true); };
    Object.assign(fake, {
      retrievePaymentIntent: async () => lost ? lose() : intent,
      capturePaymentIntent: async () => { lost = true; lose(); },
    });
    server.app.get(OrderCreateService).clientFor = clientFor;
    const result = await post({ ...command, version: 10, payload: { ...command.payload, payments: [{ method: 'external', methodId: 'stripe-terminal', clientPaymentId, amountMinor: amount, reference: pi }] } });
    // The print may be out of stock by now, which is a warning too.
    expect(result).toMatchObject({ status: 'applied', warnings: expect.arrayContaining([expect.objectContaining({ code: 'payment_capture_uncertain' })]) });
    lost = false;
    Object.assign(fake, { capturePaymentIntent: async () => Object.assign(intent, { status: 'succeeded', amount_received: amount, amount_capturable: 0 }) });
    const order = await readOrder(result.serverRefs!.orderId);
    const [mug] = order.lines.filter(line => line.proratedLinePriceWithTax === quantity * 1000);
    const encoded = order.payments[0].id;
    const to = async (state: string) => expect(await adminClient.query(parse(`mutation To($id: ID!, $state: String!) { transitionOrderToState(id: $id, state: $state) {
      ... on Order { state } ... on OrderStateTransitionError { transitionError } } }`), { id: order.id, state })).toEqual({ transitionOrderToState: { state } });
    const modify = async (input: Record<string, unknown>) => expect(await adminClient.query(parse(`mutation Modify($input: ModifyOrderInput!) { modifyOrder(input: $input) {
      ... on Order { state } ... on ErrorResult { errorCode message } } }`), { input: { dryRun: false, orderId: order.id, ...input } })).toEqual({ modifyOrder: { state: 'Modifying' } });
    const capture = async () => expect(await adminClient.query(parse('mutation Settle($id: ID!) { settlePayment(id: $id) { ... on Payment { state } ... on ErrorResult { errorCode message } } }'),
      { id: encoded })).toEqual({ settlePayment: { state: 'Settled' } });
    const mugLine = async () => (await connection.rawConnection.query('SELECT quantity, "orderPlacedQuantity" AS placed FROM order_line WHERE id = $1', [decode(mug.id)]))[0];
    return { order, pi, encoded, mug, to, modify, capture, mugLine };
  }

  it('(z11) row 17: two of three mugs are refunded with return to stock when only one was placed and an admin raised it to three (#1391)', async () => {
    const { order, pi, encoded, mug, to, modify, capture, mugLine } = await authorizedSale(1);
    await to('Modifying');
    await modify({ adjustOrderLines: [{ orderLineId: mug.id, quantity: 3 }] });
    await to('ArrangingAdditionalPayment');
    expect(await adminClient.query(parse(`mutation Pay($input: ManualPaymentInput!) { addManualPaymentToOrder(input: $input) {
      ... on Order { id } ... on ErrorResult { errorCode message } } }`), { input: { orderId: order.id, method: 'cash-desk', transactionId: 'added', metadata: {} } })).toEqual({ addManualPaymentToOrder: { id: order.id } });
    await to('PaymentAuthorized');
    await capture();
    const two = [{ orderLineId: mug.id, quantity: 2 }];
    expect(await returnToStock(order, two)).toEqual({ cancelOrder: { state: 'PaymentSettled' } });
    expect(await mugLine()).toEqual({ quantity: 1, placed: 1 });
    expect(await dashboardRefund(encoded, 2000, two)).toEqual(settled(2000));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 2000, 'Settled']], stripe: [[pi, 2000, 'succeeded']] });
  });

  it('(z12) row 18: an admin who lowers three mugs to two gets the refund of the third (#1391)', async () => {
    const { order, pi, encoded, mug, to, modify, capture, mugLine } = await authorizedSale(3);
    await capture();
    await to('Modifying');
    await modify({ adjustOrderLines: [{ orderLineId: mug.id, quantity: 2 }], refunds: [{ paymentId: encoded, amount: 1000, reason: 'One less' }] });
    expect(await mugLine()).toEqual({ quantity: 2, placed: 3 });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
    const [refund] = await connection.rawConnection.getRepository(Refund).find({ where: { paymentId: decode(encoded) }, relations: { lines: true } });
    expect(refund.lines.map(line => [encode(line.orderLineId), line.quantity])).toEqual([[mug.id, 1]]);
  });

  [
    { name: '(z17) both mugs are refunded once after an admin adds a second and returns both to stock', placed: 1, restock: true },
    { name: '(z18) both mugs are refunded after an admin adds a second without return to stock', placed: 1, restock: false },
    { name: '(z19) all four mugs are refunded after an admin adds a fourth and returns all to stock', placed: 3, restock: true },
    { name: '(z26) two returns in history and an entry without lines do not pay a third mug', placed: 1, restock: true, doubleHistory: true },
    { name: '(z27) a cancelled fulfilment after an admin adds a second mug does not pay a third', placed: 1, restock: true, cancelFulfilment: true },
  ].forEach(({ name, placed, restock, doubleHistory, cancelFulfilment }) => it(`${name} (#1395)`, async () => {
    const { order, pi, encoded, mug, to, modify, capture, mugLine } = await authorizedSale(placed);
    const { tallyUnitPrice, tallyClientLineId, tallyPriceIncludesTax } = (await connection.rawConnection.getRepository(OrderLine).findOneByOrFail({ id: decode(mug.id) })).customFields;
    await to('Modifying');
    await modify({ addItems: [{ productVariantId: variantIds.mug[0], quantity: 1, customFields: { tallyUnitPrice, tallyClientLineId, tallyPriceIncludesTax } }] });
    const quantity = placed + 1, amount = quantity * 1000;
    expect(await mugLine()).toEqual({ quantity, placed });
    await to('ArrangingAdditionalPayment');
    expect(await adminClient.query(parse(`mutation Pay($input: ManualPaymentInput!) { addManualPaymentToOrder(input: $input) {
      ... on Order { id } ... on ErrorResult { errorCode message } } }`), { input: { orderId: order.id, method: 'cash-desk', transactionId: 'added', metadata: {} } })).toEqual({ addManualPaymentToOrder: { id: order.id } });
    await to('PaymentAuthorized');
    await capture();
    const mugs = [{ orderLineId: mug.id, quantity }];
    if (cancelFulfilment) {
      const { addFulfillmentToOrder } = await adminClient.query<{ addFulfillmentToOrder: { id: string } }>(parse(`mutation Fulfil($input: FulfillOrderInput!) {
        addFulfillmentToOrder(input: $input) { ... on Fulfillment { id } ... on ErrorResult { errorCode } } }`), { input: {
        lines: mugs, handler: { code: 'manual-fulfillment', arguments: [{ name: 'method', value: 'x' }, { name: 'trackingCode', value: '' }] } } });
      expect(await adminClient.query(parse(`mutation Cancel($id: ID!) { transitionFulfillmentToState(id: $id, state: "Cancelled") {
        ... on Fulfillment { state } ... on ErrorResult { errorCode } } }`), { id: addFulfillmentToOrder.id })).toEqual({ transitionFulfillmentToState: { state: 'Cancelled' } });
      const [{ sum }] = await connection.rawConnection.query(
        `SELECT sum(quantity)::int AS sum FROM stock_movement WHERE type = 'ALLOCATION' AND "orderLineId" = $1`, [decode(mug.id)]);
      expect(sum).toBe(4);
    }
    if (restock) {
      expect(await returnToStock(order, mugs)).toEqual({ cancelOrder: { state: 'PaymentSettled' } });
      expect(await mugLine()).toEqual({ quantity: 0, placed });
    }
    if (doubleHistory) {
      await connection.rawConnection.query(`INSERT INTO history_entry ("orderId", "administratorId", type, "isPublic", data, discriminator)
        SELECT "orderId", "administratorId", type, "isPublic", data, discriminator FROM history_entry
        WHERE "orderId" = $1 AND type = 'ORDER_CANCELLATION'`, [decode(order.id)]);
      await connection.rawConnection.query(`INSERT INTO history_entry ("orderId", "administratorId", type, "isPublic", data, discriminator)
        SELECT "orderId", "administratorId", type, "isPublic", '{}', discriminator FROM history_entry
        WHERE "orderId" = $1 AND type = 'ORDER_CANCELLATION' LIMIT 1`, [decode(order.id)]);
    }
    const answer = await dashboardRefund(encoded, amount, mugs);
    const [refund] = (await readOrder(order.id)).payments.find(row => row.id === encoded)!.refunds;
    expect(answer, String(refund.metadata.stripeRefundError)).toEqual(settled(amount));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, amount, 'Settled']], stripe: [[pi, amount, 'succeeded']] });
    if (placed === 1 && restock) await mugRefused(await dashboardRefund(encoded, 1000, itemOf(order, 1000)), order, encoded,
      { rows: [[encoded, amount, 'Settled']], stripe: [[pi, amount, 'succeeded']] });
  }));

  it('(z20) naming the same line twice in one cancellation does not leave a third mug to refund (#1395)', async () => {
    const { order, encoded, mug, capture, mugLine } = await authorizedSale(2);
    await capture();
    const one = { orderLineId: mug.id, quantity: 1 };
    expect(await returnToStock(order, [one, one])).toEqual({ cancelOrder: { state: 'PaymentSettled' } });
    expect(await mugLine()).toEqual({ quantity: 1, placed: 2 });
    expect(await dashboardRefund(encoded, 3000, [{ orderLineId: mug.id, quantity: 3 }])).toEqual({ refundOrder: { total: 3000, state: 'Failed' } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 3000, 'Failed']], stripe: [] });
    const [refused] = (await readOrder(order.id)).payments.find(row => row.id === encoded)!.refunds;
    expect(refused.metadata).toEqual({ stripeRefundError: noneLeft.replace('1 of mug-800 (0 left)', '3 of mug-800 (2 left)') });
  });

  it('(z21) both mugs are refunded after the whole order is cancelled (#1395)', async () => {
    const { order, pi, encoded, mug, capture, mugLine } = await authorizedSale(2);
    await capture();
    expect(await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } } }`), { input: { orderId: order.id, reason: 'Dashboard' } })).toEqual({ cancelOrder: { state: 'Cancelled' } });
    expect(await mugLine()).toEqual({ quantity: 0, placed: 2 });
    expect(await dashboardRefund(encoded, 2000, [{ orderLineId: mug.id, quantity: 2 }])).toEqual(settled(2000));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 2000, 'Settled']], stripe: [[pi, 2000, 'succeeded']] });
  });

  it('(z22) two history entries for one return to stock do not pay the mug twice (#1395)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    const mug = itemOf(order, 1000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    await connection.rawConnection.query(`INSERT INTO history_entry ("orderId", "administratorId", type, "isPublic", data, discriminator)
      SELECT "orderId", "administratorId", type, "isPublic", data, discriminator FROM history_entry
      WHERE "orderId" = $1 AND type = 'ORDER_CANCELLATION'`, [decode(order.id)]);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await mugRefused(await dashboardRefund(encoded, 1000, mug), order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z22) a return to stock whose decrease was lost does not pay the mug twice (#1395)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    const mug = itemOf(order, 1000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    await connection.rawConnection.query('UPDATE order_line SET quantity = 1 WHERE id = $1', [decode(mug[0].orderLineId)]);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await mugRefused(await dashboardRefund(encoded, 1000, mug), order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z22) returning a mug to stock during a second dashboard refund does not pay it twice and waits for it (#1395, #1412)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    const mug = itemOf(order, 1000);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    const find = Repository.prototype.find;
    let reads = 0;
    let returning: Promise<unknown> | undefined;
    let waiting = false;
    const spy = vi.spyOn(Repository.prototype, 'find').mockImplementation(async function (this: Repository<OrderLine>, options) {
      const rows = await find.call(this, options);
      const relations = options?.relations;
      // The first read is the price check before the refund (#1414), the second is the check under the lock.
      if (this.target === OrderLine && !Array.isArray(relations) && relations?.productVariant && ++reads === 2) {
        returning = returnToStock(order, mug);
        for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
          await delay(50);
          const [{ n }] = await connection.rawConnection.query("SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'transactionid' AND NOT l.granted AND a.datname = current_database()");
          waiting = n >= 1;
        }
      }
      return rows;
    });
    let answer;
    try { answer = await dashboardRefund(encoded, 1000, mug); } finally {
      spy.mockRestore();
      await Promise.allSettled([returning]);
    }
    expect(waiting).toBe(true);
    expect(await returning).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(reads).toBeGreaterThanOrEqual(2);
    await mugRefused(answer, order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z23) both mugs are refunded after return to stock even when short stock left no allocations (#1395)', async () => {
    const { order, pi, encoded, mug, capture, mugLine } = await authorizedSale(2);
    await capture();
    await connection.rawConnection.query(`DELETE FROM stock_movement WHERE type = 'ALLOCATION' AND "orderLineId" = $1`, [decode(mug.id)]);
    const mugs = [{ orderLineId: mug.id, quantity: 2 }];
    expect(await returnToStock(order, mugs)).toEqual({ cancelOrder: { state: 'PaymentSettled' } });
    expect(await mugLine()).toEqual({ quantity: 0, placed: 2 });
    expect(await dashboardRefund(encoded, 2000, mugs)).toEqual(settled(2000));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 2000, 'Settled']], stripe: [[pi, 2000, 'succeeded']] });
  });

  it('(z24) a mug whose fulfilment an admin cancelled is refunded only once (#1395)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    const mug = itemOf(order, 1000);
    const sale = await adminClient.query<{ order: { fulfillments: Array<{ id: string }> } }>(parse(`query Order($id: ID!) {
      order(id: $id) { fulfillments { id } } }`), { id: order.id });
    expect(await adminClient.query(parse(`mutation Cancel($id: ID!) { transitionFulfillmentToState(id: $id, state: "Cancelled") {
      ... on Fulfillment { state } ... on ErrorResult { errorCode } } }`), { id: sale.order.fulfillments[0].id })).toEqual({ transitionFulfillmentToState: { state: 'Cancelled' } });
    const [{ sum }] = await connection.rawConnection.query(
      `SELECT sum(quantity)::int AS sum FROM stock_movement WHERE type = 'ALLOCATION' AND "orderLineId" = $1`, [decode(mug[0].orderLineId)]);
    expect(sum).toBe(2);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await mugRefused(await dashboardRefund(encoded, 1000, mug), order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(z25) a cancelled fulfilment and two history entries for one return to stock do not pay the mug twice (#1395)', async () => {
    const { order, pi, encoded } = await mugAndPrintSale(['card']);
    const mug = itemOf(order, 1000);
    const sale = await adminClient.query<{ order: { fulfillments: Array<{ id: string }> } }>(parse(`query Order($id: ID!) {
      order(id: $id) { fulfillments { id } } }`), { id: order.id });
    expect(await adminClient.query(parse(`mutation Cancel($id: ID!) { transitionFulfillmentToState(id: $id, state: "Cancelled") {
      ... on Fulfillment { state } ... on ErrorResult { errorCode } } }`), { id: sale.order.fulfillments[0].id })).toEqual({ transitionFulfillmentToState: { state: 'Cancelled' } });
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    await connection.rawConnection.query(`INSERT INTO history_entry ("orderId", "administratorId", type, "isPublic", data, discriminator)
      SELECT "orderId", "administratorId", type, "isPublic", data, discriminator FROM history_entry
      WHERE "orderId" = $1 AND type = 'ORDER_CANCELLATION'`, [decode(order.id)]);
    const [{ sum }] = await connection.rawConnection.query(
      `SELECT sum(quantity)::int AS sum FROM stock_movement WHERE type = 'ALLOCATION' AND "orderLineId" = $1`, [decode(mug[0].orderLineId)]);
    expect(sum).toBe(2);
    const [{ count }] = await connection.rawConnection.query(
      `SELECT count(*)::int AS count FROM history_entry WHERE "orderId" = $1 AND type = 'ORDER_CANCELLATION'`, [decode(order.id)]);
    expect(count).toBe(2);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await mugRefused(await dashboardRefund(encoded, 1000, mug), order, encoded, { rows: [[encoded, 1000, 'Settled']], stripe: [[pi, 1000, 'succeeded']] });
  });

  const paidTwice = 'refund_quantity_exceeds: with this refund, more would be paid back for these items than was sold: 1 of mug-800; nothing was refunded on this payment. Reload the order and check the refunds on its other payments. If the customer is still owed money, refund the rest as an amount without choosing items.';

  [
    { name: '(aa1) the dashboard splits one mug over card and cash', card: 600, cash: 400, state: 'Settled' },
    { name: '(aa2) a mug refunded on the card is not paid again in cash', card: 1000, cash: 1000, state: 'Failed' },
    { name: '(aa3) a mug refunded with beans on the card is not paid again in cash', beans: true, card: 1535, cash: 1000, state: 'Failed' },
    { name: '(aa4) two mugs are refunded one on each payment', mugs: 2, card: 1000, cash: 1000, state: 'Settled' },
  ].forEach(({ name, card, cash, state, beans, mugs = 1 }) => it(`${name} (#1404)`, async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs, extra: beans ? [{ variantId: variantIds.beans[0], quantity: 1, unitPriceMinor: 428 }] : [] });
    const { order, encoded, pi } = sale, mug = itemOf(order, mugs * 1000);
    expect(await dashboardRefund(encoded, card, beans ? [...mug, ...itemOf(order, 535)] : mug)).toEqual(settled(card));
    expect(await dashboardRefund(cashOf(sale), cash, mug)).toEqual({ refundOrder: { total: cash, state } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, card, 'Settled'], [cashOf(sale), cash, state]].sort(), stripe: [[pi, card, 'succeeded']] });
    if (state === 'Failed') expect((await readOrder(order.id)).payments.find(row => row.id === cashOf(sale))!.refunds[0].metadata).toEqual({ tallyRefundError: paidTwice });
  }));

  it('(aa5) each of two mugs is refunded partly on the card and partly in cash (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded, pi } = sale, cash = cashOf(sale), mug = itemOf(order, 2000);
    for (let i = 0; i < 2; i++) {
      expect(await dashboardRefund(encoded, 600, mug)).toEqual(settled(600));
      expect(await dashboardRefund(cash, 400, mug)).toEqual(settled(400));
    }
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 600, 'Settled'], [cash, 400, 'Settled'], [encoded, 600, 'Settled'], [cash, 400, 'Settled']].sort(),
      stripe: [[pi, 600, 'succeeded'], [pi, 600, 'succeeded']] });
  });

  [
    { name: '(aa6) the dashboard splits the mug and shipping over both payments', shipping: 500, card: 900, cash: 600, state: 'Settled' },
    { name: '(aa7) half a mug paid on the card stands when a whole mug in cash is refused', card: 500, cash: 1000, state: 'Failed' },
    { name: '(aa8) typing 15.00 for a 10.00 mug does not pay both halves', card: 750, cash: 750, state: 'Failed' },
  ].forEach(({ name, shipping, card, cash, state }) => it(`${name} (#1404)`, async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { shipping });
    const { order, encoded, pi } = sale, mug = itemOf(order, 1000);
    expect(order.shippingWithTax).toBe(shipping ?? 0);
    expect(await dashboardRefund(encoded, card, mug)).toEqual(settled(card));
    expect(await dashboardRefund(cashOf(sale), cash, mug)).toEqual({ refundOrder: { total: cash, state } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, card, 'Settled'], [cashOf(sale), cash, state]].sort(), stripe: [[pi, card, 'succeeded']] });
    if (state === 'Failed') expect((await readOrder(order.id)).payments.find(row => row.id === cashOf(sale))!.refunds[0].metadata).toEqual({ tallyRefundError: paidTwice });
  }));

  it('(aa9) a failed card part can be tried again and the rest paid in cash (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash']);
    const { order, encoded, pi } = sale, mug = itemOf(order, 1000);
    status = 'failed';
    expect(await dashboardRefund(encoded, 600, mug)).toEqual({ refundOrder: { total: 600, state: 'Failed' } });
    status = 'succeeded';
    expect(await dashboardRefund(encoded, 600, mug)).toEqual(settled(600));
    expect(await dashboardRefund(cashOf(sale), 400, mug)).toEqual(settled(400));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 600, 'Failed'], [encoded, 600, 'Settled'], [cashOf(sale), 400, 'Settled']].sort(),
      stripe: [[pi, 600, 'failed'], [pi, 600, 'succeeded']] });
  });

  [
    { name: '(aa10) a mug discounted at the till is not paid twice', card: 500, cash: 500, state: 'Failed' },
    { name: '(aa11) a mug discounted at the till is refunded over both payments', card: 300, cash: 200, state: 'Settled' },
  ].forEach(({ name, card, cash, state }) => it(`${name} (#1404)`, async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { discountMinor: 400 });
    const { order, encoded, pi } = sale, mug = itemOf(order, 1000);
    expect(await dashboardRefund(encoded, card, mug)).toEqual(settled(card));
    expect(await dashboardRefund(cashOf(sale), cash, mug)).toEqual({ refundOrder: { total: cash, state } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, card, 'Settled'], [cashOf(sale), cash, state]].sort(), stripe: [[pi, card, 'succeeded']] });
    if (state === 'Failed') expect((await readOrder(order.id)).payments.find(row => row.id === cashOf(sale))!.refunds[0].metadata).toEqual({ tallyRefundError: paidTwice });
  }));

  it('(aa12) a promotion still lowers the price after the mug goes back to stock (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash']);
    const { order, encoded, pi } = sale, mug = itemOf(order, 1000);
    const lines = connection.rawConnection.getRepository(OrderLine), id = decode(mug[0].orderLineId);
    await lines.update(id, { adjustments: [{ adjustmentSource: 'PROMOTION:1', type: 'DISTRIBUTED_ORDER_PROMOTION' as OrderLine['adjustments'][number]['type'],
      description: 'Half price', amount: -400 }] });
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect((await lines.findOneByOrFail({ id })).quantity).toBe(0);
    expect(await dashboardRefund(encoded, 500, mug)).toEqual(settled(500));
    expect(await dashboardRefund(cashOf(sale), 500, mug)).toEqual({ refundOrder: { total: 500, state: 'Failed' } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 500, 'Settled'], [cashOf(sale), 500, 'Failed']].sort(), stripe: [[pi, 500, 'succeeded']] });
    expect((await readOrder(order.id)).payments.find(row => row.id === cashOf(sale))!.refunds[0].metadata).toEqual({ tallyRefundError: paidTwice });
  });

  it('(aa13) a mug whose price includes tax has nothing left after 10.00 on the card (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { taxInclusive: true });
    const { order, encoded, pi } = sale, mug = itemOf(order, 1000);
    expect((await connection.rawConnection.getRepository(OrderLine).findOneByOrFail({ id: decode(mug[0].orderLineId) })).listPriceIncludesTax).toBe(true);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await dashboardRefund(cashOf(sale), 200, mug)).toEqual({ refundOrder: { total: 200, state: 'Failed' } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Settled'], [cashOf(sale), 200, 'Failed']].sort(), stripe: [[pi, 1000, 'succeeded']] });
    expect((await readOrder(order.id)).payments.find(row => row.id === cashOf(sale))!.refunds[0].metadata).toEqual({ tallyRefundError: paidTwice });
  });

  it('(aa14) after the till refunds one of three mugs the dashboard can refund two more (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 3 });
    const { order, encoded, pi } = sale, cash = cashOf(sale), mug = itemOf(order, 3000);
    const command = await refundFor(order);
    expect(await post({ ...command, payload: { ...command.payload, lines: [{ ...mug[0], restock: true }], totalMinor: 1000 } })).toMatchObject(appliedOn(cardOf(sale), 1000));
    expect(await dashboardRefund(encoded, 600, mug)).toEqual(settled(600));
    expect(await dashboardRefund(cash, 400, mug)).toEqual(settled(400));
    expect(await dashboardRefund(cash, 1000, mug)).toEqual(settled(1000));
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Settled'], [encoded, 600, 'Settled'], [cash, 400, 'Settled'], [cash, 1000, 'Settled'], [encoded, 1000, 'Failed']].sort(),
      stripe: [[pi, 1000, 'succeeded'], [pi, 600, 'succeeded']] });
    expect((await readOrder(order.id)).payments.find(row => row.id === encoded)!.refunds.find(row => row.state === 'Failed')!.metadata).toEqual({ stripeRefundError: paidTwice });
  });

  it('(aa15) the mug and shipping can be refunded together after both are cancelled (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { shipping: 500 });
    const { order, encoded, pi } = sale, mug = itemOf(order, 1000);
    expect(order.shippingWithTax).toBe(500);
    expect(await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { ... on Order { state shippingWithTax } ... on ErrorResult { errorCode message } } }`),
    { input: { orderId: order.id, lines: mug, cancelShipping: true, reason: 'Dashboard' } })).toEqual({ cancelOrder: { state: 'Delivered', shippingWithTax: 0 } });
    expect(await dashboardRefund(encoded, 900, mug)).toEqual(settled(900));
    expect(await dashboardRefund(cashOf(sale), 600, mug)).toEqual(settled(600));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 900, 'Settled'], [cashOf(sale), 600, 'Settled']].sort(), stripe: [[pi, 900, 'succeeded']] });
  });

  it('(aa16) a mug awaiting an answer from Stripe is not paid again in cash (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash']);
    const { order, encoded } = sale, mug = itemOf(order, 1000);
    fake.createRefund.mockRejectedValueOnce(timedOut());
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    expect(await dashboardRefund(cashOf(sale), 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Pending'], [cashOf(sale), 1000, 'Failed']].sort(), stripe: [] });
    expect((await readOrder(order.id)).payments.find(row => row.id === cashOf(sale))!.refunds[0].metadata).toEqual({ tallyRefundError: paidTwice });
  });

  it('(aa17) a discount without a link to the mug does not lower its price for the check (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { discountMinor: 400 });
    const { order, encoded, pi } = sale, mug = itemOf(order, 1000);
    const orders = connection.rawConnection.getRepository(Order), id = decode(order.id);
    const { lineDiscounts, ...old } = JSON.parse((await orders.findOneByOrFail({ id })).customFields.tallySnapshot!);
    expect(lineDiscounts[String(decode(mug[0].orderLineId))]).toBeDefined();
    await orders.update(id, { customFields: { tallySnapshot: JSON.stringify(old) } });
    expect(await dashboardRefund(encoded, 500, mug)).toEqual(settled(500));
    expect(await dashboardRefund(cashOf(sale), 500, mug)).toEqual(settled(500));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 500, 'Settled'], [cashOf(sale), 500, 'Settled']].sort(), stripe: [[pi, 500, 'succeeded']] });
  });

  it('(aa18) a mug refunded in cash is refused before a refund goes to Stripe (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash']);
    const { order, encoded } = sale, mug = itemOf(order, 1000);
    expect(await dashboardRefund(cashOf(sale), 1000, mug)).toEqual(settled(1000));
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    expect(await allRefunds(order)).toEqual({ rows: [[cashOf(sale), 1000, 'Settled'], [encoded, 1000, 'Failed']].sort(), stripe: [] });
    expect((await readOrder(order.id)).payments.find(row => row.id === encoded)!.refunds[0].metadata).toEqual({ stripeRefundError: paidTwice });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(aa19) 15.00 typed for one of two mugs is refused, and each mug is refunded on its own payment (#1404, #1414)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded, pi } = sale, cash = cashOf(sale), mug = itemOf(order, 2000);
    await tooMuch(order, { paymentId: encoded, amount: 1500, lines: mug }, fullMug);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await dashboardRefund(cash, 1000, mug)).toEqual(settled(1000));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1000, 'Settled'], [cash, 1000, 'Settled']].sort(), stripe: [[pi, 1000, 'succeeded']] });
  });

  it('(aa20) the shipping is allowed once for the order, not once per item (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { shipping: 800, extra: [{ variantId: variantIds.beans[0], quantity: 1, unitPriceMinor: 428 }] });
    const { order, encoded, pi } = sale, cash = cashOf(sale), mug = itemOf(order, 1000), beans = itemOf(order, 535);
    expect(await dashboardRefund(encoded, 1535, [...mug, ...beans])).toEqual(settled(1535));
    expect(await dashboardRefund(cash, 535, beans)).toEqual(settled(535));
    expect(await dashboardRefund(cash, 600, mug)).toEqual({ refundOrder: { total: 600, state: 'Failed' } });
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1535, 'Settled'], [cash, 535, 'Settled'], [cash, 600, 'Failed']].sort(), stripe: [[pi, 1535, 'succeeded']] });
    expect((await readOrder(order.id)).payments.find(row => row.id === cash)!.refunds.find(row => row.state === 'Failed')!.metadata).toEqual({ tallyRefundError: paidTwice });
  });

  it('(aa21) half cents do not refuse the second of two discounted mugs (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2, discountMinor: 4 });
    const { order, encoded, pi } = sale, cash = cashOf(sale), mug = itemOf(order, 2000);
    expect(await dashboardRefund(encoded, 998, mug)).toEqual(settled(998));
    expect(await dashboardRefund(encoded, 598, mug)).toEqual(settled(598));
    expect(await dashboardRefund(cash, 400, mug)).toEqual(settled(400));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 998, 'Settled'], [encoded, 598, 'Settled'], [cash, 400, 'Settled']].sort(),
      stripe: [[pi, 998, 'succeeded'], [pi, 598, 'succeeded']] });
  });

  it('(aa22) two mugs in one refund are split over both payments (#1404)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded, pi } = sale, cash = cashOf(sale), mugs = itemOf(order, 2000, 2);
    expect(await dashboardRefund(encoded, 1200, mugs)).toEqual(settled(1200));
    expect(await dashboardRefund(cash, 800, mugs)).toEqual(settled(800));
    expect(await allRefunds(order)).toEqual({ rows: [[encoded, 1200, 'Settled'], [cash, 800, 'Settled']].sort(), stripe: [[pi, 1200, 'succeeded']] });
  });

  // #1414: a dashboard refund that names items and asks for more than the customer paid for them. The mug costs 1000 with tax, and 500 after a till discount of 400.
  const halfMug = 'mug-800: 5.00 EUR each', fullMug = 'mug-800: 10.00 EUR each';
  const abovePaid = (amount: number, paid: string) => `This refund was not made: ${eur(amount)} is more than the customer paid for the chosen items (${paid}). Nothing was refunded on this payment. If "Return to stock" was ticked, the items are already back in stock: clear that box before you try again. To pay back more as goodwill, refund an amount without choosing items.`;
  const refundOf = (input: Record<string, unknown>) => adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
    refundOrder(input: $input) { ... on Refund { total state } ... on ErrorResult { errorCode } } }`), { input: { shipping: 0, adjustment: 0, ...input } });
  /** The refund is refused with the whole message, no payment of the order gets a refund row, and Stripe is not asked. */
  async function tooMuch(order: ReadOrder, input: { paymentId: string; amount?: number; lines: unknown }, paid = halfMug, amount = input.amount!) {
    const before = await allRefunds(order), asked = fake.createRefund.mock.calls.length;
    expect(await refundOf(input).catch((error: Error) => error.message)).toBe(abovePaid(amount, paid));
    expect(await allRefunds(order)).toEqual(before);
    expect(fake.createRefund).toHaveBeenCalledTimes(asked);
  }
  /** Runs `act` with the Admin API in a second channel, which has none of the orders. */
  async function inOtherChannel(act: () => Promise<void>) {
    const { activeChannel, zones } = await adminClient.query<{ activeChannel: { token: string }; zones: { items: Array<{ id: string }> } }>(parse('query { activeChannel { token } zones { items { id } } }'));
    const code = `second-${randomUUID()}`, zone = zones.items[0].id;
    expect(await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) { createChannel(input: $input) { ... on Channel { code } ... on ErrorResult { message } } }`),
      { input: { code, token: code, pricesIncludeTax: true, defaultLanguageCode: 'en', defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: zone, defaultShippingZoneId: zone } })).toEqual({ createChannel: { code } });
    adminClient.setChannelToken(code);
    try { await act(); } finally { adminClient.setChannelToken(activeChannel.token); }
  }
  const asAdmin = async (headers: Record<string, string>, query: string, variables: unknown) => (await fetch(`${base}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ query, variables }) })).json();

  [
    { name: '(ab1) rows 1, 2: on the card', card: true },
    { name: '(ab2) row 3: in cash', card: false },
  ].forEach(({ name, card }) => it(`${name} the price before the till discount is refused, and what the customer paid is refunded (#1414)`, async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { discountMinor: 400 });
    const { order, pi } = sale, paymentId = card ? sale.encoded : cashOf(sale), lines = itemOf(order, 1000);
    await tooMuch(order, { paymentId, amount: 1000, lines });
    expect(await dashboardRefund(paymentId, 500, lines)).toEqual(settled(500));
    expect(await allRefunds(order)).toEqual({ rows: [[paymentId, 500, 'Settled']], stripe: card ? [[pi, 500, 'succeeded']] : [] });
  }));

  it('(ab3) row 4: an amount that names no item can be above the price paid (#1414)', async () => {
    for (const lines of [[], undefined, 0]) {
      const { order, encoded } = await mugAndPrintSale(['card'], { discountMinor: 400 });
      expect(await refundOf({ paymentId: encoded, amount: 1000, ...(lines === undefined ? {} : { lines: lines === 0 ? itemOf(order, 1000, 0) : lines }) })).toEqual(settled(1000));
      expect((await allRefunds(order)).rows).toEqual([[encoded, 1000, 'Settled']]);
    }
  });

  [
    { name: '(ab4) row 5: a mug without a discount', options: {}, passes: [1000, 1001], paid: fullMug },
    { name: '(ab5) row 8: a discounted mug with the shipping', options: { discountMinor: 400, shipping: 500 }, passes: [1000], paid: `${halfMug}, plus 5.00 EUR shipping` },
  ].forEach(({ name, options, passes, paid }) => it(`${name} is refunded up to the price paid, and 10.02 is refused (#1414)`, async () => {
    for (const amount of passes) {
      const { order, encoded } = await mugAndPrintSale(['card'], options);
      expect(await dashboardRefund(encoded, amount, itemOf(order, 1000))).toEqual(settled(amount));
    }
    const { order, encoded } = await mugAndPrintSale(['card'], options);
    await tooMuch(order, { paymentId: encoded, amount: 1002, lines: itemOf(order, 1000) }, paid);
    expect((await allRefunds(order)).rows).toEqual([]);
  }));

  it('(ab6) row 9: a discount without a link to the mug is not taken off, a known limit (#1414)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { discountMinor: 400 });
    const orders = connection.rawConnection.getRepository(Order), id = decode(order.id);
    const { lineDiscounts, ...old } = JSON.parse((await orders.findOneByOrFail({ id })).customFields.tallySnapshot!);
    expect(Object.keys(lineDiscounts)).toHaveLength(1);
    await orders.update(id, { customFields: { tallySnapshot: JSON.stringify(old) } });
    expect(await paidPricesOf(order)).toEqual([]);
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 1000))).toEqual(settled(1000));
  });

  it('(ab7) rows 10, 11: a discounted mug is split over both payments, and a part above its price is refused (#1414)', async () => {
    const split = await mugAndPrintSale(['card', 'cash'], { discountMinor: 400 }), cash = cashOf(split), lines = itemOf(split.order, 1000);
    expect(await dashboardRefund(split.encoded, 300, lines)).toEqual(settled(300));
    expect(await dashboardRefund(cash, 200, lines)).toEqual(settled(200));
    expect(await dashboardRefund(cash, 500, lines)).toEqual({ refundOrder: { total: 500, state: 'Failed' } });
    expect(await allRefunds(split.order)).toEqual({ rows: [[split.encoded, 300, 'Settled'], [cash, 200, 'Settled'], [cash, 500, 'Failed']].sort(), stripe: [[split.pi, 300, 'succeeded']] });
    const { order, encoded } = await mugAndPrintSale(['card', 'cash'], { discountMinor: 400 });
    await tooMuch(order, { paymentId: encoded, amount: 600, lines: itemOf(order, 1000) });
    expect(await dashboardRefund(encoded, 500, itemOf(order, 1000))).toEqual(settled(500));
    expect((await allRefunds(order)).rows).toEqual([[encoded, 500, 'Settled']]);
  });

  it('(ab8) row 12: a discounted mug that is back in stock is refunded at the price paid (#1414)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { discountMinor: 400 }), lines = itemOf(order, 1000);
    expect(await returnToStock(order, lines)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect((await connection.rawConnection.getRepository(OrderLine).findOneByOrFail({ id: decode(lines[0].orderLineId) })).quantity).toBe(0);
    await tooMuch(order, { paymentId: encoded, amount: 1000, lines });
    expect(await dashboardRefund(encoded, 500, lines)).toEqual(settled(500));
    expect((await allRefunds(order)).rows).toEqual([[encoded, 500, 'Settled']]);
  });

  it('(ab9) rows 13, 14: without an amount the sum Vendure makes is checked (#1414)', async () => {
    const sale = await mugAndPrintSale(['card'], { discountMinor: 400 });
    await tooMuch(sale.order, { paymentId: sale.encoded, lines: itemOf(sale.order, 1000) }, halfMug, 1000);
    const { order, encoded } = await mugAndPrintSale(['card']);
    expect(await refundOf({ paymentId: encoded, lines: itemOf(order, 1000) })).toEqual(settled(1000));
  });

  it('(ab10) row 15: a mug with a promotion is refunded at its reduced price (#1414)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card']), lines = itemOf(order, 1000);
    await connection.rawConnection.getRepository(OrderLine).update(decode(lines[0].orderLineId), { adjustments: [{ adjustmentSource: 'PROMOTION:1',
      type: 'DISTRIBUTED_ORDER_PROMOTION' as OrderLine['adjustments'][number]['type'], description: 'Half price', amount: -400 }] });
    await tooMuch(order, { paymentId: encoded, amount: 502, lines });
    expect(await dashboardRefund(encoded, 500, lines)).toEqual(settled(500));
  });

  it('(ab11) row 16: an order that is not from a till is left to Vendure (#1414)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { discountMinor: 400 });
    // Without these fields the plugin takes the order for one of the web shop. The link to the discount is gone with them, so 1200 is above any price.
    await connection.rawConnection.getRepository(Order).update(decode(order.id), { customFields: { tallySnapshot: null, tallyClientOrderId: null } });
    expect(await paidPricesOf(order)).toEqual([]);
    expect(await dashboardRefund(encoded, 1200, itemOf(order, 1000))).toEqual(settled(1200));
  });

  it("(ab12) row 17: the till's own refund of a discounted mug is paid (#1414)", async () => {
    const sale = await mugAndPrintSale(['card'], { discountMinor: 400 }), command = await itemRefund(sale.order, 1000);
    expect(await post({ ...command, payload: { ...command.payload, totalMinor: 500 } })).toMatchObject(appliedOn(cardOf(sale), 500));
    expect(await allRefunds(sale.order)).toEqual({ rows: [[sale.encoded, 500, 'Settled']], stripe: [[sale.pi, 500, 'succeeded']] });
  });

  it('(ab13) row 18: a dashboard refund needs UpdateOrder, and the prices paid need ReadOrder (#1414)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { discountMinor: 400 });
    const reader = await tokenWith(['ReadOrder']), forbidden = { errors: [{ extensions: { code: 'FORBIDDEN' } }] };
    expect(await asAdmin(reader, 'mutation($input: RefundOrderInput!) { refundOrder(input: $input) { __typename } }',
      { input: { paymentId: encoded, amount: 500, lines: itemOf(order, 1000) } })).toMatchObject(forbidden);
    expect(await allRefunds(order)).toEqual({ rows: [], stripe: [] });
    const prices = 'query($id: ID!) { tallyPaidItemPrices(orderId: $id) { paidWithTax } }';
    expect(await asAdmin(reader, prices, { id: order.id })).toEqual({ data: { tallyPaidItemPrices: [{ paidWithTax: 500 }] } });
    expect(await asAdmin(refunder, prices, { id: order.id })).toMatchObject(forbidden);
  });

  it("(ab14) rows 19, 20: Vendure answers for another channel's payment and for another order's item, and no price is told (#1414)", async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { discountMinor: 400 }), other = await mugAndPrintSale(['card'], { discountMinor: 400 });
    expect(await refundOf({ paymentId: encoded, amount: 1000, lines: itemOf(other.order, 1000) })).toEqual({ refundOrder: { errorCode: 'PAYMENT_ORDER_MISMATCH_ERROR' } });
    await inOtherChannel(async () => {
      expect(await refundOf({ paymentId: encoded, amount: 1000, lines: itemOf(order, 1000) }).catch((error: Error) => error.message)).toMatch(/^No OrderLine with the id "\d+" could be found$/);
      expect(await paidPricesOf(order)).toEqual([]);
    });
    expect(await allRefunds(order)).toEqual({ rows: [], stripe: [] });
    expect((await allRefunds(other.order)).rows).toEqual([]);
  });

  const paidPricesOf = async (order: { id: string }) => (await adminClient.query(parse(`query Prices($id: ID!) {
    tallyPaidItemPrices(orderId: $id) { orderLineId quantity priceWithTax paidWithTax } }`), { id: order.id })).tallyPaidItemPrices;
  it('(ab15) tallyPaidItemPrices gives the price paid for each item with its own till discount (#1414)', async () => {
    const { order } = await mugAndPrintSale(['card'], { discountMinor: 400 });
    expect(await paidPricesOf(order)).toEqual([{ orderLineId: itemOf(order, 1000)[0].orderLineId, quantity: 1, priceWithTax: 1000, paidWithTax: 500 }]);
    expect(await paidPricesOf((await mugAndPrintSale(['card'])).order)).toEqual([]);
    expect(await paidPricesOf({ id: encode(999999) })).toEqual([]);
  });

  it('(ac1) tallyRefundItemsLeft needs ReadOrder (#1425)', async () => {
    const { order } = await mugAndPrintSale(['card']);
    const reader = await tokenWith(['ReadOrder']);
    const query = 'query($id: ID!) { tallyRefundItemsLeft(orderId: $id) { orderLineId quantityLeft uncertain } }';
    const rows = await itemsLeftOf(order);
    expect(rows).toHaveLength(2);
    expect(await asAdmin(reader, query, { id: order.id })).toEqual({ data: { tallyRefundItemsLeft: expect.arrayContaining(rows) } });
    expect(await asAdmin(refunder, query, { id: order.id })).toMatchObject({ errors: [{ extensions: { code: 'FORBIDDEN' } }] });
  });

  it('(ac2) tallyRefundItemsLeft gives one row for each line before any refund (#1425)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 2 });
    const rows = await itemsLeftOf(order);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ orderLineId: itemOf(order, 2000)[0].orderLineId, quantityLeft: 2, uncertain: false });
    expect(rows).toContainEqual({ orderLineId: itemOf(order, 5625)[0].orderLineId, quantityLeft: 1, uncertain: false });
  });

  it('(ac3) tallyRefundItemsLeft is empty outside the active channel, for a web order or for an unknown id (#1425)', async () => {
    const { order } = await mugAndPrintSale(['card']);
    await inOtherChannel(async () => {
      expect(await itemsLeftOf(order)).toEqual([]);
    });
    await connection.rawConnection.getRepository(Order).update(decode(order.id), { customFields: { tallySnapshot: null, tallyClientOrderId: null } });
    expect(await itemsLeftOf(order)).toEqual([]);
    expect(await itemsLeftOf({ id: encode(999999) })).toEqual([]);
  });

  type SoldRow = { quantityLeft: number; quantity: number; lineTotalWithTax: number; cancelled?: number; uncertain?: boolean; refundAsAmount?: boolean; discountQuantity?: number };

  async function soldRow(order: ReadOrder, linePrice: number, row: SoldRow) {
    const [{ orderLineId }] = itemOf(order, linePrice);
    const { tallyRefundItemsLeft } = await adminClient.query<{ tallyRefundItemsLeft: Array<SoldRow & { orderLineId: string }> }>(
      parse(`query Left($id: ID!) { tallyRefundItemsLeft(orderId: $id) {
        orderLineId quantityLeft uncertain quantity lineTotalWithTax cancelled refundAsAmount discountQuantity
      } }`), { id: order.id });
    expect(tallyRefundItemsLeft.find(item => item.orderLineId === orderLineId)).toEqual({ orderLineId, cancelled: 0, uncertain: false, refundAsAmount: false, ...row,
      discountQuantity: row.discountQuantity ?? row.quantity + (row.cancelled ?? 0) });
    return orderLineId;
  }

  async function soldLeft(order: ReadOrder, linePrice: number, row: SoldRow, unitMinor = 1000) {
    const orderLineId = await soldRow(order, linePrice, row);
    const { quantityLeft, cancelled = 0, refundAsAmount = false } = row;
    const command = await tillMugs(order, linePrice, quantityLeft + 1, unitMinor);
    const refused = await post(command);
    expect(refused).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
    expect(refused.error?.data?.lines).toEqual([{ orderLineId, quantity: quantityLeft + 1, refundableQuantity: quantityLeft,
      ...(cancelled > 0 ? { cancelled } : {}), ...(refundAsAmount ? { refundAsAmount: true } : {}) }]);
    expect(refused.error?.message).toBe(cancelled
      ? 'A refunded quantity is more than the line has left to refund. Items that were cancelled in Vendure can only be refunded in its dashboard'
      : 'A refunded quantity is more than the line has left to refund');
    expect(postedBy(command.payload.clientRefundId)).toEqual([]);
  }

  async function lastMug(order: ReadOrder, linePrice: number, row: Omit<SoldRow, 'quantityLeft'>, unitMinor = 1000) {
    await soldLeft(order, linePrice, { ...row, quantityLeft: 1 }, unitMinor);
    expect(await post(await tillMugs(order, linePrice, 1, unitMinor))).toMatchObject({ status: 'applied', refund: { totalMinor: unitMinor } });
    const beforeRefusal = await paidBack(order);
    await soldLeft(order, linePrice, { ...row, quantityLeft: 0 }, unitMinor);
    return beforeRefusal;
  }

  async function paidBack(order: ReadOrder) {
    return (await allRefunds(order)).rows.filter(([, , state]) => state !== 'Failed').reduce((sum, [, total]) => sum + Number(total), 0);
  }

  async function cancelBefore(order: ReadOrder, seconds: number) {
    await connection.rawConnection.query(`UPDATE history_entry SET "createdAt" =
      (SELECT max(refund."createdAt") FROM refund JOIN payment ON payment.id = refund."paymentId" WHERE payment."orderId" = $1) - make_interval(secs => $2)
      WHERE "orderId" = $1 AND type = 'ORDER_CANCELLATION'`, [decode(order.id), seconds]);
  }

  async function failedRefund(paymentId: string, mug: ReturnType<typeof itemOf>) {
    status = 'failed';
    expect(await dashboardRefund(paymentId, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Failed' } });
    status = 'succeeded';
  }

  it('(ad1) row 1: one of two mugs returned to stock leaves one to refund at the till (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 2000 })).toBe(2000);
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ad2) row 2: a return to stock split over card and cash counts once (#1428)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 500, mug)).toEqual(settled(500));
    expect(await dashboardRefund(cashOf(sale), 500, mug)).toEqual(settled(500));
    await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 2000, uncertain: true });
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ad3) row 3: the till refunds one mug before the dashboard returns another to stock (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 3 }), mug = itemOf(order, 3000);
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await lastMug(order, 3000, { quantity: 3, lineTotalWithTax: 3000 });
    expect(await paidBack(order)).toBe(3000);
  });

  it('(ad4) row 4: a dashboard refund without a cancel follows a return to stock (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 3 }), mug = itemOf(order, 3000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await lastMug(order, 3000, { quantity: 3, lineTotalWithTax: 3000 });
    expect(await paidBack(order)).toBe(3000);
  });

  it('(ad5) row 5: two successive returns to stock leave no mug to refund (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000 });
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ad6) row 6: a Back office cancel stays off when the dashboard refunds the other mug (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } } }`),
    { input: { orderId: order.id, lines: mug, reason: 'Back office' } })).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled: 1 });
  });

  it('(ad7) row 7: only the dashboard can refund the mug cancelled after a till refund (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled: 1 });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await paidBack(order)).toBe(2000);
    expect((await itemsLeftOf(order)).find(row => row.orderLineId === mug[0].orderLineId)?.quantityLeft).toBe(0);
  });

  it('(ad8) row 8: a refund five minutes after a failed refund leaves the cancel unmatched (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    await failedRefund(encoded, mug);
    await cancelBefore(order, 300);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled: 1 });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ad9) row 9: an amount without items after a failed refund leaves the cancel unmatched (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    await failedRefund(encoded, mug);
    await cancelBefore(order, 300);
    expect(await dashboardRefund(encoded, 1000)).toEqual(settled(1000));
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled: 1 });
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ad25) known limit: a cancel and a separate refund of the same item within a minute read as one return to stock (#1437)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    await failedRefund(encoded, mug);
    expect(await dashboardRefund(encoded, 1000)).toEqual(settled(1000));
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 2000, { quantityLeft: 1, quantity: 2, lineTotalWithTax: 2000, cancelled: 0, refundAsAmount: false });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    // More than the 2000 the mugs cost: the amount without items may have paid the cancelled mug back already.
    expect(await paidBack(order)).toBe(3000);
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, cancelled: 0, refundAsAmount: false });
  });

  it('(ad10) row 10: the next return to stock after a failed refund matches only its own cancel (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    await failedRefund(encoded, mug);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled: 1 });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await paidBack(order)).toBe(2000);
  });

  [{ row: 11, seconds: 59 }, { row: 12, seconds: 61 }].forEach(({ row, seconds }) => {
    it(`(ad11) row ${row}: the dashboard refunds a mug ${seconds} seconds after the cancel (#1428)`, async () => {
      const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
      expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
      expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
      await cancelBefore(order, seconds);
      if (seconds === 59) await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 2000 });
      else await soldLeft(order, 2000, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled: 1 });
    });
  });

  it('(ad12) row 13: a slow payment finishes after the minute but the refund started within it (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    const land = fake.createRefund.getMockImplementation()!;
    let called!: Date, answered!: Date;
    fake.createRefund.mockImplementationOnce(async (...args) => {
      called = (await connection.rawConnection.query('SELECT localtimestamp AS now'))[0].now;
      await delay(3000);
      const result = await land(...args);
      answered = (await connection.rawConnection.query('SELECT localtimestamp AS now'))[0].now;
      return result;
    });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    const refund = await connection.rawConnection.getRepository(Refund).findOneByOrFail({ paymentId: decode(encoded) });
    expect(refund.createdAt.getTime()).toBeLessThanOrEqual(called.getTime());
    expect(answered.getTime() - refund.createdAt.getTime()).toBeGreaterThanOrEqual(3000);
    await cancelBefore(order, 58);
    const [cancel] = await connection.rawConnection.query(
      `SELECT "createdAt" FROM history_entry WHERE "orderId" = $1 AND type = 'ORDER_CANCELLATION'`, [decode(order.id)]);
    expect(answered.getTime() - cancel.createdAt.getTime()).toBeGreaterThan(60_000);
    await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 2000 });
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ad24) row 13: a refund that is pending at Stripe and settles after the minute still belongs to its cancel (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    status = 'pending';
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    status = 'succeeded';
    await cancelBefore(order, 58);
    await delay(3000);
    stripe.at(-1)!.status = 'succeeded';
    expect(await adminClient.query(parse('mutation Settle($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { state } }'), { orderId: order.id }))
      .toEqual({ tallyReconcilePendingRefunds: [{ state: 'Settled' }] });
    const refund = await connection.rawConnection.getRepository(Refund).findOneByOrFail({ paymentId: decode(encoded) });
    const [cancel] = await connection.rawConnection.query(
      `SELECT "createdAt" FROM history_entry WHERE "orderId" = $1 AND type = 'ORDER_CANCELLATION'`, [decode(order.id)]);
    expect(refund.state).toBe('Settled');
    expect(refund.updatedAt.getTime() - cancel.createdAt.getTime()).toBeGreaterThan(60_000);
    expect(refund.createdAt.getTime() - cancel.createdAt.getTime()).toBeLessThan(60_000);
    await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 2000 });
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ad13) row 14: the till discount still covers both mugs after a return to stock (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2, discountMinor: 400 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 750, mug)).toEqual(settled(750));
    await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 2000 }, 750);
    expect(await paidBack(order)).toBe(1500);
  });

  it('(ad14) row 15: a promotion still covers both mugs after a return to stock (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    const lines = connection.rawConnection.getRepository(OrderLine), id = decode(mug[0].orderLineId);
    await lines.update(id, { adjustments: [{ adjustmentSource: 'PROMOTION:1', type: 'DISTRIBUTED_ORDER_PROMOTION' as OrderLine['adjustments'][number]['type'],
      description: 'Half price', amount: -400 }] });
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 750, mug)).toEqual(settled(750));
    await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 1500 }, 750);
    expect(await paidBack(order)).toBe(1500);
  });

  /** One mug and a print, then an admin raises the mugs to three before the card is captured. */
  async function raisedSale() {
    const { order, encoded, mug, to, modify, capture } = await authorizedSale(1);
    await to('Modifying');
    await modify({ adjustOrderLines: [{ orderLineId: mug.id, quantity: 3 }] });
    await to('ArrangingAdditionalPayment');
    expect(await adminClient.query(parse(`mutation Pay($input: ManualPaymentInput!) { addManualPaymentToOrder(input: $input) {
      ... on Order { id } ... on ErrorResult { errorCode message } } }`), { input: { orderId: order.id, method: 'cash-desk', transactionId: 'added', metadata: {} } })).toEqual({ addManualPaymentToOrder: { id: order.id } });
    await to('PaymentAuthorized');
    await capture();
    return { order, encoded };
  }

  it('(ad15) row 16: a return to stock on an edited order leaves the current quantity unchanged (#1428)', async () => {
    const { order, encoded } = await raisedSale();
    const one = itemOf(order, 1000);
    expect(await returnToStock(order, one)).toEqual({ cancelOrder: { state: 'PaymentSettled' } });
    expect(await dashboardRefund(encoded, 1000, one)).toEqual(settled(1000));
    await soldRow(order, 1000, { quantityLeft: 1, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
  });

  it('(ad23) row 16: a return to stock on an order an admin lowered adds nothing back (#1428)', async () => {
    const { order, encoded, mug, to, modify, capture, mugLine } = await authorizedSale(3);
    await capture();
    await to('Modifying');
    await modify({ adjustOrderLines: [{ orderLineId: mug.id, quantity: 2 }], refunds: [{ paymentId: encoded, amount: 1000, reason: 'One less' }] });
    await to('PaymentSettled');
    const one = itemOf(order, 3000);
    expect(await returnToStock(order, one)).toEqual({ cancelOrder: { state: 'PaymentSettled' } });
    expect(await dashboardRefund(encoded, 1000, one)).toEqual(settled(1000));
    expect(await mugLine()).toEqual({ quantity: 1, placed: 3 });
    await soldRow(order, 3000, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled: 1, refundAsAmount: true, discountQuantity: 1 });
  });

  [
    { name: 'another reason', mugs: 2, cancelled: 1 },
    { name: 'another quantity', mugs: 3, cancelled: 2 },
    { name: 'the refund first', mugs: 2, cancelled: 1 },
    { name: 'no reason on either', mugs: 2, cancelled: 1 },
  ].forEach(({ name, mugs, cancelled }) => {
    it(`(ad16) row 17: the cancel stays off with ${name} (#1428)`, async () => {
      const { order, encoded } = await mugAndPrintSale(['card'], { mugs });
      const linePrice = mugs * 1000, mug = itemOf(order, linePrice);
      if (name === 'the refund first') expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
      if (name === 'no reason on either') {
        expect(await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
          cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } } }`),
        { input: { orderId: order.id, lines: mug } })).toEqual({ cancelOrder: { state: 'Delivered' } });
        expect(await refundOf({ paymentId: encoded, amount: 1000, lines: mug })).toEqual(settled(1000));
      } else {
        expect(await returnToStock(order, itemOf(order, linePrice, cancelled))).toEqual({ cancelOrder: { state: 'Delivered' } });
        if (name === 'another reason') expect(await refundOf({ paymentId: encoded, amount: 1000, lines: mug, reason: 'Other' })).toEqual(settled(1000));
        if (name === 'another quantity') expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
      }
      await soldLeft(order, linePrice, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled });
    });
  });

  it('(ad17) row 18: one refund names the mug and print but only the mug went back to stock (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 6625, [...mug, ...itemOf(order, 5625)])).toEqual(settled(6625));
    await soldRow(order, 5625, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 5625 });
    await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 2000 });
    expect(await paidBack(order)).toBe(7625);
  });

  it('(ad18) row 19: a return to stock marked failed on the card and paid in cash counts once (#1428)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    status = 'pending';
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    status = 'succeeded';
    stripe.at(-1)!.status = 'failed';
    await adminClient.query(parse('mutation Free($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { state } }'), { orderId: order.id });
    expect(await dashboardRefund(cashOf(sale), 1000, mug)).toEqual(settled(1000));
    // Two payments name the mug, so the read marks the line (#1425).
    await lastMug(order, 2000, { quantity: 2, lineTotalWithTax: 2000, uncertain: true, refundAsAmount: true });
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ad19) row 20: two refunds after two cancels both belong to the newest cancel (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 3 }), mug = itemOf(order, 3000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 3000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, cancelled: 1 });
  });

  it('(ad20) row 21: two half-paid returns to stock on different payments add back only one mug (#1428)', async () => {
    const sale = await mugAndPrintSale(['card', 'cash'], { mugs: 2 });
    const { order, encoded } = sale, mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 500, mug)).toEqual(settled(500));
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(cashOf(sale), 500, mug)).toEqual(settled(500));
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 1000, cancelled: 1, uncertain: true });
  });

  it('(ad21) row 22: two returns to stock add back only one mug when the line lost one decrease (#1428)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await connection.rawConnection.getRepository(OrderLine).update(decode(mug[0].orderLineId), { quantity: 1 });
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000 });
  });

  it('(ad22) row 23: the full quantities and prices are left when nothing was refunded (#1428)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 2 });
    await soldRow(order, 2000, { quantityLeft: 2, quantity: 2, lineTotalWithTax: 2000 });
    await soldRow(order, 5625, { quantityLeft: 1, quantity: 1, lineTotalWithTax: 5625 });
  });

  // #1430: a card refund that Stripe failed after it was counted (ADR 0010 decision 4: "Lines stay refunded").
  const failedLater = async (order: ReadOrder) => {
    stripe.at(-1)!.status = 'failed';
    await adminClient.query(parse('mutation Free($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { state } }'), { orderId: order.id });
  };
  /** The till refunds `quantity` mugs, and the card part of it fails at Stripe later. */
  async function tillRefundFails(order: ReadOrder, linePrice: number, quantity: number) {
    status = 'pending';
    expect(await post(await tillMugs(order, linePrice, quantity))).toMatchObject({ status: 'applied' });
    status = 'succeeded';
    await failedLater(order);
  }
  const amountAtTill = async (order: ReadOrder, amount: number) => {
    const command = await refundFor(order);
    return { ...command, payload: { ...command.payload, lines: [], shippingMinor: 0, adjustmentMinor: amount, totalMinor: amount } };
  };

  it('(ca1) a dashboard refund of one of two mugs fails on the card and is paid again there: the till says so and pays the second mug as an amount (#1430)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    status = 'pending';
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    status = 'succeeded';
    await failedLater(order);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldRow(order, 2000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ quantity: 1, refundableQuantity: 0, refundAsAmount: true }] } } });
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
  });

  it('(ca2) a till refund of one of two mugs fails on the card and the dashboard pays it: the till says so and pays the second mug as an amount (#1430)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 });
    await tillRefundFails(order, 2000, 1);
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 2000))).toEqual(settled(1000));
    await soldRow(order, 2000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ quantity: 1, refundableQuantity: 0, refundAsAmount: true }] } } });
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
  });

  it('(ca3) four of five mugs refunded in cash and on the card, the card part fails and the dashboard pays it for one mug: the till says so and pays the fifth as an amount (#1430)', async () => {
    const { order, encoded } = await mugAndPrintSale(['cash', 'card'], { mugs: 5 });
    // The cash part names the four mugs; the card part that fails names none.
    await tillRefundFails(order, 5000, 4);
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 5000))).toEqual(settled(1000));
    await soldRow(order, 5000, { quantityLeft: 0, quantity: 5, lineTotalWithTax: 5000, refundAsAmount: true });
    expect(await post(await tillMugs(order, 5000, 1))).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ quantity: 1, refundableQuantity: 0, refundAsAmount: true }] } } });
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
  });

  it('(ca4) a till refund fails, the till pays the amount, and the second mug is refunded; not a third (#1430)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 2 });
    await tillRefundFails(order, 2000, 1);
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied' });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'applied' });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds', data: { lines: [{ refundAsAmount: true }] } } });
  });

  it('(ca5) a till refund fails, the till pays the amount, and the dashboard refunds the second mug: the till refunds no third (#1430)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 });
    await tillRefundFails(order, 2000, 1);
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied' });
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 2000))).toEqual(settled(1000));
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds', data: { lines: [{ refundAsAmount: true }] } } });
  });

  it('(ca6) a till refund fails and nobody has paid it yet: the till does not refund that mug again as an item (#1430)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 2 });
    await tillRefundFails(order, 2000, 1);
    expect(await post(await tillMugs(order, 2000, 2))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds', data: { lines: [{ refundAsAmount: true }] } } });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'applied' });
  });

  it('(ca7) a till refund of a mug fails and the till refunds the print in its own refund: another print is refused without the mark (#1430)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 2 });
    await tillRefundFails(order, 2000, 1);
    expect(await post(await tillMugs(order, 5625, 1, 5625))).toMatchObject({ status: 'applied' });
    await soldRow(order, 2000, { quantityLeft: 1, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
    await soldRow(order, 5625, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 5625 });
    const refused = await post(await tillMugs(order, 5625, 1, 5625));
    expect(refused).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
    expect(refused.error!.data).toEqual({ lines: [{ ...itemOf(order, 5625)[0], refundableQuantity: 0 }] });
  });

  it('(ca8) a dashboard refund that Stripe refused at once was never counted, so a refusal has no mark (#1430)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 });
    await failedRefund(encoded, itemOf(order, 2000));
    const [stored, ...others] = (await readOrder(order.id)).payments.flatMap(row => row.refunds);
    expect(others).toEqual([]);
    expect(stored.state).toBe('Failed');
    expect(stored.metadata).not.toHaveProperty('tallyFailedObservedAt');
    await soldRow(order, 2000, { quantityLeft: 2, quantity: 2, lineTotalWithTax: 2000 });
    const refused = await post(await tillMugs(order, 2000, 3));
    expect(refused).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
    expect(refused.error!.data).toEqual({ lines: [{ ...itemOf(order, 2000, 3)[0], refundableQuantity: 2 }] });
  });

  it('(ca9) a mug refunded at the till over two cards, the first part fails and the second is paid: the till says so when the mug is asked again (#1430)', async () => {
    const { order } = await splitRefundFails(1);
    expect(await post(await tillMugs(order, 1000, 1))).toMatchObject({ status: 'rejected',
      error: { code: 'quantity_exceeds', data: { lines: [{ quantity: 1, refundableQuantity: 0, refundAsAmount: true }] } } });
  });

  it('(ca10) a dashboard refund of a mug fails later and the dashboard refunds the print: another print is refused without the mark (#1430)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 });
    status = 'pending';
    expect(await dashboardRefund(encoded, 1000, itemOf(order, 2000))).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    status = 'succeeded';
    await failedLater(order);
    expect(await dashboardRefund(encoded, 5625, itemOf(order, 5625))).toEqual(settled(5625));
    const refused = await post(await tillMugs(order, 5625, 1, 5625));
    expect(refused).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
    expect(refused.error!.data).toEqual({ lines: [{ ...itemOf(order, 5625)[0], refundableQuantity: 0 }] });
    await soldRow(order, 5625, { quantityLeft: 0, quantity: 1, lineTotalWithTax: 5625 });
    await soldRow(order, 2000, { quantityLeft: 1, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
  });

  it('(ca11) a mug returned to stock fails on the card and is paid again there: the till says so and pays the second mug as an amount (#1430)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    status = 'pending';
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    status = 'succeeded';
    await failedLater(order);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await paidBack(order)).toBe(2000);
  });

  it('(ca12) after the second mug is paid as an amount, the till pays no amount above what is left on the order (#1430)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2 }), mug = itemOf(order, 2000);
    status = 'pending';
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual({ refundOrder: { total: 1000, state: 'Pending' } });
    status = 'succeeded';
    await failedLater(order);
    expect(await dashboardRefund(encoded, 1000, mug)).toEqual(settled(1000));
    await soldLeft(order, 2000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    const above = await amountAtTill(order, 5626);
    expect(await post(above)).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch', data: { expectedMinor: 5626, serverMinor: 5625 } } });
    expect(postedBy(above.payload.clientRefundId)).toEqual([]);
    expect(await post(await tillMugs(order, 5625, 1, 5625))).toMatchObject({ status: 'applied', refund: { totalMinor: 5625 } });
    const again = await amountAtTill(order, 1000);
    expect(await post(again)).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch', data: { expectedMinor: 1000, serverMinor: 0 } } });
    expect(postedBy(again.payload.clientRefundId)).toEqual([]);
    expect(await paidBack(order)).toBe(7625);
  });

  it('(da1) a mug returned to stock on an edited order is counted once too often: the till says so and pays the last mug as an amount (#1428)', async () => {
    const { order, encoded } = await raisedSale(), one = itemOf(order, 1000);
    expect(await returnToStock(order, one)).toEqual({ cancelOrder: { state: 'PaymentSettled' } });
    expect(await dashboardRefund(encoded, 1000, one)).toEqual(settled(1000));
    await soldRow(order, 1000, { quantityLeft: 1, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
    expect(await post(await tillMugs(order, 1000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    await soldLeft(order, 1000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, refundAsAmount: true });
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await paidBack(order)).toBe(3000);
  });

  it('(da2) known limit: an admin lowers three mugs to two and the edit pays the third back: the till is offered one mug too few, with the mark, and pays the last as an amount (#1440)', async () => {
    const { order, encoded, mug, to, modify, capture } = await authorizedSale(3);
    await capture();
    await to('Modifying');
    await modify({ adjustOrderLines: [{ orderLineId: mug.id, quantity: 2 }], refunds: [{ paymentId: encoded, amount: 1000, reason: 'One less' }] });
    await to('PaymentSettled');
    await soldRow(order, 3000, { quantityLeft: 1, quantity: 2, lineTotalWithTax: 2000, cancelled: 1, refundAsAmount: true, discountQuantity: 2 });
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    await soldLeft(order, 3000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, cancelled: 1, refundAsAmount: true, discountQuantity: 2 });
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await paidBack(order)).toBe(3000);
  });

  it('(da3) an edited order with only a till refund has no mark (#1428)', async () => {
    const { order } = await raisedSale();
    expect(await post(await tillMugs(order, 1000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    await soldRow(order, 1000, { quantityLeft: 2, quantity: 3, lineTotalWithTax: 3000 });
  });

  it('(da4) known limit: a mug cancelled without a refund on an order raised by an edit is one too few, without a mark (#1437)', async () => {
    const { order } = await raisedSale(), one = itemOf(order, 1000);
    expect(await returnToStock(order, one)).toEqual({ cancelOrder: { state: 'PaymentSettled' } });
    await soldLeft(order, 1000, { quantityLeft: 2, quantity: 2, lineTotalWithTax: 2000, cancelled: 0, refundAsAmount: false });
    expect(await post(await tillMugs(order, 1000, 2))).toMatchObject({ status: 'applied', refund: { totalMinor: 2000 } });
    await soldLeft(order, 1000, { quantityLeft: 0, quantity: 2, lineTotalWithTax: 2000, cancelled: 0, refundAsAmount: false });
    // The third mug was paid too, but the till can only pay it back as an amount.
    expect(await post(await amountAtTill(order, 1000))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await paidBack(order)).toBe(3000);
  });

  it('(da5) an order that was never edited and has no failed refund has no mark, also with an item cancelled and another refunded in the dashboard (#1440)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 3 });
    expect(await returnToStock(order, itemOf(order, 3000))).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await refundOf({ paymentId: encoded, amount: 1000, lines: itemOf(order, 3000), reason: 'Other' })).toEqual(settled(1000));
    await soldLeft(order, 3000, { quantityLeft: 1, quantity: 2, lineTotalWithTax: 2000, cancelled: 1, refundAsAmount: false });
  });

  // #1433: a cancelled item keeps its own part of the till discount.
  const cancelOne = async (order: ReadOrder, linePrice: number, state = 'Delivered') =>
    expect(await returnToStock(order, itemOf(order, linePrice))).toEqual({ cancelOrder: { state } });

  it('(ba1) two mugs with 5.00 off, one cancelled without a refund: the other is refunded at 7.50 (#1433)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 2, discountMinor: 400 });
    await cancelOne(order, 2000);
    await soldRow(order, 2000, { quantityLeft: 1, quantity: 1, lineTotalWithTax: 1000, cancelled: 1 });
    expect(await post(await tillMugs(order, 2000, 1, 750))).toMatchObject({ status: 'applied', refund: { totalMinor: 750 } });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba2) three mugs with 6.00 off, one cancelled: the other two are refunded together at 16.00 (#1433)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 3, discountMinor: 480 });
    await cancelOne(order, 3000);
    expect(await post(await tillMugs(order, 3000, 2, 800))).toMatchObject({ status: 'applied', refund: { totalMinor: 1600 } });
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba3) three mugs with 6.00 off, one cancelled: the other two are refunded one by one at 8.00 each (#1433)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 3, discountMinor: 480 });
    await cancelOne(order, 3000);
    expect(await post(await tillMugs(order, 3000, 1, 800))).toMatchObject({ status: 'applied', refund: { totalMinor: 800 } });
    expect(await post(await tillMugs(order, 3000, 1, 800))).toMatchObject({ status: 'applied', refund: { totalMinor: 800 } });
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba4) two mugs with 12.00 off, one cancelled: the other is refunded at 4.00 (#1433)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 2, discountMinor: 960 });
    await cancelOne(order, 2000);
    expect(await post(await tillMugs(order, 2000, 1, 400))).toMatchObject({ status: 'applied', refund: { totalMinor: 400 } });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba5) an unlinked discount on a one-line order, one mug cancelled: the other is refunded at 7.50 (#1433)', async () => {
    const order = await cashSale([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800, discountMinor: 400 }], [1500]);
    const orders = connection.rawConnection.getRepository(Order), id = decode(order.id);
    const { lineDiscounts, ...old } = JSON.parse((await orders.findOneByOrFail({ id })).customFields.tallySnapshot!);
    expect(Object.keys(lineDiscounts)).toHaveLength(1);
    await orders.update(id, { customFields: { tallySnapshot: JSON.stringify(old) } });
    await cancelOne(order, 2000);
    expect(await post(await tillMugs(order, 2000, 1, 750))).toMatchObject({ status: 'applied', refund: { totalMinor: 750 } });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba6) without a discount the other mug is refunded at 10.00 after a cancel (#1433)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 2 });
    await cancelOne(order, 2000);
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba7) known limit, marked: an order edit that takes one of three mugs with 6.00 off away pays 10.00 back, and the till refunds a mug at 7.00 (#1433, #1440)', async () => {
    const { order, encoded, mug, to, modify, capture } = await authorizedSale(3, 480);
    await capture();
    await to('Modifying');
    await modify({ adjustOrderLines: [{ orderLineId: mug.id, quantity: 2 }], refunds: [{ paymentId: encoded, amount: 1000, reason: 'One less' }] });
    await to('PaymentSettled');
    await soldRow(order, 3000, { quantityLeft: 1, quantity: 2, lineTotalWithTax: 2000, cancelled: 1, refundAsAmount: true, discountQuantity: 2 });
    expect(await post(await tillMugs(order, 3000, 1, 700))).toMatchObject({ status: 'applied', refund: { totalMinor: 700 } });
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba8) one of two mugs with 5.00 off is cancelled and paid back as an amount of 10.00, and the till refunds the rest of the order less 2.50 (#1433)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 2, discountMinor: 400 });
    await cancelOne(order, 2000);
    expect(await dashboardRefund(encoded, 1000)).toEqual(settled(1000));
    expect(await post(await tillMugs(order, 2000, 1, 750))).toMatchObject({ status: 'applied', refund: { totalMinor: 750 } });
    expect(await post(await tillMugs(order, 2000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
    const print = await tillMugs(order, 5625, 1, 5625);
    expect(await post(print)).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch', data: { expectedMinor: 5625, serverMinor: 5375 } } });
    expect(postedBy(print.payload.clientRefundId)).toEqual([]);
    const less = await tillMugs(order, 5625, 1, 5375);
    expect(await post({ ...less, payload: { ...less.payload, adjustmentMinor: -250 } })).toMatchObject({ status: 'applied', refund: { totalMinor: 5375 } });
    expect(await paidBack(order)).toBe(7125);
  });

  it('(ba9) three mugs with 6.00 off, one refunded at the till and one cancelled: the last is refunded at 8.00 (#1433)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 3, discountMinor: 480 });
    expect(await post(await tillMugs(order, 3000, 1, 800))).toMatchObject({ status: 'applied', refund: { totalMinor: 800 } });
    await cancelOne(order, 3000);
    expect(await post(await tillMugs(order, 3000, 1, 800))).toMatchObject({ status: 'applied', refund: { totalMinor: 800 } });
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba10) three mugs with 6.00 off, one cancelled and refunded in the dashboard five minutes later: the last is refunded at 8.00 (#1433)', async () => {
    const { order, encoded } = await mugAndPrintSale(['card'], { mugs: 3, discountMinor: 480 }), mug = itemOf(order, 3000);
    expect(await returnToStock(order, mug)).toEqual({ cancelOrder: { state: 'Delivered' } });
    expect(await dashboardRefund(encoded, 800, mug)).toEqual(settled(800));
    await cancelBefore(order, 300);
    expect(await post(await tillMugs(order, 3000, 1, 800))).toMatchObject({ status: 'applied', refund: { totalMinor: 800 } });
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba11) three mugs with 1.00 off, one cancelled: the other two are refunded one by one at 9.67 and 9.66 (#1433)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 3, discountMinor: 80 });
    await cancelOne(order, 3000);
    expect(await post(await tillMugs(order, 3000, 1, 967))).toMatchObject({ status: 'applied', refund: { totalMinor: 967 } });
    expect(await post(await tillMugs(order, 3000, 1, 966))).toMatchObject({ status: 'applied', refund: { totalMinor: 966 } });
    expect(await post(await tillMugs(order, 3000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  });

  it('(ba12) six mugs with 2.00 off, refunded one by one with cancels between them: the three refunds add up to 29.00 (#1433)', async () => {
    const { order } = await mugAndPrintSale(['card'], { mugs: 6, discountMinor: 160 });
    expect(await post(await tillMugs(order, 6000, 1, 967))).toMatchObject({ status: 'applied', refund: { totalMinor: 967 } });
    await cancelOne(order, 6000);
    await cancelOne(order, 6000);
    expect(await post(await tillMugs(order, 6000, 1, 966))).toMatchObject({ status: 'applied', refund: { totalMinor: 966 } });
    await cancelOne(order, 6000);
    expect(await post(await tillMugs(order, 6000, 1, 967))).toMatchObject({ status: 'applied', refund: { totalMinor: 967 } });
    expect(await post(await tillMugs(order, 6000, 1))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
    expect(await paidBack(order)).toBe(2900);
  });

  it('(ba13) four mugs at 8.03 plus tax with 0.05 off, one cancelled between two refunds: each refund is 10.03 (#1433)', async () => {
    const order = await cashSale([{ variantId: variantIds.mug[0], quantity: 4, unitPriceMinor: 803, discountMinor: 4 }], [4010]);
    expect(await post(await tillMugs(order, 4015, 1, 1003))).toMatchObject({ status: 'applied', refund: { totalMinor: 1003 } });
    await cancelOne(order, 4015);
    // The named limit: a cancel between two refunds of a line can make the second one cent off.
    expect(await post(await tillMugs(order, 4015, 1, 1003))).toMatchObject({ status: 'applied', refund: { totalMinor: 1003 } });
  });
});
