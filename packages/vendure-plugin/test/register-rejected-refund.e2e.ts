import { randomUUID } from 'node:crypto';
import { Order, Refund, RequestContextService, StockMovementService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrderCreateService } from '../src';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Session = { sessionId: string; registerId: string };
const card = { method: 'external', methodId: 'card' } as const;
const now = () => new Date().toISOString();
const envelope = (type: string, payload: Record<string, unknown>) => ({
  id: randomUUID(), type, version: 1, createdAt: now(), deviceId: 'read-till', attempt: 1, payload,
});

describe('till refunds of sales an admin later rejects (#698)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, run } = environment;
  let base: string, holder: Record<string, string>;

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'card', enabled: true, handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
      translations: [{ languageCode: 'en', name: 'Card', description: '' }],
    } });
    holder = await tokenWith(['TallyPosSell', 'ApproveTallyPosVariance']);
  });
  afterAll(() => server.destroy());

  async function tokenWith(permissions: string[]) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `read-${randomUUID()}`, description: 'Register read test', permissions, channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
      { input: { firstName: 'Till', lastName: 'Read', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") {
        ... on CurrentUser { id } ... on ErrorResult { errorCode } } }` }),
    });
    expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    return { Authorization: `Bearer ${token}` };
  }
  async function applied(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}`, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' },
      body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    const result = (await response.json()).results[0];
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    return result;
  }
  async function open(): Promise<Session> {
    const session = { sessionId: randomUUID(), registerId: randomUUID() };
    await applied(envelope('register.session.open', { ...session, openedAt: now(), countedFloatMinor: 10000 }));
    return session;
  }
  async function get({ registerId }: Session, headers = holder) {
    const response = await fetch(`${base}/tally/v1/registers/${registerId}`, { headers });
    expect(response.status).toBe(200);
    return response.json();
  }
  async function sale(session: Session, method: 'cash' | typeof card, amountMinor: number, { needsAdmin = false } = {}) {
    const quantity = needsAdmin ? 4 : 1;
    const variantId = needsAdmin ? variantIds.print[0] : variantIds.mug[0];
    const command = orderCommand([{ variantId, unitPriceMinor: amountMinor / quantity, quantity, taxInclusive: true }]);
    const createdAt = now(), clientOrderId = command.payload.clientOrderId;
    Object.assign(command.payload, session, { createdAt, payments: [{ clientPaymentId: randomUUID(), amountMinor,
      ...(method === 'cash' ? { method } : method) }] });
    const wire = { ...command, createdAt, version: 10 };
    let orderId: string;
    if (needsAdmin) {
      const stock = server.app.get(StockMovementService);
      const adjust = stock.adjustProductVariantStock.bind(stock);
      const spy = vi.spyOn(stock, 'adjustProductVariantStock').mockImplementationOnce(adjust)
        .mockImplementationOnce(() => Promise.reject(new Error('injected take-back failure')));
      try {
        await expect(run(wire as typeof command)).rejects.toMatchObject({ kind: 'needs_admin' });
      } finally {
        spy.mockRestore();
      }
      const order = await server.app.get(TransactionalConnection).rawConnection.getRepository(Order)
        .findOneByOrFail({ customFields: { tallyClientOrderId: clientOrderId } });
      orderId = environment.encode(order.id);
    } else {
      orderId = (await applied(wire)).serverRefs!.orderId;
    }
    return { orderId, clientOrderId, commandId: command.id, createdAt, wire };
  }
  async function refund(session: Session, orderId: string, totalMinor: number, lineQuantity?: number, destination: OrderRefundPayload['destination'] = 'original_method') {
    const { order } = await adminClient.query<{ order: { lines: Array<{ id: string }> } }>(
      parse(`query Order($id: ID!) { order(id: $id) { lines { id } } }`), { id: orderId });
    const result = await applied(envelope('order.refund', { clientRefundId: randomUUID(), orderId, ...session, createdAt: now(),
      lines: lineQuantity ? [{ orderLineId: order.lines[0].id, quantity: lineQuantity, restock: true }] : [],
      shippingMinor: 0, adjustmentMinor: lineQuantity ? 0 : totalMinor, destination, reason: 'Returned at till', totalMinor,
    } satisfies OrderRefundPayload));
    expect(result.refund).toMatchObject({ refunds: [{ state: 'Settled', totalMinor }] });
    return result.refund!;
  }
  async function reject(commandId: string) {
    const adminCtx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    return server.app.get(OrderCreateService).resolveNeedsAdmin(adminCtx, commandId, 'rejected', 'register figures test');
  }
  async function fail(refundId: string, observedAt?: string) {
    const repo = server.app.get(TransactionalConnection).rawConnection.getRepository(Refund);
    const original = await repo.findOneByOrFail({ id: environment.decode(refundId) });
    const metadata = { ...original.metadata, ...(observedAt ? { tallyFailedObservedAt: observedAt } : {}) };
    await repo.createQueryBuilder().update().set({ state: 'Failed', metadata: () => ':metadata' })
      .whereInIds(original.id).setParameter('metadata', JSON.stringify(metadata)).execute();
  }
  async function report({ registerId }: Session, instant: string) {
    const date = instant.slice(0, 10);
    const params = new URLSearchParams({ from: `${date}T00:00:00Z`, to: `${date}T23:59:59.999Z`, registerId });
    const response = await fetch(`${base}/tally/v1/reports/sales/v5?${params}`, {
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` },
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  it.each([
    { scenario: 'a: no refund', method: 'cash', first: 0, expected: 0 },
    { scenario: 'b: cash refund', method: 'cash', first: 300, expected: 300 },
    { scenario: 'c: two registers', method: 'cash', first: 300, second: 200, expected: 500 },
    { scenario: 'd: external refund', method: card, first: 400, expected: 0 },
    { scenario: 'e: marked-failed cash refund', method: 'cash', first: 300, failed: 'marked', expected: 300 },
    { scenario: 'e2: unmarked failed cash refund', method: 'cash', first: 300, failed: 'unmarked', expected: 0 },
    { scenario: 'f: replay after two registers', method: 'cash', first: 300, second: 200, replay: true, expected: 500 },
    { scenario: 'g: card sale refunded in cash', method: card, first: 400, destination: 'cash', expected: 400 },
    { scenario: 'h: dashboard cash payment refund', method: 'cash', first: 0, dashboard: 300, expected: 0 },
  ] as const)('#711 $scenario reports $expected in till cash refunds', async row => {
    const session = await open();
    const rejected = await sale(session, row.method, 1000, { needsAdmin: true });
    if (row.first) {
      const destination = 'destination' in row ? row.destination : undefined;
      const first = await refund(session, rejected.orderId, row.first, undefined, destination);
      expect(first.byMethod).toEqual({ [destination === 'cash' || row.method === 'cash' ? 'cash' : 'external']: row.first });
      if ('failed' in row) await fail(first.refunds[0].id, row.failed === 'marked' ? now() : undefined);
    }
    if ('dashboard' in row) {
      const { order } = await adminClient.query<{ order: { payments: Array<{ id: string }> } }>(
        parse(`query Order($id: ID!) { order(id: $id) { payments { id } } }`), { id: rejected.orderId });
      const { refundOrder } = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
        refundOrder(input: $input) { ... on Refund { id total state } ... on ErrorResult { errorCode message } }
      }`), { input: { paymentId: order.payments[0].id, amount: row.dashboard, shipping: 0, adjustment: 0, reason: 'Back office' } });
      expect(refundOrder, JSON.stringify(refundOrder)).toMatchObject({ total: row.dashboard, state: 'Settled' });
    }
    if (row.second) expect((await refund(await open(), rejected.orderId, row.second)).byMethod).toEqual({ cash: row.second });
    const result = await reject(rejected.commandId);
    expect(result.error?.data?.tillCashRefundedMinor).toBe(row.expected);
    if ('replay' in row) {
      const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
        headers: { Authorization: `Bearer ${adminClient.getAuthToken()}`, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' },
        body: JSON.stringify({ commands: [rejected.wire] }),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).results[0]).toMatchObject({ status: 'rejected', error: { data: { tillCashRefundedMinor: row.expected } } });
    }
  });

  it('#711 i: counts a till refund committing during rejection', async () => {
    const session = await open();
    const { orderId, commandId } = await sale(session, 'cash', 1000, { needsAdmin: true });
    const { refunds } = await refund(session, orderId, 300);
    const runner = server.app.get(TransactionalConnection).rawConnection.createQueryRunner();
    await runner.connect();
    let rejection: ReturnType<typeof reject>;
    try {
      await runner.startTransaction();
      // This update stands in for a till refund committing under the order lock.
      await runner.manager.getRepository(Order).createQueryBuilder('order').setLock('for_no_key_update')
        .where('order.id = :id', { id: environment.decode(orderId) }).getOne();
      await runner.manager.getRepository(Refund).update(environment.decode(refunds[0].id), { total: 500 });
      rejection = reject(commandId);
      await new Promise(resolve => setTimeout(resolve, 500));
      await runner.commitTransaction();
    } finally {
      await runner.release();
    }
    expect((await rejection).error?.data?.tillCashRefundedMinor).toBe(500);
  });

  it('j1: drops a rejected cash refund but keeps a partial cash refund', async () => {
    const session = await open();
    const rejected = await sale(session, 'cash', 1000, { needsAdmin: true });
    expect((await refund(session, rejected.orderId, 1000)).byMethod).toEqual({ cash: 1000 });
    const kept = await sale(session, 'cash', 500);
    expect((await refund(session, kept.orderId, 200)).byMethod).toEqual({ cash: 200 });
    expect((await get(session)).session).toMatchObject({ expected: { cash: 10000 + 1000 - 1000 + 500 - 200 }, salesCount: 2 });
    await reject(rejected.commandId);
    expect((await get(session)).session).toMatchObject({ expected: { cash: 10000 + 500 - 200 }, salesCount: 1 });
  });

  it.each(['j2: register', 'j5: sales report'])('%s leaves out the partial refund on a rejected card sale', async scenario => {
    const session = await open();
    const rejected = await sale(session, card, 1000, { needsAdmin: true });
    expect((await refund(session, rejected.orderId, 400)).byMethod).toEqual({ external: 400 });
    const kept = await sale(session, card, 300);
    expect((await get(session)).session).toMatchObject({ expected: { external: 1000 - 400 + 300 }, salesCount: 2 });
    await reject(rejected.commandId);
    if (scenario.startsWith('j2')) {
      expect((await get(session)).session).toMatchObject({ expected: { external: 300 }, salesCount: 1 });
    } else {
      expect(await report(session, kept.createdAt)).toMatchObject({ orders: { count: 1, salesMinor: 300 }, refunds: { count: 0, totalMinor: 0 },
        byMethod: [{ method: 'external', salesMinor: 300, refundsMinor: 0 }] });
    }
  });

  it.each(['j3: live session', 'j4: closure'])('%s retains the full cash refund on the other sale', async scenario => {
    const session = await open();
    const rejected = await sale(session, 'cash', 1000, { needsAdmin: true });
    expect((await refund(session, rejected.orderId, 300)).byMethod).toEqual({ cash: 300 });
    const kept = await sale(session, 'cash', 800);
    expect((await refund(session, kept.orderId, 800, 1)).byMethod).toEqual({ cash: 800 });
    const before = (await get(session)).session;
    expect(before.expected.cash).toBe(10000 + 1000 - 300 + 800 - 800);
    await reject(rejected.commandId);
    if (scenario.startsWith('j3')) {
      expect((await get(session)).session.expected.cash).toBe(10000);
    } else {
      const closedAt = now(), counted = { cash: 10000 };
      await applied(envelope('register.session.transition', { sessionId: session.sessionId, status: 'closed', at: closedAt, counted }));
      const submit = await applied(envelope('register.closure.submit', { ...session, closureId: randomUUID(), number: 1,
        openedAt: before.openedAt, closedAt, tillExpected: counted, counted, periodSalesTotalMinor: 800, periodRefundsTotalMinor: 800,
        perpetualSalesTotalMinor: 800, perpetualRefundsTotalMinor: 800, unsyncedCount: 0, unsyncedTotalMinor: 0,
        softwareVersion: '3.0.0-next.1', orderIds: [rejected.clientOrderId, kept.clientOrderId], movementIds: [],
      }));
      expect(submit.register?.closure?.expected?.cash).toBe(10000);
    }
  });

  it('j6: retains the marked failure on the register but not its report correction', async () => {
    const session = await open();
    const rejected = await sale(session, 'cash', 1000, { needsAdmin: true });
    const { order } = await adminClient.query<{ order: { code: string } }>(
      parse(`query Order($id: ID!) { order(id: $id) { code } }`), { id: rejected.orderId });
    const result = await refund(session, rejected.orderId, 1000);
    expect(result.byMethod).toEqual({ cash: 1000 });
    const refundId = result.refunds[0].id, observedAt = new Date(Date.now() + 86400000).toISOString();
    await fail(refundId, observedAt);
    const before = (await get(session)).session;
    expect(before).toMatchObject({ expected: { cash: 10000 + 1000 - 1000 }, salesCount: 1 });
    expect((await report(session, observedAt)).refunds.totalMinor).toBe(-1000);
    await reject(rejected.commandId);
    const after = (await get(session)).session;
    expect(after.expected).toEqual(before.expected);
    expect(after.salesCount).toBe(0);
    expect(after.failedRefunds).toEqual([{ refundId, method: 'cash', amountMinor: 1000, observedAt, orderCode: order.code }]);
    expect(await report(session, observedAt)).toMatchObject({ refunds: { count: 0, totalMinor: 0 }, byMethod: [] });
  });

  it('j7: keeps a till refund whose sale is Cancelled but not rejected', async () => {
    const session = await open();
    const cancelled = await sale(session, 'cash', 1000);
    expect((await refund(session, cancelled.orderId, 300)).byMethod).toEqual({ cash: 300 });
    expect((await get(session)).session).toMatchObject({ expected: { cash: 10000 + 1000 - 300 }, salesCount: 1 });

    const orders = server.app.get(TransactionalConnection).rawConnection.getRepository(Order);
    const id = environment.decode(cancelled.orderId);
    await orders.update(id, { state: 'Cancelled' });
    const order = await orders.findOneByOrFail({ id });
    expect(order.state).toBe('Cancelled');
    expect(order.customFields.tallyRejected).not.toBe(true);
    expect((await get(session)).session).toMatchObject({ expected: { cash: 10000 + 1000 - 300 }, salesCount: 1 });
  });
});
