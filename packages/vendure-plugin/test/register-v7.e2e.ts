import { randomUUID } from 'node:crypto';
import { Order, Refund, RequestContextService, StockMovementService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrderCreateService } from '../src';
import type { TallyRegisterRead } from '../src/api/registers.controller';
import { TallyRegisterClosure, TallyRegisterClosureRefund } from '../src/entities/register.entities';
import { TallyCommand } from '../src/entities/tally-command.entity';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Session = { sessionId: string; registerId: string };
type Figures = Record<string, number>;
const card = { method: 'external', methodId: 'card' } as const;
const now = () => new Date().toISOString();
const envelope = (type: string, payload: Record<string, unknown>, version = 1) => ({
  id: randomUUID(), type, version, createdAt: now(), deviceId: 'read-till', attempt: 1, payload,
});

const closure = (session: Session, options: {
  number?: number; orderIds?: string[]; counted: Figures; refundIds?: string[];
  heldPayments?: TallyRegisterClosure['heldPayments'];
  periodRefundsTotalMinor?: number; perpetualRefundsTotalMinor?: number;
}, version = 7) => envelope('register.closure.submit', {
  ...session, closureId: randomUUID(), number: 1, openedAt: now(), closedAt: now(), tillExpected: { cash: 10000 },
  periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
  unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.0.0-next.1', orderIds: [], movementIds: [], ...options,
}, version);

describe('register closure refunds (contract 7)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, run } = environment;
  const otherChannel = { 'vendure-token': 'refunds-b-token' };
  let connection: TransactionalConnection;
  let base: string, holder: Record<string, string>;

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    base = await server.app.getUrl();
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'card', enabled: true, handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
      translations: [{ languageCode: 'en', name: 'Card', description: '' }],
    } });
    holder = await tokenWith(['TallyPosSell', 'ApproveTallyPosVariance'], await channel('refunds-b'));
  });
  afterAll(() => server.destroy());

  async function tokenWith(permissions: string[], secondChannelId: string) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `read-${randomUUID()}`, description: 'Register read test', permissions, channelIds: [activeChannel.id, secondChannelId] } });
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
  async function channel(code: string) {
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { defaultTaxZone { id } } }'));
    const zone = activeChannel.defaultTaxZone.id;
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { id } } }`), { input: { code, token: `${code}-token`, defaultLanguageCode: 'en',
      pricesIncludeTax: false, defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: zone, defaultShippingZoneId: zone } });
    return createChannel.id as string;
  }
  async function applied(command: unknown, headers: Record<string, string> = {}, status = 'applied'): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { ...headers, Authorization: `Bearer ${adminClient.getAuthToken()}`, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' },
      body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    const result = (await response.json()).results[0];
    expect(result.status, JSON.stringify(result.error)).toBe(status);
    return result;
  }
  async function open(registerId: string = randomUUID(), headers: Record<string, string> = {}): Promise<Session> {
    const session = { sessionId: randomUUID(), registerId };
    await applied(envelope('register.session.open', { ...session, openedAt: now(), countedFloatMinor: 10000 }), headers);
    return session;
  }
  async function get({ registerId, sessionId }: Session, expected: Figures, variance: Figures, channelHeaders: Record<string, string> = {}) {
    const response = await fetch(`${base}/tally/v1/registers/${registerId}`, { headers: { ...holder, ...channelHeaders } });
    expect(response.status).toBe(200);
    const read: TallyRegisterRead = await response.json();
    const item = read.closures.items.find(row => row.sessionId === sessionId)!;
    expect(item.expected).toEqual(expected);
    expect(item.variance).toEqual(variance);
    return item;
  }
  const claims = (clientRefundId: string) => connection.rawConnection.query(
    'SELECT "closureId" FROM "tally_register_closure_refund" WHERE "clientRefundId" = $1', [clientRefundId]);

  async function sale(session: Session, method: 'cash' | 'split' | typeof card = 'cash', { needsAdmin = false } = {}) {
    const quantity = needsAdmin ? 4 : 1;
    const variantId = needsAdmin ? variantIds.print[0] : variantIds.mug[0];
    const payments: Parameters<typeof orderCommand>[1] = method === 'split' ? [{ method: 'cash', amountMinor: 600 }, { ...card, amountMinor: 400 }]
      : [{ ...(method === 'cash' ? { method } : method), amountMinor: 1000 }];
    const command = orderCommand([{ variantId, unitPriceMinor: 1000 / quantity, quantity, taxInclusive: true }], payments);
    const createdAt = now(), clientOrderId = command.payload.clientOrderId;
    Object.assign(command.payload, session, { createdAt });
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
      const order = await connection.rawConnection.getRepository(Order)
        .findOneByOrFail({ customFields: { tallyClientOrderId: clientOrderId } });
      orderId = environment.encode(order.id);
    } else {
      orderId = (await applied(wire)).serverRefs!.orderId;
    }
    return { orderId, clientOrderId, commandId: command.id };
  }
  async function refund(session: Session, orderId: string, totalMinor = 300, clientRefundId: string = randomUUID()) {
    const result = await applied(envelope('order.refund', { clientRefundId, orderId, ...session, createdAt: now(),
      lines: [], shippingMinor: 0, adjustmentMinor: totalMinor, destination: 'original_method', reason: 'Returned at till', totalMinor,
    } satisfies OrderRefundPayload));
    expect(result.refund!.totalMinor).toBe(totalMinor);
    return { clientRefundId, refunds: result.refund!.refunds };
  }
  async function reject(commandId: string) {
    const adminCtx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    return server.app.get(OrderCreateService).resolveNeedsAdmin(adminCtx, commandId, 'rejected', 'register figures test');
  }
  async function fail(refundId: string, observedAt?: string) {
    const repo = connection.rawConnection.getRepository(Refund);
    const original = await repo.findOneByOrFail({ id: environment.decode(refundId) });
    const metadata = { ...original.metadata, ...(observedAt ? { tallyFailedObservedAt: observedAt } : {}) };
    await repo.createQueryBuilder().update().set({ state: 'Failed', metadata: () => ':metadata' })
      .whereInIds(original.id).setParameter('metadata', JSON.stringify(metadata)).execute();
  }

  it('c1: the next session names a cash refund omitted by the first closure', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [], counted: { cash: 11011 } }));
    const b = await open(a.registerId);
    await applied(closure(b, { number: 2, refundIds: [clientRefundId], counted: { cash: 9688 } }));
    await get(a, { cash: 11000 }, { cash: 11 });
    const { closureId } = await get(b, { cash: 9700 }, { cash: -12 });
    expect(await claims(clientRefundId)).toEqual([{ closureId }]);
  });

  it('c2: a session names its own cash refund', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [clientRefundId], counted: { cash: 10711 } }));
    await get(a, { cash: 10700 }, { cash: 11 });
  });

  it('c3: a refund on the separate card terminal lowers only the next session’s external total', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a, card);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [], counted: { cash: 10011, external: 995 } }));
    const b = await open(a.registerId);
    await applied(closure(b, { number: 2, refundIds: [clientRefundId], counted: { cash: 9988, external: 0 } }));
    await get(a, { cash: 10000, external: 1000 }, { cash: 11, external: -5 });
    await get(b, { cash: 10000, external: -300 }, { cash: -12, external: 300 });
  });

  it('c4: the next session names a refund recorded after the first session closed', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a, card);
    const { clientRefundId, refunds } = await refund(await open(), orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [], counted: { cash: 10011, external: 995 } }));
    // This late attribution stands for the Stripe reconciler’s row after A closed (#1328).
    const repo = connection.rawConnection.getRepository(Refund);
    const original = await repo.findOneByOrFail({ id: environment.decode(refunds[0].id) });
    const metadata = { ...original.metadata, tallySessionId: a.sessionId };
    await repo.createQueryBuilder().update().set({ metadata: () => ':metadata' })
      .whereInIds(original.id).setParameter('metadata', JSON.stringify(metadata)).execute();
    const b = await open(a.registerId);
    await applied(closure(b, { number: 2, refundIds: [clientRefundId], counted: { cash: 9988, external: 0 } }));
    await get(a, { cash: 10000, external: 1000 }, { cash: 11, external: -5 });
    await get(b, { cash: 10000, external: -300 }, { cash: -12, external: 300 });
  });

  it('c5: naming a split refund twice lowers cash and card once each', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a, 'split');
    const { clientRefundId } = await refund(a, orderId, 1000);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [], counted: { cash: 10611, external: 395 } }));
    const b = await open(a.registerId);
    await applied(closure(b, { number: 2, refundIds: [clientRefundId, clientRefundId], counted: { cash: 9388, external: 0 } }));
    await get(a, { cash: 10600, external: 400 }, { cash: 11, external: -5 });
    await get(b, { cash: 9400, external: -400 }, { cash: -12, external: 400 });
  });

  it('c6: an unknown id is ignored alongside a known refund', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [randomUUID(), clientRefundId], counted: { cash: 10711 } }));
    await get(a, { cash: 10700 }, { cash: 11 });
  });

  it('c7: only the third closure counts a refund omitted from the first two lists', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [], counted: { cash: 11011 } }));
    const b = await open(a.registerId);
    await applied(closure(b, { number: 2, refundIds: [], counted: { cash: 9988 } }));
    const c = await open(a.registerId);
    await applied(closure(c, { number: 3, refundIds: [clientRefundId], counted: { cash: 9713 } }));
    await get(a, { cash: 11000 }, { cash: 11 });
    await get(b, { cash: 10000 }, { cash: -12 });
    await get(c, { cash: 9700 }, { cash: 13 });
  });

  it('c8: a version 5 closure leaves out its refund already named by another register', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    const b = await open();
    await applied(closure(b, { refundIds: [clientRefundId], counted: { cash: 9688 } }));
    await applied(closure(a, { orderIds: [clientOrderId], counted: { cash: 11011 } }, 5));
    await get(b, { cash: 9700 }, { cash: -12 });
    await get(a, { cash: 11000 }, { cash: 11 });
  });

  it('c9: a named refund of a sale rejected by an admin is excluded', async () => {
    const a = await open();
    const { orderId, clientOrderId, commandId } = await sale(a, 'cash', { needsAdmin: true });
    const { clientRefundId } = await refund(a, orderId);
    await reject(commandId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [clientRefundId], counted: { cash: 10011 } }));
    await get(a, { cash: 10000 }, { cash: 11 });
  });

  it('c10: a second closure naming the same refund applies without counting it again', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [clientRefundId], counted: { cash: 10711 } }));
    const b = await open(a.registerId);
    await applied(closure(b, { number: 2, refundIds: [clientRefundId], counted: { cash: 9988 } }));
    const { closureId } = await get(a, { cash: 10700 }, { cash: 11 });
    await get(b, { cash: 10000 }, { cash: -12 });
    expect(await claims(clientRefundId)).toEqual([{ closureId }]);
  });

  it('c11: naming an admin refund of a till cash payment leaves cash unchanged', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { order } = await adminClient.query<{ order: { payments: Array<{ id: string }> } }>(
      parse(`query Order($id: ID!) { order(id: $id) { payments { id } } }`), { id: orderId });
    const { refundOrder } = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { id total state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId: order.payments[0].id, amount: 300, shipping: 0, adjustment: 0, reason: 'Back office' } });
    expect(refundOrder, JSON.stringify(refundOrder)).toEqual({ id: expect.any(String), total: 300, state: 'Settled' });
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [refundOrder.id], counted: { cash: 11011 } }));
    await get(a, { cash: 11000 }, { cash: 11 });
  });

  it('c12: only the failed cash refund marked with tallyFailedObservedAt counts', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const marked = await refund(a, orderId, 300);
    const unmarked = await refund(a, orderId, 200);
    await fail(marked.refunds[0].id, now());
    await fail(unmarked.refunds[0].id);
    const refundIds = [marked.clientRefundId, unmarked.clientRefundId];
    await applied(closure(a, { orderIds: [clientOrderId], refundIds, counted: { cash: 10711 } }));
    await get(a, { cash: 10700 }, { cash: 11 });
  });

  it('a1: versions 5 and 7 without a list both count their own refund and claim nothing', async () => {
    const a = await open();
    const first = await sale(a);
    const r1 = await refund(a, first.orderId);
    await applied(closure(a, { orderIds: [first.clientOrderId], counted: { cash: 10711 } }, 5));
    const b = await open(a.registerId);
    const second = await sale(b);
    const r2 = await refund(b, second.orderId);
    await applied(closure(b, { number: 2, orderIds: [second.clientOrderId], counted: { cash: 10688 } }));
    await get(a, { cash: 10700 }, { cash: 11 });
    await get(b, { cash: 10700 }, { cash: -12 });
    expect(await claims(r1.clientRefundId)).toEqual([]);
    expect(await claims(r2.clientRefundId)).toEqual([]);
  });

  it('a2: a refund counted at version 5 counts again when the next session names it', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], counted: { cash: 10711 } }, 5));
    const b = await open(a.registerId);
    await applied(closure(b, { number: 2, refundIds: [clientRefundId], counted: { cash: 9688 } }));
    await get(a, { cash: 10700 }, { cash: 11 });
    const { closureId } = await get(b, { cash: 9700 }, { cash: -12 });
    expect(await claims(clientRefundId)).toEqual([{ closureId }]);
  });

  it('n1: an empty list leaves out the session’s own refund', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [], counted: { cash: 11011 } }));
    await get(a, { cash: 11000 }, { cash: 11 });
  });

  it('n2: only the default channel counts its refund when another channel names it first', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    const b = await open(randomUUID(), otherChannel);
    await applied(closure(b, { refundIds: [clientRefundId], counted: { cash: 9988 } }), otherChannel);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [clientRefundId], counted: { cash: 10711 } }));
    await get(b, { cash: 10000 }, { cash: -12 }, otherChannel);
    await get(a, { cash: 10700 }, { cash: 11 });
  });

  it('t1: the next closure keeps the period and perpetual refund totals sent by the till', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [], counted: { cash: 11011 } }));
    const b = await open(a.registerId);
    await applied(closure(b, { number: 2, refundIds: [clientRefundId], counted: { cash: 9688 },
      periodRefundsTotalMinor: 700, perpetualRefundsTotalMinor: 900 }));
    await get(a, { cash: 11000 }, { cash: 11 });
    const stored = await get(b, { cash: 9700 }, { cash: -12 });
    expect(stored.periodRefundsTotalMinor).toBe(700);
    expect(stored.perpetualRefundsTotalMinor).toBe(900);
  });

  it('r1: replaying the second closure after the third returns a duplicate with the original figures', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const { clientRefundId } = await refund(a, orderId);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [], counted: { cash: 11011 } }));
    const b = await open(a.registerId);
    const submit = closure(b, { number: 2, refundIds: [clientRefundId], counted: { cash: 9688 } });
    await applied(submit);
    const stored = await get(b, { cash: 9700 }, { cash: -12 });
    const c = await open(a.registerId);
    await applied(closure(c, { number: 3, refundIds: [], counted: { cash: 10013 } }));
    const replay = await applied(submit, {}, 'duplicate');
    expect(replay.register!.closure!.expected).toEqual(stored.expected);
    expect(replay.register!.closure!.variance).toEqual(stored.variance);
    await get(a, { cash: 11000 }, { cash: 11 });
    await get(c, { cash: 10000 }, { cash: 13 });
  });

  it.each([
    { name: 's1: not an array', version: 7, refundIds: 'bad' },
    { name: 's1: a number', version: 7, refundIds: [1] },
    { name: 's1: an empty string', version: 7, refundIds: [''] },
    { name: 's1: 65 characters', version: 7, refundIds: ['x'.repeat(65)] },
    {
      name: "s1: a NUL, refused by the command's own check",
      version: 7, refundIds: ['\u0000'],
      message: 'payload.refundIds.0: must not contain U+0000',
    },
    { name: 's2: version 5', version: 5, refundIds: [randomUUID()] },
    { name: 's2: version 6', version: 6, refundIds: [randomUUID()] },
  ])('$name refuses refundIds without storing anything', async ({ version, refundIds, message: rowMessage }) => {
    const session = await open();
    const command = closure(session, { counted: { cash: 10000 } }, version);
    command.payload.refundIds = refundIds;
    const message = version === 7 ? 'refundIds: expected an array of non-empty strings of at most 64 characters'
      : `refundIds: requires register.closure.submit version 7, command is version ${version}`;
    const result = await applied(command, {}, 'rejected');
    const db = connection.rawConnection;
    expect(await db.getRepository(TallyCommand).countBy({ id: command.id })).toBe(0);
    expect(await db.getRepository(TallyRegisterClosure).countBy({ sessionId: session.sessionId })).toBe(0);
    expect(await db.getRepository(TallyRegisterClosureRefund).countBy({ closureId: String(command.payload.closureId) })).toBe(0);
    expect(result.error).toEqual({ code: 'invalid_payload', message: rowMessage ?? message });
  });

  const ok = { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 600 };
  const arrayError = 'heldPayments: expected an array';
  const rowError = 'heldPayments[0]: expected exactly { clientPaymentId, method, amountMinor }';
  const idError = 'heldPayments[0].clientPaymentId: expected a unique non-empty string of at most 64 characters';
  const methodError = 'heldPayments[0].method: expected a non-empty string';
  const amountError = 'heldPayments[0].amountMinor: expected a positive safe integer';
  it.each([
    { name: 'h1: a string', heldPayments: 'bad', message: arrayError },
    { name: 'h1: null', heldPayments: null, message: arrayError },
    { name: 'h2: a number', heldPayments: [1], message: rowError },
    { name: 'h2: an empty row', heldPayments: [{}], message: rowError },
    { name: 'h2: missing method', heldPayments: [{ clientPaymentId: ok.clientPaymentId, amountMinor: 600 }], message: rowError },
    { name: 'h2: an extra note', heldPayments: [{ ...ok, note: 'x' }], message: rowError },
    { name: 'h3: an empty id', heldPayments: [{ ...ok, clientPaymentId: '' }], message: idError },
    { name: 'h3: a 65-character id', heldPayments: [{ ...ok, clientPaymentId: 'x'.repeat(65) }], message: idError },
    { name: 'h3: a numeric id', heldPayments: [{ ...ok, clientPaymentId: 5 }], message: idError },
    { name: 'h4: a duplicate id', heldPayments: [ok, ok],
      message: 'heldPayments[1].clientPaymentId: expected a unique non-empty string of at most 64 characters' },
    { name: 'h5: a NUL in the id', heldPayments: [{ ...ok, clientPaymentId: '\u0000' }],
      message: 'payload.heldPayments.0.clientPaymentId: must not contain U+0000' },
    { name: 'h6: an empty method', heldPayments: [{ ...ok, method: '' }], message: methodError },
    { name: 'h6: a numeric method', heldPayments: [{ ...ok, method: 5 }], message: methodError },
    { name: 'h7: zero', heldPayments: [{ ...ok, amountMinor: 0 }], message: amountError },
    { name: 'h7: a negative amount', heldPayments: [{ ...ok, amountMinor: -1 }], message: amountError },
    { name: 'h7: a fraction', heldPayments: [{ ...ok, amountMinor: 1.5 }], message: amountError },
    { name: 'h7: an unsafe integer', heldPayments: [{ ...ok, amountMinor: 9007199254740992 }], message: amountError },
    { name: 'h7: a string amount', heldPayments: [{ ...ok, amountMinor: '600' }], message: amountError },
    { name: 'h8: version 5', heldPayments: [ok], version: 5 },
    { name: 'h8: version 6', heldPayments: [ok], version: 6 },
  ])('$name refuses heldPayments without storing anything', async ({ version = 7, heldPayments, message }) => {
    const session = await open();
    const command = closure(session, { counted: { cash: 10000 } }, version);
    command.payload.heldPayments = heldPayments;
    const result = await applied(command, {}, 'rejected');
    const db = connection.rawConnection;
    expect(await db.getRepository(TallyCommand).countBy({ id: command.id })).toBe(0);
    expect(await db.getRepository(TallyRegisterClosure).countBy({ sessionId: session.sessionId })).toBe(0);
    expect(await db.getRepository(TallyRegisterClosureRefund).countBy({ closureId: String(command.payload.closureId) })).toBe(0);
    expect(result.error).toEqual({ code: 'invalid_payload',
      message: message ?? `heldPayments: requires register.closure.submit version 7, command is version ${version}` });
  });

  it('h9: a held payment with a 64-character id counts as cash', async () => {
    const heldPayments = [{ ...ok, clientPaymentId: 'x'.repeat(64) }];
    const result = await applied(closure(await open(), { counted: { cash: 10600 }, heldPayments }));
    expect(result.register!.closure!.expected).toEqual({ cash: 10600 });
  });

  it.each([
    { name: 'h10: omitted heldPayments are stored as null', options: {}, stored: null },
    { name: 'h10: an empty heldPayments list is stored as an empty list', options: { heldPayments: [] }, stored: [] },
  ])('$name', async ({ options, stored }) => {
    const session = await open();
    await applied(closure(session, { counted: { cash: 10000 }, ...options }));
    const row = await connection.rawConnection.getRepository(TallyRegisterClosure).findOneByOrFail({ sessionId: session.sessionId });
    expect(row.heldPayments).toEqual(stored);
  });

  const x = randomUUID(), y = randomUUID();
  it.each([
    { name: 'n3: omitted refundIds are stored as null', options: {}, stored: null },
    { name: 'n3: an empty refundIds list is stored as an empty list', options: { refundIds: [] }, stored: [] },
    { name: 'n3: refundIds are stored as sent including duplicates', options: { refundIds: [x, y, x] }, stored: [x, y, x] },
  ])('$name', async ({ options, stored }) => {
    const session = await open();
    await applied(closure(session, { counted: { cash: 10000 }, ...options }));
    const row = await connection.rawConnection.getRepository(TallyRegisterClosure).findOneByOrFail({ sessionId: session.sessionId });
    expect(row.refundIds).toEqual(stored);
  });

  it('s3: an id of exactly 64 characters is accepted', async () => {
    await applied(closure(await open(), { counted: { cash: 10000 }, refundIds: ['x'.repeat(64)] }));
  });

  it('s4: a list of 2,000 ids of 64 characters counts the one known refund once', async () => {
    const a = await open();
    const { orderId, clientOrderId } = await sale(a);
    const refundIds = Array.from({ length: 2000 }, () => randomUUID().padEnd(64, 'x'));
    await refund(a, orderId, 300, refundIds[1999]);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds, counted: { cash: 10711 } }));
    await get(a, { cash: 10700 }, { cash: 11 });
  });
});
