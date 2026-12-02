import { randomUUID } from 'node:crypto';
import { Refund, RefundLine, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Session = { registerId: string; sessionId: string };
type ReadOrder = {
  id: string; lines: Array<{ id: string; quantity: number }>;
  payments: Array<{ id: string; amount: number }>; surcharges: Array<{ sku: string; priceWithTax: number }>;
};
type Range = { from: string; to: string };
const MINUTE = 60_000;

describe('sales reports: a failed Pending refund is a dated correction (ADR 0010 d3)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds } = environment;
  const [A, B, C] = [randomUUID(), randomUUID(), randomUUID()];
  let base: string, saleAt: string, observedAt: Date;
  let made: Range, observed: Range, both: Range;
  let till: Record<string, string>, reporter: Record<string, string>;

  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    await createMethod('card', { tender: 'card' });
    await createMethod('cash-5', { tender: 'cash', roundingIncrement: '5', roundingMode: 'nearest' });
    base = await server.app.getUrl();
    till = await tokenWith(['TallyPosSell', 'TallyPosRefund']);
    reporter = await tokenWith(['TallyPosSell', 'ReadOrder']);
    const session = await openSession(A);
    await openSession(B);
    await openSession(C);

    const now = Date.now();
    const instant = (minutes: number) => new Date(now + minutes * MINUTE).toISOString();
    saleAt = instant(-1620);
    const madeAt = instant(-1560);
    observedAt = new Date(instant(-30));
    made = { from: instant(-1570), to: instant(-1550) };
    observed = { from: instant(-40), to: instant(-20) };
    both = { from: made.from, to: instant(60) };

    const f1 = await refund(await sellRounded(A, 'card', 1000, 0), session, 1000);
    const s2 = await refund(await sellRounded(A, 'card', 700, 0), session, 700);
    const u3 = await dashboardRefund(await sellRounded(B, 'card', 400, 0), 400);
    const k4Order = await sellRounded(C, 'cash-5', 998, 2);
    const k4 = await dashboardRefund(k4Order, 1000);
    const i5 = await dashboardRefund(await sellRounded(C, 'cash-5', 1004, 1), 1005);
    const repo = server.app.get(TransactionalConnection).rawConnection.getRepository(Refund);
    for (const id of [f1, s2, u3, k4, i5]) {
      const original = await repo.findOneByOrFail({ id: environment.decode(id) });
      expect(original.state).toBe('Settled');
      const metadata = { ...original.metadata, ...(id === k4 ? { tallyCashRoundingMinor: 2 } : {}),
        ...([f1, k4, i5].includes(id) ? { tallyFailedObservedAt: observedAt.toISOString() } : {}) };
      await repo.createQueryBuilder().update().set({
        createdAt: () => `TIMESTAMPTZ '${madeAt}' AT TIME ZONE current_setting('TimeZone')`,
        state: id === s2 ? 'Settled' : 'Failed', metadata: () => ':metadata',
      }).whereInIds(original.id).setParameter('metadata', JSON.stringify(metadata)).execute();
    }
    // A keyed refund always carries lines (ADR 0010 d3, app#619).
    await server.app.get(TransactionalConnection).rawConnection.getRepository(RefundLine).save(new RefundLine({
      refundId: environment.decode(k4), orderLineId: environment.decode(k4Order.lines[0].id), quantity: 1,
    }));
  });
  afterAll(() => server.destroy());

  async function createMethod(code: string, args: Record<string, string>) {
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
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
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...till }, body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function openSession(registerId: string): Promise<Session> {
    const session = { registerId, sessionId: randomUUID() };
    expect(await post({ id: randomUUID(), type: 'register.session.open', version: 1, createdAt: new Date().toISOString(),
      deviceId: 'report-till', attempt: 1, payload: { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 } }))
      .toMatchObject({ status: 'applied' });
    return session;
  }
  async function readOrder(id: string): Promise<ReadOrder> {
    const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      id lines { id quantity } surcharges { sku priceWithTax } payments { id amount }
    } }`), { id });
    return order;
  }
  async function sellRounded(registerId: string, methodId: 'card' | 'cash-5', unitPriceMinor: number, cashMinor: number) {
    const command = orderCommand([{ variantId: variantIds.mug[0], unitPriceMinor, quantity: 1, taxInclusive: true }]);
    const amountMinor = unitPriceMinor + cashMinor;
    const clientPaymentId = randomUUID();
    Object.assign(command.payload, { createdAt: saleAt, registerId, cashierRef: 'cashier-1', totalMinor: amountMinor,
      payments: [{ clientPaymentId, methodId, method: methodId === 'card' ? 'external' : 'cash', amountMinor }],
      ...(cashMinor ? { cashRoundings: [{ paymentId: clientPaymentId, minor: cashMinor }] } : {}),
    });
    command.payload.display!.totalMinor += cashMinor;
    const result = await post({ ...command, version: 10, createdAt: saleAt });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    expect(order.payments).toMatchObject([{ amount: amountMinor }]);
    expect(order.surcharges.filter(item => item.sku === 'TALLY-CASH-ROUNDING').map(item => item.priceWithTax)).toEqual(cashMinor ? [cashMinor] : []);
    return order;
  }
  async function refund(order: ReadOrder, session: Session, totalMinor: number): Promise<string> {
    const createdAt = new Date().toISOString();
    const result = await post({ id: randomUUID(), type: 'order.refund', version: 1, createdAt, deviceId: 'report-till', attempt: 1, payload: {
      clientRefundId: randomUUID(), orderId: order.id, ...session, cashierRef: 'cashier-1', createdAt,
      lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
      shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor,
    } satisfies OrderRefundPayload });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied', refund: { totalMinor } });
    return result.refund!.refunds[0].id;
  }
  async function dashboardRefund(order: ReadOrder, amount: number): Promise<string> {
    const { refundOrder } = await adminClient.query<{ refundOrder: { id: string; total: number; state: string } }>(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { id total state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId: order.payments[0].id, amount, shipping: 0, adjustment: 0, reason: 'Back office' } });
    expect(refundOrder).toMatchObject({ total: amount, state: 'Settled' });
    return refundOrder.id;
  }
  async function report(version: 1 | 2 | 4, params: Record<string, string>) {
    const path = version === 1 ? 'reports/sales' : `reports/sales/v${version}`;
    const response = await fetch(`${base}/tally/v1/${path}?${new URLSearchParams({ timezone: 'UTC', ...params })}`, { headers: reporter });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.version).toBe(version);
    return body;
  }

  it('r1: originals count on their made date; the unmarked failure does not', async () => {
    const totalMinor = 1000 + 700 + 1000 + 1005;
    const result = await report(2, made);
    expect(result.refunds).toEqual({ count: 4, orderCount: 4, totalMinor });
    expect(result.byMethod).toMatchObject([{ method: 'cash', refundsMinor: 2005, refundCount: 2 },
      { method: 'external', refundsMinor: 1700, refundCount: 2 }]);
    expect((await report(1, made)).refunds).toEqual({ count: 4, totalMinor });
  });
  it('r2: only negative amounts land on the observation date', async () => {
    const totalMinor = -(1000 + 1000 + 1005);
    const result = await report(2, observed);
    expect(result.refunds).toEqual({ count: 0, orderCount: 0, totalMinor });
    expect(result.byMethod).toMatchObject([{ method: 'cash', refundsMinor: -2005, refundCount: 0 },
      { method: 'external', refundsMinor: -1000, refundCount: 0 }]);
    expect(result.byHour).toMatchObject([{ hour: observedAt.toISOString().slice(0, 13), refundsMinor: totalMinor, orderCount: 0 }]);
    expect(observedAt.toISOString().slice(0, 10)).not.toBe(new Date(made.from).toISOString().slice(0, 10));
    expect(result.byDay).toMatchObject([{ day: observedAt.toISOString().slice(0, 10), refundsMinor: totalMinor, orderCount: 0 }]);
    const v1 = await report(1, observed);
    expect(v1.refunds).toEqual({ count: 0, totalMinor });
    expect(v1.byDay).toMatchObject([{ day: observedAt.toISOString().slice(0, 10), refundsMinor: totalMinor, orderCount: 0 }]);
    expect(v1.byMethod).toMatchObject([{ method: 'cash', refundsMinor: -2005 }, { method: 'external', refundsMinor: -1000 }]);
  });
  it('r3: amounts cancel across both dates; original counts remain', async () => {
    const result = await report(2, both);
    expect(result.refunds).toEqual({ count: 4, orderCount: 4, totalMinor: 700 });
    expect(result.byMethod).toMatchObject([{ method: 'cash', refundsMinor: 0, refundCount: 2 },
      { method: 'external', refundsMinor: 700, refundCount: 2 }]);
  });
  it('r4: register and cashier filters apply to corrections', async () => {
    expect((await report(2, { ...observed, registerId: A })).refunds).toEqual({ totalMinor: -1000, count: 0, orderCount: 0 });
    expect((await report(2, { ...observed, registerId: B })).refunds).toEqual({ totalMinor: 0, count: 0, orderCount: 0 });
    expect((await report(2, { ...observed, cashierId: 'another-cashier' })).refunds).toEqual({ totalMinor: 0, count: 0, orderCount: 0 });
  });
  it('r5: keyed and inferred rounding reverse at observation, without counting again', async () => {
    expect((await report(4, observed)).cashRounding).toMatchObject({ refundedMinor: -(2 + 1), refundCount: 0, netMinor: 3 });
    expect((await report(4, made)).cashRounding).toMatchObject({ refundedMinor: 2 + 1, refundCount: 2, netMinor: -3 });
  });
  it('r6: correction buckets use the requested timezone, including a half-hour offset', async () => {
    const local = new Date(observedAt.getTime() + 330 * MINUTE).toISOString();
    const result = await report(2, { ...observed, timezone: 'Asia/Kolkata' });
    expect(result.byHour).toMatchObject([{ hour: local.slice(0, 13), refundsMinor: -3005, orderCount: 0 }]);
    expect(result.byDay).toMatchObject([{ day: local.slice(0, 10), refundsMinor: -3005, orderCount: 0 }]);
  });
});
