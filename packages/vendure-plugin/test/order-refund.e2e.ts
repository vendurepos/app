import { randomUUID } from 'node:crypto';
import { ConfigService, Logger, Order, OrderService, Payment, PaymentService, Refund, RequestContextService, TransactionalConnection, dummyPaymentHandler } from '@vendure/core';
import { parse } from 'graphql';
import { In } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TallyCommand } from '../src';
import { isTallyRoute, tallyPaymentHandler, tallyPendingRefundProcess } from '../src/config/strategies';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { REFUND_DISCOUNT_UNLINKED_MESSAGE } from '../src/service/refund-line-totals';
import { RegisterService } from '../src/service/register.service';
import * as strictShape from '../src/service/strict-shape';
import { refundEnvelopeStrictErrors } from '../src/service/strict-shape';
import type { CommandResult, OrderRefundEnvelope, OrderRefundPayload } from '../src/vendored/commands';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type ReadOrder = {
  id: string; shippingWithTax: number;
  lines: Array<{ id: string; quantity: number; proratedUnitPriceWithTax: number; proratedLinePriceWithTax: number; productVariant: { id: string; stockOnHand: number } }>;
  payments: Array<{ id: string; method: string; amount: number; refunds: Array<{
    id: string; total: number; state: string; shipping: number; metadata: Record<string, unknown>;
    lines: Array<{ orderLineId: string; quantity: number }>;
  }> }>;
};
type RefundCommand = Omit<OrderRefundEnvelope, 'version'> & { version: number };

async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms); });
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer!); }
}

describe('order.refund v1', () => {
  // A non-Tally handler beside the plugin's, for (w)'s method that shares a Tally method's code.
  const paymentOptions = { paymentMethodHandlers: [dummyPaymentHandler] };
  const environment = createPluginTestEnvironment({ paymentOptions });
  const { server, adminClient, shopClient, variantIds } = environment;
  const secondInstances: Awaited<ReturnType<typeof bootstrapSecondInstance>>[] = [];
  let connection: TransactionalConnection;
  let reconciler: PendingRefundReconciler;
  let base: string;
  let refunder: Record<string, string>;
  let auditor: Record<string, string>;
  let seller: Record<string, string>;
  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    reconciler = server.app.get(PendingRefundReconciler);
    base = await server.app.getUrl();
    refunder = await tokenWith(['TallyPosSell', 'TallyPosRefund']);
    seller = await tokenWith(['TallyPosSell']);
    auditor = await tokenWith(['TallyPosSell', 'TallyPosRefund', 'ApproveTallyPosVariance']);
  });
  afterAll(async () => {
    for (const second of secondInstances) await second.app.close();
    await server.destroy();
  });

  const headers = (token: Record<string, string>) => ({ 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...token });
  async function post(command: unknown, token = refunder): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, {
      method: 'POST', headers: headers(token), body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function tokenWith(permissions: Array<'TallyPosSell' | 'TallyPosRefund' | 'ApproveTallyPosVariance' | 'ReadOrder'>) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `refund-${randomUUID()}`, description: 'Till refund test', permissions, channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
      { input: { firstName: 'Till', lastName: 'Refund', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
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
  const envelope = (type: string, payload: Record<string, unknown>) => ({
    id: randomUUID(), type, version: 1, createdAt: new Date().toISOString(), deviceId: 'refund-till', attempt: 1, payload,
  });
  async function openSession() {
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post(envelope('register.session.open', {
      ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0,
    }))).toMatchObject({ status: 'applied' });
    return session;
  }
  async function readOrder(id: string): Promise<ReadOrder> {
    const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      id shippingWithTax lines { id quantity proratedUnitPriceWithTax proratedLinePriceWithTax productVariant { id stockOnHand } }
      payments { id method amount refunds { id total state shipping metadata lines { orderLineId quantity } } }
    } }`), { id });
    return order;
  }
  async function sell(quantity: number, method: 'cash' | 'external' | 'split' = 'cash', unitPriceMinor = 800) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity, unitPriceMinor }]);
    command.payload.payments = method === 'split'
      ? [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 500 },
        { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: command.payload.totalMinor - 500 }]
      : [{ clientPaymentId: randomUUID(), method, amountMinor: command.payload.totalMinor,
        ...(method === 'external' ? { reference: 'card-1' } : {}) }];
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied' });
    return { order: await readOrder(result.serverRefs!.orderId), clientOrderId: command.payload.clientOrderId };
  }
  function refundFor(order: ReadOrder, session: { registerId: string; sessionId: string }, overrides: Partial<OrderRefundPayload> = {}, refunded: Record<string, number> = {}): RefundCommand {
    const createdAt = new Date().toISOString();
    const payload = {
      clientRefundId: randomUUID(), orderId: order.id, ...session, cashierRef: 'refund-cashier', createdAt,
      lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
      shippingMinor: order.shippingWithTax, adjustmentMinor: 0, destination: 'original_method' as const, reason: 'Returned at till',
      ...overrides,
    };
    return { id: randomUUID(), type: 'order.refund', version: 1, createdAt, deviceId: 'refund-till', attempt: 1,
      payload: { ...payload, totalMinor: overrides.totalMinor ?? payload.lines.reduce((sum, line) => {
        const item = order.lines.find(item => item.id === line.orderLineId)!;
        if (item.quantity === 0) return sum;
        const before = refunded[line.orderLineId] ?? 0;
        return sum + Math.round((before + line.quantity) * item.proratedLinePriceWithTax / item.quantity)
          - Math.round(before * item.proratedLinePriceWithTax / item.quantity);
      }, 0)
        + payload.shippingMinor + payload.adjustmentMinor } };
  }
  // No order in this file has a card at Stripe, so stored refusals are released at once.
  const storedRefusals = new Set([
    'refunds_changed', 'quantity_exceeds', 'amount_mismatch', 'nothing_to_refund', 'discount_unlinked', 'rounding_exceeds_rest',
    'not_till_order', 'no_open_session', 'forbidden', 'found_refunds_unconfirmed', 'platform_error',
  ]);
  async function refused(command: RefundCommand, orderId: string, code: string, message: string, data?: Record<string, unknown>, token = refunder) {
    const before = (await readOrder(orderId)).payments.flatMap(payment => payment.refunds);
    const stored = storedRefusals.has(code);
    expect(await post(command, token)).toEqual({ id: command.id, status: 'rejected', ...(stored ? { released: true } : {}), error: { code, message, ...(data ? { data } : {}) } });
    const row = await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id });
    if (stored) expect(row).toMatchObject({ status: 'rejected' });
    else if (['payment_method_disabled', 'payment_method_unavailable', 'order_state', 'cashier_check_refused', 'invalid_payload'].includes(code)) {
      expect(row).toMatchObject({ status: 'rejected', result: { retry: expect.any(String) } });
    } else expect(row).toBeNull();
    expect((await readOrder(orderId)).payments.flatMap(payment => payment.refunds)).toEqual(before);
  }

  it('(c1) reconciles the order outside a transaction before locking the register', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    let active: boolean | undefined;
    const reconcile = vi.spyOn(reconciler, 'reconcileOrder').mockImplementation(async ctx => {
      active = connection.getRepository(ctx, Order).manager.queryRunner?.isTransactionActive === true;
      return [];
    });
    const lock = vi.spyOn(server.app.get(RegisterService), 'lockRegister');
    try {
      expect(await post(refundFor(order, session))).toMatchObject({ status: 'applied' });
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(String(reconcile.mock.calls[0][1])).toBe(environment.decode(order.id));
      expect(active).toBe(false);
      expect(reconcile.mock.invocationCallOrder[0]).toBeLessThan(lock.mock.invocationCallOrder[0]);
    } finally { lock.mockRestore(); reconcile.mockRestore(); }
  });

  it('(c2) warns and applies the refund when reconciliation rejects', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const reconcile = vi.spyOn(reconciler, 'reconcileOrder').mockRejectedValueOnce(new Error('stripe down'));
    const warn = vi.spyOn(Logger, 'warn');
    try {
      expect(await post(refundFor(order, session))).toMatchObject({ status: 'applied' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('stripe down'), expect.any(String));
    } finally { warn.mockRestore(); reconcile.mockRestore(); }
  });

  it('(c3) does not reconcile a replayed refund command', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const command = refundFor(order, session);
    expect(await post(command)).toMatchObject({ status: 'applied' });
    const reconcile = vi.spyOn(reconciler, 'reconcileOrder');
    try {
      expect(await post(command)).toMatchObject({ status: 'duplicate' });
      expect(reconcile).not.toHaveBeenCalled();
    } finally { reconcile.mockRestore(); }
  });

  it('(c4) does not reconcile a refund refused for missing permission', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const reconcile = vi.spyOn(reconciler, 'reconcileOrder');
    try {
      expect(await post(refundFor(order, session), seller)).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
      expect(reconcile).not.toHaveBeenCalled();
    } finally { reconcile.mockRestore(); }
  });

  it('a till refund applies, settles with the till metadata, restocks and replays as duplicate', async () => {
    const session = await openSession();
    const { order } = await sell(2);
    const line = order.lines[0];
    const command = refundFor(order, session, { lines: [{ orderLineId: line.id, quantity: 1, restock: true }] });
    const result = await post(command);
    expect(result).toEqual({ id: command.id, status: 'applied', refund: {
      totalMinor: line.proratedUnitPriceWithTax, byMethod: { cash: line.proratedUnitPriceWithTax },
      refunds: [{ id: expect.any(String), paymentId: order.payments[0].id, totalMinor: line.proratedUnitPriceWithTax, state: 'Settled' }],
    } });
    const after = await readOrder(order.id);
    // The Admin API encodes orderLineId inside metadata; the stored value is the raw id (checked below).
    expect(after.payments[0].refunds[0].metadata).toEqual({
      tallyClientRefundId: command.payload.clientRefundId, tallyRegisterId: session.registerId, tallySessionId: session.sessionId,
      tallyCashierRef: command.payload.cashierRef, tallyDestination: 'original_method', tallyMethod: 'cash',
      tallyLines: [{ orderLineId: line.id, quantity: 1 }],
    });
    const stored = await connection.rawConnection.getRepository(Refund).findOneByOrFail({ id: environment.decode(after.payments[0].refunds[0].id) });
    expect(stored.metadata.tallyLines).toEqual([{ orderLineId: String(environment.decode(line.id)), quantity: 1 }]);
    expect(after.lines[0].productVariant.stockOnHand).toBe(line.productVariant.stockOnHand + 1);
    expect(await post(command)).toEqual({ ...result, status: 'duplicate' });
    expect(await readOrder(order.id)).toEqual(after);
  });

  it('#1059: a stored refund wins over the strict check; the same id resent answers as recorded, a new id is refused unstored', async () => {
    const session = await openSession();
    const { order } = await sell(2);
    const line = order.lines[0];
    const command = { ...refundFor(order, session, { lines: [{ orderLineId: line.id, quantity: 1, restock: true }] }), unexpectedField: 1 };
    expect(refundEnvelopeStrictErrors(command as unknown as Record<string, unknown>, command.version)).not.toEqual([]);
    const strict = vi.spyOn(strictShape, 'refundEnvelopeStrictErrors').mockReturnValue([]);
    let applied: CommandResult;
    try {
      applied = await post(command);
      expect(applied).toMatchObject({ id: command.id, status: 'applied' });
    } finally {
      strict.mockRestore();
    }
    const after = await readOrder(order.id);

    expect(await post(structuredClone(command))).toEqual({ ...applied, status: 'duplicate' });
    expect(await readOrder(order.id)).toEqual(after);

    const fresh = { ...structuredClone(command), id: randomUUID(), payload: { ...structuredClone(command.payload), clientRefundId: randomUUID() } };
    const answer = await post(fresh);
    expect(answer).toMatchObject({ id: fresh.id, status: 'rejected', error: { code: 'invalid_payload', message: expect.stringContaining('envelope.unexpectedField') } });
    expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: fresh.id })).toBeNull();
    expect(await readOrder(order.id)).toEqual(after);
  });

  it('a till refund\'s metadata is Admin API only: the Shop API returns no tally key', async () => {
    const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    sale.createdAt = new Date().toISOString();
    sale.payload.createdAt = sale.createdAt;
    const result = await post(sale);
    expect(result.status).toBe('applied');
    const order = await readOrder(result.serverRefs!.orderId);
    const session = await openSession();
    const command = refundFor(order, session);
    expect(await post(command)).toMatchObject({ status: 'applied' });

    const { order: { code } } = await adminClient.query<{ order: { code: string } }>(
      parse('query Order($id: ID!) { order(id: $id) { code } }'), { id: order.id });
    await shopClient.asAnonymousUser();
    const response = await shopClient.query<{ orderByCode: { code: string; payments: Array<{
      metadata: unknown; refunds: Array<{ metadata: unknown }>;
    }> } }>(parse(`query Order($code: String!) {
      orderByCode(code: $code) { code payments { metadata refunds { metadata } } }
    }`), { code });
    expect(response.orderByCode.code).toBe(code);
    const refunds = response.orderByCode.payments.flatMap(payment => payment.refunds);
    expect(refunds).toHaveLength(1);
    expect(refunds[0].metadata).toEqual({});
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain('tally');
    expect(serialized).not.toContain(command.payload.cashierRef);
    expect(serialized).not.toContain(session.registerId);

    const after = await readOrder(order.id);
    expect(after.payments[0].refunds[0].metadata).toMatchObject({
      tallyClientRefundId: command.payload.clientRefundId, tallyCashierRef: command.payload.cashierRef,
    });
  });

  it('restock false leaves stock alone, and an external refund to cash leaves as cash', async () => {
    const session = await openSession();
    const { order } = await sell(1, 'external');
    const line = order.lines[0];
    const command = refundFor(order, session, { destination: 'cash', lines: [{ orderLineId: line.id, quantity: 1, restock: false }] });
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { byMethod: { cash: line.proratedUnitPriceWithTax } } });
    const after = await readOrder(order.id);
    expect(after.payments[0].refunds[0].metadata.tallyMethod).toBe('cash');
    expect(after.lines[0].productVariant.stockOnHand).toBe(line.productVariant.stockOnHand);
  });

  it('#1266: the unchanged order write of a refund tells no TypeORM subscriber', async () => {
    const session = await openSession();
    const { order } = await sell(2);
    const command = refundFor(order, session, { lines: [{ orderLineId: order.lines[0].id, quantity: 1, restock: false }], shippingMinor: 0 });
    const { updatedAt } = await storedOrder(order);
    const events: string[] = [];
    const subscribers = connection.rawConnection.subscribers;
    const subscriber: typeof subscribers[number] = {
      listenTo: () => Order,
      beforeUpdate: () => { events.push('beforeUpdate'); },
      afterUpdate: () => { events.push('afterUpdate'); },
    };
    subscribers.push(subscriber);
    let result: CommandResult;
    try { result = await post(command); } finally { subscribers.splice(subscribers.indexOf(subscriber), 1); }
    expect(result).toMatchObject({ status: 'applied' });
    expect(events).toEqual([]);
    expect((await storedOrder(order)).updatedAt).toEqual(updatedAt);
  });

  it('a refund over two tenders splits by payment id and records the lines once', async () => {
    const session = await openSession();
    const { order } = await sell(2, 'split');
    const command = refundFor(order, session);
    const result = await post(command);
    const payments = [...order.payments].sort((a, b) => Number(environment.decode(a.id)) - Number(environment.decode(b.id)));
    expect(result).toEqual({ id: command.id, status: 'applied', refund: {
      totalMinor: command.payload.totalMinor, byMethod: { cash: 500, external: command.payload.totalMinor - 500 },
      refunds: [
        { id: expect.any(String), paymentId: payments[0].id, totalMinor: 500, state: 'Settled' },
        { id: expect.any(String), paymentId: payments[1].id, totalMinor: command.payload.totalMinor - 500, state: 'Settled' },
      ],
    } });
    expect(Object.values(result.refund!.byMethod).reduce((sum, amount) => sum + amount, 0)).toBe(result.refund!.totalMinor);
    const after = await readOrder(order.id);
    expect(after.payments.find(payment => payment.id === payments[0].id)!.refunds).toEqual([expect.objectContaining({
      total: 500, shipping: order.shippingWithTax, lines: [{ orderLineId: order.lines[0].id, quantity: 2 }],
      metadata: expect.objectContaining({ tallyLines: [{ orderLineId: order.lines[0].id, quantity: 2 }] }),
    })]);
    expect(after.payments.find(payment => payment.id === payments[1].id)!.refunds).toEqual([expect.objectContaining({
      total: command.payload.totalMinor - 500, shipping: 0, lines: [],
      metadata: expect.objectContaining({ tallyMethod: 'external', tallyLines: [] }),
    })]);
  });

  it('the remainder can be refunded later, and no more', async () => {
    const session = await openSession();
    const { order } = await sell(2);
    const lines = [{ orderLineId: order.lines[0].id, quantity: 1, restock: true }];
    expect(await post(refundFor(order, session, { lines }))).toMatchObject({ status: 'applied' });
    expect(await post(refundFor(order, session, { lines }))).toMatchObject({ status: 'applied' });
    await refused(refundFor(order, session, { lines }), order.id, 'quantity_exceeds',
      'A refunded quantity is more than the line has left to refund', { lines: [{ orderLineId: lines[0].orderLineId, quantity: 1, refundableQuantity: 0 }] });
  });

  it('a whole line refunds its line total exactly, and partial refunds add up to it', async () => {
    const session = await openSession();
    const whole = (await sell(3, 'cash', 333)).order;
    const parts = (await sell(3, 'cash', 333)).order;
    expect(whole.lines[0].proratedLinePriceWithTax).not.toBe(3 * whole.lines[0].proratedUnitPriceWithTax);
    const T = whole.lines[0].proratedLinePriceWithTax;
    const old = 3 * whole.lines[0].proratedUnitPriceWithTax + whole.shippingWithTax;
    const server = T + whole.shippingWithTax;
    await refused(refundFor(whole, session, { totalMinor: old }), whole.id, 'amount_mismatch',
      `Refund total ${old} does not match the server's ${server}`, { expectedMinor: old, serverMinor: server });
    expect(await post(refundFor(whole, session))).toMatchObject({ status: 'applied', refund: { totalMinor: T + whole.shippingWithTax } });
    const P = parts.lines[0].proratedLinePriceWithTax;
    const lineId = parts.lines[0].id;
    const third = (refunded: number) => refundFor(parts, session, {
      lines: [{ orderLineId: lineId, quantity: 1, restock: true }], shippingMinor: 0,
    }, { [lineId]: refunded });
    expect(await post(third(0))).toMatchObject({ status: 'applied', refund: { totalMinor: Math.round(P / 3) } });
    expect(await post(third(1))).toMatchObject({ status: 'applied', refund: { totalMinor: Math.round(2 * P / 3) - Math.round(P / 3) } });
    expect(await post(third(2))).toMatchObject({ status: 'applied', refund: { totalMinor: P - Math.round(2 * P / 3) } });
    expect(Math.round(2 * P / 3) - Math.round(P / 3)).not.toBe(Math.round(P / 3));
    const after = await readOrder(parts.id);
    expect(after.payments.flatMap(payment => payment.refunds).reduce((sum, refund) => sum + refund.total, 0)).toBe(P);
  });

  // Money P1 (Fable money-path review, finding 1): a till line discount is stored as a negative Surcharge, not on the line.
  async function sellDiscounted(lines: Array<{ variantId: string; unitPriceMinor: number; discountMinor?: number; quantity?: number }>) {
    const command = { ...orderCommand(lines.map(line => ({ quantity: 1, ...line }))), version: 10 };
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    const paid = order.payments.reduce((sum, payment) => sum + payment.amount, 0);
    expect(paid).toBe(command.payload.totalMinor);
    return { order, paid };
  }
  async function sellBridged(offset: number) {
    const command = orderCommand([
      { variantId: variantIds.mug[0], unitPriceMinor: 1000, quantity: 1 },
      { variantId: variantIds.beans[0], unitPriceMinor: 500, quantity: 1 },
    ]);
    command.payload.totalMinor += offset;
    command.payload.subtotalMinor += offset;
    command.payload.display!.totalMinor += offset;
    command.payload.display!.subtotalMinor += offset;
    command.payload.display!.lines.at(-1)!.amountMinor += offset;
    command.payload.payments[0].amountMinor += offset;
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied', totalWarnings: [{ code: 'total_mismatch', bridgeMinor: offset }] });
    const order = await readOrder(result.serverRefs!.orderId);
    const paid = order.payments.reduce((sum, payment) => sum + payment.amount, 0);
    expect(paid).toBe(command.payload.totalMinor);
    const bridges = (await storedOrder(order)).surcharges.filter(surcharge => surcharge.sku === 'TALLY-ROUNDING');
    expect(bridges).toHaveLength(1);
    expect(bridges[0].priceWithTax).toBe(offset);
    expect(paid).toBe(order.lines.reduce((sum, line) => sum + line.proratedLinePriceWithTax, 0) + offset);
    return { order, paid };
  }
  const wholeLine = (order: ReadOrder, line: ReadOrder['lines'][number], session: { registerId: string; sessionId: string }, totalMinor: number) =>
    refundFor(order, session, { lines: [{ orderLineId: line.id, quantity: line.quantity, restock: true }], shippingMinor: 0, totalMinor });

  it('refunds a discounted line for what the customer paid, and the rest of the order stays refundable', async () => {
    const session = await openSession();
    const { order, paid } = await sellDiscounted([
      { variantId: variantIds.mug[0], unitPriceMinor: 1000, discountMinor: 200 },
      { variantId: variantIds.beans[0], unitPriceMinor: 500 },
    ]);
    const a = order.lines.find(line => line.productVariant.id === variantIds.mug[0])!;
    const b = order.lines.find(line => line.productVariant.id === variantIds.beans[0])!;
    const paidForA = paid - b.proratedLinePriceWithTax;
    expect(await post(wholeLine(order, a, session, paidForA))).toMatchObject({ status: 'applied', refund: { totalMinor: paidForA } });
    expect(await post(wholeLine(order, b, session, b.proratedLinePriceWithTax)))
      .toMatchObject({ status: 'applied', refund: { totalMinor: b.proratedLinePriceWithTax } });
    const refunds = (await readOrder(order.id)).payments.flatMap(payment => payment.refunds).filter(refund => refund.state !== 'Failed');
    expect(refunds.reduce((sum, refund) => sum + refund.total, 0)).toBe(paid);
  });

  it('a single discounted line refunds in full for the amount paid', async () => {
    const session = await openSession();
    const { order, paid } = await sellDiscounted([{ variantId: variantIds.mug[0], unitPriceMinor: 1000, discountMinor: 200 }]);
    expect(await post(wholeLine(order, order.lines[0], session, paid))).toMatchObject({ status: 'applied', refund: { totalMinor: paid } });
  });

  // #460: refunds of part of a line, each sent at the plugin's share of the discounted total.
  const partOf = (order: ReadOrder, line: ReadOrder['lines'][number], session: { registerId: string; sessionId: string }, quantity: number, totalMinor: number) =>
    refundFor(order, session, { lines: [{ orderLineId: line.id, quantity, restock: true }], shippingMinor: 0, totalMinor });
  const storedOrder = (order: ReadOrder) => connection.rawConnection.getRepository(Order)
    .findOneOrFail({ where: { id: environment.decode(order.id) }, relations: ['surcharges'] });
  // An order sold before #460: its snapshot rewritten to the old {display, taxByRate} shape, with no lineDiscounts.
  async function unlink(order: ReadOrder) {
    const { lineDiscounts, totalMinor, ...old } = JSON.parse((await storedOrder(order)).customFields.tallySnapshot!);
    expect(lineDiscounts).toBeDefined();
    expect(totalMinor).toBeDefined();
    expect(Object.keys(old)).toEqual(['display', 'taxByRate']);
    await connection.rawConnection.getRepository(Order).update(environment.decode(order.id), { customFields: { tallySnapshot: JSON.stringify(old) } });
  }

  it('a sale with a negative rounding bridge refunds in full for the amount paid', async () => {
    const session = await openSession();
    const { order, paid } = await sellBridged(-2);
    const a = order.lines.find(line => line.productVariant.id === variantIds.mug[0])!;
    const b = order.lines.find(line => line.productVariant.id === variantIds.beans[0])!;
    const B = b.proratedLinePriceWithTax;
    expect(await post(wholeLine(order, a, session, a.proratedLinePriceWithTax))).toMatchObject({ status: 'applied' });
    await refused(wholeLine(order, b, session, B), order.id, 'amount_mismatch',
      `Refund total ${B} does not match the server's ${B - 2}`, { expectedMinor: B, serverMinor: B - 2 });
    expect(await post(wholeLine(order, b, session, B - 2))).toMatchObject({ status: 'applied', refund: { totalMinor: B - 2 } });
    const refunds = (await readOrder(order.id)).payments.flatMap(payment => payment.refunds).filter(refund => refund.state !== 'Failed');
    expect(refunds.reduce((sum, refund) => sum + refund.total, 0)).toBe(paid);
  });

  it('a sale with a negative rounding bridge refunds in one go for the amount paid', async () => {
    const session = await openSession();
    const { order, paid } = await sellBridged(-2);
    expect(await post(refundFor(order, session, { shippingMinor: 0, totalMinor: paid })))
      .toMatchObject({ status: 'applied', refund: { totalMinor: paid } });
  });

  it('a sale with a positive rounding bridge refunds in full for the amount paid', async () => {
    const session = await openSession();
    const { order, paid } = await sellBridged(3);
    expect(await post(refundFor(order, session, { shippingMinor: 0, totalMinor: paid })))
      .toMatchObject({ status: 'applied', refund: { totalMinor: paid } });
  });

  it('a partial refund of a bridged order is priced on its lines alone', async () => {
    const session = await openSession();
    const { order } = await sellBridged(-2);
    const a = order.lines.find(line => line.productVariant.id === variantIds.mug[0])!;
    expect(await post(wholeLine(order, a, session, a.proratedLinePriceWithTax)))
      .toMatchObject({ status: 'applied', refund: { totalMinor: a.proratedLinePriceWithTax } });
  });

  it('a partial quantity of a discounted line refunds its share of what was paid', async () => {
    const session = await openSession();
    const { order, paid } = await sellDiscounted([{ variantId: variantIds.mug[0], unitPriceMinor: 1000, discountMinor: 200, quantity: 3 }]);
    const line = order.lines[0];
    expect(line.proratedLinePriceWithTax).toBeGreaterThan(paid);
    const first = Math.round(paid / 3);
    expect(await post(partOf(order, line, session, 1, first))).toMatchObject({ status: 'applied', refund: { totalMinor: first } });
    expect(await post(partOf(order, line, session, 2, paid - first))).toMatchObject({ status: 'applied', refund: { totalMinor: paid - first } });
    const refunds = (await readOrder(order.id)).payments.flatMap(payment => payment.refunds).filter(refund => refund.state !== 'Failed');
    expect(refunds.reduce((sum, refund) => sum + refund.total, 0)).toBe(paid);
  });

  it('the snapshot links each discount surcharge to its line, and an order with no discounts has an empty link map', async () => {
    const { order } = await sellDiscounted([
      { variantId: variantIds.mug[0], unitPriceMinor: 1000, discountMinor: 200 },
      { variantId: variantIds.beans[0], unitPriceMinor: 500 },
    ]);
    const a = order.lines.find(line => line.productVariant.id === variantIds.mug[0])!;
    const stored = await storedOrder(order);
    const discounts = stored.surcharges.filter(surcharge => surcharge.sku === 'TALLY-DISCOUNT');
    expect(discounts).toHaveLength(1);
    expect(JSON.parse(stored.customFields.tallySnapshot!).lineDiscounts).toEqual({ [environment.decode(a.id)]: String(discounts[0].id) });
    const plain = (await sellDiscounted([{ variantId: variantIds.mug[0], unitPriceMinor: 1000 }])).order;
    expect(JSON.parse((await storedOrder(plain)).customFields.tallySnapshot!).lineDiscounts).toEqual({});
  });

  it('a linked order whose snapshot leaves a discount unnamed refuses the refund, whole or by line', async () => {
    const session = await openSession();
    const { order, paid } = await sellDiscounted([
      { variantId: variantIds.mug[0], unitPriceMinor: 1000, discountMinor: 200 },
      { variantId: variantIds.beans[0], unitPriceMinor: 500, discountMinor: 100 },
    ]);
    const a = order.lines.find(line => line.productVariant.id === variantIds.mug[0])!;
    const b = order.lines.find(line => line.productVariant.id === variantIds.beans[0])!;
    const stored = await storedOrder(order);
    const snapshot = JSON.parse(stored.customFields.tallySnapshot!);
    expect(stored.surcharges.filter(surcharge => surcharge.sku === 'TALLY-DISCOUNT')).toHaveLength(2);
    expect(Object.keys(snapshot.lineDiscounts)).toHaveLength(2);
    const firstId = environment.decode(a.id);
    snapshot.lineDiscounts = { [firstId]: snapshot.lineDiscounts[firstId] };
    await connection.rawConnection.getRepository(Order).update(environment.decode(order.id), {
      customFields: { tallySnapshot: JSON.stringify(snapshot) },
    });
    await refused(refundFor(order, session, { shippingMinor: 0, totalMinor: paid }), order.id,
      'discount_unlinked', REFUND_DISCOUNT_UNLINKED_MESSAGE);
    await refused(wholeLine(order, b, session, b.proratedLinePriceWithTax), order.id, 'discount_unlinked', REFUND_DISCOUNT_UNLINKED_MESSAGE);
  });

  it('a legacy order with an unlinked discount refuses one line, and refunds everything left for what was paid', async () => {
    const session = await openSession();
    const { order, paid } = await sellDiscounted([
      { variantId: variantIds.mug[0], unitPriceMinor: 1000, discountMinor: 200 },
      { variantId: variantIds.beans[0], unitPriceMinor: 500 },
    ]);
    await unlink(order);
    const a = order.lines.find(line => line.productVariant.id === variantIds.mug[0])!;
    // Sent at the undiscounted line price, as today's till does: before #460 this refunded more than was paid.
    await refused(wholeLine(order, a, session, a.proratedLinePriceWithTax), order.id, 'discount_unlinked', REFUND_DISCOUNT_UNLINKED_MESSAGE);
    expect(await post(refundFor(order, session, { shippingMinor: 0, totalMinor: paid })))
      .toMatchObject({ status: 'applied', refund: { totalMinor: paid } });
  });

  it('a legacy one-line discounted order refunds its line in parts for what was paid', async () => {
    const session = await openSession();
    const { order, paid } = await sellDiscounted([{ variantId: variantIds.mug[0], unitPriceMinor: 1000, discountMinor: 200, quantity: 2 }]);
    await unlink(order);
    const line = order.lines[0];
    const first = Math.round(paid / 2);
    expect(await post(partOf(order, line, session, 1, first))).toMatchObject({ status: 'applied', refund: { totalMinor: first } });
    expect(await post(partOf(order, line, session, 1, paid - first))).toMatchObject({ status: 'applied', refund: { totalMinor: paid - first } });
  });

  it('a legacy two-line order with no discount refunds one line at its line total', async () => {
    const session = await openSession();
    const { order } = await sellDiscounted([
      { variantId: variantIds.mug[0], unitPriceMinor: 1000 },
      { variantId: variantIds.beans[0], unitPriceMinor: 500 },
    ]);
    await unlink(order);
    const a = order.lines.find(line => line.productVariant.id === variantIds.mug[0])!;
    expect(await post(wholeLine(order, a, session, a.proratedLinePriceWithTax)))
      .toMatchObject({ status: 'applied', refund: { totalMinor: a.proratedLinePriceWithTax } });
  });

  it('refusals name the contract code, and only the final ones are stored', async () => {
    const session = await openSession();
    const { order, clientOrderId } = await sell(2);
    const lines = [{ orderLineId: order.lines[0].id, quantity: 1, restock: true }];
    const command = refundFor(order, session, { lines });
    await refused(command, order.id, 'forbidden', 'TallyPosRefund is required to refund', undefined, seller);
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
    expect(await post(refundFor(order, session, { lines }))).toMatchObject({ status: 'applied' });
    const unknown = randomUUID();
    await refused(refundFor(order, session, { lines, sessionId: unknown }), order.id, 'no_open_session',
      `Session ${unknown} is not open on register ${session.registerId}`, { sessionId: unknown });
    const closed = await openSession();
    expect(await post(envelope('register.session.transition', {
      sessionId: closed.sessionId, status: 'closed', at: new Date().toISOString(),
    }))).toMatchObject({ status: 'applied' });
    await refused(refundFor(order, closed, { lines }), order.id, 'no_open_session',
      `Session ${closed.sessionId} is not open on register ${closed.registerId}`, { sessionId: closed.sessionId });
    const unknownOrder = environment.encode(2147483647);
    await refused(refundFor(order, session, { lines, orderId: unknownOrder }), order.id, 'invalid_payload',
      `orderId: no order ${unknownOrder} in this channel`);
    await refused(refundFor(order, session, { lines, clientOrderId: randomUUID() }), order.id, 'invalid_payload',
      `clientOrderId: order ${order.id} is ${clientOrderId}`);
    const { order: nonTill } = await sell(1);
    await connection.rawConnection.getRepository(Order).update(environment.decode(nonTill.id), { customFields: { tallyClientOrderId: null } });
    await refused(refundFor(nonTill, session), nonTill.id, 'not_till_order', `Order ${nonTill.id} was not taken at a till`);
    await refused(refundFor(order, session, { lines: [{ ...lines[0], quantity: 3 }] }), order.id, 'quantity_exceeds',
      'A refunded quantity is more than the line has left to refund', { lines: [{ orderLineId: lines[0].orderLineId, quantity: 3, refundableQuantity: 1 }] });
    const server = order.lines[0].proratedUnitPriceWithTax;
    await refused(refundFor(order, session, { lines, totalMinor: server + 1 }), order.id, 'amount_mismatch',
      `Refund total ${server + 1} does not match the server's ${server}`, { expectedMinor: server + 1, serverMinor: server });
    await refused(refundFor(order, session, { lines: [], shippingMinor: 0, adjustmentMinor: 0 }), order.id, 'nothing_to_refund', 'Nothing to refund');
    await refused({ ...refundFor(order, session, { lines }), version: 6 }, order.id, 'unsupported_version',
      'order.refund version 6 is not supported; this server supports 1, 2, 3, 4, 5', { orderRefund: 5 });
  });

  it('a till sale an administrator cancelled is refused order_state, and a replay is refused the same', async () => {
    const session = await openSession();
    const { order, clientOrderId } = await sell(1);
    const { cancelOrder } = await adminClient.query<{ cancelOrder: { id: string; state: string } }>(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { ... on Order { id state } ... on ErrorResult { errorCode message } }
    }`), { input: { orderId: order.id, lines: [{ orderLineId: order.lines[0].id, quantity: 1 }], reason: 'Back office' } });
    expect(cancelOrder).toEqual({ id: order.id, state: 'Cancelled' });
    const stored = await connection.rawConnection.getRepository(Order).findOneByOrFail({ id: environment.decode(order.id) });
    expect([stored.state, stored.customFields.tallyClientOrderId]).toEqual(['Cancelled', clientOrderId]);
    const stock = (await readOrder(order.id)).lines[0].productVariant.stockOnHand;
    const command = refundFor(order, session);
    for (let attempt = 0; attempt < 2; attempt++) {
      await refused(command, order.id, 'order_state', `Order ${order.id} is Cancelled and cannot be refunded`, { state: 'Cancelled' });
    }
    expect((await readOrder(order.id)).lines[0].productVariant.stockOnHand).toBe(stock);
  });

  it('a line from another order is refused invalid_payload', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const { order: other } = await sell(1);
    const foreign = other.lines[0].id;
    await refused(refundFor(order, session, { lines: [{ orderLineId: foreign, quantity: 1, restock: true }], totalMinor: order.lines[0].proratedUnitPriceWithTax }),
      order.id, 'invalid_payload', `lines[0].orderLineId: no line ${foreign} on order ${order.id}`);
  });

  it('shipping beyond what is refundable is refused amount_mismatch', async () => {
    const session = await openSession();
    const { order } = await sell(2);
    expect(order.shippingWithTax).toBe(0);
    const command = refundFor(order, session, { lines: [{ orderLineId: order.lines[0].id, quantity: 1, restock: true }], shippingMinor: 100 });
    const t = Math.round(order.lines[0].proratedLinePriceWithTax / 2) + 100;
    expect(command.payload.totalMinor).toBe(t);
    expect(t).toBeLessThan(order.payments.reduce((sum, payment) => sum + payment.amount, 0));
    await refused(command, order.id, 'amount_mismatch', `Refund total ${t} does not match the server's ${t}`, { expectedMinor: t, serverMinor: t });
  });

  it('a refund above the paid remainder is refused amount_mismatch at the remainder', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const paid = order.payments.reduce((sum, payment) => sum + payment.amount, 0);
    const command = refundFor(order, session, { adjustmentMinor: 1 });
    expect(command.payload.totalMinor).toBe(paid + 1);
    await refused(command, order.id, 'amount_mismatch', `Refund total ${paid + 1} does not match the server's ${paid}`,
      { expectedMinor: paid + 1, serverMinor: paid });
  });

  it('a refund whose lines net to zero is refused nothing_to_refund', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const line = order.lines[0];
    await refused(refundFor(order, session, { shippingMinor: 0, adjustmentMinor: -line.proratedLinePriceWithTax, totalMinor: 0 }),
      order.id, 'nothing_to_refund', 'Nothing to refund');
  });

  it('a till refund cannot take money already refunded outside the till', async () => {
    const session = await openSession();
    const { order } = await sell(2);
    const { refundOrder } = await adminClient.query<{ refundOrder: { total: number; state: string } }>(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { id total state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId: order.payments[0].id, amount: 1000, shipping: 0, adjustment: 0, reason: 'Back office' } });
    expect(refundOrder).toMatchObject({ total: 1000, state: 'Settled' });
    const full = order.lines[0].quantity * order.lines[0].proratedUnitPriceWithTax + order.shippingWithTax;
    expect(full).toBeGreaterThan(order.payments[0].amount - 1000);
    await refused(refundFor(order, session), order.id, 'amount_mismatch',
      `Refund total ${full} does not match the server's ${order.payments[0].amount - 1000}`,
      { expectedMinor: full, serverMinor: order.payments[0].amount - 1000 });
  });

  it('a second command with an applied clientRefundId is refused, and a Failed refund frees it', async () => {
    const session = await openSession();
    const { order } = await sell(2);
    const lines = [{ orderLineId: order.lines[0].id, quantity: 1, restock: false }];
    const first = refundFor(order, session, { lines });
    const result = await post(first);
    expect(result).toMatchObject({ status: 'applied' });
    const refundId = result.refund!.refunds[0].id;
    const again = refundFor(order, session, { clientRefundId: first.payload.clientRefundId, lines }, { [order.lines[0].id]: 1 });
    await refused(again, order.id, 'invalid_payload', `clientRefundId: ${first.payload.clientRefundId} is already refund ${refundId}`);
    await connection.rawConnection.getRepository(Refund).update(environment.decode(refundId), { state: 'Failed' });
    const retry = refundFor(order, session, { clientRefundId: first.payload.clientRefundId, lines }, {});
    expect(await post(retry)).toMatchObject({ status: 'applied' });
  });

  it('a restock returns only units not already returned, whoever cancelled them', async () => {
    const session = await openSession();
    {
      const { order } = await sell(3);
      const stock = order.lines[0].productVariant.stockOnHand;
      const result = await post(refundFor(order, session, {
        lines: [{ orderLineId: order.lines[0].id, quantity: 1, restock: true }], shippingMinor: 0,
      }));
      expect(result).toMatchObject({ status: 'applied' });
      const after = await readOrder(order.id);
      expect(after.lines[0].productVariant.stockOnHand).toBe(stock + 1);
      const refundId = result.refund!.refunds[0].id;
      await connection.rawConnection.getRepository(Refund).update(environment.decode(refundId), { state: 'Failed' });
      expect(await post(refundFor(after, session))).toMatchObject({ status: 'applied' });
      expect((await readOrder(order.id)).lines[0].productVariant.stockOnHand).toBe(stock + 3);
    }
    {
      const { order } = await sell(3);
      const stock = order.lines[0].productVariant.stockOnHand;
      const { cancelOrder } = await adminClient.query<{ cancelOrder: { id: string } }>(parse(`mutation Cancel($input: CancelOrderInput!) {
        cancelOrder(input: $input) { ... on Order { id } ... on ErrorResult { errorCode message } }
      }`), { input: { orderId: order.id, lines: [{ orderLineId: order.lines[0].id, quantity: 1 }], reason: 'Back office' } });
      expect(cancelOrder).toMatchObject({ id: order.id });
      const after = await readOrder(order.id);
      expect(after.lines[0].productVariant.stockOnHand).toBe(stock + 1);
      expect(await post(refundFor(after, session))).toMatchObject({ status: 'applied' });
      expect((await readOrder(order.id)).lines[0].productVariant.stockOnHand).toBe(stock + 3);
    }
  });

  // Three tills, because one till's refunds are already serialised by the register's advisory lock; only separate registers reach the order-row lock.
  it('three whole-order refunds sent at once from three tills: one applies, the rest are refused, and no more than was paid leaves', async () => {
    const sessions = [await openSession(), await openSession(), await openSession()];
    const { order } = await sell(2);
    const paid = order.payments.reduce((sum, payment) => sum + payment.amount, 0);
    const results = await Promise.all(sessions.map(session => post(refundFor(order, session)))) as Array<{ status: string; error?: { code: string } }>;
    expect(results.filter(result => result.status === 'applied')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected').map(result => result.error?.code)).toEqual(['quantity_exceeds', 'quantity_exceeds']);
    const refunded = (await readOrder(order.id)).payments.flatMap(payment => payment.refunds)
      .filter(refund => refund.state !== 'Failed').reduce((sum, refund) => sum + refund.total, 0);
    expect(refunded).toBe(paid);
  });

  async function refundedItemsAndTotal(orderId: string) {
    const refunds = (await readOrder(orderId)).payments.flatMap(payment => payment.refunds)
      .filter(refund => refund.state !== 'Failed');
    const items = refunds.flatMap(refund => refund.lines).reduce((sum, line) => sum + line.quantity, 0);
    const total = refunds.reduce((sum, refund) => sum + refund.total, 0);
    return { items, total };
  }

  const refundIds = (order: ReadOrder) => order.payments.flatMap(payment => payment.refunds.map(refund => refund.id));
  function refundV5(order: ReadOrder, session: Awaited<ReturnType<typeof openSession>>, quantity = 1, before = 0) {
    const orderLineId = order.lines[0].id;
    const command = refundFor(order, session, { lines: [{ orderLineId, quantity, restock: true }], shippingMinor: 0 }, { [orderLineId]: before });
    return { ...command, version: 5, payload: { ...command.payload, seenRefundIds: refundIds(order) } };
  }
  const changed = (id: string) => `Order ${id} has a refund that the till had not seen; nothing was refunded`;

  it('#1495 row 1: two tills read the order, one refunds an item, then the other refunds the same item from its old view: the store pays once', async () => {
    const a = await openSession();
    const b = await openSession();
    const { order } = await sell(3);
    const line = order.lines[0];
    const first = await post(refundV5(order, a));
    const second = await post(refundV5(order, b));
    expect(second.error?.code).toBe('refunds_changed');
    const { items, total } = await refundedItemsAndTotal(order.id);
    const statuses = [first.status, second.status];
    expect({ items, total, statuses }).toEqual({ items: 1, total: line.proratedUnitPriceWithTax, statuses: ['applied', 'rejected'] });
  });

  it('#1495 row 2: the same with both refunds sent at once: the store pays once', async () => {
    const sessions = [await openSession(), await openSession()];
    const { order } = await sell(3);
    const line = order.lines[0];
    const results = await Promise.all(sessions.map(session => post(refundV5(order, session))));
    expect(results.find(result => result.status === 'rejected')?.error?.code).toBe('refunds_changed');
    const { items, total } = await refundedItemsAndTotal(order.id);
    const statuses = results.map(result => result.status).sort();
    expect({ items, total, statuses }).toEqual({ items: 1, total: line.proratedUnitPriceWithTax, statuses: ['applied', 'rejected'] });
  });

  it('#1495 row 3: a till that read the order after the first refund refunds the next item', async () => {
    const a = await openSession();
    const b = await openSession();
    const { order } = await sell(3);
    const line = order.lines[0];
    const first = await post(refundV5(order, a));
    const fresh = await readOrder(order.id);
    const second = await post(refundV5(fresh, b, 1, 1));
    const { items, total } = await refundedItemsAndTotal(order.id);
    const statuses = [first.status, second.status];
    expect({ items, total, statuses }).toEqual({ items: 2, total: 2 * line.proratedUnitPriceWithTax, statuses: ['applied', 'applied'] });
  });

  it('#1495 row 4: a new refund from the same till still has the old list', async () => {
    const session = await openSession();
    const { order } = await sell(3);
    expect(await post(refundV5(order, session))).toMatchObject({ status: 'applied' });
    await refused(refundV5(order, session), order.id, 'refunds_changed', changed(order.id));
    expect(await refundedItemsAndTotal(order.id)).toEqual({ items: 1, total: 1000 });
  });

  it('#1495 row 5: the dashboard refunded a mug after the till read the order', async () => {
    const { order } = await sell(3);
    const command = refundV5(order, await openSession());
    const { refundOrder } = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { total state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId: order.payments[0].id, amount: 1000, lines: [{ orderLineId: order.lines[0].id, quantity: 1 }],
      shipping: 0, adjustment: 0, reason: 'Back office' } });
    expect(refundOrder).toEqual({ total: 1000, state: 'Settled' });
    await refused(command, order.id, 'refunds_changed', changed(order.id));
    expect(await refundedItemsAndTotal(order.id)).toEqual({ items: 1, total: 1000 });
  });

  it('#1495 row 6: the same version 5 command is a duplicate', async () => {
    const { order } = await sell(3);
    const command = refundV5(order, await openSession());
    const result = await post(command);
    expect(result.status).toBe('applied');
    expect(await post(command)).toEqual({ ...result, status: 'duplicate' });
    expect(await refundedItemsAndTotal(order.id)).toEqual({ items: 1, total: 1000 });
  });

  it.each([
    { row: 9, name: 'the refund the till saw has since failed', seen: true, marked: false },
    { row: 10, name: 'an unseen failed refund without the mark is ignored', seen: false, marked: false },
    { row: 11, name: 'an unseen failed refund marked as final still counts', seen: false, marked: true },
  ])('#1495 row $row: $name', async ({ seen, marked }) => {
    const { order } = await sell(3);
    const first = await post(refundV5(order, await openSession()));
    expect(first.status).toBe('applied');
    const command = refundV5(seen ? await readOrder(order.id) : order, await openSession());
    expect(command.payload.seenRefundIds).toEqual(seen ? [first.refund!.refunds[0].id] : []);
    const refunds = connection.rawConnection.getRepository(Refund);
    const id = environment.decode(first.refund!.refunds[0].id);
    if (marked) {
      const { metadata } = await refunds.findOneByOrFail({ id });
      await refunds.update(id, { state: 'Failed', metadata: { ...metadata, tallyFailedObservedAt: new Date().toISOString() } as Refund['metadata'] });
      await refused(command, order.id, 'refunds_changed', changed(order.id));
      expect(await refundedItemsAndTotal(order.id)).toEqual({ items: 0, total: 0 });
    } else {
      await refunds.update(id, { state: 'Failed' });
      expect(await post(command)).toMatchObject({ status: 'applied' });
      expect(await refundedItemsAndTotal(order.id)).toEqual({ items: 1, total: 1000 });
    }
  });

  it('#1495 row 13: refunds_changed comes before quantity_exceeds', async () => {
    const { order } = await sell(2);
    expect(await post(refundV5(order, await openSession()))).toMatchObject({ status: 'applied' });
    await refused(refundV5(order, await openSession(), 2), order.id, 'refunds_changed', changed(order.id));
    expect(await refundedItemsAndTotal(order.id)).toEqual({ items: 1, total: 1000 });
  });

  it('#1495 row 14: a missing or invalid seenRefundIds stores and pays nothing', async () => {
    const { order } = await sell(2);
    const session = await openSession();
    const message = 'seenRefundIds: expected an array of at most 1000 non-empty strings of at most 64 characters';
    const nul = ['a\u0000b'];
    for (const seenRefundIds of [undefined, null, 'x', {}, [1], [''], ['x'.repeat(65)], nul, Array(1001).fill('x')]) {
      const command = refundV5(order, session);
      expect(await post({ ...command, payload: { ...command.payload, seenRefundIds } })).toEqual({
        id: command.id, status: 'rejected', error: { code: 'invalid_payload',
          message: seenRefundIds === nul ? 'payload.seenRefundIds.0: must not contain U+0000' : message },
      });
      expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toBeNull();
    }
    expect(refundIds(await readOrder(order.id))).toEqual([]);
  });

  it('#1495 row 14b: 1000 entries can include repeated, unknown and undecodable ids', async () => {
    const { order } = await sell(3);
    const first = await post(refundV5(order, await openSession()));
    expect(first.status).toBe('applied');
    const command = refundV5(await readOrder(order.id), await openSession());
    const id = first.refund!.refunds[0].id;
    command.payload.seenRefundIds.push(id, environment.encode(2147483647), ...Array(997).fill('x'));
    expect(command.payload.seenRefundIds).toHaveLength(1000);
    expect(await post(command)).toMatchObject({ status: 'applied' });
    expect(await refundedItemsAndTotal(order.id)).toEqual({ items: 2, total: 2000 });
  });

  it.each([1, 2, 3, 4])('#1495 row 15: paying twice from an old view is a known limit of an older till (v%i)', async version => {
    const { order } = await sell(3);
    const lines = [{ orderLineId: order.lines[0].id, quantity: 1, restock: true }];
    for (const session of [await openSession(), await openSession()]) {
      expect(await post({ ...refundFor(order, session, { lines, shippingMinor: 0 }), version })).toMatchObject({ status: 'applied' });
    }
    expect(await refundedItemsAndTotal(order.id)).toEqual({ items: 2, total: 2000 });
  });

  it.each([1, 4])('#1495 row 15b: seenRefundIds is unknown in version %i', async version => {
    const { order } = await sell(2);
    const command = { ...refundV5(order, await openSession()), version };
    expect(await post(command)).toEqual({ id: command.id, status: 'rejected',
      error: { code: 'invalid_payload', message: `seenRefundIds: unknown field for order.refund version ${version}` } });
    expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toBeNull();
    expect(refundIds(await readOrder(order.id))).toEqual([]);
  });

  it('/info advertises order.refund 1, 2, 3, 4 and 5', async () => {
    const response = await fetch(`${base}/tally/v1/info`, { headers: headers(refunder) });
    expect(response.status).toBe(200);
    expect((await response.json()).contracts['order.refund']).toEqual([1, 2, 3, 4, 5]);
  });

  describe('refunds in register figures', () => {
    // 4.3c: a reply carries expected cash only for a holder of ApproveTallyPosVariance, so these tests post as one.
    const seen = (command: unknown) => post(command, auditor);
    it('a cash refund lowers the live expected cash of the session that made it', async () => {
      const session = { registerId: randomUUID(), sessionId: randomUUID() };
      const countedFloatMinor = 10000;
      expect(await seen(envelope('register.session.open', {
        ...session, openedAt: new Date().toISOString(), countedFloatMinor,
      }))).toMatchObject({ status: 'applied' });
      const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }],
        undefined, undefined, { sessionId: session.sessionId });
      const sold = await seen(sale);
      expect(sold).toMatchObject({ status: 'applied' });
      const order = await readOrder(sold.serverRefs!.orderId);
      const refund = refundFor(order, session, { destination: 'cash' });
      expect(await seen(refund)).toMatchObject({ status: 'applied' });
      const result = await seen(envelope('register.session.transition', {
        sessionId: session.sessionId, status: 'open', at: new Date().toISOString(),
      }));
      expect(result).toMatchObject({ status: 'applied' });
      expect(result.register!.session!.expected).toEqual({ cash: countedFloatMinor + sale.payload.totalMinor - refund.payload.totalMinor });
      expect(result.register!.session).not.toHaveProperty('refundsTotalMinor');
    });

    it('an original-method external refund lowers external, not cash, and a refund counts in the refunding session only', async () => {
      const sessionA = await openSession();
      const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }],
        undefined, undefined, { sessionId: sessionA.sessionId });
      sale.payload.payments = [{ clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: sale.payload.totalMinor }];
      const sold = await seen(sale);
      expect(sold).toMatchObject({ status: 'applied' });
      const order = await readOrder(sold.serverRefs!.orderId);
      expect(await seen(envelope('register.session.transition', {
        sessionId: sessionA.sessionId, status: 'closed', at: new Date().toISOString(),
      }))).toMatchObject({ status: 'applied' });
      const sessionB = await openSession();
      const refund = refundFor(order, sessionB, { destination: 'original_method' });
      expect(await seen(refund)).toMatchObject({ status: 'applied' });
      const result = await seen(envelope('register.session.transition', {
        sessionId: sessionB.sessionId, status: 'open', at: new Date().toISOString(),
      }));
      expect(result).toMatchObject({ status: 'applied' });
      expect(result.register!.session!.expected).toEqual({ cash: 0, external: -refund.payload.totalMinor });
    });

    it('the closure expected counts the session refunds, and the counters carry perpetualRefundsTotalMinor', async () => {
      const session = { registerId: randomUUID(), sessionId: randomUUID() };
      const countedFloatMinor = 10000;
      const openedAt = new Date().toISOString();
      expect(await seen(envelope('register.session.open', { ...session, openedAt, countedFloatMinor })))
        .toMatchObject({ status: 'applied' });
      const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }],
        undefined, undefined, { sessionId: session.sessionId });
      const sold = await seen(sale);
      expect(sold).toMatchObject({ status: 'applied' });
      const order = await readOrder(sold.serverRefs!.orderId);
      const refund = refundFor(order, session, { destination: 'cash' });
      expect(await seen(refund)).toMatchObject({ status: 'applied' });
      const expectedCash = countedFloatMinor + sale.payload.totalMinor - refund.payload.totalMinor;
      const result = await seen(envelope('register.closure.submit', {
        ...session, closureId: randomUUID(), number: 1, openedAt, closedAt: new Date().toISOString(),
        tillExpected: { cash: expectedCash }, counted: { cash: expectedCash },
        periodSalesTotalMinor: sale.payload.totalMinor, periodRefundsTotalMinor: refund.payload.totalMinor,
        perpetualSalesTotalMinor: sale.payload.totalMinor, perpetualRefundsTotalMinor: 123,
        unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.9.1',
        orderIds: [sale.payload.clientOrderId], movementIds: [],
      }));
      expect(result).toMatchObject({ status: 'applied' });
      expect(result.register!.closure!.expected!.cash).toBe(expectedCash);
      expect(result.register!.counters!.perpetualRefundsTotalMinor).toBe(123);
    });

    it('a Failed refund leaves the session figures', async () => {
      const session = { registerId: randomUUID(), sessionId: randomUUID() };
      const countedFloatMinor = 10000;
      expect(await seen(envelope('register.session.open', {
        ...session, openedAt: new Date().toISOString(), countedFloatMinor,
      }))).toMatchObject({ status: 'applied' });
      const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }],
        undefined, undefined, { sessionId: session.sessionId });
      const sold = await seen(sale);
      expect(sold).toMatchObject({ status: 'applied' });
      const order = await readOrder(sold.serverRefs!.orderId);
      const refund = await seen(refundFor(order, session, { destination: 'cash' }));
      expect(refund).toMatchObject({ status: 'applied' });
      const refundId = refund.refund!.refunds[0].id;
      await connection.rawConnection.getRepository(Refund).update(environment.decode(refundId), { state: 'Failed' });
      const result = await seen(envelope('register.session.transition', {
        sessionId: session.sessionId, status: 'open', at: new Date().toISOString(),
      }));
      expect(result).toMatchObject({ status: 'applied' });
      expect(result.register!.session!.expected).toEqual({ cash: countedFloatMinor + sale.payload.totalMinor });
    });
  });

  // 3.2a-2 (p): last in the file, since the methods it creates change where later cash sales are recorded.
  it('(p) a split sale under card-terminal and cash refunds to both, each by its tender method', async () => {
    for (const [code, name, tender] of [['card-terminal', 'Card terminal', 'card'], ['cash', 'Cash', 'cash']]) {
      await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
        code, enabled: true, handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: tender }] },
        checker: { code: 'tally-pos', arguments: [] }, translations: [{ languageCode: 'en', name, description: '' }] } });
    }
    const session = await openSession();
    const command = { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }]), version: 10 };
    // The vendored OrderCreatePayment type has no methodId yet.
    (command.payload as { payments: unknown[] }).payments = [
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', methodId: 'card-terminal', amountMinor: command.payload.totalMinor - 500 },
      { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 500 },
    ];
    const sold = await post(command);
    expect(sold).toMatchObject({ status: 'applied' });
    const order = await readOrder(sold.serverRefs!.orderId);
    const payments = [...order.payments].sort((a, b) => Number(environment.decode(a.id)) - Number(environment.decode(b.id)));
    expect(payments.map(payment => payment.method)).toEqual(['card-terminal', 'cash']);
    const refund = refundFor(order, session);
    const result = await post(refund);
    expect(result).toEqual({ id: refund.id, status: 'applied', refund: {
      totalMinor: refund.payload.totalMinor, byMethod: { external: refund.payload.totalMinor - 500, cash: 500 },
      refunds: [
        { id: expect.any(String), paymentId: payments[0].id, totalMinor: refund.payload.totalMinor - 500, state: 'Settled' },
        { id: expect.any(String), paymentId: payments[1].id, totalMinor: 500, state: 'Settled' },
      ],
    } });
    const after = await readOrder(order.id);
    expect(payments.map(({ id }) => after.payments.find(payment => payment.id === id)!.refunds.map(item => item.metadata.tallyMethod)))
      .toEqual([['external'], ['cash']]);
  });

  // 3.2a-2 review (s): Vendure refunds only under an enabled method, so a disabled one is refused before any refund.
  it('(s) a refund reaching a disabled Tally method is payment_method_disabled with nothing paid, and applies once enabled', async () => {
    const { createPaymentMethod } = await adminClient.query<{ createPaymentMethod: { id: string } }>(parse(`
      mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'voucher-card', enabled: true, handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
      checker: { code: 'tally-pos', arguments: [] }, translations: [{ languageCode: 'en', name: 'Voucher card', description: '' }] } });
    const enable = (enabled: boolean) => adminClient.query(parse(`mutation Update($input: UpdatePaymentMethodInput!) {
      updatePaymentMethod(input: $input) { id } }`), { input: { id: createPaymentMethod.id, enabled } });
    const session = await openSession();
    const command = { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }]), version: 10 };
    // Tenders are refunded in payment id order, so voucher-card's comes second and cash's refund must roll back with it.
    (command.payload as { payments: unknown[] }).payments = [
      { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 500 },
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', methodId: 'voucher-card', amountMinor: command.payload.totalMinor - 500 },
    ];
    const sold = await post(command);
    expect(sold).toMatchObject({ status: 'applied' });
    const order = await readOrder(sold.serverRefs!.orderId);
    const payments = [...order.payments].sort((a, b) => Number(environment.decode(a.id)) - Number(environment.decode(b.id)));
    expect(payments.map(payment => payment.method)).toEqual(['cash', 'voucher-card']);
    await enable(false);
    const createRefund = vi.spyOn(server.app.get(PaymentService), 'createRefund');
    try {
      const refund = refundFor(order, session);
      await refused(refund, order.id, 'payment_method_disabled',
        'Payment method voucher-card is disabled; enable it in the store, then refund again', { paymentId: payments[1].id, method: 'voucher-card' });
      expect(await connection.rawConnection.getRepository(Refund).countBy({ paymentId: In(payments.map(({ id }) => environment.decode(id))) })).toBe(0);
      // #601: the refusal comes before any tender is refunded.
      expect(createRefund).not.toHaveBeenCalled();
    } finally {
      createRefund.mockRestore();
      await enable(true);
    }
    const retry = refundFor(order, session);
    expect(await post(retry)).toEqual({ id: retry.id, status: 'applied', refund: {
      totalMinor: retry.payload.totalMinor, byMethod: { cash: 500, external: retry.payload.totalMinor - 500 },
      refunds: [
        { id: expect.any(String), paymentId: payments[0].id, totalMinor: 500, state: 'Settled' },
        { id: expect.any(String), paymentId: payments[1].id, totalMinor: retry.payload.totalMinor - 500, state: 'Settled' },
      ],
    } });
  });

  // 3.2a-2 fix 2: Vendure resolves a code to an arbitrary one of two enabled methods, and a deleted method leaves no row.
  const createMethod = async (code: string, handler: string) => (await adminClient.query<{ createPaymentMethod: { id: string } }>(parse(`
    mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: { code, enabled: true,
    handler: handler === 'tally-pos' ? { code: handler, arguments: [{ name: 'tender', value: 'card' }] } : { code: handler, arguments: [{ name: 'automaticSettle', value: 'true' }] },
    ...(handler === 'tally-pos' ? { checker: { code: 'tally-pos', arguments: [] } } : {}), translations: [{ languageCode: 'en', name: code, description: '' }] } })).createPaymentMethod.id;
  const removeMethod = (id: string) => adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id, force: true) { result } }'), { id });
  async function sellUnder(methodId: string) {
    const command = { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]), version: 10 };
    const tender = { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', methodId, amountMinor: command.payload.totalMinor };
    (command.payload as { payments: unknown[] }).payments = [tender];
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    const payment = await connection.rawConnection.getRepository(Payment).findOneByOrFail({ id: environment.decode(order.payments[0].id) });
    return { result, order, payment, fallback: (reason: string) => ({ code: 'payment_method_fallback', clientPaymentId: tender.clientPaymentId, methodId, reason }) };
  }
  const refundRows = (order: ReadOrder) => connection.rawConnection.getRepository(Refund)
    .countBy({ paymentId: In(order.payments.map(({ id }) => environment.decode(id))) });

  it('(w) a code a Tally and a non-Tally method share is never listed or charged, and its earlier sale\'s refund is refused', async () => {
    const tally = await createMethod('dup', 'tally-pos');
    const session = await openSession();
    const first = await sellUnder('dup');
    expect(first.payment.method).toBe('dup');
    const other = await createMethod('dup', 'dummy-payment-handler');
    try {
      const info = await (await fetch(`${base}/tally/v1/info`, { headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` } })).json();
      expect(info.paymentMethods.map((method: { code: string }) => method.code)).toEqual(['card-terminal', 'cash', 'voucher-card']);
      const second = await sellUnder('dup');
      expect(second.result.warnings).toEqual([second.fallback('duplicate_code')]);
      // The dummy handler always sets a transactionId; the Tally handler never does.
      expect([second.payment.method, second.payment.transactionId, second.payment.metadata.tender.methodId]).toEqual(['tally-pos', null, 'dup']);
      await refused(refundFor(first.order, session), first.order.id, 'payment_method_unavailable',
        'Payment method dup shares its code with another payment method in this channel; give one a unique code, then refund again',
        { paymentId: first.order.payments[0].id, method: 'dup' });
      expect(await refundRows(first.order)).toBe(0);
    } finally {
      await removeMethod(other);
      await removeMethod(tally);
    }
  });

  it('(x) once its Tally method is deleted, a sale naming it falls back unknown and an earlier sale\'s refund is refused by name', async () => {
    const gone = await createMethod('gone', 'tally-pos');
    const session = await openSession();
    const sold = await sellUnder('gone');
    expect(sold.payment.method).toBe('gone');
    await removeMethod(gone);
    const later = await sellUnder('gone');
    expect(later.result.warnings).toEqual([later.fallback('unknown')]);
    expect([later.payment.method, later.payment.metadata.tender.methodId]).toEqual(['tally-pos', 'gone']);
    await refused(refundFor(sold.order, session), sold.order.id, 'payment_method_unavailable',
      'Payment method gone no longer exists in this channel; add a Tally POS payment method with code gone, then refund again',
      { paymentId: sold.order.payments[0].id, method: 'gone' });
    expect(await refundRows(sold.order)).toBe(0);
    // 3.2a-2 fix 3: the advice works; a recreated method with that code takes the refund.
    const recreated = await createMethod('gone', 'tally-pos');
    try {
      expect(await post(refundFor(sold.order, session))).toMatchObject({ status: 'applied' });
      const rows = await connection.rawConnection.getRepository(Refund)
        .findBy({ paymentId: In(sold.order.payments.map(({ id }) => environment.decode(id))) });
      expect(rows.map(row => row.state)).toEqual(['Settled']);
    } finally {
      await removeMethod(recreated);
    }
  });

  it('(z1) a tender that takes no share is not checked, so its disabled method does not refuse the refund', async () => {
    const methodId = await createMethod('unused-card', 'tally-pos');
    try {
      const session = await openSession();
      const command = { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }]), version: 10 };
      (command.payload as { payments: unknown[] }).payments = [
        { clientPaymentId: randomUUID(), method: 'cash', amountMinor: command.payload.totalMinor - 100 },
        { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', methodId: 'unused-card', amountMinor: 100 },
      ];
      const sold = await post(command);
      expect(sold).toMatchObject({ status: 'applied' });
      const order = await readOrder(sold.serverRefs!.orderId);
      const payments = [...order.payments].sort((a, b) => Number(environment.decode(a.id)) - Number(environment.decode(b.id)));
      expect(payments.map(payment => payment.method)).toEqual(['cash', 'unused-card']);
      await adminClient.query(parse(`mutation Update($input: UpdatePaymentMethodInput!) {
        updatePaymentMethod(input: $input) { id } }`), { input: { id: methodId, enabled: false } });
      const refund = refundFor(order, session, { lines: [{ orderLineId: order.lines[0].id, quantity: 1, restock: true }] });
      expect(await post(refund)).toMatchObject({ status: 'applied', refund: {
        refunds: [{ paymentId: payments[0].id, totalMinor: refund.payload.totalMinor, state: 'Settled' }],
      } });
    } finally {
      await removeMethod(methodId);
    }
  });

  it("(z2) a refund that does not settle carries the processor's reason, and without one keeps today's text", async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const command = refundFor(order, session);
    const failed = { id: 999999, state: 'Failed', total: command.payload.totalMinor, transactionId: '' };
    const data = { paymentId: order.payments[0].id, method: 'cash' };
    const spy = vi.spyOn(server.app.get(OrderService), 'refundOrder');
    try {
      spy.mockResolvedValueOnce({ ...failed, metadata: { stripeRefundError: 'card_declined: The card was declined' } } as unknown as Refund);
      await refused(command, order.id, 'payment_method_unavailable',
        'Vendure did not settle the refund under payment method cash (card_declined: The card was declined); nothing was refunded', data);
      spy.mockResolvedValueOnce({ ...failed, metadata: {} } as Refund);
      await refused(refundFor(order, session), order.id, 'payment_method_unavailable',
        'Vendure did not settle the refund under payment method cash; nothing was refunded', data);
    } finally {
      spy.mockRestore();
    }
  });

  it('(z3) when earlier legs were paid out at the processor, the refusal names each by id and amount', async () => {
    const session = await openSession();
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }]);
    const { totalMinor } = command.payload;
    command.payload.payments = [
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: 600 },
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-2', amountMinor: 600 },
      { clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor - 1200 },
    ];
    const sold = await post(command);
    expect(sold).toMatchObject({ status: 'applied' });
    const order = await readOrder(sold.serverRefs!.orderId);
    const payments = [...order.payments].sort((a, b) => Number(environment.decode(a.id)) - Number(environment.decode(b.id)));
    expect(payments[2]).toMatchObject({ method: 'cash', amount: totalMinor - 1200 });
    const orderService = server.app.get(OrderService);
    const original = orderService.refundOrder.bind(orderService);
    const spy = vi.spyOn(orderService, 'refundOrder');
    try {
      for (const transactionId of ['re_t1', 're_t2']) {
        spy.mockImplementationOnce(async (...args) => {
          const refund = await original(...args);
          if (refund instanceof Refund) refund.transactionId = transactionId;
          return refund;
        });
      }
      spy.mockResolvedValueOnce({ id: 999999, state: 'Failed', total: payments[2].amount, transactionId: '',
        metadata: { stripeRefundError: 'refund_mismatch: example' } } as unknown as Refund);
      await refused(refundFor(order, session), order.id, 'payment_method_unavailable',
        'Vendure did not settle the refund under payment method cash (refund_mismatch: example); already refunded at the card processor and not recorded in Vendure: re_t1 for 600, re_t2 for 600; nothing else was refunded',
        { paymentId: payments[2].id, method: 'cash' });
    } finally {
      spy.mockRestore();
    }
  });

  it('(z4) a cash leg that settled before a card leg that does not is not named as paid out', async () => {
    const session = await openSession();
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }]);
    const { totalMinor } = command.payload;
    command.payload.payments = [
      { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 600 },
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: totalMinor - 600 },
    ];
    const sold = await post(command);
    expect(sold).toMatchObject({ status: 'applied' });
    const order = await readOrder(sold.serverRefs!.orderId);
    const payments = [...order.payments].sort((a, b) => Number(environment.decode(a.id)) - Number(environment.decode(b.id)));
    expect(payments[0]).toMatchObject({ method: 'cash', amount: 600 });
    expect(payments[1]).toMatchObject({ method: 'tally-pos' });
    const orderService = server.app.get(OrderService);
    const original = orderService.refundOrder.bind(orderService);
    const spy = vi.spyOn(orderService, 'refundOrder');
    try {
      spy.mockImplementationOnce(async (...args) => {
        const refund = await original(...args);
        expect(refund).toMatchObject({ state: 'Settled' });
        return refund;
      });
      spy.mockResolvedValueOnce({ id: 999999, state: 'Failed', total: payments[1].amount, transactionId: '',
        metadata: { stripeRefundError: 'card_declined: The card was declined' } } as unknown as Refund);
      await refused(refundFor(order, session), order.id, 'payment_method_unavailable',
        'Vendure did not settle the refund under payment method tally-pos (card_declined: The card was declined); nothing was refunded',
        { paymentId: payments[1].id, method: 'tally-pos' });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('(z5) a leg the payment handler leaves Pending is applied with its real state and recorded with its transaction id', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const expectedCash = async () => {
      const result = await post(envelope('register.session.transition', {
        sessionId: session.sessionId, status: 'open', at: new Date().toISOString(),
      }), auditor);
      expect(result.status).toBe('applied');
      return result.register!.session!.expected!.cash;
    };
    const reportHeaders = headers(await tokenWith(['TallyPosSell', 'ReadOrder']));
    const now = Date.now();
    const from = new Date(now - 3_600_000).toISOString();
    const to = new Date(now + 3_600_000).toISOString();
    const reportedRefunds = async () => {
      const response = await fetch(`${base}/tally/v1/reports/sales/v4?from=${from}&to=${to}&timezone=UTC`, { headers: reportHeaders });
      expect(response.status).toBe(200);
      return (await response.json()).refunds as { count: number; totalMinor: number };
    };
    const cashBefore = await expectedCash();
    const refundsBefore = await reportedRefunds();
    const original = tallyPaymentHandler.createRefund.bind(tallyPaymentHandler);
    const spy = vi.spyOn(tallyPaymentHandler, 'createRefund');
    try {
      spy.mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        return result && { ...result, state: 'Pending', transactionId: 're_pending_z5' };
      });
      const command = refundFor(order, session);
      const result = await post(command);
      expect(result).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: order.payments[0].id, totalMinor: command.payload.totalMinor, state: 'Pending' }] } });
      expect(result.refund!.totalMinor).toBe(command.payload.totalMinor);
      expect(result.refund!.byMethod).toEqual({ cash: command.payload.totalMinor });
      expect(await expectedCash()).toBe(cashBefore - command.payload.totalMinor);
      expect(await reportedRefunds()).toMatchObject({ totalMinor: refundsBefore.totalMinor + command.payload.totalMinor, count: refundsBefore.count + 1 });
      const stored = await server.app.get(TransactionalConnection).rawConnection.getRepository(Refund).findOneOrFail({ where: { transactionId: 're_pending_z5' } });
      expect(stored.state).toBe('Pending');
      expect(stored.metadata.tallyMethod).toBe('cash');
      const processes = server.app.get(ConfigService).paymentOptions.refundProcess ?? [];
      expect(processes.filter(p => p === tallyPendingRefundProcess)).toHaveLength(1);
      expect(processes.some(p => p.transitions?.Pending?.to.includes('Settled') && p.transitions.Pending.to.includes('Failed'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('(k1) a till refund holds the order without blocking a row that references it', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const original = tallyPaymentHandler.createRefund.bind(tallyPaymentHandler);
    const spy = vi.spyOn(tallyPaymentHandler, 'createRefund').mockImplementationOnce(async (...args) => {
      expect(await bounded(connection.rawConnection.query('SELECT id FROM "order" WHERE id = $1 FOR KEY SHARE', [environment.decode(order.id)]), 1000)).toHaveLength(1);
      return original(...args);
    });
    try {
      expect((await post(refundFor(order, session))).status).toBe('applied');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  it('(z6) a Pending card leg before a refused leg is named as paid out', async () => {
    const session = await openSession();
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }]);
    const { totalMinor } = command.payload;
    command.payload.payments = [
      { clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: 600 },
      { clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor - 600 },
    ];
    const sold = await post(command);
    expect(sold).toMatchObject({ status: 'applied' });
    const order = await readOrder(sold.serverRefs!.orderId);
    const cash = order.payments.find(payment => payment.method === 'cash')!;
    const orderService = server.app.get(OrderService);
    const refundOrder = orderService.refundOrder.bind(orderService);
    const createRefund = tallyPaymentHandler.createRefund.bind(tallyPaymentHandler);
    const handlerSpy = vi.spyOn(tallyPaymentHandler, 'createRefund');
    const orderSpy = vi.spyOn(orderService, 'refundOrder');
    try {
      handlerSpy.mockImplementationOnce(async (...args) => {
        const result = await createRefund(...args);
        return result && { ...result, state: 'Pending', transactionId: 're_z6' };
      });
      orderSpy.mockImplementationOnce(refundOrder);
      orderSpy.mockResolvedValueOnce({ id: 999999, state: 'Failed', total: cash.amount, transactionId: '',
        metadata: { stripeRefundError: 'card_declined: example' } } as unknown as Refund);
      await refused(refundFor(order, session), order.id, 'payment_method_unavailable',
        'Vendure did not settle the refund under payment method cash (card_declined: example); already refunded at the card processor and not recorded in Vendure: re_z6 for 600; nothing else was refunded',
        { paymentId: cash.id, method: 'cash' });
    } finally {
      orderSpy.mockRestore();
      handlerSpy.mockRestore();
    }
  });

  it('(z7) a Pending leg with no transaction id is refused, not applied', async () => {
    const session = await openSession();
    const { order } = await sell(1);
    const payment = order.payments[0];
    const spy = vi.spyOn(server.app.get(OrderService), 'refundOrder');
    try {
      spy.mockResolvedValueOnce({ id: 999999, state: 'Pending', total: payment.amount, transactionId: '', metadata: {} } as unknown as Refund);
      await refused(refundFor(order, session), order.id, 'payment_method_unavailable',
        `Vendure did not settle the refund under payment method ${payment.method}; nothing was refunded`,
        { paymentId: payment.id, method: payment.method });
    } finally {
      spy.mockRestore();
    }
  });

  describe('ADR 0010 d4: a marked-failed refund', () => {
    it('(c1) retains its unit and leaves the second share; an unmarked failure frees both units', async () => {
      const session = await openSession();
      for (const marked of [true, false]) {
        const { order } = await sell(2, 'cash', 334);
        const line = order.lines[0];
        const lines = [{ orderLineId: line.id, quantity: 1, restock: true }];
        const firstShare = Math.round(line.proratedLinePriceWithTax / 2);
        const secondShare = line.proratedLinePriceWithTax - firstShare;
        expect(secondShare).not.toBe(firstShare);
        const first = await post(refundFor(order, session, { lines }));
        expect(first).toMatchObject({ status: 'applied', refund: { totalMinor: firstShare } });
        const id = environment.decode(first.refund!.refunds[0].id);
        const refunds = connection.rawConnection.getRepository(Refund);
        if (marked) {
          const { metadata } = await refunds.findOneByOrFail({ id });
          await refunds.update(id, { state: 'Failed', metadata: { ...metadata, tallyFailedObservedAt: new Date().toISOString() } as Refund['metadata'] });
          await refused(refundFor(order, session), order.id, 'quantity_exceeds', 'A refunded quantity is more than the line has left to refund',
            { lines: [{ orderLineId: line.id, quantity: 2, refundableQuantity: 1, refundAsAmount: true }] });
          expect(await post(refundFor(order, session, { lines }, { [line.id]: 1 })))
            .toMatchObject({ status: 'applied', refund: { totalMinor: secondShare } });
        } else {
          await refunds.update(id, { state: 'Failed' });
          expect(await post(refundFor(order, session))).toMatchObject({ status: 'applied', refund: { totalMinor: line.proratedLinePriceWithTax } });
        }
      }
    });

    it('(c2) frees shipping for a shipping-only retry, unlike a settled refund', async () => {
      const session = await openSession();
      for (const marked of [true, false]) {
        const sale = { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]), version: 5 };
        const payload = sale.payload;
        const clientShippingId = randomUUID();
        payload.shipping = [{ clientShippingId, name: 'Local delivery', amountMinor: 500, taxStatus: 'none', taxMinor: 0 }];
        payload.totalMinor += 500;
        payload.payments[0].amountMinor = payload.totalMinor;
        payload.display!.shipping = [{ clientShippingId, amountMinor: 500 }];
        payload.display!.totalMinor = payload.totalMinor;
        payload.taxByRate!.push({ ratePpm: 0, netMinor: 500, taxMinor: 0, grossMinor: 500 });
        const sold = await post(sale);
        expect(sold.status).toBe('applied');
        const order = await readOrder(sold.serverRefs!.orderId);
        expect(order.shippingWithTax).toBe(500);
        const first = await post(refundFor(order, session));
        expect(first).toMatchObject({ status: 'applied', refund: { totalMinor: payload.totalMinor, refunds: [{ state: 'Settled' }] } });
        const id = environment.decode(first.refund!.refunds[0].id);
        const refunds = connection.rawConnection.getRepository(Refund);
        const { metadata, shipping } = await refunds.findOneByOrFail({ id });
        expect(shipping).toBe(order.shippingWithTax);
        const retry = refundFor(order, session, { lines: [], shippingMinor: order.shippingWithTax });
        if (marked) {
          await refunds.update(id, { state: 'Failed', metadata: { ...metadata, tallyFailedObservedAt: new Date().toISOString() } as Refund['metadata'] });
          const result = await post(retry);
          expect(result).toMatchObject({ status: 'applied', refund: { totalMinor: shipping } });
          const retryRefund = await refunds.findOneByOrFail({ id: environment.decode(result.refund!.refunds[0].id) });
          expect(retryRefund.shipping).toBe(order.shippingWithTax);
          expect(retryRefund.state).toBe('Settled');
        } else {
          await refused(retry, order.id, 'amount_mismatch', `Refund total ${shipping} does not match the server's 0`, { expectedMinor: shipping, serverMinor: 0 });
        }
      }
    });

    it('(c3) frees the full amount for an adjustment without returning any more lines', async () => {
      const session = await openSession();
      const { order } = await sell(1);
      const first = await post(refundFor(order, session));
      expect(first.status).toBe('applied');
      const total = first.refund!.totalMinor;
      const id = environment.decode(first.refund!.refunds[0].id);
      const refunds = connection.rawConnection.getRepository(Refund);
      const { metadata } = await refunds.findOneByOrFail({ id });
      await refunds.update(id, { state: 'Failed', metadata: { ...metadata, tallyFailedObservedAt: new Date().toISOString() } as Refund['metadata'] });
      expect(await post(refundFor(order, session, { lines: [], shippingMinor: 0, adjustmentMinor: total })))
        .toMatchObject({ status: 'applied', refund: { totalMinor: total } });
    });

    it('(c4) keeps its clientRefundId, so a retry needs a new one', async () => {
      const session = await openSession();
      const { order } = await sell(2);
      const lines = [{ orderLineId: order.lines[0].id, quantity: 1, restock: false }];
      const first = refundFor(order, session, { lines });
      const result = await post(first);
      expect(result).toMatchObject({ status: 'applied' });
      const refundId = result.refund!.refunds[0].id;
      const id = environment.decode(refundId);
      const refunds = connection.rawConnection.getRepository(Refund);
      const { metadata } = await refunds.findOneByOrFail({ id });
      await refunds.update(id, { state: 'Failed', metadata: { ...metadata, tallyFailedObservedAt: new Date().toISOString() } as Refund['metadata'] });
      const again = refundFor(order, session, { clientRefundId: first.payload.clientRefundId, lines }, { [order.lines[0].id]: 1 });
      await refused(again, order.id, 'invalid_payload', `clientRefundId: ${first.payload.clientRefundId} is already refund ${refundId}`);
      const retry = refundFor(order, session, { lines }, { [order.lines[0].id]: 1 });
      expect(await post(retry)).toMatchObject({ status: 'applied' });
    });

    it('(c5) frees both units when the failure marker is empty or not a string', async () => {
      const session = await openSession();
      for (const marker of ['', 12345]) {
        const { order } = await sell(2, 'cash', 334);
        const line = order.lines[0];
        const lines = [{ orderLineId: line.id, quantity: 1, restock: true }];
        const first = await post(refundFor(order, session, { lines }));
        expect(first).toMatchObject({ status: 'applied', refund: { totalMinor: Math.round(line.proratedLinePriceWithTax / 2) } });
        const id = environment.decode(first.refund!.refunds[0].id);
        const refunds = connection.rawConnection.getRepository(Refund);
        const { metadata } = await refunds.findOneByOrFail({ id });
        await refunds.update(id, { state: 'Failed', metadata: { ...metadata, tallyFailedObservedAt: marker } as Refund['metadata'] });
        expect(await post(refundFor(order, session))).toMatchObject({ status: 'applied', refund: { totalMinor: line.proratedLinePriceWithTax } });
      }
    });
  });

  // Sends a refund, and once more when the first answer is a retryable 503; resent lists those.
  async function send(command: RefundCommand, url: string, resent: string[]): Promise<CommandResult> {
    const request = { method: 'POST', headers: headers(refunder), body: JSON.stringify({ commands: [command] }) };
    let response = await fetch(`${url}/tally/v1/commands`, request);
    if (response.status === 503) {
      expect(await response.json()).toMatchObject({ code: 'transient', id: command.id });
      resent.push(command.id);
      response = await fetch(`${url}/tally/v1/commands`, request);
    }
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }

  async function waitFor(count: number): Promise<boolean> {
    for (const start = performance.now(); performance.now() - start < 3000;) {
      const rows = await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND wait_event_type = 'Lock' AND state = 'active'`);
      if (rows.length === count) return true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  }

  it.each([
    ['repeatable read', 'repeatable read'],
    ['serializable', 'serializable'],
    ['read committed', 'repeatable read'],
    ['read committed', 'serializable'],
  ])('#1251: two whole-order refunds queued on one order, the first at %s and the second at %s: the first applies, the second is refused', async (firstLevel, secondLevel) => {
    const second = await bootstrapSecondInstance(connection.rawConnection.options.database as string, {
      paymentOptions, dbConnectionOptions: { extra: { options: `-c default_transaction_isolation=${secondLevel.replace(' ', '\\ ')}` } },
    });
    secondInstances.push(second);
    const { app, url: secondUrl } = second;
    expect(await app.get(TransactionalConnection).rawConnection.query('SHOW default_transaction_isolation'))
      .toEqual([{ default_transaction_isolation: secondLevel }]);

    const resent: string[] = [];
    const sessions = [await openSession(), await openSession()];
    const { order } = await sell(2);
    const { updatedAt } = await storedOrder(order);
    const lines = order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: false }));
    const commands = sessions.map(session => refundFor(order, session, { lines }));
    let pending: Promise<CommandResult[]>;
    let waiting = false;
    // Hold the order row so each refund takes its snapshot before either commits.
    const holder = connection.rawConnection.createQueryRunner();
    await holder.startTransaction();
    try {
      await holder.query('SELECT id FROM "order" WHERE id = $1 FOR UPDATE', [environment.decode(order.id)]);
      const first = send(commands[0], firstLevel === 'read committed' ? base : secondUrl, resent);
      void first.catch(() => undefined);
      const firstWaiting = await waitFor(1);
      pending = Promise.all([first, send(commands[1], secondUrl, resent)]);
      void pending.catch(() => undefined);
      waiting = await waitFor(2) && firstWaiting;
    } finally {
      try { await holder.commitTransaction(); } finally { await holder.release(); }
    }
    const results = await bounded(pending, 15000);
    const paid = order.payments.reduce((sum, payment) => sum + payment.amount, 0);
    const refunded = (await readOrder(order.id)).payments.flatMap(payment => payment.refunds)
      .filter(refund => refund.state !== 'Failed').reduce((sum, refund) => sum + refund.total, 0);
    expect(refunded).toBe(paid);
    expect(waiting).toBe(true);
    expect(results[0].status).toBe('applied');
    expect(results[1].status).toBe('rejected');
    expect(results.filter(result => result.status === 'applied')).toHaveLength(1);
    const rejected = results.filter(result => result.status === 'rejected');
    expect(rejected).toMatchObject([{ error: { code: 'quantity_exceeds' } }]);
    expect(resent).toEqual([rejected[0].id]);
    expect((await storedOrder(order)).updatedAt).toEqual(updatedAt);
  });

  describe('#1263: a dashboard refund and a till refund of one order', () => {
    type Level = 'read committed' | 'repeatable read' | 'serializable';
    type Answer = { data?: { refundOrder: { state?: string; metadata?: Record<string, unknown>; errorCode?: string } } | null; errors?: Array<{ message: string }> };
    const urls = {} as Record<Level, string>;
    beforeAll(async () => {
      urls['read committed'] = base;
      expect(await connection.rawConnection.query('SHOW default_transaction_isolation')).toEqual([{ default_transaction_isolation: 'read committed' }]);
      for (const level of ['repeatable read', 'serializable'] as const) {
        const second = await bootstrapSecondInstance(connection.rawConnection.options.database as string, {
          paymentOptions, dbConnectionOptions: { extra: { options: `-c default_transaction_isolation=${level.replace(' ', '\\ ')}` } },
        });
        secondInstances.push(second);
        expect(await second.app.get(TransactionalConnection).rawConnection.query('SHOW default_transaction_isolation'))
          .toEqual([{ default_transaction_isolation: level }]);
        urls[level] = second.url;
      }
    });

    const paidOf = (order: ReadOrder) => order.payments.reduce((sum, payment) => sum + payment.amount, 0);
    async function dashboard(order: ReadOrder, level: Level, amount = paidOf(order), payment = order.payments[0], lines?: Array<{ orderLineId: string; quantity: number }>): Promise<Answer> {
      const response = await fetch(`${urls[level]}/admin-api`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}` },
        body: JSON.stringify({ query: `mutation Refund($input: RefundOrderInput!) { refundOrder(input: $input) {
          ... on Refund { id total state metadata } ... on ErrorResult { errorCode message } } }`,
        variables: { input: { paymentId: payment.id, amount, lines, shipping: 0, adjustment: 0, reason: 'Back office' } } }),
      });
      return await response.json() as Answer;
    }
    async function direct(order: ReadOrder, level: Level, amount = paidOf(order), payment = order.payments[0], lines?: Array<{ orderLineId: string; quantity: number }>): Promise<Answer> {
      try {
        const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
        const result = await connection.withTransaction(ctx, async tx => {
          await connection.getRepository(tx, Payment).query(`SET TRANSACTION ISOLATION LEVEL ${level}`);
          return server.app.get(OrderService).refundOrder(tx, {
            paymentId: environment.decode(payment.id), amount, shipping: 0, adjustment: 0, reason: 'Back office',
            lines: lines?.map(({ orderLineId, quantity }) => ({ orderLineId: environment.decode(orderLineId), quantity })),
          });
        });
        const refundOrder = result instanceof Refund ? { state: result.state, metadata: result.metadata } : { errorCode: result.errorCode };
        return { data: { refundOrder } };
      } catch (error) {
        return { data: null, errors: [{ message: (error as Error).message }] };
      }
    }
    // Holds the first createRefund of the dashboard or the till, before or after the original handler ran.
    function hold(caller: 'dashboard' | 'till', point: 'before' | 'after') {
      const gate = () => { let open!: () => void; return { opened: new Promise<void>(resolve => { open = resolve; }), open: () => open() }; };
      const reached = gate();
      const released = gate();
      let held = false;
      const original = tallyPaymentHandler.createRefund.bind(tallyPaymentHandler);
      const spy = vi.spyOn(tallyPaymentHandler, 'createRefund').mockImplementation(async (...args) => {
        if (held || isTallyRoute(args[0]) !== (caller === 'till')) return original(...args);
        held = true;
        const result = point === 'after' ? await original(...args) : undefined;
        reached.open();
        await released.opened;
        return result ?? original(...args);
      });
      return { reached: () => bounded(reached.opened, 10000), release: released.open, end: () => { released.open(); spy.mockRestore(); } };
    }
    // Marks a request that is awaited later, so a failed step before that is the error the test reports.
    function started<T>(work: Promise<T>) {
      void work.catch(() => undefined);
      return work;
    }
    async function expectRefunded(order: ReadOrder, expected: number) {
      const refunds = (await readOrder(order.id)).payments.flatMap(payment => payment.refunds);
      const refunded = refunds.filter(refund => refund.state !== 'Failed').reduce((sum, refund) => sum + refund.total, 0);
      expect(refunded).toBe(expected);
      expect(refunded).toBeLessThanOrEqual(paidOf(order));
      return refunds;
    }
    const failed = (reason: string) => ({ data: { refundOrder: { state: 'Failed', metadata: { tallyRefundError: expect.stringMatching(new RegExp(`^${reason}: `)) } } } });
    const settled = { data: { refundOrder: { state: 'Settled', metadata: {} } } };

    it.each<Level>(['read committed', 'repeatable read', 'serializable'])("(A) a refund by Vendure's own service at %s fails at once while a till refund holds the order", async level => {
      const session = await openSession();
      const { order } = await sell(1);
      const till = hold('till', 'after');
      let applied: Promise<CommandResult>;
      let answer: Answer;
      try {
        applied = started(post(refundFor(order, session)));
        await till.reached();
        answer = await bounded(direct(order, level), 5000);
        till.release();
        expect(await bounded(applied, 15000)).toMatchObject({ status: 'applied' });
      } finally { till.end(); }
      await expectRefunded(order, paidOf(order));
      expect(answer).toMatchObject(failed('refund_order_busy'));
    });

    it.each<Level>(['read committed', 'repeatable read', 'serializable'])('(A2) a dashboard refund at %s waits for the till refund and pays nothing', async level => {
      const session = await openSession();
      const { order } = await sell(1);
      const till = hold('till', 'after');
      let answer: Answer;
      try {
        const applied = started(post(refundFor(order, session)));
        await till.reached();
        const pending = started(dashboard(order, level));
        expect(await waitFor(1)).toBe(true);
        till.release();
        expect(await bounded(applied, 15000)).toMatchObject({ status: 'applied' });
        answer = await bounded(pending, 15000);
      } finally { till.end(); }
      expect(await expectRefunded(order, paidOf(order))).toHaveLength(1);
      if (level === 'read committed') {
        expect(answer).toMatchObject({ data: { refundOrder: { errorCode: 'REFUND_AMOUNT_ERROR' } } });
      } else {
        expect(answer.errors).toMatchObject([{ message: 'Another change to this order is running. Nothing was saved and nothing was paid back. Reload the order and try again.' }]);
      }
    });

    it.each<Level>(['read committed', 'repeatable read', 'serializable'])("(B) a refund by Vendure's own service at %s that read the refunds before a till refund committed pays nothing out", async level => {
      const session = await openSession();
      const { order } = await sell(1);
      const admin = hold('dashboard', 'before');
      let answer: Answer;
      try {
        const pending = started(direct(order, level));
        await admin.reached();
        expect(await bounded(post(refundFor(order, session)), 15000)).toMatchObject({ status: 'applied' });
        admin.release();
        answer = await bounded(pending, 15000);
      } finally { admin.end(); }
      const refunds = await expectRefunded(order, paidOf(order));
      if (level === 'read committed') {
        const paid = paidOf(order);
        expect(answer).toMatchObject({ data: { refundOrder: { state: 'Failed', metadata: { tallyRefundError:
          `refund_exceeds_payment: refund ${paid} would take this payment's refunds to ${2 * paid}, above its ${paid}; nothing was refunded on this payment. Reload the order and check the refunds of all its payments` } } } });
      } else {
        expect(answer.errors).toMatchObject([{ message: expect.stringContaining('could not serialize access') }]);
        expect(refunds).toMatchObject([{ state: 'Settled', metadata: { tallySessionId: session.sessionId } }]);
      }
    });

    it.each<[Level, Level, number]>([
      ['read committed', 'read committed', 0],
      ['read committed', 'repeatable read', 1],
      ['read committed', 'serializable', 1],
      ['repeatable read', 'read committed', 0],
    ])('(C) a till refund waits for a dashboard refund and is refused, the dashboard at %s and the till at %s', async (dashboardLevel, tillLevel, resends) => {
      const session = await openSession();
      const { order } = await sell(1);
      const command = refundFor(order, session);
      const resent: string[] = [];
      const admin = hold('dashboard', 'after');
      let waiting: boolean;
      let answer: Answer;
      let result: CommandResult;
      try {
        const pending = started(dashboard(order, dashboardLevel));
        await admin.reached();
        const till = started(send(command, urls[tillLevel], resent));
        waiting = await waitFor(1);
        admin.release();
        answer = await bounded(pending, 15000);
        result = await bounded(till, 15000);
      } finally { admin.end(); }
      await expectRefunded(order, paidOf(order));
      expect(waiting).toBe(true);
      expect(answer).toMatchObject(settled);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch' } });
      expect(resent).toEqual(Array(resends).fill(command.id));
    });

    it("(D) a refund by Vendure's own service that still fits after the till refund settles", async () => {
      const session = await openSession();
      const { order } = await sell(2);
      const command = refundFor(order, session, { lines: [{ orderLineId: order.lines[0].id, quantity: 1, restock: true }] });
      const admin = hold('dashboard', 'before');
      try {
        const pending = started(direct(order, 'read committed', 100));
        await admin.reached();
        expect(await bounded(post(command), 15000)).toMatchObject({ status: 'applied' });
        admin.release();
        expect(await bounded(pending, 15000)).toMatchObject(settled);
      } finally { admin.end(); }
      await expectRefunded(order, command.payload.totalMinor + 100);
    });

    it("(E) a refund by Vendure's own service fails while a dashboard refund is in progress", async () => {
      const { order } = await sell(1);
      const admin = hold('dashboard', 'after');
      let first: Answer;
      let second: Answer;
      try {
        const pending = started(dashboard(order, 'read committed'));
        await admin.reached();
        second = await bounded(direct(order, 'read committed'), 5000);
        admin.release();
        first = await bounded(pending, 15000);
      } finally { admin.end(); }
      await expectRefunded(order, paidOf(order));
      expect(second.data?.refundOrder).toMatchObject({ state: 'Failed' });
      expect(second.data?.refundOrder.metadata).toEqual({ tallyRefundError: 'refund_order_busy: another refund or change of this order was in progress; nothing was refunded on this payment. '
        + 'Reload the order and check the refunds of all its payments. Only if the customer is still owed money, refund what is owed, at most the amount of this refund, from this payment or, if it has too little left, from another payment of the order. '
        + 'Set the refund total by hand if the total shown is not what is owed or the items can no longer be chosen' });
      expect(first).toMatchObject(settled);
    });

    it("(N) a refund that Vendure's own service failed as busy is paid when the dashboard sends it again (#1279)", async () => {
      const { order } = await sell(1);
      const rest = paidOf(order) - 400;
      const admin = hold('dashboard', 'after');
      try {
        const pending = started(dashboard(order, 'read committed', 400));
        await admin.reached();
        expect(await bounded(direct(order, 'read committed', rest), 5000)).toMatchObject(failed('refund_order_busy'));
        admin.release();
        expect(await bounded(pending, 15000)).toMatchObject(settled);
      } finally { admin.end(); }
      await expectRefunded(order, 400);
      // The Failed row must not count: with it, this refund would no longer fit the payment.
      expect(400 + 2 * rest).toBeGreaterThan(paidOf(order));
      expect(await dashboard(order, 'read committed', rest)).toMatchObject(settled);
      const refunds = await expectRefunded(order, 400 + rest);
      expect(refunds.map(refund => [refund.total, refund.state]).sort()).toEqual([[400, 'Settled'], [rest, 'Failed'], [rest, 'Settled']]);
    });

    it('(F) a refund outside a transaction settles without metadata', async () => {
      const { order } = await sell(1);
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      const refund = await server.app.get(OrderService).refundOrder(ctx, {
        paymentId: environment.decode(order.payments[0].id), amount: paidOf(order), lines: [], shipping: 0, adjustment: 0, reason: 'Back office',
      });
      expect(refund).toMatchObject({ state: 'Settled' });
      expect((refund as Refund).metadata).toEqual({});
      await expectRefunded(order, paidOf(order));
    });

    async function cancel(payment: ReadOrder['payments'][number]) {
      expect(await adminClient.query(parse(`mutation Cancel($id: ID!) { cancelPayment(id: $id) {
        ... on Payment { id state } ... on ErrorResult { errorCode message } } }`), { id: payment.id }))
        .toEqual({ cancelPayment: { id: payment.id, state: 'Cancelled' } });
    }

    it('(G) a dashboard refund of a cancelled payment fails each time and refunds nothing (#1278)', async () => {
      const { order } = await sell(1);
      await cancel(order.payments[0]);
      const first = await dashboard(order, 'read committed');
      expect(await expectRefunded(order, 0)).toMatchObject([{ state: 'Failed' }]);
      expect(first).toMatchObject({ data: { refundOrder: { state: 'Failed', metadata: { tallyRefundError:
        'refund_payment_not_settled: this payment is Cancelled; nothing was refunded on this payment. Reload the order and check its other payments' } } } });
      expect(await dashboard(order, 'read committed')).toMatchObject(failed('refund_payment_not_settled'));
      expect(await expectRefunded(order, 0)).toMatchObject([{ state: 'Failed' }, { state: 'Failed' }]);
    });

    it('(H) with one of two payments cancelled, a till refund of the whole order is refused and the settled payment still refunds (#1278)', async () => {
      const session = await openSession();
      const { order } = await sell(1, 'split');
      const [cancelled, standing] = order.payments;
      await cancel(cancelled);
      const command = refundFor(order, session);
      const { totalMinor } = command.payload;
      await refused(command, order.id, 'amount_mismatch', `Refund total ${totalMinor} does not match the server's ${standing.amount}`,
        { expectedMinor: totalMinor, serverMinor: standing.amount });
      expect(await expectRefunded(order, 0)).toEqual([]);
      expect(await dashboard(order, 'read committed', standing.amount, standing)).toMatchObject(settled);
      expect(await expectRefunded(order, standing.amount)).toHaveLength(1);
    });

    // #1391: a dashboard refund names more of an item than is left. The row numbers are those of the table in the PR.
    async function sellMugs(quantity: number) {
      const { order } = await sellDiscounted([{ variantId: variantIds.mug[0], unitPriceMinor: 800, quantity }, { variantId: variantIds.print[0], unitPriceMinor: 4500 }]);
      const mug = order.lines.find(line => line.productVariant.id === variantIds.mug[0])!;
      return { order, mugs: (named: number) => [{ orderLineId: mug.id, quantity: named }],
        till: async () => refundFor(order, await openSession(), { lines: [{ orderLineId: mug.id, quantity: 1, restock: true }], shippingMinor: 0 }) };
    }
    const tooMany = (named: number, left: number) => ({ data: { refundOrder: { state: 'Failed', metadata: { tallyRefundError:
      `refund_quantity_exceeds: this refund names more than is left to refund: ${named} of mug-800 (${left} left); nothing was refunded on this payment. Reload the order. To give more money back anyway, refund an amount without choosing items.` } } } });
    const rowsOf = async (order: ReadOrder) => (await readOrder(order.id)).payments.flatMap(payment => payment.refunds.map(refund => [refund.total, refund.state])).sort();

    it('(I) row 2: a mug the till refunded is not paid again from the dashboard (#1391)', async () => {
      const { order, mugs, till } = await sellMugs(1);
      expect(await post(await till())).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
      const answer = await dashboard(order, 'read committed', 1000, order.payments[0], mugs(1));
      expect(await rowsOf(order)).toEqual([[1000, 'Failed'], [1000, 'Settled']]);
      expect(answer).toMatchObject(tooMany(1, 0));
    });

    it('(J) row 6: a mug the dashboard refunded is refused at the till as before (#1391)', async () => {
      const { order, mugs, till } = await sellMugs(1);
      expect(await dashboard(order, 'read committed', 1000, order.payments[0], mugs(1))).toMatchObject(settled);
      expect(await post(await till())).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds', data: { lines: [{ ...mugs(1)[0], refundableQuantity: 0 }] } } });
      expect(await rowsOf(order)).toEqual([[1000, 'Settled']]);
    });

    it.each<Level>(['read committed', 'repeatable read', 'serializable'])("(K) row 8: a refund of a mug by Vendure's own service at %s that began before the till refunded it pays nothing (#1391)", async level => {
      const { order, mugs, till } = await sellMugs(1);
      const command = await till();
      const admin = hold('dashboard', 'before');
      let answer: Answer;
      try {
        const pending = started(direct(order, level, 1000, order.payments[0], mugs(1)));
        await admin.reached();
        expect(await bounded(post(command), 15000)).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
        admin.release();
        answer = await bounded(pending, 15000);
      } finally { admin.end(); }
      if (level === 'read committed') {
        expect(await rowsOf(order)).toEqual([[1000, 'Failed'], [1000, 'Settled']]);
        expect(answer).toMatchObject(tooMany(1, 0));
      } else {
        expect(await rowsOf(order)).toEqual([[1000, 'Settled']]);
        expect(answer.errors).toMatchObject([{ message: expect.stringContaining('could not serialize access') }]);
      }
    });

    it('(L) row 15: of two mugs the till refunds one and the dashboard the other, and then none is left (#1391)', async () => {
      const { order, mugs, till } = await sellMugs(2);
      expect(await post(await till())).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
      expect(await dashboard(order, 'read committed', 1000, order.payments[0], mugs(1))).toMatchObject(settled);
      expect(await dashboard(order, 'read committed', 1000, order.payments[0], mugs(1))).toMatchObject(tooMany(1, 0));
      expect(await rowsOf(order)).toEqual([[1000, 'Failed'], [1000, 'Settled'], [1000, 'Settled']]);
    });

    it('(M) row 16: of two mugs the till refunded one, so a dashboard refund of two is refused with one left (#1391)', async () => {
      const { order, mugs, till } = await sellMugs(2);
      expect(await post(await till())).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
      expect(await dashboard(order, 'read committed', 2000, order.payments[0], mugs(2))).toMatchObject(tooMany(2, 1));
      expect(await rowsOf(order)).toEqual([[1000, 'Settled'], [2000, 'Failed']]);
    });
  });
});
