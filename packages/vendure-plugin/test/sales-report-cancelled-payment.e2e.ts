import { randomUUID } from 'node:crypto';
import { Order, Refund, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type ReadOrder = { id: string; code: string; payments: Array<{ id: string; method: string; amount: number; state: string }> };
type Leg = { methodId: 'cash-5' | 'card'; method: 'cash' | 'external'; amountMinor: number };
const HOUR = 3_600_000;
const notPaidNote = '1 sale is left out of these figures because a payment on it was cancelled or its card hold was released. That payment was not taken, so the sale is not fully paid: check the order in the Vendure dashboard.';
const split: Leg[] = [{ methodId: 'card', method: 'external', amountMinor: 400 }, { methodId: 'cash-5', method: 'cash', amountMinor: 600 }];

describe('Sales report: a sale whose payment was cancelled (#1298)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds } = environment;
  let base: string;
  let token: Record<string, string>;
  const now = Date.now();
  const from = new Date(now - 3 * HOUR).toISOString(), to = new Date(now + HOUR).toISOString();
  const between = new Date(now - HOUR).toISOString();

  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    await createMethod('cash-5', { tender: 'cash', roundingIncrement: '5', roundingMode: 'nearest' });
    await createMethod('card', { tender: 'card' });
    base = await server.app.getUrl();
    token = await tokenWith(['TallyPosSell', 'ReadOrder']);
  });
  afterAll(() => server.destroy());

  async function createMethod(code: string, args: Record<string, string>) {
    await adminClient.query(parse(`
      mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code, enabled: true,
      handler: { code: 'tally-pos', arguments: Object.entries(args).map(([name, value]) => ({ name, value })) },
      translations: [{ languageCode: 'en', name: code, description: '' }],
    } });
  }
  async function tokenWith(permissions: string[]) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `report-${randomUUID()}`, description: 'Sales report test', permissions, channelIds: [activeChannel.id] } });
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

  async function post(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...token },
      body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }

  async function readOrder(id: string): Promise<ReadOrder> {
    const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) {
      order(id: $id) { id code payments { id method amount state } }
    }`), { id });
    return order;
  }

  async function sell(registerId: string, { goods = 1000, rounding = 0, legs, cashierRef = 'cashier-1', minute = 0 }: {
    goods?: number; rounding?: number; legs?: Leg[]; cashierRef?: string; minute?: number;
  } = {}) {
    const createdAt = new Date(now - 2 * HOUR + minute * 60_000).toISOString();
    const payments: Leg[] = legs ?? [{ methodId: 'cash-5', method: 'cash', amountMinor: goods + rounding }];
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: goods, taxInclusive: true }], payments);
    const { payload } = command;
    Object.assign(payload, { createdAt, registerId, cashierRef });
    if (rounding) {
      Object.assign(payload, { cashRoundings: [{ paymentId: payload.payments[0].clientPaymentId, minor: rounding }] });
      payload.totalMinor += rounding;
      payload.display!.totalMinor += rounding;
    }
    const result = await post({ ...command, version: 10, createdAt });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    return readOrder(result.serverRefs!.orderId);
  }

  async function report(registerId: string, version = 6, filter: Record<string, string> = {}) {
    const params = new URLSearchParams({ from, to, timezone: 'UTC', registerId, ...filter });
    const response = await fetch(`${base}/tally/v1/reports/sales${version === 1 ? '' : `/v${version}`}?${params}`, { headers: token });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.version).toBe(version);
    return body;
  }

  async function cancelPayment(id: string) {
    const { cancelPayment } = await adminClient.query(parse(`mutation Cancel($id: ID!) {
      cancelPayment(id: $id) { ... on Payment { state } ... on ErrorResult { errorCode message } }
    }`), { id });
    expect(cancelPayment).toEqual({ state: 'Cancelled' });
  }

  async function cancelOrder(orderId: string) {
    const { cancelOrder } = await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } }
    }`), { input: { orderId, reason: 'Sale cancelled' } });
    expect(cancelOrder).toEqual({ state: 'Cancelled' });
  }

  async function payRestByHand(orderId: string) {
    const transition = parse(`mutation Transition($orderId: ID!, $state: String!) { transitionOrderToState(id: $orderId, state: $state) {
      ... on Order { state } ... on OrderStateTransitionError { message transitionError } } }`);
    // Vendure's own order process never reopens a delivered order; a store with its own process can.
    const repo = server.app.get(TransactionalConnection).rawConnection.getRepository(Order);
    await repo.update(environment.decode(orderId), { state: 'ArrangingAdditionalPayment' });
    const { addManualPaymentToOrder } = await adminClient.query(parse(`mutation Pay($orderId: ID!, $transactionId: String!) {
      addManualPaymentToOrder(input: { orderId: $orderId, method: "cash-5", transactionId: $transactionId, metadata: {} }) {
        ... on Order { state } ... on ErrorResult { message } } }`), { orderId, transactionId: `manual-${randomUUID()}` });
    expect(addManualPaymentToOrder).toEqual({ state: 'ArrangingAdditionalPayment' });
    const paid = await adminClient.query(transition, { orderId, state: 'PaymentSettled' });
    expect(paid.transitionOrderToState).toEqual({ state: 'PaymentSettled' });
  }

  async function dashboardRefund(paymentId: string, amount: number) {
    const { refundOrder } = await adminClient.query<{ refundOrder: { id: string; total: number; state: string } }>(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { id total state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId, amount, shipping: 0, adjustment: 0, reason: 'Back office' } });
    expect(refundOrder).toMatchObject({ total: amount, state: 'Settled' });
    return refundOrder.id;
  }

  it.each([
    { name: '(p1) cash', leg: { methodId: 'cash-5', method: 'cash', amountMinor: 1000 }, versions: [1, 2, 3, 4, 5, 6] },
    { name: '(p2) external card', leg: { methodId: 'card', method: 'external', amountMinor: 1000 }, versions: [6, 1] },
  ] as const)('$name cancellation takes the sale out of every figure', async ({ leg, versions }) => {
    const registerId = randomUUID(), order = await sell(registerId, { legs: [leg] });
    const before = await report(registerId);
    expect(before.orders).toMatchObject({ count: 1, salesMinor: 1000 });
    expect(before.byMethod).toMatchObject([{ method: leg.method, salesMinor: 1000 }]);
    await cancelPayment(order.payments[0].id);
    for (const version of versions) {
      const after = await report(registerId, version);
      expect(after.orders).toMatchObject({ count: 0, salesMinor: 0 });
      expect(after.byMethod).toEqual([]);
      expect(after.byDay).toEqual([]);
      expect(after.notPaid).toEqual({ orderCount: 1, salesMinor: 1000, receivedMinor: 0, received: [], note: notPaidNote,
        orders: [{ code: order.code, amountMinor: 1000 }] });
      expect(after.unsettled.orderCount).toBe(0);
      if (version === 6) {
        for (const key of ['products', 'taxes', 'categories', 'cashiers', 'byHour']) expect(after[key], key).toEqual([]);
      }
    }
  });

  it('(p3) lists the cash received when the external leg is cancelled', async () => {
    const registerId = randomUUID(), order = await sell(registerId, { legs: split });
    await cancelPayment(order.payments.find(payment => payment.method === 'card')!.id);
    const result = await report(registerId);
    expect(result.orders.count).toBe(0);
    expect(result.byMethod).toEqual([]);
    expect(result.notPaid).toMatchObject({ orderCount: 1, salesMinor: 1000, receivedMinor: 600,
      received: [{ method: 'cash', amountMinor: 600 }], orders: [{ code: order.code, amountMinor: 1000 }] });
  });

  it('(p4) counts a cancelled order when the remaining cash covers its zero total', async () => {
    const registerId = randomUUID(), order = await sell(registerId, { legs: split });
    await cancelPayment(order.payments.find(payment => payment.method === 'card')!.id);
    await cancelOrder(order.id);
    const result = await report(registerId);
    expect(result.orders).toMatchObject({ count: 1, salesMinor: 0 });
    expect(result.byMethod).toMatchObject([{ method: 'cash', salesMinor: 600 }]);
    expect(result.notPaid.orderCount).toBe(0);
  });

  it('(p5) counts the sale once after a manual replacement payment', async () => {
    const registerId = randomUUID(), order = await sell(registerId);
    await cancelPayment(order.payments[0].id);
    await payRestByHand(order.id);
    const result = await report(registerId);
    expect(result.orders).toMatchObject({ count: 1, salesMinor: 1000 });
    expect(result.notPaid).toEqual({ orderCount: 0, salesMinor: 0, receivedMinor: 0, received: [], orders: [], note: null });
  });

  it('(p6) excludes the sale and its full refund in their respective periods', async () => {
    const registerId = randomUUID(), order = await sell(registerId);
    await dashboardRefund(order.payments[0].id, 1000);
    expect((await report(registerId)).refunds.count).toBe(1);
    await cancelPayment(order.payments[0].id);
    for (const version of [1, 6]) {
      const sale = await report(registerId, version, { to: between });
      expect(sale.orders.count).toBe(0);
      expect(sale.notPaid.orderCount).toBe(1);
      const refund = await report(registerId, version, { from: between });
      expect(refund.refunds).toMatchObject({ count: 0, totalMinor: 0 });
      expect(refund.byMethod).toEqual([]);
      expect(refund.byDay).toEqual([]);
    }
  });

  it('(p7) excludes a partial refund and lists the full sale amount', async () => {
    const registerId = randomUUID(), order = await sell(registerId);
    await dashboardRefund(order.payments[0].id, 400);
    await cancelPayment(order.payments[0].id);
    const result = await report(registerId);
    expect(result.refunds).toMatchObject({ count: 0, totalMinor: 0 });
    expect(result.notPaid.salesMinor).toBe(1000);
  });

  it('(p8) excludes both a failed refund and its correction', async () => {
    const registerId = randomUUID(), order = await sell(registerId);
    const id = await dashboardRefund(order.payments[0].id, 1000);
    const repo = server.app.get(TransactionalConnection).rawConnection.getRepository(Refund);
    const original = await repo.findOneByOrFail({ id: environment.decode(id) });
    const metadata = { ...original.metadata, tallyFailedObservedAt: new Date().toISOString() };
    await repo.createQueryBuilder().update().set({ state: 'Failed', metadata: () => ':metadata' })
      .whereInIds(original.id).setParameter('metadata', JSON.stringify(metadata)).execute();
    await cancelPayment(order.payments[0].id);
    const result = await report(registerId);
    expect(result.notPaid.orderCount).toBe(1);
    expect(result.refunds).toMatchObject({ count: 0, totalMinor: 0 });
    expect(result.byDay).toEqual([]);
    expect(result.byMethod).toEqual([]);
  });

  it('(p9) lists the original amount after both payment and order are cancelled', async () => {
    const registerId = randomUUID(), order = await sell(registerId);
    await cancelPayment(order.payments[0].id);
    await cancelOrder(order.id);
    const result = await report(registerId);
    expect(result.orders.count).toBe(0);
    expect(result.notPaid).toMatchObject({ orderCount: 1, salesMinor: 1000, orders: [{ code: order.code, amountMinor: 1000 }] });
  });

  it('(p10) counts a cancelled order with its settled cash', async () => {
    const registerId = randomUUID(), order = await sell(registerId);
    await cancelOrder(order.id);
    const result = await report(registerId);
    expect(result.orders).toMatchObject({ count: 1, salesMinor: 0 });
    expect(result.byMethod).toMatchObject([{ method: 'cash', salesMinor: 1000 }]);
    expect(result.notPaid.orderCount).toBe(0);
  });

  it('(p11) returns rounding once on the refund of the replacement payment', async () => {
    const registerId = randomUUID(), order = await sell(registerId, { goods: 1002, rounding: -2 });
    await dashboardRefund(order.payments[0].id, 1000);
    await cancelPayment(order.payments[0].id);
    await payRestByHand(order.id);
    const replacement = (await readOrder(order.id)).payments.find(payment => payment.id !== order.payments[0].id)!;
    expect(replacement).toMatchObject({ state: 'Settled', amount: 1000 });
    await dashboardRefund(replacement.id, 1000);
    const result = await report(registerId);
    expect(result.orders.count).toBe(1);
    expect(result.cashRounding).toMatchObject({ salesMinor: -2, refundedMinor: -2, refundCount: 1 });
    expect(result.refunds).toMatchObject({ count: 1, totalMinor: 1000 });
  });

  it('(p12) filters the line and list by cashier and register', async () => {
    const registerId = randomUUID();
    const first = await sell(registerId, { cashierRef: 'cashier-1' });
    const second = await sell(registerId, { cashierRef: 'cashier-2' });
    await cancelPayment(first.payments[0].id);
    await cancelPayment(second.payments[0].id);
    expect((await report(registerId, 6, { cashierId: 'cashier-1' })).notPaid).toMatchObject({
      orderCount: 1, salesMinor: 1000, orders: [{ code: first.code, amountMinor: 1000 }],
    });
    expect((await report(randomUUID())).notPaid).toMatchObject({ orderCount: 0, salesMinor: 0, orders: [] });
  });

  it('(p13) counts all unpaid sales and lists the newest 20 first', async () => {
    const registerId = randomUUID(), codes: string[] = [];
    for (let minute = 0; minute < 21; minute++) {
      const order = await sell(registerId, { goods: 100, minute });
      codes.push(order.code);
      await cancelPayment(order.payments[0].id);
    }
    const { notPaid } = await report(registerId);
    expect(notPaid).toMatchObject({ orderCount: 21, salesMinor: 2100 });
    expect(notPaid.orders).toEqual(codes.slice(1).reverse().map(code => ({ code, amountMinor: 100 })));
  });

  it('(p14) counts only the till payment after both payments and the order are cancelled', async () => {
    const registerId = randomUUID(), order = await sell(registerId);
    await cancelPayment(order.payments[0].id);
    await payRestByHand(order.id);
    const replacement = (await readOrder(order.id)).payments.find(payment => payment.id !== order.payments[0].id)!;
    expect(replacement).toMatchObject({ state: 'Settled', amount: 1000 });
    await cancelPayment(replacement.id);
    await cancelOrder(order.id);
    const result = await report(registerId);
    expect(result.orders.count).toBe(0);
    expect(result.notPaid).toMatchObject({ orderCount: 1, salesMinor: 1000, orders: [{ code: order.code, amountMinor: 1000 }] });
  });
});
