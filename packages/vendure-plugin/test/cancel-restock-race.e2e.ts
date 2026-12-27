import { randomUUID } from 'node:crypto';
import {
  Order, OrderService, RequestContextService, StockLevel, StockLocationService, StockMovementService, TransactionalConnection, isGraphQlErrorResult,
} from '@vendure/core';
import type { Cancellation } from '@vendure/core';
import type { INestApplicationContext } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cancelledQuantity } from '../src/config/strategies';
import type { CommandResult } from '../src/vendored/commands';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const LEVELS = ['read committed', 'repeatable read', 'serializable'] as const;
type Level = typeof LEVELS[number];
type Line = { id: string; quantity: number; proratedUnitPriceWithTax: number };
type Sale = { id: string; lines: Line[]; fulfillments: Array<{ id: string }>; variants: string[]; before: number[] };
type Answer = { state?: string; errorCode?: string; errors?: string[] };
type Command = { id: string };

async function bounded<T>(work: Promise<T>, ms = 15_000) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms); });
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer!); }
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}

// One list per transaction, with the [location, quantity] of each of its rows.
it.each<[string, Array<Array<[string, number]>>, number]>([
  ['one transaction, 5 at each of two locations', [[['A', 5], ['B', 5]]], 5],
  ['one transaction, 2 and 3 at one location', [[['A', 2], ['A', 3]]], 5],
  ['two transactions, 4 at A and then 1 at B', [[['A', 4]], [['B', 1]]], 5],
  ['two transactions, 4 at each of two locations and then 1 at A', [[['A', 4], ['B', 4]], [['A', 1]]], 5],
  ['no rows', [], 0],
])('P: cancelledQuantity of %s', (_, transactions, expected) => {
  const rows = transactions.flatMap((items, second) => items.map(([stockLocationId, quantity]) => (
    { createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)), stockLocationId, quantity })));
  expect(cancelledQuantity(rows as unknown as Cancellation[])).toBe(expected);
});

// #1261: Vendure's cancelOrder decides what goes back into stock before the plugin locks the order, so a cancel that
// waited behind a till refund with restock put the same items back a second time.
describe('#1261: an admin cancel and a till refund never put the same items back twice', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, serviceIds, decode } = environment;
  const instances = {} as Record<Level, { app: INestApplicationContext; url: string }>;
  let connection: TransactionalConnection;
  let session: { registerId: string; sessionId: string };

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    await connection.rawConnection.query('UPDATE stock_level SET "stockOnHand" = 1000');
    await connection.rawConnection.query('UPDATE product_variant SET "trackInventory" = \'FALSE\' WHERE id = $1', [UNTRACKED.stored()]);
    instances['read committed'] = { app: server.app, url: await server.app.getUrl() };
    for (const level of LEVELS.slice(1)) {
      instances[level] = await bootstrapSecondInstance(connection.rawConnection.options.database as string, {
        dbConnectionOptions: { extra: { options: `-c default_transaction_isolation=${level.replace(' ', '\\ ')}` } },
      });
    }
    for (const level of LEVELS) {
      expect(await instances[level].app.get(TransactionalConnection).rawConnection.query('SHOW default_transaction_isolation'))
        .toEqual([{ default_transaction_isolation: level }]);
    }
    session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post(envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 })))
      .toMatchObject({ status: 'applied' });
  });
  afterAll(async () => {
    for (const level of LEVELS.slice(1)) await instances[level]?.app.close();
    await server.destroy();
  });

  const envelope = (type: string, payload: Record<string, unknown>) => ({
    id: randomUUID(), type, version: 1, createdAt: new Date().toISOString(), deviceId: 'cancel-till', attempt: 1, payload,
  });
  const headers = () => ({ 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` });
  const send = (command: Command, level: Level) => fetch(`${instances[level].url}/tally/v1/commands`, {
    method: 'POST', headers: headers(), body: JSON.stringify({ commands: [command] }),
  });
  async function post(command: Command, level: Level = 'read committed'): Promise<CommandResult> {
    const response = await send(command, level);
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function admin(query: string, variables: Record<string, unknown>, level: Level = 'read committed') {
    const response = await fetch(`${instances[level].url}/admin-api`, {
      method: 'POST', headers: headers(), body: JSON.stringify({ query, variables }),
    });
    const { data, errors } = await response.json() as { data: Record<string, unknown> | null; errors?: Array<{ message: string }> };
    return errors ? { errors: errors.map(error => error.message) } : Object.values(data!)[0];
  }
  const cancel = (sale: Sale, level?: Level, lines?: Array<{ orderLineId: string; quantity: number }>) => admin(
    'mutation($input: CancelOrderInput!) { cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode } } }',
    { input: { orderId: sale.id, ...(lines ? { lines } : {}) } }, level) as Promise<Answer>;
  // As another caller of OrderService.cancelOrder: without the resolver's lock (#1299), so the stock strategy has to refuse.
  async function cancelInService(sale: Sale, level: Level = 'read committed', lines?: Array<{ orderLineId: string; quantity: number }>): Promise<Answer> {
    const { app } = instances[level];
    const input = { orderId: decode(sale.id), ...(lines ? { lines: lines.map(line => ({ ...line, orderLineId: decode(line.orderLineId) })) } : {}) };
    try {
      const ctx = await app.get(RequestContextService).create({ apiType: 'admin' });
      const result = await app.get(TransactionalConnection).withTransaction(ctx, tx => app.get(OrderService).cancelOrder(tx, input));
      return isGraphQlErrorResult(result) ? { errorCode: result.errorCode } : { state: result.state };
    } catch (error) { return { errors: [(error as Error).message] }; }
  }

  const onHand = async (variantId: string) => Number((await connection.rawConnection.query(
    'SELECT sum("stockOnHand") AS sum FROM stock_level WHERE "productVariantId" = $1', [variantId]))[0].sum);
  const MUG = { variantId: () => variantIds.mug[0], stored: () => serviceIds.mug[0], unitPriceMinor: 800 };
  const FREE = { variantId: () => variantIds.beans[0], stored: () => serviceIds.beans[0], unitPriceMinor: 0 };
  const UNTRACKED = { variantId: () => variantIds.beans[1], stored: () => serviceIds.beans[1], unitPriceMinor: 0 };
  async function sell(quantity: number, items = [MUG]): Promise<Sale> {
    const variants = items.map(item => item.stored());
    const before: number[] = [];
    for (const variant of variants) before.push(await onHand(variant));
    const result = await post(orderCommand(items.map(item => ({ variantId: item.variantId(), quantity, unitPriceMinor: item.unitPriceMinor }))));
    expect(result).toMatchObject({ status: 'applied' });
    const order = await admin(`query($id: ID!) { order(id: $id) {
      id fulfillments { id } lines { id quantity proratedUnitPriceWithTax productVariant { id } } } }`, { id: result.serverRefs!.orderId }) as
      Omit<Sale, 'lines'> & { lines: Array<Line & { productVariant: { id: string } }> };
    const lines = items.map(item => order.lines.find(line => line.productVariant.id === item.variantId())!);
    return { id: order.id, fulfillments: order.fulfillments, lines, variants, before };
  }
  function refund(sale: Sale, quantity: number, restock = true) {
    const payload = { clientRefundId: randomUUID(), orderId: sale.id, ...session, cashierRef: 'cancel-cashier', createdAt: new Date().toISOString(),
      lines: sale.lines.map(line => ({ orderLineId: line.id, quantity, restock })), shippingMinor: 0, adjustmentMinor: 0,
      destination: 'original_method', reason: 'Returned at till', totalMinor: sale.lines.reduce((sum, line) => sum + quantity * line.proratedUnitPriceWithTax, 0) };
    return envelope('order.refund', payload);
  }
  // From the database: the order's state and, per line, the stock change since before the sale and what was cancelled.
  async function stored(sale: Sale) {
    const [{ state }] = await connection.rawConnection.query('SELECT state FROM "order" WHERE id = $1', [decode(sale.id)]);
    const lines: Array<{ stock: number; cancelled: number }> = [];
    for (const [index, line] of sale.lines.entries()) {
      const [{ sum }] = await connection.rawConnection.query(
        `SELECT coalesce(sum(quantity), 0)::int AS sum FROM stock_movement WHERE type = 'CANCELLATION' AND "orderLineId" = $1`, [decode(line.id)]);
      lines.push({ stock: await onHand(sale.variants[index]) - sale.before[index], cancelled: sum });
    }
    return { state, lines };
  }
  const refusal = (sale: Sale, quantity: number, left: number) => ({ errors: [`Order line ${decode(sale.lines[0].id)}: ${quantity} would go `
    + `back into stock, but only ${left} of it is still out. Nothing was changed; reload the order. `
    + 'If a fulfilment cannot be cancelled, cancel the order instead.'] });

  const cancelFulfilment = (id: string) => admin(`mutation($id: ID!) { transitionFulfillmentToState(id: $id, state: "Cancelled") {
    ... on Fulfillment { state } ... on ErrorResult { errorCode } } }`, { id }) as Promise<Answer>;

  // Whether a request waits on a lock another holds, on a statement naming the order table.
  async function waitsForOrder() {
    for (const start = performance.now(); performance.now() - start < 5_000;) {
      const rows = await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active'
        AND wait_event_type = 'Lock' AND (query LIKE 'SELECT "order".%' OR query LIKE 'UPDATE "order"%') AND cardinality(pg_blocking_pids(pid)) > 0`);
      if (rows.length === 1) return true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  }
  // Runs `first` until its call of the service method (by default its restock) is done and holds it there, inside its
  // transaction; starts `second`, sees it wait on the order, then lets `first` go. Both answers.
  async function race<A, B>(first: () => Promise<A>, second: () => Promise<B>, { service, method }: { service: object; method: string } = {
    service: server.app.get(StockMovementService), method: 'createCancellationsForOrderLines',
  }): Promise<[A, B]> {
    const target = service as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = target[method].bind(target);
    const [reached, release] = [gate(), gate()];
    // Once: a second request on the same instance runs the original.
    const spy = vi.spyOn(target, method).mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      reached.open();
      await release.opened;
      return result;
    });
    const running: Array<Promise<unknown>> = [];
    try {
      const holder = first();
      running.push(holder);
      await bounded(Promise.race([reached.opened, holder.then(answer => { throw new Error(`Never held: ${JSON.stringify(answer)}`); })]));
      const waiter = second();
      running.push(waiter);
      void waiter.catch(() => undefined);
      expect(await waitsForOrder()).toBe(true);
      release.open();
      return await bounded(Promise.all([holder, waiter]));
    } finally {
      release.open();
      spy.mockRestore();
      await bounded(Promise.allSettled(running));
    }
  }

  it.each(LEVELS)('A: a cancel at %s that waited behind a till refund with restock is refused, and works when sent again', async level => {
    const sale = await sell(2);
    const [till, answer] = await race(() => post(refund(sale, 2)), () => cancelInService(sale, level));
    expect(till).toMatchObject({ status: 'applied' });
    expect(await stored(sale)).toEqual({ state: 'Delivered', lines: [{ stock: 0, cancelled: 2 }] });
    expect(answer).toEqual(level === 'read committed' ? refusal(sale, 2, 0)
      : { errors: [expect.stringContaining('could not serialize access')] });
    expect(await cancelInService(sale, level)).toEqual({ state: 'Cancelled' });
    expect(await stored(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 2 }] });
  });

  // The cancelled line is free, so Vendure has no total to change and does not itself write the order row. Above read
  // committed a tracked line's stock_level row, which the cancel wrote, already fails the till; an untracked line has only the order row.
  it.each([
    ['read committed', 'tracked', FREE], ['repeatable read', 'tracked', FREE], ['serializable', 'tracked', FREE],
    ['repeatable read', 'untracked', UNTRACKED], ['serializable', 'untracked', UNTRACKED],
    // The dashboard's cancelOrder writes the order row itself (#1299); for another caller only forCancellation does.
    ['repeatable read', 'untracked (service)', UNTRACKED, cancelInService], ['serializable', 'untracked (service)', UNTRACKED, cancelInService],
  ] as const)('B: a till refund at %s that waited behind a cancel does not restock the cancelled %s line again', async (level, _, item, by = cancel) => {
    const sale = await sell(2, [item, MUG]);
    const command = refund(sale, 2);
    const [answer, response] = await race(
      () => by(sale, 'read committed', [{ orderLineId: sale.lines[0].id, quantity: 2 }]), () => send(command, level));
    const after = { state: 'Delivered', lines: [{ stock: 0, cancelled: 2 }, { stock: -2, cancelled: 0 }] };
    expect(await stored(sale)).toEqual(after);
    expect(answer).toEqual({ state: 'Delivered' });
    const body = await response.json();
    if (level !== 'read committed') {
      expect(response.status).toBe(503);
      expect(body).toMatchObject({ code: 'transient', id: command.id });
    }
    expect(level === 'read committed' ? body.results[0] : await post(command, level))
      .toMatchObject({ id: command.id, status: 'rejected', error: { code: 'quantity_exceeds' } });
    expect(await stored(sale)).toEqual(after);
  });

  it('C: the till put back 1 of 3 while the cancel of all 3 waited: refused, and the other 2 go back when sent again', async () => {
    const sale = await sell(3);
    const [till, answer] = await race(() => post(refund(sale, 1)), () => cancelInService(sale));
    expect(till).toMatchObject({ status: 'applied' });
    expect(await stored(sale)).toEqual({ state: 'Delivered', lines: [{ stock: -2, cancelled: 1 }] });
    expect(answer).toEqual(refusal(sale, 3, 2));
    expect(await cancelInService(sale)).toEqual({ state: 'Cancelled' });
    expect(await stored(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 3 }] });
  });

  it('D: the till put back 1 of 3 while a cancel of the other 2 waited: it succeeds the first time', async () => {
    const sale = await sell(3);
    const [till, answer] = await race(() => post(refund(sale, 1)),
      () => cancel(sale, 'read committed', [{ orderLineId: sale.lines[0].id, quantity: 2 }]));
    expect(till).toMatchObject({ status: 'applied' });
    expect(answer).toEqual({ state: 'Delivered' });
    expect(await stored(sale)).toEqual({ state: 'Delivered', lines: [{ stock: 0, cancelled: 3 }] });
  });

  it('E: a cancel that waited behind a till refund without restock puts the items back once', async () => {
    const sale = await sell(2);
    const [till, answer] = await race(() => post(refund(sale, 2, false)), () => cancel(sale),
      { service: server.app.get(OrderService), method: 'refundOrder' });
    expect(till).toMatchObject({ status: 'applied' });
    expect(answer).toEqual({ state: 'Cancelled' });
    expect(await stored(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 2 }] });
  });

  it('F: of two cancels of one order at once, the second is refused', async () => {
    const sale = await sell(2);
    const [first, second] = await race(() => cancelInService(sale), () => cancelInService(sale));
    expect(await stored(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 2 }] });
    expect(first).toEqual({ state: 'Cancelled' });
    expect(second).toEqual(refusal(sale, 2, 0));
  });

  it('G: cancelling the fulfilment of a sale the till already restocked is refused, and nothing changes', async () => {
    const sale = await sell(2);
    expect(await post(refund(sale, 2))).toMatchObject({ status: 'applied' });
    const state = async () => ({ ...await stored(sale),
      fulfillment: await connection.rawConnection.query('SELECT state FROM fulfillment WHERE id = $1', [decode(sale.fulfillments[0].id)]),
      levels: await connection.rawConnection.query('SELECT "stockOnHand", "stockAllocated" FROM stock_level ORDER BY id') });
    const before = await state();
    expect(before).toMatchObject({ state: 'Delivered', lines: [{ stock: 0, cancelled: 2 }], fulfillment: [{ state: 'Delivered' }] });
    const answer = await cancelFulfilment(sale.fulfillments[0].id);
    expect(await state()).toEqual(before);
    expect(answer).toEqual(refusal(sale, 2, 0));
  });

  // As a line an admin added to the order in the dashboard: it has no till line id.
  const clearLineId = async (sale: Sale) => {
    await connection.rawConnection.query('UPDATE order_line SET "customFieldsTallyclientlineid" = NULL WHERE id = $1', [decode(sale.lines[0].id)]);
    return sale;
  };

  const makeStorefront = async (sale: Sale) => {
    await connection.rawConnection.query(`UPDATE "order" SET "customFieldsTallyclientorderid" = NULL, "customFieldsTallysnapshot" = NULL,
      "customFieldsTallyrejectedclientorderid" = NULL, "customFieldsTallyrejected" = NULL WHERE id = $1`, [decode(sale.id)]);
    return clearLineId(sale);
  };

  it('H: a storefront order keeps what Vendure does: a part cancel, then its whole fulfilment', async () => {
    const sale = await makeStorefront(await sell(3));
    expect(await cancel(sale, 'read committed', [{ orderLineId: sale.lines[0].id, quantity: 1 }])).toEqual({ state: 'Delivered' });
    expect(await cancelFulfilment(sale.fulfillments[0].id)).toEqual({ state: 'Cancelled' });
  });

  it('L: cancelling only a free line runs no Order subscriber and leaves updatedAt alone', async () => {
    const sale = await sell(2, [FREE, MUG]);
    const updatedAt = () => connection.rawConnection.query('SELECT "updatedAt"::text FROM "order" WHERE id = $1', [decode(sale.id)]);
    const before = await updatedAt();
    const updates: string[] = [];
    const subscribers = connection.rawConnection.subscribers;
    const subscriber: typeof subscribers[number] = {
      listenTo: () => Order, beforeUpdate: () => { updates.push('before'); }, afterUpdate: () => { updates.push('after'); },
    };
    subscribers.push(subscriber);
    try {
      expect(await cancel(sale, 'read committed', [{ orderLineId: sale.lines[0].id, quantity: 2 }])).toEqual({ state: 'Delivered' });
    } finally {
      subscribers.splice(subscribers.indexOf(subscriber), 1);
    }
    expect((await stored(sale)).lines).toEqual([{ stock: 0, cancelled: 2 }, { stock: -2, cancelled: 0 }]);
    expect(updates).toEqual([]);
    expect(await updatedAt()).toEqual(before);
  });

  const fulfilAgain = (sale: Sale, quantity: number, level?: Level, lines = sale.lines.slice(0, 1)) => admin(`mutation($input: FulfillOrderInput!) {
    addFulfillmentToOrder(input: $input) { ... on Fulfillment { id } ... on ErrorResult { errorCode } } }`, { input: {
    lines: lines.map(line => ({ orderLineId: line.id, quantity })),
    handler: { code: 'manual-fulfillment', arguments: [{ name: 'method', value: 'x' }, { name: 'trackingCode', value: '' }] } } }, level) as Promise<{ id: string }>;

  // #1275: the same for a release. The quantity of a cancel that waited is as stale as in #1261.
  const allocated = async (variantId: string) => Number((await connection.rawConnection.query(
    'SELECT sum("stockAllocated") AS sum FROM stock_level WHERE "productVariantId" = $1', [variantId]))[0].sum);
  const releases = async (sale: Sale) => (await connection.rawConnection.query(
    `SELECT quantity FROM stock_movement WHERE type = 'RELEASE' AND "orderLineId" = $1 ORDER BY id`, [decode(sale.lines[0].id)]))
    .map((row: { quantity: number }) => row.quantity);
  const releaseRefusal = (sale: Sale, quantity: number, left: number) => ({ errors: [`Order line ${decode(sale.lines[0].id)}: ${quantity} would `
    + `be released, but only ${left} of it is still allocated. Nothing was changed; reload the order and try again.`] });
  const releasing = () => ({ service: server.app.get(StockMovementService), method: 'createReleasesForOrderLines' });
  // A sale whose fulfilment was cancelled, so its items are allocated again, and the first item's allocated stock before the sale.
  async function sellAllocated(quantity: number, items = [MUG]) {
    const before = await allocated(items[0].stored());
    const sale = await sell(quantity, items);
    expect(await allocated(items[0].stored())).toBe(before);
    expect(await cancelFulfilment(sale.fulfillments[0].id)).toEqual({ state: 'Cancelled' });
    expect(await allocated(items[0].stored())).toBe(before + (items[0] === UNTRACKED ? 0 : quantity));
    return { sale, before };
  }

  it.each([
    ['read committed', 'tracked', FREE], ['repeatable read', 'tracked', FREE], ['serializable', 'tracked', FREE],
    ['repeatable read', 'untracked', UNTRACKED], ['serializable', 'untracked', UNTRACKED],
  ] as const)('Q: a cancel at %s that waited behind the same cancel does not release the %s line again', async (level, _, item) => {
    const { sale, before } = await sellAllocated(2, [item, MUG]);
    const lines = [{ orderLineId: sale.lines[0].id, quantity: 2 }];
    const [first, second] = await race(() => cancelInService(sale, 'read committed', lines), () => cancelInService(sale, level, lines), releasing());
    expect(first).toEqual({ state: 'Delivered' });
    expect({ allocated: await allocated(item.stored()), releases: await releases(sale) }).toEqual({ allocated: before, releases: [2] });
    expect(second).toEqual(level === 'read committed' ? releaseRefusal(sale, 2, 0)
      : { errors: [expect.stringContaining('could not serialize access')] });
  });

  it('R: of two cancels of one allocated order at once, the second is refused', async () => {
    const { sale, before } = await sellAllocated(2);
    const [first, second] = await race(() => cancelInService(sale), () => cancelInService(sale), releasing());
    expect(first).toEqual({ state: 'Cancelled' });
    expect({ allocated: await allocated(MUG.stored()), releases: await releases(sale) }).toEqual({ allocated: before, releases: [2] });
    expect(second).toEqual(releaseRefusal(sale, 2, 0));
    expect((await stored(sale)).state).toBe('Cancelled');
  });

  it('S: of two cancels of 2 of the 3 allocated items of a dashboard order at once, the second is left to Vendure', async () => {
    const before = await allocated(MUG.stored());
    const shipping = await admin('mutation($input: CreateShippingMethodInput!) { createShippingMethod(input: $input) { id } }', { input: {
      code: 'standard', fulfillmentHandler: 'manual-fulfillment', translations: [{ languageCode: 'en', name: 'Standard', description: '' }],
      checker: { code: 'default-shipping-eligibility-checker', arguments: [{ name: 'orderMinimum', value: '0' }] },
      calculator: { code: 'default-shipping-calculator', arguments: [
        { name: 'rate', value: '500' }, { name: 'includesTax', value: 'auto' }, { name: 'taxRate', value: '0' }] } } }) as { id: string };
    const { id } = await admin('mutation { createDraftOrder { id } }', {}) as { id: string };
    const step = async (types: string, call: string, variables: Record<string, unknown>) => expect(await admin(
      `mutation($id: ID!, ${types}) { ${call} { __typename } }`, { id, ...variables })).toEqual({ __typename: 'Order' });
    await step('$input: AddItemToDraftOrderInput!', 'addItemToDraftOrder(orderId: $id, input: $input)',
      { input: { productVariantId: MUG.variantId(), quantity: 3 } });
    await step('$input: CreateCustomerInput!', 'setCustomerForDraftOrder(orderId: $id, input: $input)',
      { input: { firstName: 'Dash', lastName: 'Board', emailAddress: 'dashboard-order@till.example' } });
    await step('$input: CreateAddressInput!', 'setDraftOrderShippingAddress(orderId: $id, input: $input)',
      { input: { streetLine1: 'Street 1', city: 'Copenhagen', postalCode: '1000', countryCode: 'DK' } });
    await step('$method: ID!', 'setDraftOrderShippingMethod(orderId: $id, shippingMethodId: $method)', { method: shipping.id });
    await step('$state: String!', 'transitionOrderToState(id: $id, state: $state)', { state: 'ArrangingPayment' });
    await step('$method: String!', 'addManualPaymentToOrder(input: { orderId: $id, method: $method, metadata: {} })', { method: 'bank-transfer' });
    const sale = await admin(`query($id: ID!) { order(id: $id) { id state customFields { tallyClientOrderId }
      fulfillments { id } lines { id quantity } } }`, { id }) as Sale;
    expect(sale).toEqual({ id, state: 'PaymentSettled', customFields: { tallyClientOrderId: null }, fulfillments: [],
      lines: [{ id: expect.any(String), quantity: 3 }] });
    expect(await allocated(MUG.stored())).toBe(before + 3);

    const two = () => cancelInService(sale, 'read committed', [{ orderLineId: sale.lines[0].id, quantity: 2 }]);
    // Pins only that the plugin's check stays out of an order that is not a till order. Releasing 4 of 3 is not right: it
    // is what Vendure itself does (#1277).
    expect(await race(two, two, releasing())).toEqual([{ state: 'PaymentSettled' }, { state: 'PaymentSettled' }]);
    expect({ allocated: await allocated(MUG.stored()), releases: await releases(sale) }).toEqual({ allocated: before - 1, releases: [2, 2] });
  });

  it('T: a cancel that waited while the items were fulfilled again is refused, and puts them back in stock when sent again', async () => {
    const { sale, before } = await sellAllocated(2);
    // Vendure's default fulfilment process keeps the service of the last instance started, here the serializable one. It
    // still writes in the read committed transaction of the request.
    const [again, answer] = await race(() => fulfilAgain(sale, 2), () => cancelInService(sale),
      { service: instances.serializable.app.get(StockMovementService), method: 'createSalesForOrder' });
    expect(again).toEqual({ id: expect.any(String) });
    expect({ allocated: await allocated(MUG.stored()), releases: await releases(sale) }).toEqual({ allocated: before, releases: [] });
    expect((await stored(sale)).lines[0].stock).toBe(-2);
    expect(answer).toEqual(releaseRefusal(sale, 2, 0));
    expect(await cancelInService(sale)).toEqual({ state: 'Cancelled' });
    expect(await stored(sale)).toMatchObject({ state: 'Cancelled', lines: [{ stock: 0 }] });
    expect({ allocated: await allocated(MUG.stored()), releases: await releases(sale) }).toEqual({ allocated: before, releases: [] });
  });

  // #1276: the same for a line an admin added to a till order.
  it('U: a part cancel of an added line, then its whole fulfilment: the second is refused, and nothing changes', async () => {
    const sale = await clearLineId(await sell(3));
    expect(await cancel(sale, 'read committed', [{ orderLineId: sale.lines[0].id, quantity: 1 }])).toEqual({ state: 'Delivered' });
    const state = async () => ({ ...await stored(sale),
      fulfillment: await connection.rawConnection.query('SELECT state FROM fulfillment WHERE id = $1', [decode(sale.fulfillments[0].id)]) });
    const before = { state: 'Delivered', lines: [{ stock: -2, cancelled: 1 }], fulfillment: [{ state: 'Delivered' }] };
    expect(await state()).toEqual(before);
    const answer = await cancelFulfilment(sale.fulfillments[0].id);
    expect(await state()).toEqual(before);
    expect(answer).toEqual(refusal(sale, 3, 2));
  });

  it('V: of two cancels of an added line at once, the second is refused', async () => {
    const sale = await clearLineId(await sell(2));
    const [first, second] = await race(() => cancelInService(sale), () => cancelInService(sale));
    expect(await stored(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 2 }] });
    expect(first).toEqual({ state: 'Cancelled' });
    expect(second).toEqual(refusal(sale, 2, 0));
  });

  it('W: of two cancels of an added line that is allocated again, the second is refused', async () => {
    const { sale, before } = await sellAllocated(2);
    await clearLineId(sale);
    const [first, second] = await race(() => cancelInService(sale), () => cancelInService(sale), releasing());
    expect({ allocated: await allocated(MUG.stored()), releases: await releases(sale) }).toEqual({ allocated: before, releases: [2] });
    expect(first).toEqual({ state: 'Cancelled' });
    expect(second).toEqual(releaseRefusal(sale, 2, 0));
  });

  it('X: a cancel of an added line that waited behind a till refund with restock is refused', async () => {
    const sale = await clearLineId(await sell(2));
    const [till, answer] = await race(() => post(refund(sale, 2)), () => cancelInService(sale));
    expect(till).toMatchObject({ status: 'applied' });
    expect(await stored(sale)).toEqual({ state: 'Delivered', lines: [{ stock: 0, cancelled: 2 }] });
    expect(answer).toEqual(refusal(sale, 2, 0));
  });

  it('Y: cancelling an order with an added line and a till line puts both back once', async () => {
    const sale = await clearLineId(await sell(2, [FREE, MUG]));
    expect(await cancel(sale)).toEqual({ state: 'Cancelled' });
    expect(await stored(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 2 }, { stock: 0, cancelled: 2 }] });
  });

  // #1299: Vendure writes the quantity it read, less its own, so a cancel has to wait before Vendure reads anything.
  describe('#1299: two cancels of parts of one order at once are both counted', () => {
    const BEANS = { ...FREE, unitPriceMinor: 500 };
    const part = (sale: Sale, quantity: number, level?: Level, line = sale.lines[0]) => () => cancel(sale, level, [{ orderLineId: line.id, quantity }]);
    // From the database, as stored(), with the order's total and what is left of each line.
    async function figures(sale: Sale) {
      const [{ total }] = await connection.rawConnection.query(
        'SELECT ("subTotalWithTax" + "shippingWithTax")::int AS total FROM "order" WHERE id = $1', [decode(sale.id)]);
      const left: number[] = [];
      for (const line of sale.lines) {
        left.push((await connection.rawConnection.query('SELECT quantity FROM order_line WHERE id = $1', [decode(line.id)]))[0].quantity);
      }
      return { ...await stored(sale), total, left };
    }
    const total = (sale: Sale, left: number[]) => sale.lines.reduce((sum, line, index) => sum + left[index] * line.proratedUnitPriceWithTax, 0);
    const lines = {
      'fulfilled': async () => ({ before: await allocated(MUG.stored()), sale: await sell(3) }),
      'allocated again': () => sellAllocated(3),
      'put back by the till': async () => {
        const [before, sale] = [await allocated(MUG.stored()), await sell(3)];
        expect(await post(refund(sale, 3))).toMatchObject({ status: 'applied' });
        return { before, sale };
      },
      'added by an admin': async () => ({ before: await allocated(MUG.stored()), sale: await clearLineId(await sell(3)) }),
    };

    it.each([
      ['fulfilled', 1, { stock: -1, cancelled: 2 }, 0, []],
      ['fulfilled', 2, { stock: 0, cancelled: 3 }, 0, []],
      ['allocated again', 1, { stock: 0, cancelled: 3 }, 1, [1, 1]],
      ['allocated again', 2, { stock: 0, cancelled: 3 }, 0, [1, 2]],
      ['put back by the till', 1, { stock: 0, cancelled: 3 }, 0, []],
      ['put back by the till', 2, { stock: 0, cancelled: 3 }, 0, []],
      ['added by an admin', 1, { stock: -1, cancelled: 2 }, 0, []],
    ] as const)('BA: 3 items %s: a cancel of 1 and a waiting cancel of %i both succeed', async (kind, quantity, line, stillAllocated, released) => {
      const { sale, before } = await lines[kind]();
      const answers = await race(part(sale, 1), part(sale, quantity), kind === 'allocated again' ? releasing() : undefined);
      const [left, state] = quantity === 1 ? [1, 'Delivered'] : [0, 'Cancelled'];
      expect(await figures(sale)).toEqual({ state, lines: [line], total: total(sale, [left]), left: [left] });
      expect(answers).toEqual([{ state: 'Delivered' }, { state }]);
      expect({ allocated: await allocated(MUG.stored()), releases: await releases(sale) }).toEqual({ allocated: before + stillAllocated, releases: released });
    });

    it.each(LEVELS.slice(1))('BB: a cancel of 1 of 3 at %s that waited behind another fails, and changes nothing', async level => {
      const { sale, before } = await lines.fulfilled();
      const [first, second] = await race(part(sale, 1), part(sale, 1, level));
      expect(first).toEqual({ state: 'Delivered' });
      expect(second).toEqual({ errors: ['Another change was running at the same moment, so this change was not saved. Reload the order and try again.'] });
      expect(await figures(sale)).toEqual({ state: 'Delivered', lines: [{ stock: -2, cancelled: 1 }], total: total(sale, [2]), left: [2] });
      expect(await allocated(MUG.stored())).toBe(before);
    });

    it('BC: a cancel of 1 of the first line and a waiting cancel of 1 of the second both succeed', async () => {
      const before = [await allocated(MUG.stored()), await allocated(BEANS.stored())];
      const sale = await sell(3, [MUG, BEANS]);
      expect(await race(part(sale, 1), part(sale, 1, undefined, sale.lines[1]))).toEqual([{ state: 'Delivered' }, { state: 'Delivered' }]);
      const line = { stock: -2, cancelled: 1 };
      expect(await figures(sale)).toEqual({ state: 'Delivered', lines: [line, line], total: total(sale, [2, 2]), left: [2, 2] });
      expect([await allocated(MUG.stored()), await allocated(BEANS.stored())]).toEqual(before);
    });

    it('BD: a cancel of 2 of 2 that waited behind the same cancel gets the answer of Vendure, and the items go back once', async () => {
      const before = await allocated(MUG.stored());
      const sale = await sell(2);
      const [first, second] = await race(part(sale, 2), part(sale, 2));
      expect(first).toEqual({ state: 'Cancelled' });
      expect(second).toEqual({ errorCode: 'QUANTITY_TOO_GREAT_ERROR' });
      expect(await figures(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 2 }], total: 0, left: [0] });
      expect(await allocated(MUG.stored())).toBe(before);
    });

    it('BE: a storefront order keeps what Vendure does: only a new total writes its row', async () => {
      const before = await allocated(MUG.stored());
      const sale = await makeStorefront(await sell(3, [FREE, MUG]));
      // xmin changes with every write of the row, also one that leaves updatedAt alone.
      const row = async () => (await connection.rawConnection.query('SELECT xmin::text, "updatedAt" FROM "order" WHERE id = $1', [decode(sale.id)]))[0];
      const rows = [await row()];
      for (const line of [sale.lines[0], sale.lines[1], sale.lines[1]]) {
        expect(await part(sale, 1, undefined, line)()).toEqual({ state: 'Delivered' });
        rows.push(await row());
      }
      expect(rows[1]).toEqual(rows[0]);
      expect(rows[2].updatedAt.getTime()).toBeGreaterThan(rows[1].updatedAt.getTime());
      expect(rows[3].updatedAt.getTime()).toBeGreaterThan(rows[2].updatedAt.getTime());
      expect(await figures(sale)).toEqual({ state: 'Delivered', total: total(sale, [2, 1]), left: [2, 1],
        lines: [{ stock: -2, cancelled: 1 }, { stock: -1, cancelled: 2 }] });
      expect(await allocated(MUG.stored())).toBe(before);
    });

    it('BF: cancelling an order that does not exist gets the answer of Vendure', async () => {
      expect(await cancel({ id: 'T_999999' } as Sale)).toEqual({ errors: ['No Order with the id "999999" could be found'] });
    });

    it('BG: an admin without UpdateOrder cannot cancel', async () => {
      const sale = await sell(3);
      const { id } = await admin('mutation($input: CreateRoleInput!) { createRole(input: $input) { id } }',
        { input: { code: 'reads-orders', description: 'Reads orders', permissions: ['ReadOrder'] } }) as { id: string };
      const emailAddress = 'reads-orders@till.example';
      expect(await admin('mutation($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }',
        { input: { firstName: 'Reads', lastName: 'Orders', emailAddress, password: 'till-password', roleIds: [id] } })).toEqual({ id: expect.any(String) });
      try {
        await adminClient.asUserWithCredentials(emailAddress, 'till-password');
        expect(await part(sale, 1)()).toEqual({ errors: ['You are not currently authorized to perform this action'] });
      } finally {
        await adminClient.asSuperAdmin();
      }
      expect(await figures(sale)).toEqual({ state: 'Delivered', lines: [{ stock: -3, cancelled: 0 }], total: total(sale, [3]), left: [3] });
    });

    it.each(LEVELS)('BH: a cancel of the whole order at %s that waited while the till put back 1 of 3', async level => {
      const sale = await sell(3);
      const [till, answer] = await race(() => post(refund(sale, 1)), () => cancel(sale, level));
      expect(till).toMatchObject({ status: 'applied' });
      if (level !== 'read committed') {
        expect(answer).toEqual({ errors: ['Another change was running at the same moment, so this change was not saved. Reload the order and try again.'] });
        expect(await figures(sale)).toEqual({ state: 'Delivered', lines: [{ stock: -2, cancelled: 1 }], total: total(sale, [3]), left: [3] });
      }
      expect(level === 'read committed' ? answer : await cancel(sale, level)).toEqual({ state: 'Cancelled' });
      expect(await figures(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 3 }], total: 0, left: [0] });
    });

    it('BI: a cancel of the whole order that waited while its items were fulfilled again puts them back in stock', async () => {
      const { sale, before } = await sellAllocated(2);
      // As test T explains.
      const [again, answer] = await race(() => fulfilAgain(sale, 2), () => cancel(sale),
        { service: instances.serializable.app.get(StockMovementService), method: 'createSalesForOrder' });
      expect(again).toEqual({ id: expect.any(String) });
      expect(answer).toEqual({ state: 'Cancelled' });
      expect(await stored(sale)).toMatchObject({ state: 'Cancelled', lines: [{ stock: 0 }] });
      expect({ allocated: await allocated(MUG.stored()), releases: await releases(sale) }).toEqual({ allocated: before, releases: [] });
    });
  });

  // #1293: the same for a sale. What Vendure lets a fulfilment that waited take is as stale as in #1261.
  describe('#1293: items that are allocated again are fulfilled once', () => {
    // As test T explains.
    const selling = () => ({ service: instances.serializable.app.get(StockMovementService), method: 'createSalesForOrder' });
    const cancelling = (sale: Sale, quantity: number, line = sale.lines[0]) => () => cancel(sale, 'read committed', [{ orderLineId: line.id, quantity }]);
    // Per line: the stock change since before the sale and what its fulfilments that are not cancelled hold.
    async function sold(sale: Sale) {
      const { lines } = await stored(sale);
      return Promise.all(sale.lines.map(async (line, index) => ({ stock: lines[index].stock,
        fulfilled: (await connection.rawConnection.query(`SELECT coalesce(sum(line.quantity), 0)::int AS sum FROM order_line_reference line
          JOIN fulfillment ON fulfillment.id = line."fulfillmentId" WHERE line."orderLineId" = $1 AND fulfillment.state <> 'Cancelled'`,
        [decode(line.id)]))[0].sum })));
    }
    const count = async () => (await connection.rawConnection.query('SELECT count(*)::int AS count FROM fulfillment'))[0].count;
    const saleRefusal = (line: Line, quantity: number, left: number) => ({ errors: [`Order line ${decode(line.id)}: ${quantity} would `
      + `be fulfilled, but only ${left} of it is left to fulfil. Nothing was changed; reload the order and try again.`] });
    const done = { id: expect.any(String) };
    const stopped = { errors: [
      'Another change was running at the same moment, so this change was not saved. Reload the order and try again.',
    ] };

    // The cancel wrote the order row, so above read committed the lock of tallyFulfillmentProcess fails already. Vendure catches
    // that error ("could not serialize access"), the next statement reports the aborted transaction, and #1398 gives that
    // a plain message.
    it.each([
      ['read committed', 'till'], ['repeatable read', 'till'], ['serializable', 'till'], ['read committed', 'added'],
    ] as const)('AA: fulfilling 3 at %s that waited behind a cancel of 2 of them (%s line) is refused, and 1 can be fulfilled', async (level, kind) => {
      const { sale, before } = await sellAllocated(3);
      if (kind === 'added') await clearLineId(sale);
      const fulfilments = await count();
      const [first, second] = await race(cancelling(sale, 2), () => fulfilAgain(sale, 3, level), releasing());
      expect(first).toEqual({ state: 'Delivered' });
      expect({ lines: await sold(sale), allocated: await allocated(MUG.stored()), fulfilments: await count() })
        .toEqual({ lines: [{ stock: 0, fulfilled: 0 }], allocated: before + 1, fulfilments });
      expect(second).toEqual(level === 'read committed' ? saleRefusal(sale.lines[0], 3, 1)
        : stopped);
      expect(await fulfilAgain(sale, 1, level)).toEqual(done);
      expect({ lines: await sold(sale), allocated: await allocated(MUG.stored()) }).toEqual({ lines: [{ stock: -1, fulfilled: 1 }], allocated: before });
    });

    // Above read committed as test AA: the first fulfilment wrote the order row, so the second already fails on its lock.
    it.each(LEVELS)('AB: of two fulfilments of 2 of 3 items at once, the second, at %s, is refused', async level => {
      const { sale, before } = await sellAllocated(3);
      const fulfilments = await count();
      const [first, second] = await race(() => fulfilAgain(sale, 2), () => fulfilAgain(sale, 2, level), selling());
      expect(first).toEqual(done);
      expect({ lines: await sold(sale), allocated: await allocated(MUG.stored()), fulfilments: await count() })
        .toEqual({ lines: [{ stock: -2, fulfilled: 2 }], allocated: before + 1, fulfilments: fulfilments + 1 });
      expect(second).toEqual(level === 'read committed' ? saleRefusal(sale.lines[0], 2, 1)
        : stopped);
    });

    it.each(['Shipped', 'Delivered'])('AG: with 2 of 3 items %s, the second of two fulfilments of the last one at once is refused', async state => {
      const { sale, before } = await sellAllocated(3);
      const { id } = await fulfilAgain(sale, 2) as { id: string };
      expect(await admin('mutation($id: ID!, $state: String!) { transitionFulfillmentToState(id: $id, state: $state) { ... on Fulfillment { state } } }', { id, state }))
        .toEqual({ state });
      const [first, second] = await race(() => fulfilAgain(sale, 1), () => fulfilAgain(sale, 1), selling());
      expect(first).toEqual(done);
      expect({ lines: await sold(sale), allocated: await allocated(MUG.stored()) }).toEqual({ lines: [{ stock: -3, fulfilled: 3 }], allocated: before });
      expect(second).toEqual(saleRefusal(sale.lines[0], 1, 0));
    });

    it('AC: two fulfilments of 1 of 3 items at once both succeed', async () => {
      const { sale, before } = await sellAllocated(3);
      expect(await race(() => fulfilAgain(sale, 1), () => fulfilAgain(sale, 1), selling())).toEqual([done, done]);
      expect({ lines: await sold(sale), allocated: await allocated(MUG.stored()) }).toEqual({ lines: [{ stock: -2, fulfilled: 2 }], allocated: before + 1 });
    });

    it('AD: fulfilling 2 of 3 that waited behind a cancel of the other one succeeds', async () => {
      const { sale, before } = await sellAllocated(3);
      expect(await race(cancelling(sale, 1), () => fulfilAgain(sale, 2), releasing())).toEqual([{ state: 'Delivered' }, done]);
      expect({ lines: await sold(sale), allocated: await allocated(MUG.stored()) }).toEqual({ lines: [{ stock: -2, fulfilled: 2 }], allocated: before });
    });

    it('AE: fulfilling two items that waited behind a cancel of the second one is refused, and sells neither', async () => {
      const freeBefore = await allocated(FREE.stored());
      const { sale, before } = await sellAllocated(2, [MUG, FREE]);
      const fulfilments = await count();
      const [first, second] = await race(cancelling(sale, 2, sale.lines[1]), () => fulfilAgain(sale, 2, undefined, sale.lines), releasing());
      expect(first).toEqual({ state: 'Delivered' });
      expect({ lines: await sold(sale), mug: await allocated(MUG.stored()), free: await allocated(FREE.stored()), fulfilments: await count() })
        .toEqual({ lines: [{ stock: 0, fulfilled: 0 }, { stock: 0, fulfilled: 0 }], mug: before + 2, free: freeBefore, fulfilments });
      expect(second).toEqual(saleRefusal(sale.lines[1], 2, 0));
    });

    it('AF: a storefront order keeps what Vendure does: two fulfilments of the same 2 items at once both succeed', async () => {
      const { sale, before } = await sellAllocated(2);
      await makeStorefront(sale);
      expect(await race(() => fulfilAgain(sale, 2), () => fulfilAgain(sale, 2), selling())).toEqual([done, done]);
      expect({ lines: await sold(sale), allocated: await allocated(MUG.stored()) }).toEqual({ lines: [{ stock: -4, fulfilled: 4 }], allocated: before - 2 });
    });

    // #1312, #1300: a fulfilment only locked the order row, so a request that waited behind it above read committed went on
    // with its old view: the till put nothing back, and the admin released items that were fulfilled again.
    const live = async (sale: Sale) => (await connection.rawConnection.query(`SELECT line.quantity FROM order_line_reference line
      JOIN fulfillment ON fulfillment.id = line."fulfillmentId" WHERE line."orderLineId" = $1 AND fulfillment.state <> 'Cancelled'`,
    [decode(sale.lines[0].id)])).map((row: { quantity: number }) => row.quantity);

    it.each(LEVELS)('BJ: a till refund of 2 of 3 at %s that waited while they were fulfilled again puts 2 back in stock', async level => {
      const { sale } = await sellAllocated(3);
      const command = refund(sale, 2);
      const facts = async () => ({ line: (await stored(sale)).lines[0], refunds: (await connection.rawConnection.query(
        'SELECT refund.id FROM refund JOIN payment ON payment.id = refund."paymentId" WHERE payment."orderId" = $1', [decode(sale.id)])).length });
      const [again, response] = await race(() => fulfilAgain(sale, 3), () => send(command, level), selling());
      expect(again).toEqual(done);
      const body = await response.json();
      if (level !== 'read committed') {
        expect({ http: response.status, body, ...await facts() }).toEqual({ http: 503,
          body: expect.objectContaining({ code: 'transient', id: command.id }), line: { stock: -3, cancelled: 3 }, refunds: 0 });
      }
      expect(level === 'read committed' ? body.results[0] : await post(command, level)).toMatchObject({ id: command.id, status: 'applied' });
      expect(await facts()).toEqual({ line: { stock: -1, cancelled: 5 }, refunds: 1 });
    });

    it.each([
      [3, 'read committed', 'read committed', 'dashboard'], [3, 'repeatable read', 'read committed', 'dashboard'], [3, 'serializable', 'read committed', 'dashboard'],
      [2, 'read committed', 'read committed', 'dashboard'], [2, 'repeatable read', 'read committed', 'dashboard'], [2, 'serializable', 'read committed', 'dashboard'],
      [2, 'read committed', 'read committed', 'service'], [2, 'repeatable read', 'read committed', 'service'], [2, 'serializable', 'read committed', 'service'],
      [2, 'repeatable read', 'repeatable read', 'dashboard'], [2, 'serializable', 'serializable', 'dashboard'],
    ] as const)('BK: a cancel of 2 of %i untracked items at %s that waited while they were fulfilled again at %s (%s) releases none', async (quantity, level, fulfilLevel, caller) => {
      const { sale } = await sellAllocated(quantity, [UNTRACKED, MUG]);
      const send = () => (caller === 'service' ? cancelInService : cancel)(sale, level, [{ orderLineId: sale.lines[0].id, quantity: 2 }]);
      const facts = async () => ({ cancelled: (await stored(sale)).lines[0].cancelled, fulfilled: await live(sale), releases: await releases(sale),
        left: (await connection.rawConnection.query('SELECT quantity FROM order_line WHERE id = $1', [decode(sale.lines[0].id)]))[0].quantity });
      const [again, answer] = await race(() => fulfilAgain(sale, quantity, fulfilLevel), send, selling());
      expect(again).toEqual(done);
      // Above read committed the order row refuses it; at read committed only a caller without the resolver's lock is refused, as in test T.
      const refused = level !== 'read committed' ? { errors: [caller === 'service' ? expect.stringContaining('could not serialize access')
        : 'Another change was running at the same moment, so this change was not saved. Reload the order and try again.'] }
        : caller === 'service' ? releaseRefusal(sale, 2, 0) : undefined;
      if (refused) {
        expect({ answer, ...await facts() }).toEqual({ answer: refused, cancelled: quantity, fulfilled: [quantity], releases: [], left: quantity });
      }
      expect({ answer: refused ? await send() : answer, ...await facts() })
        .toEqual({ answer: { state: 'Delivered' }, cancelled: quantity + 2, fulfilled: [quantity], releases: [], left: quantity - 2 });
    });

    it('BL: a fulfilment of a till order runs no Order subscriber and leaves updatedAt alone', async () => {
      const { sale } = await sellAllocated(2);
      const updatedAt = () => connection.rawConnection.query('SELECT "updatedAt"::text FROM "order" WHERE id = $1', [decode(sale.id)]);
      const before = await updatedAt();
      const updates: string[] = [];
      const subscribers = connection.rawConnection.subscribers;
      const subscriber: typeof subscribers[number] = {
        listenTo: () => Order, beforeUpdate: () => { updates.push('before'); }, afterUpdate: () => { updates.push('after'); },
      };
      subscribers.push(subscriber);
      try {
        expect(await fulfilAgain(sale, 2)).toEqual(done);
      } finally {
        subscribers.splice(subscribers.indexOf(subscriber), 1);
      }
      expect(updates).toEqual([]);
      expect(await updatedAt()).toEqual(before);
    });

    it('BM: a fulfilment of a storefront order does not write its row', async () => {
      const { sale } = await sellAllocated(2);
      await makeStorefront(sale);
      // As test BE explains.
      const row = () => connection.rawConnection.query('SELECT xmin::text FROM "order" WHERE id = $1', [decode(sale.id)]);
      const before = await row();
      expect(await fulfilAgain(sale, 2)).toEqual(done);
      expect(await row()).toEqual(before);
    });
  });

  // Vendure writes one Cancellation per location, each with the full quantity. Last in the file: it adds a stock location.
  describe('a line whose stock came from two locations', () => {
    let locations: Array<{ id: string }>;
    beforeAll(async () => {
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      await server.app.get(StockLocationService).create(ctx, { name: 'Back room' });
      locations = await connection.rawConnection.query('SELECT id FROM stock_location ORDER BY id');
      expect(locations).toHaveLength(2);
    });
    const movements = (sale: Sale, type: string) => connection.rawConnection.query(
      'SELECT quantity, "createdAt"::text FROM stock_movement WHERE type = $1 AND "orderLineId" = $2 ORDER BY id', [type, decode(sale.lines[0].id)]);
    const stock = async (sale: Sale) => (await stored(sale)).lines[0].stock;
    async function sellSplit() {
      const levels = connection.rawConnection.getRepository(StockLevel);
      for (const [index, stockOnHand] of [3, 50].entries()) {
        const key = { productVariantId: MUG.stored(), stockLocationId: locations[index].id };
        await levels.save(new StockLevel({ ...await levels.findOneBy(key), ...key, stockOnHand, stockAllocated: 0 }));
      }
      const sale = await sell(5);
      expect(await movements(sale, 'ALLOCATION')).toHaveLength(2);
      return sale;
    }

    it('I: its fulfilment is cancelled, it is fulfilled again, and that one is cancelled too', async () => {
      const sale = await sellSplit();
      expect(await cancelFulfilment(sale.fulfillments[0].id)).toEqual({ state: 'Cancelled' });
      expect(await stock(sale)).toBe(0);
      const rows = await movements(sale, 'CANCELLATION');
      expect(rows).toEqual([{ quantity: 5, createdAt: rows[0].createdAt }, { quantity: 5, createdAt: rows[0].createdAt }]);
      const again = await fulfilAgain(sale, 5);
      expect(await stock(sale)).toBe(-5);
      expect(await cancelFulfilment(again.id)).toEqual({ state: 'Cancelled' });
      expect(await stock(sale)).toBe(0);
    });

    it('J: the till put back 4 of 5 while a cancel of the last one waited: both succeed', async () => {
      const sale = await sellSplit();
      const [till, answer] = await race(() => post(refund(sale, 4)),
        () => cancelInService(sale, 'read committed', [{ orderLineId: sale.lines[0].id, quantity: 1 }]));
      expect(till).toMatchObject({ status: 'applied' });
      expect(answer).toEqual({ state: 'Delivered' });
      expect(await stock(sale)).toBe(0);
    });

    it('K: the till put back all 5 while a cancel of the order waited: refused', async () => {
      const sale = await sellSplit();
      const [till, answer] = await race(() => post(refund(sale, 5)), () => cancelInService(sale));
      expect(till).toMatchObject({ status: 'applied' });
      expect(answer).toEqual(refusal(sale, 5, 0));
      expect(await stock(sale)).toBe(0);
    });

    it('M: a till refund of 4 and then of the last one put back all 5', async () => {
      const sale = await sellSplit();
      expect(await post(refund(sale, 4))).toMatchObject({ status: 'applied' });
      expect(await post(refund(sale, 1))).toMatchObject({ status: 'applied' });
      expect(await stock(sale)).toBe(0);
    });

    it('N: its fulfilment is cancelled, it is fulfilled again, and a till refund puts back all 5', async () => {
      const sale = await sellSplit();
      expect(await cancelFulfilment(sale.fulfillments[0].id)).toEqual({ state: 'Cancelled' });
      await fulfilAgain(sale, 5);
      expect(await stock(sale)).toBe(-5);
      expect(await post(refund(sale, 5))).toMatchObject({ status: 'applied' });
      expect(await stock(sale)).toBe(0);
    });

    it('O: the till put back all 5, so cancelling the fulfilment is refused', async () => {
      const sale = await sellSplit();
      expect(await post(refund(sale, 5))).toMatchObject({ status: 'applied' });
      expect(await stock(sale)).toBe(0);
      expect(await cancelFulfilment(sale.fulfillments[0].id)).toEqual(refusal(sale, 5, 0));
      expect(await stock(sale)).toBe(0);
    });
  });
});
