import { randomUUID } from 'node:crypto';
import { Refund, RefundLine, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type ReadOrder = { lines: Array<{ id: string }>; payments: Array<{ id: string; amount: number }>; surcharges: Array<{ sku: string; priceWithTax: number }> };

describe('sales report v4: inferred cash rounding across failures and retries', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds } = environment;
  const now = Date.now();
  const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000);
  const saleAt = hoursAgo(99).toISOString();
  const madeAt = hoursAgo(98), secondMadeAt = hoursAgo(74), observedAt = hoursAgo(50), retryAt = hoursAgo(26);
  const retryObservedAt = hoursAgo(2);
  let base: string, till: Record<string, string>, reporter: Record<string, string>;

  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    await createMethod('cash-5', { tender: 'cash', roundingIncrement: '5', roundingMode: 'nearest' });
    base = await server.app.getUrl();
    till = await tokenWith(['TallyPosSell']);
    reporter = await tokenWith(['TallyPosSell', 'ReadOrder']);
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
  async function openSession() {
    const registerId = randomUUID();
    const openedAt = new Date().toISOString();
    expect(await post({ id: randomUUID(), type: 'register.session.open', version: 1, createdAt: openedAt,
      deviceId: 'report-till', attempt: 1, payload: { registerId, sessionId: randomUUID(), openedAt, countedFloatMinor: 0 } }))
      .toMatchObject({ status: 'applied' });
    return registerId;
  }
  async function readOrder(id: string): Promise<ReadOrder> {
    const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      lines { id } surcharges { sku priceWithTax } payments { id amount }
    } }`), { id });
    return order;
  }
  async function sellRounded(registerId: string) {
    const command = orderCommand([{ variantId: variantIds.mug[0], unitPriceMinor: 1004, quantity: 1, taxInclusive: true }]);
    const clientPaymentId = randomUUID();
    Object.assign(command.payload, { createdAt: saleAt, registerId, cashierRef: 'cashier-1', totalMinor: 1005,
      payments: [{ clientPaymentId, methodId: 'cash-5', method: 'cash', amountMinor: 1005 }], cashRoundings: [{ paymentId: clientPaymentId, minor: 1 }],
    });
    command.payload.display!.totalMinor += 1;
    const result = await post({ ...command, version: 10, createdAt: saleAt });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    expect(order.payments).toMatchObject([{ amount: 1005 }]);
    expect(order.surcharges.filter(item => item.sku === 'TALLY-CASH-ROUNDING').map(item => item.priceWithTax)).toEqual([1]);
    return order;
  }
  async function dashboardRefund(order: ReadOrder, amount: number): Promise<string> {
    const { refundOrder } = await adminClient.query<{ refundOrder: { id: string; total: number; state: string } }>(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { id total state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId: order.payments[0].id, amount, shipping: 0, adjustment: 0, reason: 'Back office' } });
    expect(refundOrder, JSON.stringify(refundOrder)).toMatchObject({ total: amount, state: 'Settled' });
    return refundOrder.id;
  }
  async function withLine(order: ReadOrder, refundId: string) {
    await server.app.get(TransactionalConnection).rawConnection.getRepository(RefundLine).save(new RefundLine({
      refundId: environment.decode(refundId), orderLineId: environment.decode(order.lines[0].id), quantity: 1,
    }));
    return refundId;
  }
  async function backdate(id: string, createdAt: Date, state: 'Settled' | 'Failed', marker?: Date, rounding?: number, shipping?: number) {
    const repo = server.app.get(TransactionalConnection).rawConnection.getRepository(Refund);
    const original = await repo.findOneByOrFail({ id: environment.decode(id) });
    const metadata = { ...original.metadata, ...(marker ? { tallyFailedObservedAt: marker.toISOString() } : {}),
      ...(rounding === undefined ? {} : { tallyCashRoundingMinor: rounding }) };
    await repo.createQueryBuilder().update().set({
      ...(shipping === undefined ? {} : { shipping }),
      createdAt: () => `TIMESTAMPTZ '${createdAt.toISOString()}' AT TIME ZONE current_setting('TimeZone')`, state, metadata: () => ':metadata',
    }).whereInIds(original.id).setParameter('metadata', JSON.stringify(metadata)).execute();
  }
  async function report(registerId: string, at: Date) {
    const params = new URLSearchParams({ registerId, timezone: 'UTC', from: new Date(at.getTime() - 60_000).toISOString(),
      to: new Date(at.getTime() + 60_000).toISOString() });
    const response = await fetch(`${base}/tally/v1/reports/sales/v4?${params}`, { headers: reporter });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.version).toBe(4);
    return body.cashRounding;
  }

  it('e1: a full refund is credited at made and debited at observation', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await dashboardRefund(order, 1005), madeAt, 'Failed', observedAt);
    expect(await report(registerId, madeAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
    expect(await report(registerId, observedAt)).toMatchObject({ refundedMinor: -1, refundCount: 0 });
  });

  it('e2: a full retry earns a new credit on its own date', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await dashboardRefund(order, 1005), madeAt, 'Failed', observedAt);
    await backdate(await dashboardRefund(order, 1005), retryAt, 'Settled');
    expect(await report(registerId, madeAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
    expect(await report(registerId, observedAt)).toMatchObject({ refundedMinor: -1, refundCount: 0 });
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
  });

  it('e3: the failure of the first partial refund debits the second refund’s credit', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    const partial = await dashboardRefund(order, 600);
    await backdate(await dashboardRefund(order, 405), secondMadeAt, 'Settled');
    await backdate(partial, madeAt, 'Failed', observedAt);
    expect(await report(registerId, madeAt)).toMatchObject({ refundedMinor: 0, refundCount: 0 });
    expect(await report(registerId, secondMadeAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
    expect(await report(registerId, observedAt)).toMatchObject({ refundedMinor: -1, refundCount: 0 });
  });

  it('e4: a Settled refund with a stale failure observation keeps its made credit', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await dashboardRefund(order, 1005), madeAt, 'Settled', observedAt);
    expect(await report(registerId, madeAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
    expect(await report(registerId, observedAt)).toMatchObject({ refundedMinor: 0, refundCount: 0 });
  });

  it('e5: a stale failure marker on a Settled partial refund does not cost the completing refund its credit', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    const partial = await dashboardRefund(order, 600);
    const completing = await dashboardRefund(order, 405);
    await backdate(partial, madeAt, 'Settled', observedAt);
    await backdate(completing, retryAt, 'Settled');
    expect(await report(registerId, madeAt)).toMatchObject({ refundedMinor: 0, refundCount: 0 });
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
  });

  it('e6: a money-only retry restores a failed keyed full refund on the retry date', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await withLine(order, await dashboardRefund(order, 1005)), madeAt, 'Failed', observedAt, 1);
    await backdate(await dashboardRefund(order, 1005), retryAt, 'Settled');
    expect(await report(registerId, madeAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
    expect(await report(registerId, observedAt)).toMatchObject({ refundedMinor: -1, refundCount: 0 });
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
  });

  it('e7: the retry of a keyed refund loses its credit at its own observed failure', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await withLine(order, await dashboardRefund(order, 1005)), madeAt, 'Failed', observedAt, 1);
    await backdate(await dashboardRefund(order, 1005), retryAt, 'Failed', retryObservedAt);
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
    expect(await report(registerId, retryObservedAt)).toMatchObject({ refundedMinor: -1, refundCount: 0 });
  });

  it('e8: the earlier unkeyed partial failing removes the completing keyed credit', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    const partial = await dashboardRefund(order, 600);
    await backdate(await withLine(order, await dashboardRefund(order, 405)), secondMadeAt, 'Settled', undefined, 1);
    await backdate(await withLine(order, partial), madeAt, 'Failed', observedAt);
    expect(await report(registerId, secondMadeAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
    expect(await report(registerId, observedAt)).toMatchObject({ refundedMinor: -1, refundCount: 0 });
  });

  it('e9: observing the keyed failure after the partial failure does not debit twice', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    const partial = await dashboardRefund(order, 600);
    await backdate(await withLine(order, await dashboardRefund(order, 405)), secondMadeAt, 'Failed', retryAt, 1);
    await backdate(await withLine(order, partial), madeAt, 'Failed', observedAt);
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: 0, refundCount: 0 });
  });

  it('e10: a retry of negative keyed rounding counts as a credit', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await withLine(order, await dashboardRefund(order, 1005)), madeAt, 'Failed', observedAt, -1);
    await backdate(await dashboardRefund(order, 1005), retryAt, 'Settled');
    expect(await report(registerId, madeAt)).toMatchObject({ refundedMinor: -1, refundCount: 1 });
    expect(await report(registerId, observedAt)).toMatchObject({ refundedMinor: 1, refundCount: 0 });
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: -1, refundCount: 1 });
  });

  it('e11: a partial observed failed before the key defers its rounding until retry', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    const keyedAt = retryAt, partialRetryAt = retryObservedAt;
    await backdate(await withLine(order, await dashboardRefund(order, 600)), madeAt, 'Failed', observedAt);
    await backdate(await withLine(order, await dashboardRefund(order, 405)), keyedAt, 'Settled', undefined, 1);
    await backdate(await dashboardRefund(order, 600), partialRetryAt, 'Settled');
    expect(await report(registerId, keyedAt)).toMatchObject({ refundedMinor: 0, refundCount: 1 });
    expect(await report(registerId, partialRetryAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
  });

  it('e12: a money-only retry before the key leaves the keyed rounding returned on a sale that keeps money', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await withLine(order, await dashboardRefund(order, 600)), madeAt, 'Failed', secondMadeAt);
    await backdate(await dashboardRefund(order, 600), observedAt, 'Settled');
    await backdate(await withLine(order, await dashboardRefund(order, 305)), retryAt, 'Settled', undefined, 1);
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
  });

  it('e13: a money-only goodwill refund failing after the key does not withdraw the keyed rounding', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await withLine(order, await dashboardRefund(order, 600)), madeAt, 'Settled');
    await backdate(await dashboardRefund(order, 50), secondMadeAt, 'Failed', retryAt);
    await backdate(await withLine(order, await dashboardRefund(order, 305)), observedAt, 'Settled', undefined, 1);
    expect(await report(registerId, observedAt)).toMatchObject({ refundedMinor: 1, refundCount: 1 });
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: 0, refundCount: 0 });
  });

  it('e14: a retry carrying shipping counts toward the level (ADR 0010 known gaps)', async () => {
    const registerId = await openSession();
    const order = await sellRounded(registerId);
    await backdate(await withLine(order, await dashboardRefund(order, 600)), madeAt, 'Failed', secondMadeAt);
    await backdate(await dashboardRefund(order, 600), observedAt, 'Settled', undefined, undefined, 100);
    await backdate(await withLine(order, await dashboardRefund(order, 305)), retryAt, 'Settled', undefined, 1);
    expect(await report(registerId, retryAt)).toMatchObject({ refundedMinor: 0, refundCount: 1 });
  });
});
