import { randomUUID } from 'node:crypto';
import { OrderService, StockMovementService, TransactionalConnection } from '@vendure/core';
import type { INestApplicationContext } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
    + `back into stock, but only ${left} of it is still out. Nothing was changed; reload the order and try again.`] });

  // Whether a request waits on a lock another holds, on a statement naming the order table.
  async function waitsForOrder() {
    for (const start = performance.now(); performance.now() - start < 5_000;) {
      const rows = await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active'
        AND wait_event_type = 'Lock' AND query LIKE 'SELECT "order".%' AND cardinality(pg_blocking_pids(pid)) > 0`);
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
    const [till, answer] = await race(() => post(refund(sale, 2)), () => cancel(sale, level));
    expect(till).toMatchObject({ status: 'applied' });
    expect(await stored(sale)).toEqual({ state: 'Delivered', lines: [{ stock: 0, cancelled: 2 }] });
    expect(answer).toEqual(level === 'read committed' ? refusal(sale, 2, 0)
      : { errors: [expect.stringContaining('could not serialize access')] });
    expect(await cancel(sale, level)).toEqual({ state: 'Cancelled' });
    expect(await stored(sale)).toEqual({ state: 'Cancelled', lines: [{ stock: 0, cancelled: 2 }] });
  });

  // The cancelled line is free, so Vendure has no total to change and does not itself write the order row. Above read
  // committed a tracked line's stock_level row, which the cancel wrote, already fails the till; an untracked line has only the order row.
  it.each([
    ['read committed', 'tracked', FREE], ['repeatable read', 'tracked', FREE], ['serializable', 'tracked', FREE],
    ['repeatable read', 'untracked', UNTRACKED], ['serializable', 'untracked', UNTRACKED],
  ] as const)('B: a till refund at %s that waited behind a cancel does not restock the cancelled %s line again', async (level, _, item) => {
    const sale = await sell(2, [item, MUG]);
    const command = refund(sale, 2);
    const [answer, response] = await race(
      () => cancel(sale, 'read committed', [{ orderLineId: sale.lines[0].id, quantity: 2 }]), () => send(command, level));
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
    const [till, answer] = await race(() => post(refund(sale, 1)), () => cancel(sale));
    expect(till).toMatchObject({ status: 'applied' });
    expect(await stored(sale)).toEqual({ state: 'Delivered', lines: [{ stock: -2, cancelled: 1 }] });
    expect(answer).toEqual(refusal(sale, 3, 2));
    expect(await cancel(sale)).toEqual({ state: 'Cancelled' });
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
    const [first, second] = await race(() => cancel(sale), () => cancel(sale));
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
    const answer = await admin(`mutation($id: ID!) { transitionFulfillmentToState(id: $id, state: "Cancelled") {
      ... on Fulfillment { state } ... on ErrorResult { errorCode } } }`, { id: sale.fulfillments[0].id });
    expect(await state()).toEqual(before);
    expect(answer).toEqual(refusal(sale, 2, 0));
  });
});
