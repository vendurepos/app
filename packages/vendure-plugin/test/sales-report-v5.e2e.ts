import { randomUUID } from 'node:crypto';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TallySalesReportV4, TallySalesReportV5 } from '../src/service/report.service';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

// An order as Vendure's Admin API reads it back: every expected row is derived from these.
type RawOrder = {
  id: string; subTotalWithTax: number; shippingWithTax: number;
  customFields: { tallyRegisterId: string; tallyCashierRef: string | null };
  lines: Array<{ id: string; quantity: number }>;
};
type Filter = { registerId?: string; cashierId?: string };
type Cashier = TallySalesReportV5['cashiers'][number];

const HOUR = 3_600_000;
const MINUTE = 60_000;

/**
 * vendurepos/app#643: the v5 sales report's sales by till cashier.
 * Five sales over two registers: cashier-1 two on A (1000, 500), cashier-2 one on A (1000) and one on B (250 of goods
 * plus 500 of shipping), and one on B with no cashierRef (1500). cashier-1's 500 is two lines (a mug and beans, 250 each),
 * so a line fan-out would change the counts and sums. The whole range ties cashier-1 and the null cashier at
 * 1500 behind cashier-2's 1750. One full refund of cashier-1's 1000 sale, inside the range.
 */
describe('GET /tally/v1/reports/sales/v5 (vendurepos/app#643)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds } = environment;
  let base: string;
  let till: Record<string, string>;
  let reporter: Record<string, string>;
  const [registerA, registerB] = [randomUUID(), randomUUID()];
  let range: { from: string; to: string };
  let empty: { from: string; to: string };
  let tie: { from: string; to: string };
  let raw: RawOrder[];

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    till = await tokenWith(['TallyPosSell', 'TallyPosRefund']);
    reporter = await tokenWith(['TallyPosSell', 'ReadOrder']);
    const sessionA = { registerId: registerA, sessionId: randomUUID() };
    expect(await post({ id: randomUUID(), type: 'register.session.open', version: 1, createdAt: new Date().toISOString(),
      deviceId: 'report-till', attempt: 1, payload: { ...sessionA, openedAt: new Date().toISOString(), countedFloatMinor: 0 } }))
      .toMatchObject({ status: 'applied' });

    const now = Date.now();
    range = { from: new Date(now - 3 * HOUR).toISOString(), to: new Date(now + HOUR).toISOString() };
    empty = { from: new Date(now - 31 * HOUR).toISOString(), to: new Date(now - 29 * HOUR).toISOString() };
    const at = (minutes: number) => new Date(now - 2 * HOUR + minutes * MINUTE).toISOString();
    // A mug at these net prices (the second sale with beans too), plus 25 %: 1000, 250 + 250, 1000, 250 (+ 500 shipping) and 1500.
    const ids = [
      await sell(at(0), registerA, 'cashier-1', 800),
      await sell(at(1), registerA, 'cashier-1', 200, false, 200),
      await sell(at(2), registerA, 'cashier-2', 800),
      await sell(at(3), registerB, 'cashier-2', 200, true),
      await sell(at(4), registerB, undefined, 1200),
    ];
    raw = await Promise.all(ids.map(readOrder));
    const refunded = raw[0];
    const createdAt = new Date().toISOString();
    const result = await post({ id: randomUUID(), type: 'order.refund', version: 1, createdAt, deviceId: 'report-till', attempt: 1, payload: {
      clientRefundId: randomUUID(), orderId: refunded.id, ...sessionA, cashierRef: 'refund-cashier', createdAt,
      lines: refunded.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
      shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor: 1000,
    } satisfies OrderRefundPayload });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    // Outside every other range: b and a at 500 gross, then cashierRef '' and no cashierRef at 300 gross each.
    tie = { from: new Date(now - 11 * HOUR).toISOString(), to: new Date(now - 9 * HOUR).toISOString() };
    const early = (minutes: number) => new Date(now - 10 * HOUR + minutes * MINUTE).toISOString();
    for (const [minutes, cashierRef, net] of [[0, 'b', 400], [1, 'a', 400], [2, '', 240], [3, undefined, 240]] as const) {
      await sell(early(minutes), registerA, cashierRef, net);
    }
  });
  afterAll(() => server.destroy());

  const headers = (token: Record<string, string>) => ({ 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...token });
  async function post(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, {
      method: 'POST', headers: headers(till), body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function tokenWith(permissions: string[]) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `report-${randomUUID()}`, description: 'Sales report v5 test', permissions, channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
      { input: { firstName: 'Till', lastName: 'Report', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const response = await fetch(`${base}/admin-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") {
        ... on CurrentUser { id } ... on ErrorResult { errorCode } } }` }),
    });
    expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    return { Authorization: `Bearer ${token}` };
  }
  /**
   * One mug at `unitPriceMinor` net, and a beans line at `beansMinor` net when given (Reduced, also 25 % in Denmark);
   * `cashierRef` undefined leaves the field out. `shipping` adds 400 net + 100 tax (version 5).
   */
  async function sell(at: string, registerId: string, cashierRef: string | undefined, unitPriceMinor: number, shipping = false, beansMinor = 0) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor },
      ...(beansMinor ? [{ variantId: variantIds.beans[0], quantity: 1, unitPriceMinor: beansMinor }] : [])]);
    Object.assign(command, { createdAt: at });
    Object.assign(command.payload, { createdAt: at, registerId });
    if (cashierRef === undefined) delete command.payload.cashierRef;
    else command.payload.cashierRef = cashierRef;
    if (shipping) {
      // As the oracle's charges: one taxable Standard (25 %) shipping charge.
      command.version = 5;
      const p = command.payload;
      p.shipping = [{ clientShippingId: 'shipping-1', name: 'Delivery', amountMinor: 400, taxStatus: 'taxable', taxClass: 'Standard', taxMinor: 100 }];
      p.subtotalMinor += 400;
      p.taxMinor += 100;
      p.totalMinor += 500;
      p.payments[0].amountMinor = p.totalMinor;
      p.display!.shipping = [{ clientShippingId: 'shipping-1', amountMinor: 400 }];
      p.display!.taxMinor = p.taxMinor;
      p.display!.totalMinor = p.totalMinor;
      p.taxByRate![0].netMinor += 400;
      p.taxByRate![0].taxMinor += 100;
      p.taxByRate![0].grossMinor += 500;
    }
    const result = await post(command);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied' });
    return result.serverRefs!.orderId;
  }
  async function readOrder(id: string): Promise<RawOrder> {
    const { order } = await adminClient.query<{ order: RawOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      id subTotalWithTax shippingWithTax customFields { tallyRegisterId tallyCashierRef } lines { id quantity }
    } }`), { id });
    return order;
  }
  async function report(path: string, params: Record<string, string>, token: Record<string, string> = reporter) {
    const response = await fetch(`${base}/tally/v1/${path}?${new URLSearchParams({ timezone: 'UTC', ...params })}`, { headers: token });
    return { status: response.status, body: await response.json() };
  }
  async function v5(filter: Filter = {}, within = range): Promise<TallySalesReportV5> {
    const { status, body } = await report('reports/sales/v5', { ...within, ...filter });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.version).toBe(5);
    return body;
  }
  /** The rows worked out from the orders read back, sorted as the spec says. */
  function expected(filter: Filter): Cashier[] {
    const rows = new Map<string | null, Cashier>();
    for (const order of raw.filter(item => (filter.registerId === undefined || item.customFields.tallyRegisterId === filter.registerId)
      && (filter.cashierId === undefined || item.customFields.tallyCashierRef === filter.cashierId))) {
      const cashierId = order.customFields.tallyCashierRef;
      const row = rows.get(cashierId) ?? rows.set(cashierId, { cashierId, orderCount: 0, salesMinor: 0 }).get(cashierId)!;
      row.orderCount++;
      row.salesMinor += order.subTotalWithTax + order.shippingWithTax;
    }
    return [...rows.values()].sort((a, b) => b.salesMinor - a.salesMinor
      || Number(a.cashierId === null) - Number(b.cashierId === null) || ((a.cashierId ?? '') < (b.cashierId ?? '') ? -1 : 1));
  }

  it('answers v4 unchanged plus cashiers, version 5', async () => {
    // The fixture as read back: the shipping sale's 500 is in shippingWithTax, and the no-cashierRef sale stored null.
    expect(raw.map(order => [order.subTotalWithTax, order.shippingWithTax, order.customFields.tallyCashierRef])).toEqual([
      [1000, 0, 'cashier-1'], [500, 0, 'cashier-1'], [1000, 0, 'cashier-2'], [250, 500, 'cashier-2'], [1500, 0, null],
    ]);
    // cashier-1's 500 sale has two lines, so joining lines would double its row.
    expect(raw.map(order => order.lines.length)).toEqual([1, 2, 1, 1, 1]);
    const { cashiers, brands, ...rest } = await v5();
    expect(brands).toEqual([]); // this fixture has no brand facet (#645)
    const four = await report('reports/sales/v4', range);
    expect(four.status).toBe(200);
    expect({ ...rest, version: 4 }).toEqual(four.body);
    expect(cashiers).toEqual(expected({}));
    expect(cashiers).toEqual([
      { cashierId: 'cashier-2', orderCount: 2, salesMinor: 1750 },
      { cashierId: 'cashier-1', orderCount: 2, salesMinor: 1500 },
      { cashierId: null, orderCount: 1, salesMinor: 1500 },
    ]);
  });

  it('adds up to the orders figures, and leaves refunds out', async () => {
    const body = await v5();
    expect(body.cashiers.reduce((sum, row) => sum + row.salesMinor, 0)).toBe(body.orders.salesMinor);
    expect(body.cashiers.reduce((sum, row) => sum + row.orderCount, 0)).toBe(body.orders.count);
    expect(body.orders).toMatchObject({ count: 5, salesMinor: 4750 });
    // The refund is in the range, and cashier-1's refunded 1000 sale still counts in full.
    expect(body.refunds).toMatchObject({ count: 1, totalMinor: 1000 });
    expect(body.cashiers.find(row => row.cashierId === 'cashier-1')).toEqual({ cashierId: 'cashier-1', orderCount: 2, salesMinor: 1500 });
  });

  it('narrows by register and by cashier', async () => {
    const registered = await v5({ registerId: registerB });
    expect(registered.cashiers).toEqual(expected({ registerId: registerB }));
    expect(registered.cashiers).toEqual([
      { cashierId: null, orderCount: 1, salesMinor: 1500 },
      { cashierId: 'cashier-2', orderCount: 1, salesMinor: 750 },
    ]);
    expect(registered.cashiers.reduce((sum, row) => sum + row.salesMinor, 0)).toBe(registered.orders.salesMinor);
    const cashier = await v5({ cashierId: 'cashier-2' });
    expect(cashier.cashiers).toEqual([{ cashierId: 'cashier-2', orderCount: 2, salesMinor: 1750 }]);
    expect(cashier.orders).toMatchObject({ count: 2, salesMinor: 1750 });
  });

  it('answers no cashiers for an empty range', async () => {
    const body = await v5({}, empty);
    expect(body.orders.count).toBe(0);
    expect(body.cashiers).toEqual([]);
  });

  it('has v4\'s permission and query answers', async () => {
    expect((await report('reports/sales/v5', range, {})).status).toBe(403);
    expect(await report('reports/sales/v5', range, await tokenWith(['TallyPosSell']))).toEqual({ status: 403,
      body: { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' } });
    const { to: _to, ...noTo } = range;
    const bad = await report('reports/sales/v5', noTo);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ code: 'invalid_query' });
    expect(await report('reports/sales/v5', { ...range, cashierId: '' })).toEqual({ status: 400,
      body: { code: 'invalid_query', message: 'cashierId must be 1 to 64 characters' } });
  });

  it('merges an empty cashierRef into the null row, and breaks equal sales by cashier id', async () => {
    const body = await v5({}, tie);
    // Sorted by sales first, so the merged null row (300 + 300) leads; a and b tie at 500 and sort by id.
    expect(body.cashiers).toEqual([
      { cashierId: null, orderCount: 2, salesMinor: 600 },
      { cashierId: 'a', orderCount: 1, salesMinor: 500 },
      { cashierId: 'b', orderCount: 1, salesMinor: 500 },
    ]);
    expect(body.orders).toMatchObject({ count: 4, salesMinor: 1600 });
    expect(body.cashiers.reduce((sum, row) => sum + row.salesMinor, 0)).toBe(body.orders.salesMinor);
    expect(body.cashiers.reduce((sum, row) => sum + row.orderCount, 0)).toBe(body.orders.count);
  });

  it('leaves v4 without a cashiers key', async () => {
    const four = await report('reports/sales/v4', range);
    expect(four.status).toBe(200);
    expect(four.body.version).toBe(4);
    expect(Object.hasOwn(four.body as TallySalesReportV4, 'cashiers')).toBe(false);
  });
});
