import { randomUUID } from 'node:crypto';
import { OrderService, StockMovementService, TransactionalConnection } from '@vendure/core';
import type { INestApplicationContext } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CommandResult } from '../src/vendored/commands';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const LEVELS = ['read committed', 'repeatable read', 'serializable'] as const;
type Level = typeof LEVELS[number];
type Sale = { id: string; lines: Array<{ id: string }>; variants: string[]; stock: number[]; allocated: number[]; paymentId: string };
type Answer = { state?: string; totalWithTax?: number; lines?: Array<{ quantity: number }>; errorCode?: string; errors?: string[] };

const bounded = <T>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => {
  setTimeout(() => reject(new Error('Timed out after 15 s')), 15_000).unref();
})]);

// Vendure's modifyOrder reads every line and later saves every line with the quantity it read, so a second change of the
// same order that read before the first one committed was lost, or lost the first one.
describe('#1317: a modify and a cancel, or two modifies, of one till order at once are both counted', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, serviceIds, decode } = environment;
  const instances = {} as Record<Level, { app: INestApplicationContext; url: string }>;
  let connection: TransactionalConnection;
  const session = { registerId: randomUUID(), sessionId: randomUUID() };

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    await sql('UPDATE stock_level SET "stockOnHand" = 1000');
    instances['read committed'] = { app: server.app, url: await server.app.getUrl() };
    for (const level of LEVELS.slice(1)) {
      instances[level] = await bootstrapSecondInstance(connection.rawConnection.options.database as string, {
        dbConnectionOptions: { extra: { options: `-c default_transaction_isolation=${level.replace(' ', '\\ ')}` } },
      });
    }
    for (const level of LEVELS) expect(await instances[level].app.get(TransactionalConnection).rawConnection
      .query('SHOW default_transaction_isolation')).toEqual([{ default_transaction_isolation: level }]);
    await post(envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 }));
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    for (const level of LEVELS.slice(1)) await instances[level]?.app.close();
    await server.destroy();
  });

  const sql = (query: string, parameters: unknown[] = []) => connection.rawConnection.query(query, parameters);
  const envelope = (type: string, payload: Record<string, unknown>) => ({
    id: randomUUID(), type, version: 1, createdAt: new Date().toISOString(), deviceId: 'modify-till', attempt: 1, payload,
  });
  const send = async (path: string, body: unknown, level: Level = 'read committed') => (await fetch(`${instances[level].url}/${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` },
  })).json();
  async function post(command: { id: string }): Promise<CommandResult> {
    const { results: [result] } = await send('tally/v1/commands', { commands: [command] });
    expect(result).toMatchObject({ status: 'applied' });
    return result;
  }
  async function admin(query: string, variables: Record<string, unknown>, level?: Level) {
    const { data, errors } = await send('admin-api', { query, variables }, level) as { data: Record<string, unknown>; errors?: Array<{ message: string }> };
    return errors ? { errors: errors.map(error => error.message) } : Object.values(data)[0];
  }

  const MUG = { variantId: () => variantIds.mug[0], stored: () => serviceIds.mug[0], unitPriceMinor: 800 };
  const BEANS = { variantId: () => variantIds.beans[0], stored: () => serviceIds.beans[0], unitPriceMinor: 500 };
  const stockOf = async (variantId: string) => (await sql(`SELECT sum("stockOnHand")::int AS stock, sum("stockAllocated")::int AS allocated
    FROM stock_level WHERE "productVariantId" = $1`, [variantId]))[0] as { stock: number; allocated: number };

  // A paid sale of 3 of each item: a mug at 10.00 (line A) and, when asked, beans at 6.25 (line B).
  async function sell(items = [MUG]): Promise<Sale> {
    const variants = items.map(item => item.stored());
    const before = await Promise.all(variants.map(stockOf));
    const result = await post(orderCommand(items.map(item => ({ variantId: item.variantId(), quantity: 3, unitPriceMinor: item.unitPriceMinor }))));
    const order = await admin('query($id: ID!) { order(id: $id) { id payments { id } lines { id productVariant { id } } } }',
      { id: result.serverRefs!.orderId }) as { id: string; payments: Array<{ id: string }>; lines: Array<{ id: string; productVariant: { id: string } }> };
    return { id: order.id, variants, paymentId: order.payments[0].id, stock: before.map(row => row.stock), allocated: before.map(row => row.allocated),
      lines: items.map(item => order.lines.find(line => line.productVariant.id === item.variantId())!) };
  }
  async function modifying(items = [MUG], prepare?: (sale: Sale) => Promise<unknown>) {
    const sale = await sell(items);
    await prepare?.(sale);
    await sql(`UPDATE "order" SET state = 'Modifying' WHERE id = $1`, [decode(sale.id)]);
    return sale;
  }
  // An order that no till made, as far as the plugin can tell.
  const makeStorefront = (sale: Sale) => sql(`UPDATE "order" SET "customFieldsTallyclientorderid" = NULL, "customFieldsTallysnapshot" = NULL,
    "customFieldsTallyrejectedclientorderid" = NULL, "customFieldsTallyrejected" = NULL WHERE id = $1`, [decode(sale.id)]);
  const putBack = (sale: Sale) => post(envelope('order.refund', { clientRefundId: randomUUID(), orderId: sale.id, ...session,
    cashierRef: 'modify-cashier', createdAt: new Date().toISOString(), lines: [{ orderLineId: sale.lines[0].id, quantity: 3, restock: true }],
    shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor: 3000 }));

  const MODIFY = `mutation($input: ModifyOrderInput!) { modifyOrder(input: $input) {
    ... on Order { state totalWithTax lines { quantity } } ... on ErrorResult { errorCode } } }`;
  const change = (sale: Sale, index: number, quantity: number) => ({ dryRun: false, orderId: sale.id,
    adjustOrderLines: [{ orderLineId: sale.lines[index].id, quantity }], refunds: [{ paymentId: sale.paymentId, amount: 0, reason: 'Changed' }] });
  const modify = (sale: Sale, index: number, quantity: number, more: Record<string, unknown> = {}, level?: Level) =>
    admin(MODIFY, { input: { ...change(sale, index, quantity), ...more } }, level) as Promise<Answer>;
  const cancel = (sale: Sale, index = 0) => admin(
    'mutation($input: CancelOrderInput!) { cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode } } }',
    { input: { orderId: sale.id, lines: [{ orderLineId: sale.lines[index].id, quantity: 1 }] } }) as Promise<Answer>;

  // From the database: the total, the refunds and, per line, its quantity and the change of its stock since before the sale.
  async function facts(sale: Sale) {
    const [{ total }] = await sql('SELECT ("subTotalWithTax" + "shippingWithTax")::int AS total FROM "order" WHERE id = $1', [decode(sale.id)]);
    const lines = [];
    for (const [index, line] of sale.lines.entries()) {
      const [{ quantity }] = await sql('SELECT quantity FROM order_line WHERE id = $1', [decode(line.id)]);
      const { stock, allocated } = await stockOf(sale.variants[index]);
      lines.push({ quantity, stock: stock - sale.stock[index], allocated: allocated - sale.allocated[index] });
    }
    const refunds = (await sql('SELECT r.state, r.total::int FROM refund r JOIN payment p ON p.id = r."paymentId" WHERE p."orderId" = $1', [decode(sale.id)]))
      .map((row: { state: string; total: number }) => (row.state === 'Settled' ? row.total : `${row.total} ${row.state}`));
    return { total, lines, refunds };
  }
  const cancelledOnly = { total: 2000, lines: [{ quantity: 2, stock: -2, allocated: 0 }], refunds: [] };
  // Every row that a modify may write, for "nothing changed".
  const everything = async (sale: Sale) => [
    await sql('SELECT * FROM "order" WHERE id = $1', [decode(sale.id)]),
    await sql('SELECT * FROM order_line WHERE "orderId" = $1 ORDER BY id', [decode(sale.id)]),
    await sql('SELECT * FROM stock_level ORDER BY id'),
    await sql(`SELECT (SELECT count(*) FROM stock_movement) AS movements, (SELECT count(*) FROM order_modification) AS modifications,
      (SELECT count(*) FROM order_line_reference) AS "references", (SELECT count(*) FROM refund) AS refunds, (SELECT count(*) FROM history_entry) AS history`),
  ];

  // Runs `first` until its stock movement is done and holds it there, inside its transaction; starts `second`, which cannot
  // end meanwhile; then lets `first` go. Both answers. Where the second one waits is not asserted.
  async function hands(first: () => Promise<Answer>, second: () => Promise<Answer>, method = 'createCancellationsForOrderLines') {
    const target = server.app.get(StockMovementService) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = target[method].bind(target);
    let reached!: () => void, release!: () => void;
    const [held, released] = [new Promise<void>(resolve => { reached = resolve; }), new Promise<void>(resolve => { release = resolve; })];
    vi.spyOn(target, method).mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      reached();
      await released;
      return result;
    });
    const running: Array<Promise<Answer>> = [];
    try {
      running.push(first());
      await bounded(Promise.race([held, running[0].then(answer => { throw new Error(`Never held: ${JSON.stringify(answer)}`); })]));
      running.push(second());
      expect(await Promise.race([running[1], new Promise(resolve => setTimeout(() => resolve('waits'), 1_500))])).toBe('waits');
      release();
      return await bounded(Promise.all(running));
    } finally {
      release();
      await bounded(Promise.allSettled(running));
    }
  }
  const kept = { state: 'Modifying' };
  const shows = (quantity: number, totalWithTax: number) => ({ ...kept, totalWithTax, lines: [{ quantity }] });
  const failed = { errors: ['Another change was running at the same moment, so this change was not saved. '
    + 'If it paid money back, the refund may already be paid: check the payment provider first. '
    + 'If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. If it is not paid, reload the order and try again.'] };
  const surcharge = { adjustOrderLines: undefined, surcharges: [{ description: 'Gift wrap', price: 100, priceIncludesTax: true }] };
  it.each<[string, number, Record<string, unknown>, Level, Awaited<ReturnType<typeof facts>>, Answer]>([
    ['1: a modify to 5', 5, {}, 'read committed', { total: 5000, lines: [{ quantity: 5, stock: -2, allocated: 3 }], refunds: [] }, shows(5, 5000)],
    ['2: a modify to 1', 1, {}, 'read committed', { total: 1000, lines: [{ quantity: 1, stock: -1, allocated: 0 }], refunds: [1000] }, shows(1, 1000)],
    ['6: a modify with only a surcharge of 1.00', 3, surcharge, 'read committed', { ...cancelledOnly, total: 2100 }, shows(2, 2100)],
    ['7: a dry run of a modify to 5', 5, { dryRun: true }, 'read committed', cancelledOnly, shows(5, 5000)],
    ['8: a modify to 5 at repeatable read', 5, {}, 'repeatable read', cancelledOnly, failed],
    ['8: a modify to 5 at serializable', 5, {}, 'serializable', cancelledOnly, failed],
  ])('%s behind a cancel of 1', async (_, quantity, more, level, after, answer) => {
    const sale = await modifying();
    const answers = await hands(() => cancel(sale), () => modify(sale, 0, quantity, more, level));
    expect(await facts(sale)).toEqual(after);
    expect(answers).toEqual([kept, answer]);
  });

  it.each<[string, (sale: Sale) => Promise<Answer>, (sale: Sale) => Promise<Answer>, string, number, number[][], Array<number | undefined>]>([
    ['3: a modify of line A to 5 behind a cancel of 1 of line B', sale => cancel(sale, 1), sale => modify(sale, 0, 5),
      'createCancellationsForOrderLines', 6250, [[5, -3, 2], [2, -2, 0]], [undefined, 6250]],
    ['4: a cancel of 1 behind a modify to 5', sale => modify(sale, 0, 5), sale => cancel(sale),
      'createAllocationsForOrderLines', 4000, [[4, -2, 1]], [5000, undefined]],
    ['5: a modify of line B to 5 behind a modify of line A to 5', sale => modify(sale, 0, 5), sale => modify(sale, 1, 5),
      'createAllocationsForOrderLines', 8125, [[5, -3, 2], [5, -3, 2]], [6875, 8125]],
  ])('%s', async (_, first, second, method, total, lines, totals) => {
    const sale = await modifying([MUG, BEANS].slice(0, lines.length));
    const answers = await hands(() => first(sale), () => second(sale), method);
    expect(await facts(sale)).toEqual({ total, refunds: [], lines: lines.map(([quantity, stock, allocated]) => ({ quantity, stock, allocated })) });
    expect(answers.map(answer => [answer.state, answer.totalWithTax])).toEqual(totals.map(shown => ['Modifying', shown]));
  });

  it('9: a dry run alone shows 5 and changes nothing', async () => {
    const sale = await modifying();
    const before = await everything(sale);
    expect(await modify(sale, 0, 5, { dryRun: true })).toEqual(shows(5, 5000));
    expect(await everything(sale)).toEqual(before);
  });

  it('10: a modify that Vendure refuses changes nothing and leaves the order free', async () => {
    const sale = await sell();
    const before = await everything(sale);
    expect(await modify(sale, 0, 5)).toEqual({ errorCode: 'ORDER_MODIFICATION_STATE_ERROR' });
    expect(await everything(sale)).toEqual(before);
    expect(await bounded(cancel(sale))).toEqual({ state: 'Delivered' });
    expect(await facts(sale)).toEqual(cancelledOnly);
  });

  it('11: a modify that throws after its first write changes nothing and leaves the order free', async () => {
    const sale = await modifying();
    const before = await everything(sale);
    const stock = server.app.get(StockMovementService);
    const original = stock.createAllocationsForOrderLines.bind(stock);
    vi.spyOn(stock, 'createAllocationsForOrderLines').mockImplementationOnce(async (...args) => {
      const { length } = await original(...args);
      throw new Error(`thrown after ${length} write`);
    });
    expect(await modify(sale, 0, 5)).toEqual({ errors: ['thrown after 1 write'] });
    expect(await everything(sale)).toEqual(before);
    expect(await bounded(cancel(sale))).toEqual(kept);
    expect(await facts(sale)).toEqual(cancelledOnly);
  });

  // Starts a dry run while the test holds the order's row, and says whether it reached Vendure's modifyOrder before the row was let go.
  async function reachesVendure(sale: Sale) {
    const spy = vi.spyOn(server.app.get(OrderService), 'modifyOrder');
    const holder = connection.rawConnection.createQueryRunner();
    await holder.startTransaction();
    let answer: Promise<Answer> | undefined;
    try {
      await holder.query('SELECT id FROM "order" WHERE id = $1 FOR UPDATE', [decode(sale.id)]);
      answer = modify(sale, 0, 5, { dryRun: true });
      for (const start = performance.now(); performance.now() - start < 5_000; await new Promise(resolve => setTimeout(resolve, 25))) {
        if (spy.mock.calls.length > 0) return true;
        const waiting = await sql(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE 'UPDATE "order"%' AND cardinality(pg_blocking_pids(pid)) > 0`);
        if (waiting.length === 1) return spy.mock.calls.length > 0;
      }
      throw new Error('The dry run neither reached Vendure nor waited for the order');
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
      if (answer) expect(await bounded(answer)).toEqual(shows(5, 5000));
    }
  }

  it('12: modifying a web order or a till order waits for the order lock before reaching Vendure', async () => {
    const sale = await modifying([MUG], makeStorefront);
    expect(await reachesVendure(sale)).toBe(false);
    expect(await modify(sale, 0, 5)).toEqual(shows(5, 5000));
    expect(await facts(sale)).toEqual({ total: 5000, lines: [{ quantity: 5, stock: -3, allocated: 2 }], refunds: [] });
    vi.restoreAllMocks();
    expect(await reachesVendure(await modifying())).toBe(false);
  });

  it('13: an order that does not exist gets the answer of Vendure\'s own resolver', async () => {
    expect(await send('admin-api', { query: MODIFY, variables: { input: { ...change(await sell(), 0, 5), orderId: 'T_999999' } } })).toEqual({ data: null,
      errors: [{ message: 'No Order with the id "999999" could be found', extensions: { code: 'ENTITY_NOT_FOUND' }, locations: [{ line: 1, column: 39 }], path: ['modifyOrder'] }] });
  });

  it('14: an admin without UpdateOrder may not modify', async () => {
    const sale = await modifying();
    const before = await everything(sale);
    const { id } = await admin('mutation($input: CreateRoleInput!) { createRole(input: $input) { id } }',
      { input: { code: 'reads-orders', description: 'Reads orders', permissions: ['ReadOrder'] } }) as { id: string };
    const emailAddress = 'reads-orders@example.com';
    await admin('mutation($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }',
      { input: { firstName: 'Reads', lastName: 'Orders', emailAddress, password: 'till-password', roleIds: [id] } });
    try {
      await adminClient.asUserWithCredentials(emailAddress, 'till-password');
      expect(await modify(sale, 0, 5)).toEqual({ errors: ['You are not currently authorized to perform this action'] });
    } finally {
      await adminClient.asSuperAdmin();
    }
    expect(await everything(sale)).toEqual(before);
  });

  it.each([['an ordinary sale', undefined], ['a sale whose goods the till has put back', putBack]] as const)(
    '16 free rounds of a modify to 5 and a cancel of 1 at once, for %s', async (_, prepare) => {
      const rounds = [];
      for (let round = 0; round < 16; round += 1) {
        const sale = await modifying([MUG], prepare);
        expect(await bounded(Promise.all([modify(sale, 0, 5), cancel(sale)]))).toMatchObject([kept, kept]);
        const { total, lines: [{ quantity, allocated }] } = await facts(sale);
        rounds.push(`${quantity} for ${total}, ${allocated} allocated`);
      }
      expect(rounds.filter(round => !['4 for 4000, 1 allocated', '5 for 5000, 3 allocated'].includes(round))).toEqual([]);
    }, 120_000);
});
