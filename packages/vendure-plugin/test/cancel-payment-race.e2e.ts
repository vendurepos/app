import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { TransactionalConnection } from '@vendure/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { STRIPE_INTENT_LOCK_NAMESPACE } from '../src/service/constants';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripePaymentIntent, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const CANCEL_STOPPED = 'Another change was running at the same moment, so the cancelled payment was not saved. '
  + 'The card may already be released. Reload the order, and cancel the payment again if it is still authorized.';
const CARD_BUSY = 'Another change to a card payment of this order is running. Nothing was paid back. Reload the order and try again.';

const bounded = <T>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => {
  setTimeout(() => reject(new Error('Timed out after 15 s')), 15_000).unref();
})]);

// A payment cancel holds the card's lock and then wants the order; a till refund of the same card holds the order and then
// waits for the card. Postgres stops one of the two (40P01). An admin change only tries the card's lock, so it is refused (#1399).
describe('#1396: a payment cancel and a change of one order that stop each other say so in plain words', () => {
  const intents = new Map<string, StripePaymentIntent>();
  const uncertain = () => new StripeRequestError('connection lost', undefined, undefined, true);
  let captureFails = false, readFails = false;
  let cancelAtStripe: (() => Promise<void>) | undefined; // Runs once, inside the next cancel at Stripe.
  const fake = {
    retrievePaymentIntent: async (id: string) => {
      if (readFails) { readFails = false; throw uncertain(); }
      return intents.get(id)!;
    },
    capturePaymentIntent: async (id: string, amount: number) => {
      if (captureFails) { captureFails = false; readFails = true; throw uncertain(); }
      return Object.assign(intents.get(id)!, { status: 'succeeded', amount_received: amount, amount_capturable: 0 });
    },
    cancelPaymentIntent: async (id: string) => {
      const run = cancelAtStripe;
      cancelAtStripe = undefined;
      await run?.();
      return Object.assign(intents.get(id)!, { status: 'canceled', amount_capturable: 0 });
    },
    listRefunds: async () => ({ object: 'list' as const, has_more: false, data: [] }),
    listDisputes: async () => ({ object: 'list' as const, has_more: false, data: [] }),
    createRefund: async () => { throw new StripeRequestError('This PaymentIntent does not have a successful charge to refund.', undefined, undefined, false); },
  };
  const clientFor = () => fake as unknown as StripeTerminalClient;
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const { server, adminClient, variantIds, decode } = environment;
  let connection: TransactionalConnection;
  let base: string;

  const sql = (query: string, parameters: unknown[] = []) => connection.rawConnection.query(query, parameters);
  const send = async (path: string, body: unknown) => (await fetch(`${base}/${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` },
  })).json();
  async function post(type: string, version: number, payload: object) {
    const { results: [result] } = await send('tally/v1/commands', { commands: [
      { id: randomUUID(), type, version, createdAt: new Date().toISOString(), deviceId: 'cancel-payment-till', attempt: 1, payload }] });
    expect(result).toMatchObject({ status: 'applied' });
    return result;
  }
  async function admin(query: string, variables: Record<string, unknown>): Promise<any> {
    const { data, errors } = await send('admin-api', { query, variables }) as { data: Record<string, unknown>; errors?: Array<{ message: string }> };
    return errors ? { errors: errors.map(error => error.message) } : Object.values(data)[0];
  }

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    base = await server.app.getUrl();
    server.app.get(PendingRefundReconciler).clientFor = clientFor;
    server.app.get(OrderCreateService).clientFor = clientFor;
    expect(await admin('mutation($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }', { input: {
      code: 'stripe-terminal', enabled: true, translations: [{ languageCode: 'en', name: 'Reader', description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_1396' }, { name: 'locationId', value: 'tml_test' }] },
    } })).toEqual({ id: expect.any(String) });
    await sql('UPDATE stock_level SET "stockOnHand" = 1000');
    // The holds below are chosen around Postgres's own wait before it looks for a deadlock.
    expect(await sql('SHOW deadlock_timeout')).toEqual([{ deadlock_timeout: '1s' }]);
  });
  afterAll(() => server.destroy());
  beforeEach(() => { captureFails = readFails = false; cancelAtStripe = undefined; });

  // A sale of 3 mugs at 10.00, 10.00 of it in cash and 20.00 on a card that Stripe holds and may not have captured.
  async function sell() {
    const clientPaymentId = randomUUID(), intent = `pi_${randomUUID().replaceAll('-', '')}`;
    intents.set(intent, { object: 'payment_intent', id: intent, status: 'requires_capture', amount: 2000, amount_capturable: 2000, amount_received: 0,
      currency: 'eur', capture_method: 'manual', metadata: { tally_client_payment_id: clientPaymentId } } as StripePaymentIntent);
    captureFails = true;
    const result = await post('order.create', 10, {
      ...orderCommand([{ variantId: variantIds.mug[0], quantity: 3, unitPriceMinor: 800 }]).payload, createdAt: new Date().toISOString(),
      payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 },
        { clientPaymentId, method: 'external', methodId: 'stripe-terminal', amountMinor: 2000, reference: intent }] });
    const order = await admin('query($id: ID!) { order(id: $id) { id state lines { id } payments { id transactionId state } } }', { id: result.serverRefs.orderId });
    const card = order.payments.find((payment: { transactionId: string }) => payment.transactionId === intent);
    expect([order.state, card.state]).toEqual(['PaymentAuthorized', 'Authorized']);
    return { id: order.id as string, line: order.lines[0].id as string, card: card.id as string, intent };
  }
  type Sale = Awaited<ReturnType<typeof sell>>;

  const modify = (sale: Sale, input: object) => admin(`mutation($input: ModifyOrderInput!) { modifyOrder(input: $input) {
    ... on Order { state totalWithTax lines { quantity } } ... on ErrorResult { errorCode message } } }`, { input: { dryRun: false, orderId: sale.id, ...input } });
  // A change that refunds the card, so it tries the card's lock while it holds the order.
  const discount = (sale: Sale) => modify(sale, { surcharges: [{ description: 'Discount', price: -100, priceIncludesTax: true }],
    refunds: [{ paymentId: sale.card, amount: 100, reason: 'Discount' }] });
  const cancelPayment = (sale: Sale) => admin(`mutation($id: ID!) { cancelPayment(id: $id) {
    ... on Payment { state } ... on CancelPaymentError { errorCode paymentErrorMessage } } }`, { id: sale.card });

  // A sale in Modifying of 1 mug, so its cash covers it. Only then does the cancel of the card also save the order.
  async function covered() {
    const sale = await sell();
    expect(await admin('mutation($id: ID!) { transitionOrderToState(id: $id, state: "Modifying") { ... on Order { state } } }', { id: sale.id }))
      .toEqual({ state: 'Modifying' });
    expect(await modify(sale, { adjustOrderLines: [{ orderLineId: sale.line, quantity: 1 }], refunds: [{ paymentId: sale.card, amount: 2000, reason: 'Fewer' }] }))
      .toEqual({ state: 'Modifying', totalWithTax: 1000, lines: [{ quantity: 1 }] });
    return sale;
  }
  const facts = async (sale: Sale) => ({
    ...(await sql('SELECT state, ("subTotalWithTax" + "shippingWithTax")::int AS total FROM "order" WHERE id = $1', [decode(sale.id)]))[0],
    quantity: (await sql('SELECT quantity FROM order_line WHERE id = $1', [decode(sale.line)]))[0].quantity,
    refunds: (await sql('SELECT r.state, r.total::int FROM refund r JOIN payment p ON p.id = r."paymentId" WHERE p."orderId" = $1 ORDER BY r.id', [decode(sale.id)]))
      .map((row: { state: string; total: number }) => `${row.total} ${row.state}`),
    modifications: (await sql('SELECT count(*)::int AS count FROM order_modification WHERE "orderId" = $1', [decode(sale.id)]))[0].count,
  });
  const cardState = async (sale: Sale) => (await sql('SELECT state FROM payment WHERE id = $1', [decode(sale.card)]))[0].state;

  async function tillWaits() {
    for (const start = performance.now(); performance.now() - start < 5_000; await delay(25)) {
      const waiting = await sql(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE a.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`);
      if (waiting.length === 1) return;
    }
    throw new Error('The till never waited for the card');
  }

  it('1: a change during a payment cancel is refused at once and changes nothing, and the cancel is saved', async () => {
    const sale = await covered();
    const before = await facts(sale);
    expect(before).toEqual({ state: 'Modifying', total: 1000, quantity: 1, refunds: ['2000 Failed'], modifications: 1 });
    let changed: unknown;
    // The cancel holds the card until the change is answered, so a change that waits for the card times out.
    cancelAtStripe = async () => { changed = await bounded(discount(sale)); };
    expect(await cancelPayment(sale)).toEqual({ state: 'Cancelled' });
    expect(changed).toEqual({ errors: [CARD_BUSY] });
    // The saved cancel leaves only the cash, which covers the order, so Vendure settles the order.
    expect(await facts(sale)).toEqual({ ...before, state: 'PaymentSettled' });
    expect([await cardState(sale), intents.get(sale.intent)!.status]).toEqual(['Cancelled', 'canceled']);
  });

  it('2: a cancel that is stopped after Stripe released the card says so, and works when sent again', async () => {
    const sale = await covered();
    const before = await facts(sale);
    const till = connection.rawConnection.createQueryRunner();
    let card: Promise<unknown> | undefined;
    await till.startTransaction();
    try {
      // The till waits for the card for more than 1 s, so it has looked for a deadlock in vain. The cancel is the next to look.
      cancelAtStripe = async () => {
        await till.query('SELECT id FROM "order" WHERE id = $1 FOR NO KEY UPDATE', [decode(sale.id)]);
        card = till.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, sale.intent]);
        await tillWaits();
        await delay(1_100);
      };
      expect(await bounded(cancelPayment(sale))).toEqual({ errors: [CANCEL_STOPPED] });
      await bounded(card!);
    } finally {
      await till.rollbackTransaction();
      await till.release();
    }
    expect(await facts(sale)).toEqual(before);
    expect([await cardState(sale), intents.get(sale.intent)!.status]).toEqual(['Authorized', 'canceled']);
    expect(await cancelPayment(sale)).toEqual({ state: 'Cancelled' });
    expect(await cardState(sale)).toBe('Cancelled');
    expect(await facts(sale)).toEqual({ ...before, state: 'PaymentSettled' });
  });

  it('3: a cancel alone answers as Vendure does, also when Stripe refuses it', async () => {
    const sale = await sell();
    cancelAtStripe = async () => { throw new StripeRequestError('Stripe says no', undefined, undefined, false); };
    expect(await cancelPayment(sale)).toEqual({ errorCode: 'CANCEL_PAYMENT_ERROR', paymentErrorMessage: 'cancel_failed: Stripe says no' });
    expect([await cardState(sale), intents.get(sale.intent)!.status]).toEqual(['Authorized', 'requires_capture']);
    expect(await cancelPayment(sale)).toEqual({ state: 'Cancelled' });
    expect([await cardState(sale), intents.get(sale.intent)!.status]).toEqual(['Cancelled', 'canceled']);
  });

  it('4: an admin without UpdateOrder may not cancel a payment', async () => {
    const sale = await sell();
    const { id } = await admin('mutation($input: CreateRoleInput!) { createRole(input: $input) { id } }',
      { input: { code: 'reads-orders', description: 'Reads orders', permissions: ['ReadOrder'] } });
    const emailAddress = 'reads-orders@example.com';
    await admin('mutation($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }',
      { input: { firstName: 'Reads', lastName: 'Orders', emailAddress, password: 'till-password', roleIds: [id] } });
    try {
      await adminClient.asUserWithCredentials(emailAddress, 'till-password');
      expect(await send('admin-api', { query: 'mutation($id: ID!) { cancelPayment(id: $id) { ... on Payment { state } } }', variables: { id: sale.card } }))
        .toMatchObject({ data: null, errors: [{ message: 'You are not currently authorized to perform this action', extensions: { code: 'FORBIDDEN' } }] });
    } finally {
      await adminClient.asSuperAdmin();
    }
    expect([await cardState(sale), intents.get(sale.intent)!.status]).toEqual(['Authorized', 'requires_capture']);
  });

  it.each([
    ['an error without a code', undefined],
    ['a lock timeout', '55P03'],
  ])('5: %s inside a cancel keeps its own text', async (_, code) => {
    const sale = await sell();
    cancelAtStripe = async () => { throw Object.assign(new Error('something else broke'), code && { driverError: { code } }); };
    expect(await cancelPayment(sale)).toEqual({ errors: ['something else broke'] });
    expect([await cardState(sale), intents.get(sale.intent)!.status]).toEqual(['Authorized', 'requires_capture']);
  });
});
