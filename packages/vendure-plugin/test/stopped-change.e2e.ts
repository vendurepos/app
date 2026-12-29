import { CustomerService, OrderService, TransactionalConnection, UserInputError, dummyPaymentHandler } from '@vendure/core';
import { QueryRunnerAlreadyReleasedError } from 'typeorm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';
import { createStorefrontMethods, guestOrder } from './shop';

const CANCEL_PAYMENT_STOPPED = 'Another change was running at the same moment, so the cancelled payment was not saved. '
  + 'The card may already be released. Reload the order, and cancel the payment again if it is still authorized.';
const SETTLE_PAYMENT_STOPPED = 'Another change was running at the same moment, so the settled payment was not saved. '
  + 'The customer may already be charged. Reload the order, and settle the payment again if it is still authorized.';
const CHANGE_STOPPED = 'Another change was running at the same moment, so this change was not saved. Reload the order and try again.';
const REFUND_STOPPED = 'Another change was running at the same moment, so this change was not saved. '
  + 'If it paid money back, the refund may already be paid: check the payment provider first. '
  + 'If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. If it is not paid, reload the order and try again.';
const REFUND_LOST = 'The database stopped this change, so it was not saved. '
  + 'If it paid money back, the refund may already be paid: check the payment provider first. '
  + 'If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. If it is not paid, reload the order and try again.';

describe('#1398: a dashboard order change stopped by another action', () => {
  const environment = createPluginTestEnvironment({
    customFields: { Order: [{ name: 'giftNote', type: 'string', public: true }] },
    paymentOptions: { paymentMethodHandlers: [dummyPaymentHandler] },
  });
  const { server, adminClient, shopClient, variantIds, decode } = environment;
  let connection: TransactionalConnection;
  let orders: OrderService;
  let base: string;

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    orders = server.app.get(OrderService);
    base = await server.app.getUrl();
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(() => server.destroy());

  const sql = (query: string, parameters: unknown[] = []) => connection.rawConnection.query(query, parameters);
  const send = async (path: string, body: unknown) => (await (path === 'shop-api' ? shopClient : adminClient).fetch(`${base}/${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'X-Tally-Protocol': '1' },
  })).json();
  async function mutation(field: string, path = 'admin-api') {
    const { data, errors } = await send(path, { query: `mutation { ${field} { __typename } }` });
    return errors ? { errors: errors.map((error: { message: string }) => error.message) } : Object.values(data)[0];
  }
  const deadlock = () => Object.assign(new Error('deadlock detected'), { driverError: { code: '40P01' } });
  const note = 'addNoteToOrder(input: { id: "T_1", note: "Note", isPublic: false })';

  it.each([
    ['cancelPayment(id: "T_1")', 'cancelPayment', CANCEL_PAYMENT_STOPPED],
    ['settlePayment(id: "T_1")', 'settlePayment', SETTLE_PAYMENT_STOPPED],
    ['modifyOrder(input: { orderId: "T_1", dryRun: false })', 'modifyOrder', REFUND_STOPPED],
    ['refundOrder(input: { paymentId: "T_1", amount: 100 })', 'refundOrder', REFUND_STOPPED],
    ['cancelOrder(input: { orderId: "T_1" })', 'cancelOrder', CHANGE_STOPPED],
    ['settleRefund(input: { id: "T_1", transactionId: "paid" })', 'settleRefund', CHANGE_STOPPED],
    ['addManualPaymentToOrder(input: { orderId: "T_1", method: "cash" })', 'addManualPaymentToOrder', CHANGE_STOPPED],
    ['addFulfillmentToOrder(input: { lines: [], handler: { code: "manual", arguments: [] } })', 'createFulfillment', CHANGE_STOPPED],
    [note, 'addNoteToOrder', CHANGE_STOPPED],
    ['updateOrderNote(input: { noteId: "T_1", note: "New" })', 'updateOrderNote', CHANGE_STOPPED],
    ['deleteOrderNote(id: "T_1")', 'deleteOrderNote', CHANGE_STOPPED],
    ['setOrderCustomFields(input: { id: "T_1", customFields: { giftNote: "Gift" } })', 'updateCustomFields', CHANGE_STOPPED],
    ['setOrderCustomer(input: { orderId: "T_1", customerId: "T_1" })', 'updateOrderCustomer', CHANGE_STOPPED],
    ['transitionOrderToState(id: "T_1", state: "Modifying")', 'transitionToState', CHANGE_STOPPED],
    ['transitionFulfillmentToState(id: "T_1", state: "Shipped")', 'transitionFulfillmentToState', CHANGE_STOPPED],
    ['transitionPaymentToState(id: "T_1", state: "Settled")', 'transitionPaymentToState', SETTLE_PAYMENT_STOPPED],
    ['transitionPaymentToState(id: "T_1", state: "Cancelled")', 'transitionPaymentToState', CANCEL_PAYMENT_STOPPED],
    ['transitionPaymentToState(id: "T_1", state: "Declined")', 'transitionPaymentToState', CHANGE_STOPPED],
  ] as const)('1: %s', async (field, method, message) => {
    const spy = vi.spyOn(orders, method).mockRejectedValueOnce(deadlock());
    const answer = await mutation(field);
    expect(spy).toHaveBeenCalledOnce();
    expect(answer).toEqual({ errors: [message] });
  });

  it('1: transitionPaymentToState with Settled as a variable', async () => {
    const spy = vi.spyOn(orders, 'transitionPaymentToState').mockRejectedValueOnce(deadlock());
    const { errors } = await send('admin-api', {
      query: 'mutation ($state: String!) { transitionPaymentToState(id: "T_1", state: $state) { __typename } }',
      variables: { state: 'Settled' },
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(errors.map((error: { message: string }) => error.message)).toEqual([SETTLE_PAYMENT_STOPPED]);
  });

  async function sell() {
    const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }]);
    const { results: [result] } = await send('tally/v1/commands', { commands: [sale] });
    expect(result).toMatchObject({ status: 'applied' });
    const { data: { order } } = await send('admin-api', { query: `query { order(id: "${result.serverRefs.orderId}") {
      id lines { id } payments { id } } }` });
    return { id: order.id, line: order.lines[0].id, payment: order.payments[0].id };
  }

  // The insert succeeds. Postgres only refuses the transaction when Vendure commits it.
  async function stoppedAtCommit(field: string, table: 'history_entry' | 'refund', id: string, code = '40001') {
    const history = table === 'history_entry';
    await sql(`CREATE FUNCTION stop_change() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'change stopped at commit' USING ERRCODE = '${code}'; END $$;
      CREATE CONSTRAINT TRIGGER stop_change AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW."${history ? 'orderId' : 'paymentId'}" = ${decode(id)}) EXECUTE FUNCTION stop_change()`);
    try {
      return await mutation(field);
    } finally {
      await sql(`DROP TRIGGER stop_change ON ${table}; DROP FUNCTION stop_change()`);
    }
  }

  it.each(['addNoteToOrder', 'cancelOrder'])('2: %s stopped at commit saves nothing', async name => {
    const { id, line } = await sell();
    const field = name === 'addNoteToOrder' ? `addNoteToOrder(input: { id: "${id}", note: "Note", isPublic: false })`
      : `cancelOrder(input: { orderId: "${id}", lines: [{ orderLineId: "${line}", quantity: 1 }] })`;
    const history = () => sql('SELECT id FROM history_entry WHERE "orderId" = $1 ORDER BY id', [decode(id)]);
    const quantity = async () => (await sql('SELECT quantity FROM order_line WHERE id = $1', [decode(line)]))[0].quantity;
    const before = await history();
    expect(await quantity()).toBe(2);
    const answer = await stoppedAtCommit(field, 'history_entry', id);
    expect(await history()).toEqual(before);
    expect(await quantity()).toBe(2);
    expect(await mutation(field)).toEqual({ __typename: 'Order' });
    expect((await history()).length).toBeGreaterThan(before.length);
    expect(await quantity()).toBe(name === 'cancelOrder' ? 1 : 2);
    expect(answer).toEqual({ errors: [CHANGE_STOPPED] });
  });

  it.each([['40P01', REFUND_STOPPED], ['23514', REFUND_LOST]])('3: refundOrder stopped at commit (%s) saves no refund', async (code, message) => {
    const { payment } = await sell();
    const field = `refundOrder(input: { paymentId: "${payment}", amount: 100, shipping: 0, adjustment: 0, reason: "Return" })`;
    const refunds = () => sql('SELECT id FROM refund WHERE "paymentId" = $1', [decode(payment)]);
    const answer = await stoppedAtCommit(field, 'refund', payment, code);
    expect(await refunds()).toEqual([]);
    expect(await mutation(field)).toEqual({ __typename: 'Refund' });
    expect(await refunds()).toHaveLength(1);
    expect(answer).toEqual({ errors: [message] });
  });

  it.each([
    ['modifyOrder(input: { orderId: "T_1", dryRun: false })', 'modifyOrder'],
    ['refundOrder(input: { paymentId: "T_1", amount: 100 })', 'refundOrder'],
  ] as const)('3: %s warns on a lost connection and keeps a user input error', async (field, method) => {
    vi.spyOn(orders, method).mockRejectedValueOnce(Object.assign(new Error('socket closed'), { driverError: { code: 'ECONNRESET' } }))
      .mockRejectedValueOnce(new QueryRunnerAlreadyReleasedError())
      .mockRejectedValueOnce(new UserInputError('Invalid refund'))
      .mockRejectedValueOnce(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }));
    expect(await mutation(field)).toEqual({ errors: [REFUND_LOST] });
    expect(await mutation(field)).toEqual({ errors: [REFUND_LOST] });
    expect(await mutation(field)).toEqual({ errors: ['Invalid refund'] });
    expect(await mutation(field)).toEqual({ errors: ['socket closed'] });
  });

  it.each([
    ['modifyOrder(input: { orderId: "T_1", dryRun: true })', 'modifyOrder'],
    ['cancelOrder(input: { orderId: "T_1" })', 'cancelOrder'],
  ] as const)('4: %s keeps the database message', async (field, method) => {
    const error = Object.assign(new Error('constraint failed'), { driverError: { code: '23514' } });
    vi.spyOn(orders, method).mockRejectedValueOnce(error);
    expect(await mutation(field)).toEqual({ errors: [error.message] });
  });

  it.each([undefined, '55P03', '25P02', '23514'])('4: addNoteToOrder keeps its own message with code %s', async code => {
    const error = Object.assign(new Error('something else broke'), code && { driverError: { code } });
    vi.spyOn(orders, 'addNoteToOrder').mockRejectedValueOnce(error);
    expect(await mutation(note)).toEqual({ errors: [error.message] });
  });

  it('4: updateCustomerNote keeps the database message', async () => {
    vi.spyOn(server.app.get(CustomerService), 'updateCustomerNote').mockRejectedValueOnce(deadlock());
    expect(await mutation('updateCustomerNote(input: { noteId: "T_1", note: "New" })')).toEqual({ errors: ['deadlock detected'] });
  });

  it('4: Shop setOrderCustomFields keeps the database message', async () => {
    expect(await mutation(`addItemToOrder(productVariantId: "${variantIds.mug[0]}", quantity: 1)`, 'shop-api')).toEqual({ __typename: 'Order' });
    vi.spyOn(orders, 'updateCustomFields').mockRejectedValueOnce(deadlock());
    expect(await mutation('setOrderCustomFields(input: { customFields: { giftNote: "Gift" } })', 'shop-api'))
      .toEqual({ errors: ['deadlock detected'] });
  });

  it('5: an alias for addNoteToOrder gives the same message', async () => {
    vi.spyOn(orders, 'addNoteToOrder').mockRejectedValueOnce(deadlock());
    expect(await mutation(`x: ${note}`)).toEqual({ errors: [CHANGE_STOPPED] });
  });

  async function blocked() {
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      const [{ n }] = await sql(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
      if (n > 0) return;
      await new Promise(resolve => { setTimeout(resolve, 20); });
    }
    throw new Error('nothing waited');
  }

  async function against(first: string, field: string, then: string) {
    const other = connection.rawConnection.createQueryRunner();
    await other.connect();
    await other.query('BEGIN');
    try {
      await other.query(`SET LOCAL deadlock_timeout = '30s'`);
      await other.query(first);
      const running = mutation(field);
      await blocked();
      await other.query(then);
      await other.query('COMMIT');
      return await running;
    } catch (error) {
      await other.query('ROLLBACK');
      throw error;
    } finally { await other.release(); }
  }

  it('6: a fulfilment of two orders stopped by a real deadlock', async () => {
    const { standardShippingId, dummyPaymentCode } = await createStorefrontMethods(adminClient);
    async function shopOrder(email: string) {
      const shop = await guestOrder(shopClient, variantIds.mug[0], email);
      await shop.setShipping(standardShippingId);
      await shop.arrangePayment();
      const paid = await shop.pay(dummyPaymentCode);
      expect(paid.state).toBe('PaymentSettled');
      const { data: { order } } = await send('admin-api', { query: `{ order(id: "${paid.id}") { id lines { id } } }` });
      return { id: order.id, line: order.lines[0].id };
    }
    const one = await shopOrder('one@example.com');
    const two = await shopOrder('two@example.com');
    const lock = (id: string) => `SELECT id FROM "order" WHERE id = ${decode(id)} FOR NO KEY UPDATE`;
    const fulfil = `addFulfillmentToOrder(input: {
      lines: [{ orderLineId: "${one.line}", quantity: 1 }, { orderLineId: "${two.line}", quantity: 1 }],
      handler: { code: "manual-fulfillment", arguments: [{ name: "method", value: "Post" }, { name: "trackingCode", value: "" }] }
    })`;
    const rows = () => sql('SELECT id, state FROM fulfillment ORDER BY id');
    const before = await rows();
    const added = await against(lock(two.id), fulfil, lock(one.id));
    expect(await rows()).toEqual(before);
    const { data: { addFulfillmentToOrder: made } } = await send('admin-api', {
      query: `mutation { ${fulfil} { ... on Fulfillment { id state } } }`,
    });
    expect(made.state).toBe('Pending');

    const cancel = `transitionFulfillmentToState(id: "${made.id}", state: "Cancelled")`;
    const cancelled = await against(lock(two.id), cancel, lock(one.id));
    expect(await sql('SELECT state FROM fulfillment WHERE id = $1', [decode(made.id)])).toEqual([{ state: 'Pending' }]);
    const { data: { transitionFulfillmentToState: again } } = await send('admin-api', {
      query: `mutation { ${cancel} { ... on Fulfillment { state } } }`,
    });
    expect(again.state).toBe('Cancelled');
    expect(added).toEqual({ errors: [CHANGE_STOPPED] });
    expect(cancelled).toEqual({ errors: [CHANGE_STOPPED] });
  });
});
