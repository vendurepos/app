import { randomUUID } from 'node:crypto';
import { Refund, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Session = { sessionId: string; registerId: string };
const now = () => new Date().toISOString();
const envelope = (type: string, payload: Record<string, unknown>) => ({
  id: randomUUID(), type, version: 1, createdAt: now(), deviceId: 'read-till', attempt: 1, payload,
});

describe('GET /tally/v1/registers/:id lists marked-failed refunds (ADR 0010 d3)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds } = environment;
  let base: string, holder: Record<string, string>, blind: Record<string, string>;

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'card', enabled: true, handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
      translations: [{ languageCode: 'en', name: 'Card', description: '' }],
    } });
    holder = await tokenWith(['TallyPosSell', 'ApproveTallyPosVariance']);
    blind = await tokenWith(['TallyPosSell']);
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
  async function sellAndRefund(session: Session, amountMinor: number) {
    const sale = orderCommand([{ variantId: variantIds.mug[0], unitPriceMinor: amountMinor, quantity: 1, taxInclusive: true }]);
    const createdAt = now();
    Object.assign(sale.payload, session, { createdAt,
      payments: [{ clientPaymentId: randomUUID(), method: 'external', methodId: 'card', amountMinor }] });
    const result = await applied({ ...sale, createdAt, version: 10 });
    const orderId = result.serverRefs!.orderId;
    const { order } = await adminClient.query<{ order: { code: string; lines: Array<{ id: string; quantity: number }> } }>(
      parse(`query Order($id: ID!) { order(id: $id) { code lines { id quantity } } }`), { id: orderId });
    const refund = await applied(envelope('order.refund', { clientRefundId: randomUUID(), orderId, ...session, createdAt: now(),
      lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
      shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor: amountMinor,
    } satisfies OrderRefundPayload));
    expect(refund.refund).toMatchObject({ byMethod: { external: amountMinor }, refunds: [{ state: 'Settled', totalMinor: amountMinor }] });
    return { refundId: refund.refund!.refunds[0].id, clientOrderId: sale.payload.clientOrderId, orderCode: order.code };
  }
  async function fail(refundId: string, observedAt?: string | number) {
    const repo = server.app.get(TransactionalConnection).rawConnection.getRepository(Refund);
    const original = await repo.findOneByOrFail({ id: environment.decode(refundId) });
    const metadata = { ...original.metadata, ...(observedAt !== undefined ? { tallyFailedObservedAt: observedAt } : {}) };
    await repo.createQueryBuilder().update().set({ state: 'Failed', metadata: () => ':metadata' })
      .whereInIds(original.id).setParameter('metadata', JSON.stringify(metadata)).execute();
  }

  describe('live session', () => {
    let session: Session, expected: Record<string, number>;
    let rows: { refundId: string; method: string; amountMinor: number; observedAt: string; orderCode: string }[];

    beforeAll(async () => {
      session = await open();
      expect((await get(session)).session.failedRefunds).toEqual([]);
      const first = await sellAndRefund(session, 1000);
      await sellAndRefund(session, 700);
      const last = await sellAndRefund(session, 300);
      const before = (await get(session)).session;
      expect(before.failedRefunds).toEqual([]);
      expected = before.expected;
      const instant = Date.now();
      const firstAt = new Date(instant - 10 * 60_000).toISOString(), lastAt = new Date(instant - 20 * 60_000).toISOString();
      await fail(first.refundId, firstAt);
      await fail(last.refundId, lastAt);
      rows = [{ refundId: last.refundId, method: 'external', amountMinor: 300, observedAt: lastAt, orderCode: last.orderCode },
        { refundId: first.refundId, method: 'external', amountMinor: 1000, observedAt: firstAt, orderCode: first.orderCode }];
    });

    it('g1: lists only the marked failures, oldest observation first, without changing expected', async () => {
      const read = (await get(session)).session;
      expect(expected).toEqual({ cash: 10000, external: 0 });
      expect(read.expected).toEqual(expected);
      expect(read.failedRefunds).toEqual(rows);
      expect([...new Set(rows.map(row => row.orderCode))]).toEqual([expect.stringMatching(/./s), expect.stringMatching(/./s)]);
    });
    it('g2: excludes an unmarked failure and another session’s marked refund', async () => {
      const unmarked = await sellAndRefund(session, 400);
      const before = (await get(session)).session.expected;
      await fail(unmarked.refundId);
      const after = (await get(session)).session;
      expect(after.expected.external).toBe(before.external + 400);
      expect(after.failedRefunds).toEqual(rows);
      const other = await open();
      const { refundId, orderCode } = await sellAndRefund(other, 600);
      const observedAt = now();
      await fail(refundId, observedAt);
      expect((await get(session)).session.failedRefunds).toEqual(rows);
      expect((await get(other)).session.failedRefunds).toEqual([{ refundId, method: 'external', amountMinor: 600, observedAt, orderCode }]);
    });
    it('g2b: excludes a failure with an empty marker', async () => {
      const { refundId } = await sellAndRefund(session, 400);
      const before = (await get(session)).session.expected;
      await fail(refundId, '');
      const after = (await get(session)).session;
      expect(after.expected.external).toBe(before.external + 400);
      expect(after.failedRefunds).toEqual(rows);
    });
    it('g2c: excludes a failure with a non-string marker', async () => {
      const { refundId } = await sellAndRefund(session, 400);
      const before = (await get(session)).session.expected;
      await fail(refundId, 12345);
      const after = (await get(session)).session;
      expect(after.expected.external).toBe(before.external + 400);
      expect(after.failedRefunds).toEqual(rows);
    });
    it('g3: shows blind callers the same failures but no expected figures', async () => {
      const read = (await get(session, blind)).session;
      expect(read).not.toHaveProperty('expected');
      expect(read.failedRefunds).toEqual((await get(session)).session.failedRefunds);
      expect(read.failedRefunds).toEqual(rows);
    });
  });

  it('g4: a later failure leaves the submitted closure unchanged', async () => {
    const session = await open();
    const { refundId, clientOrderId } = await sellAndRefund(session, 500);
    const { openedAt, expected: counted } = (await get(session)).session;
    const closedAt = now(), closureId = randomUUID();
    await applied(envelope('register.session.transition', { sessionId: session.sessionId, status: 'closed', at: closedAt, counted }));
    await applied(envelope('register.closure.submit', { ...session, closureId, number: 1, openedAt, closedAt, tillExpected: counted, counted,
      periodSalesTotalMinor: 500, periodRefundsTotalMinor: 500, perpetualSalesTotalMinor: 500, perpetualRefundsTotalMinor: 500,
      unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.0.0-next.1', orderIds: [clientOrderId], movementIds: [],
    }));
    const before = (await get(session)).closures.items[0];
    expect(before).toMatchObject({ closureId, expected: counted, variance: { cash: 0, external: 0 }, periodRefundsTotalMinor: 500 });
    await fail(refundId, now());
    expect((await get(session)).closures.items[0]).toEqual(before);
  });
});
