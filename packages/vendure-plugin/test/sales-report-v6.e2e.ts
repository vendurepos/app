import { randomUUID } from 'node:crypto';
import { dummyPaymentHandler } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TallySalesReportV5, TallySalesReportV6 } from '../src/service/report.service';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';
import { createStorefrontMethods, guestOrder } from './shop';

// An order as Vendure's Admin API reads it back: every expected figure is derived from these.
type RawOrder = { id: string; state: string; orderPlacedAt: string | null; subTotalWithTax: number; shippingWithTax: number };

const HOUR = 3_600_000;
const MINUTE = 60_000;
const total = (order: RawOrder) => order.subTotalWithTax + order.shippingWithTax;

/**
 * vendurepos/app#641: the v6 sales report's online orders.
 * Two POS sales (cashier-1 on register A, cashier-2 on register B), and four storefront orders: S1 and S2 placed and paid
 * (a mug and beans, so their totals differ), S3 placed, paid and then cancelled, and S4 an active cart never placed.
 */
describe('GET /tally/v1/reports/sales/v6 (vendurepos/app#641)', () => {
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [dummyPaymentHandler] } });
  const { server, adminClient, shopClient, variantIds } = environment;
  let base: string;
  let till: Record<string, string>;
  let reporter: Record<string, string>;
  const [registerA, registerB] = [randomUUID(), randomUUID()];
  let range: { from: string; to: string };
  let empty: { from: string; to: string };
  let pos: RawOrder[];
  let shop: { s1: RawOrder; s2: RawOrder; s3: RawOrder; s4: RawOrder };

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    till = await tokenWith(['TallyPosSell']);
    reporter = await tokenWith(['TallyPosSell', 'ReadOrder']);
    const storefront = await createStorefrontMethods(adminClient);
    expect(await post({ id: randomUUID(), type: 'register.session.open', version: 1, createdAt: new Date().toISOString(),
      deviceId: 'report-till', attempt: 1, payload: { registerId: registerA, sessionId: randomUUID(), openedAt: new Date().toISOString(), countedFloatMinor: 0 } }))
      .toMatchObject({ status: 'applied' });

    const now = Date.now();
    range = { from: new Date(now - 3 * HOUR).toISOString(), to: new Date(now + HOUR).toISOString() };
    empty = { from: new Date(now - 31 * HOUR).toISOString(), to: new Date(now - 29 * HOUR).toISOString() };
    const at = (minutes: number) => new Date(now - 2 * HOUR + minutes * MINUTE).toISOString();
    pos = await Promise.all([
      await sell(at(0), registerA, 'cashier-1', 800),
      await sell(at(1), registerB, 'cashier-2', 1200),
    ].map(readOrder));

    async function placed(variantId: string) {
      const order = await guestOrder(shopClient, variantId, `v6-${randomUUID()}@customer.example`);
      await order.setShipping(storefront.standardShippingId);
      await order.arrangePayment();
      const paid = await order.pay(storefront.dummyPaymentCode);
      expect(paid, JSON.stringify(paid)).toMatchObject({ state: 'PaymentSettled' });
      return paid.id!;
    }
    const s1 = await placed(variantIds.mug[0]);
    const s2 = await placed(variantIds.beans[0]);
    const s3 = await placed(variantIds.mug[0]);
    const { cancelOrder } = await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } }
    }`), { input: { orderId: s3, reason: 'test' } });
    expect(cancelOrder).toMatchObject({ state: 'Cancelled' });
    const cart = await guestOrder(shopClient, variantIds.mug[0], `v6-${randomUUID()}@customer.example`);
    expect(cart.added).toMatchObject({ state: 'AddingItems' });
    const [r1, r2, r3, r4] = await Promise.all([s1, s2, s3, cart.added.id!].map(readOrder));
    shop = { s1: r1, s2: r2, s3: r3, s4: r4 };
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
    }`), { input: { code: `report-${randomUUID()}`, description: 'Sales report v6 test', permissions, channelIds: [activeChannel.id] } });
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
  /** One mug at `unitPriceMinor` net, rung at `at` on `registerId` by `cashierRef`. */
  async function sell(at: string, registerId: string, cashierRef: string, unitPriceMinor: number) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor }]);
    Object.assign(command, { createdAt: at });
    Object.assign(command.payload, { createdAt: at, registerId, cashierRef });
    const result = await post(command);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied' });
    return result.serverRefs!.orderId;
  }
  async function readOrder(id: string): Promise<RawOrder> {
    const { order } = await adminClient.query<{ order: RawOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      id state orderPlacedAt subTotalWithTax shippingWithTax
    } }`), { id });
    return order;
  }
  async function report(path: string, params: Record<string, string>, token: Record<string, string> = reporter) {
    const response = await fetch(`${base}/tally/v1/${path}?${new URLSearchParams({ timezone: 'UTC', ...params })}`, { headers: token });
    return { status: response.status, body: await response.json() };
  }
  async function v6(params: Record<string, string> = {}, within = range): Promise<TallySalesReportV6> {
    const { status, body } = await report('reports/sales/v6', { ...within, ...params });
    expect(status, JSON.stringify(body)).toBe(200);
    return body;
  }

  it('v6 counts the placed storefront orders as online, not cancelled ones or carts', async () => {
    // The fixture as read back: S1 and S2 placed and settled with different totals, S3 placed then cancelled, S4 never placed.
    expect([shop.s1, shop.s2, shop.s3, shop.s4].map(order => [order.state, order.orderPlacedAt !== null]))
      .toEqual([['PaymentSettled', true], ['PaymentSettled', true], ['Cancelled', true], ['AddingItems', false]]);
    expect(total(shop.s1)).not.toBe(total(shop.s2));
    const body = await v6();
    expect(body.version).toBe(6);
    expect(body.online).toEqual({ orderCount: 2, salesMinor: total(shop.s1) + total(shop.s2) });
  });

  it('v6 is v5\'s report plus online, so no other figure moves', async () => {
    const five = await report('reports/sales/v5', range);
    expect(five.status).toBe(200);
    const { version: _five, ...v5Rest } = five.body as TallySalesReportV5;
    const { online: _online, version: _six, ...rest } = await v6();
    expect(rest).toEqual(v5Rest);
    expect(rest.orders.count).toBe(2);
    expect(rest.orders.salesMinor).toBe(pos.reduce((sum, order) => sum + total(order), 0));
  });

  it('online is null when the query names a register or a cashier', async () => {
    expect((await v6({ registerId: registerA })).online).toBeNull();
    expect((await v6({ cashierId: 'cashier-1' })).online).toBeNull();
  });

  it('online is zero outside the placed range', async () => {
    expect((await v6({}, empty)).online).toEqual({ orderCount: 0, salesMinor: 0 });
  });

  it('v6 refuses as v5', async () => {
    const forbidden = await tokenWith(['TallyPosSell']);
    expect(await report('reports/sales/v6', range, forbidden)).toEqual({ status: 403,
      body: { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' } });
    const { to: _to, ...noTo } = range;
    const bad = await report('reports/sales/v6', noTo);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ code: 'invalid_query' });
  });
});
