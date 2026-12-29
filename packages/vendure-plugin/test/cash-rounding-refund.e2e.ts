import { randomUUID } from 'node:crypto';
import { TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TallyCommand } from '../src';
import { REFUND_ROUNDING_EXCEEDS_MESSAGE, REFUND_ROUNDING_RETURNED_MESSAGE } from '../src/service/refund-line-totals';
import type { CommandResult, OrderRefundEnvelope, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type ReadOrder = {
  id: string; shippingWithTax: number;
  lines: Array<{ id: string; quantity: number; proratedLinePriceWithTax: number; productVariant: { id: string } }>;
  surcharges: Array<{ sku: string; priceWithTax: number }>;
  payments: Array<{ id: string; method: string; amount: number; refunds: Array<{
    id: string; total: number; state: string; metadata: Record<string, unknown>; lines: Array<{ orderLineId: string; quantity: number }>;
  }> }>;
};
type RefundPayload = OrderRefundPayload & { cashRoundingMinor?: number };
type RefundCommand = Omit<OrderRefundEnvelope<RefundPayload>, 'version'> & { version: number };
type Session = { registerId: string; sessionId: string };

// TallyUI ADR-094 P1c (desk ruling 1, 2026-11-26): the refund that takes everything left on an order's lines returns its
// cash rounding (the TALLY-CASH-ROUNDING surcharge) with it, as it returns the TALLY-ROUNDING bridge; no other refund does.
describe('cash rounding: order.refund (ADR-094 P1c)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds } = environment;
  let connection: TransactionalConnection;
  let base: string;
  let refunder: Record<string, string>;
  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }, { id: variantIds.beans[0], stockOnHand: 1000 }] });
    await adminClient.query(parse(`
      mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'cash-5', enabled: true,
      handler: { code: 'tally-pos', arguments: [
        { name: 'tender', value: 'cash' }, { name: 'roundingIncrement', value: '5' }, { name: 'roundingMode', value: 'nearest' }] },
      translations: [{ languageCode: 'en', name: 'cash-5', description: '' }],
    } });
    await adminClient.query(parse(`
      mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'card', enabled: true, handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
      translations: [{ languageCode: 'en', name: 'card', description: '' }],
    } });
    connection = server.app.get(TransactionalConnection);
    base = await server.app.getUrl();
    refunder = await tokenWith(['TallyPosSell', 'TallyPosRefund']);
  });
  afterAll(() => server.destroy());

  const headers = (token: Record<string, string>) => ({ 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...token });
  async function post(command: unknown, token = refunder): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, {
      method: 'POST', headers: headers(token), body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function tokenWith(permissions: Array<'TallyPosSell' | 'TallyPosRefund'>) {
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
  async function openSession(): Promise<Session> {
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post({ id: randomUUID(), type: 'register.session.open', version: 1, createdAt: new Date().toISOString(),
      deviceId: 'refund-till', attempt: 1, payload: { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 } }))
      .toMatchObject({ status: 'applied' });
    return session;
  }
  async function readOrder(id: string): Promise<ReadOrder> {
    const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      id shippingWithTax lines { id quantity proratedLinePriceWithTax productVariant { id } } surcharges { sku priceWithTax }
      payments { id method amount refunds { id total state metadata lines { orderLineId quantity } } }
    } }`), { id });
    return order;
  }
  function refundFor(order: ReadOrder, session: Session, lines: Array<{ line: ReadOrder['lines'][number]; quantity?: number }>,
    totalMinor: number, version = 1, cashRoundingMinor?: number): RefundCommand {
    const createdAt = new Date().toISOString();
    return { id: randomUUID(), type: 'order.refund', version, createdAt, deviceId: 'refund-till', attempt: 1, payload: {
      clientRefundId: randomUUID(), orderId: order.id, ...session, cashierRef: 'refund-cashier', createdAt,
      lines: lines.map(({ line, quantity }) => ({ orderLineId: line.id, quantity: quantity ?? line.quantity, restock: true })),
      shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor,
      ...(cashRoundingMinor === undefined ? {} : { cashRoundingMinor }),
    } satisfies RefundPayload };
  }
  const everything = (order: ReadOrder, session: Session, totalMinor: number) =>
    refundFor(order, session, order.lines.map(line => ({ line })), totalMinor);
  async function applied(command: RefundCommand, totalMinor: number) {
    expect(await post(command)).toMatchObject({ id: command.id, status: 'applied', refund: { totalMinor } });
  }
  // No order in this file has a card at Stripe, so stored refusals are released at once.
  const storedRefusals = new Set(['amount_mismatch', 'rounding_exceeds_rest']);
  async function refused(command: RefundCommand, orderId: string, code: string, message: string, data?: Record<string, unknown>) {
    const before = (await readOrder(orderId)).payments.flatMap(payment => payment.refunds);
    const stored = storedRefusals.has(code);
    expect(await post(command)).toEqual({ id: command.id, status: 'rejected', ...(stored ? { released: true } : {}), error: { code, message, ...(data ? { data } : {}) } });
    const row = await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id });
    if (stored) expect(row).toMatchObject({ status: 'rejected' });
    else expect(row).toBeNull();
    expect((await readOrder(orderId)).payments.flatMap(payment => payment.refunds)).toEqual(before);
  }
  const mismatch = (command: RefundCommand, orderId: string, serverMinor: number) => refused(command, orderId, 'amount_mismatch',
    `Refund total ${command.payload.totalMinor} does not match the server's ${serverMinor}`,
    { expectedMinor: command.payload.totalMinor, serverMinor });
  const refundedOf = async (orderId: string) => (await readOrder(orderId)).payments.flatMap(payment => payment.refunds)
    .filter(refund => refund.state !== 'Failed').reduce((sum, refund) => sum + refund.total, 0);

  /**
   * A v10 sale of catalogue lines (mug, then beans), each priced tax-inclusive so its line total with tax is exactly its
   * gross price under the 25% test catalogue, paid on cash-5 (optionally after a card leg) with one cashRoundings entry of `cashMinor`.
   * `offset` moves the goods figures off the server's, as order-refund's sellBridged does, for a TALLY-ROUNDING bridge.
   */
  async function sellRounded(lines: Array<{ unitPriceMinor: number; quantity?: number }>, cashMinor: number, offset = 0, cardMinor?: number) {
    const command = { ...orderCommand(lines.map(({ unitPriceMinor, quantity }, index) => ({
      variantId: index ? variantIds.beans[0] : variantIds.mug[0], quantity: quantity ?? 1, unitPriceMinor, taxInclusive: true,
    }))), version: 10 };
    const payload = command.payload as unknown as Record<string, any>;
    if (offset) {
      payload.totalMinor += offset;
      payload.subtotalMinor += offset;
      payload.display.totalMinor += offset;
      payload.display.subtotalMinor += offset;
      payload.display.lines.at(-1).amountMinor += offset;
    }
    const goodsMinor = payload.totalMinor;
    const cash = { clientPaymentId: randomUUID(), method: 'cash', methodId: 'cash-5', amountMinor: goodsMinor - (cardMinor ?? 0) + cashMinor };
    payload.payments = cardMinor === undefined ? [cash] : [
      { clientPaymentId: randomUUID(), method: 'external', methodId: 'card', amountMinor: cardMinor }, cash,
    ];
    payload.cashRoundings = [{ paymentId: cash.clientPaymentId, minor: cashMinor }];
    payload.totalMinor = goodsMinor + cashMinor;
    payload.display.totalMinor += cashMinor;
    const result = await post(command);
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    expect(lines.map((_, index) => order.lines.find(line => line.productVariant.id === (index ? variantIds.beans : variantIds.mug)[0])!
      .proratedLinePriceWithTax)).toEqual(lines.map(({ unitPriceMinor, quantity }) => unitPriceMinor * (quantity ?? 1)));
    expect(order.surcharges.filter(surcharge => surcharge.sku === 'TALLY-CASH-ROUNDING').map(surcharge => surcharge.priceWithTax))
      .toEqual([cashMinor]);
    expect(order.surcharges.filter(surcharge => surcharge.sku === 'TALLY-ROUNDING').map(surcharge => surcharge.priceWithTax))
      .toEqual(offset ? [offset] : []);
    const paid = order.payments.reduce((sum, payment) => sum + payment.amount, 0);
    expect(paid).toBe(payload.totalMinor);
    const line = (variantId: string) => order.lines.find(item => item.productVariant.id === variantId)!;
    return { order, paid, a: line(variantIds.mug[0]), b: line(variantIds.beans[0]) };
  }

  it('R1: a full refund in one go returns a negative cash rounding', async () => {
    const session = await openSession();
    const { order, paid } = await sellRounded([{ unitPriceMinor: 1002 }], -2);
    expect(paid).toBe(1000);
    await applied(everything(order, session, 1000), 1000);
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R2: a full refund in one go returns a positive cash rounding', async () => {
    const session = await openSession();
    const { order, paid } = await sellRounded([{ unitPriceMinor: 1003 }], 2);
    expect(paid).toBe(1005);
    await applied(everything(order, session, 1005), 1005);
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R3: line by line, the refund that takes the last line carries a negative cash rounding', async () => {
    const session = await openSession();
    const { order, paid, a, b } = await sellRounded([{ unitPriceMinor: 600 }, { unitPriceMinor: 402 }], -2);
    expect(paid).toBe(1000);
    await applied(refundFor(order, session, [{ line: a }], 600), 600);
    await mismatch(refundFor(order, session, [{ line: b }], 402), order.id, 400);
    await applied(refundFor(order, session, [{ line: b }], 400), 400);
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R4: line by line, the last line carries a positive cash rounding', async () => {
    const session = await openSession();
    const { order, paid, a, b } = await sellRounded([{ unitPriceMinor: 600 }, { unitPriceMinor: 403 }], 2);
    expect(paid).toBe(1005);
    await applied(refundFor(order, session, [{ line: a }], 600), 600);
    await applied(refundFor(order, session, [{ line: b }], 405), 405);
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R5: by quantity, the last unit carries the cash rounding', async () => {
    const session = await openSession();
    const { order, paid, a } = await sellRounded([{ unitPriceMinor: 501, quantity: 2 }], -2);
    expect(paid).toBe(1000);
    await applied(refundFor(order, session, [{ line: a, quantity: 1 }], 501), 501);
    await applied(refundFor(order, session, [{ line: a, quantity: 1 }], 499), 499);
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R6: a partial refund returns none of the cash rounding', async () => {
    const session = await openSession();
    const { order, a } = await sellRounded([{ unitPriceMinor: 600 }, { unitPriceMinor: 402 }], -2);
    await mismatch(refundFor(order, session, [{ line: a }], 598), order.id, 600);
  });

  it('R7: the full refund returns the TALLY-ROUNDING bridge and the cash rounding together', async () => {
    const session = await openSession();
    const { order, paid } = await sellRounded([{ unitPriceMinor: 1000 }, { unitPriceMinor: 503 }], -2, -1);
    expect(paid).toBe(1503 - 3);
    // Lines and cash rounding without the bridge (1501) is not the server's figure.
    await mismatch(everything(order, session, 1501), order.id, 1500);
    await applied(everything(order, session, paid), paid);
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R8 (vendurepos/app#469): when the last line nets to 0, its refund is rounding_exceeds_rest and its quantity stays unrefunded', async () => {
    const session = await openSession();
    const { order, paid, a, b } = await sellRounded([{ unitPriceMinor: 1000 }, { unitPriceMinor: 2 }], -2);
    expect(paid).toBe(1000);
    await applied(refundFor(order, session, [{ line: a }], 1000), 1000);
    await refused(refundFor(order, session, [{ line: b }], 0), order.id, 'rounding_exceeds_rest', REFUND_ROUNDING_EXCEEDS_MESSAGE,
      { roundingMinor: -2, restMinor: 2 });
    expect(await refundedOf(order.id)).toBe(paid);
    expect((await readOrder(order.id)).payments.flatMap(payment => payment.refunds).flatMap(refund => refund.lines)
      .filter(line => line.orderLineId === b.id)).toEqual([]);
  });

  it('R9: a partial refund above what was paid is refused amount_mismatch, and everything is then refundable', async () => {
    const session = await openSession();
    const { order, paid, b } = await sellRounded([{ unitPriceMinor: 1 }, { unitPriceMinor: 1001 }], -2);
    expect(paid).toBe(1000);
    await mismatch(refundFor(order, session, [{ line: b }], 1001), order.id, 1000);
    await applied(everything(order, session, 1000), 1000);
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R10: the bridge and cash rounding together consume the last line and its refund is refused rounding_exceeds_rest', async () => {
    const session = await openSession();
    const { order, paid, a, b } = await sellRounded([{ unitPriceMinor: 1000 }, { unitPriceMinor: 3 }], -1, -2);
    expect(paid).toBe(1000);
    await applied(refundFor(order, session, [{ line: a }], 1000), 1000);
    await refused(refundFor(order, session, [{ line: b }], 0), order.id, 'rounding_exceeds_rest', REFUND_ROUNDING_EXCEEDS_MESSAGE,
      { roundingMinor: -3, restMinor: 3 });
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R11 (vendurepos/app#525): a negative refund total is refused invalid_payload, the backstop behind the till', async () => {
    const session = await openSession();
    const { order, paid, a, b } = await sellRounded([{ unitPriceMinor: 1000 }, { unitPriceMinor: 2 }], -2);
    expect(paid).toBe(1000);
    await applied(refundFor(order, session, [{ line: a }], 1000), 1000);
    await refused(refundFor(order, session, [{ line: b }], -1), order.id, 'invalid_payload', 'totalMinor: expected a safe integer >= 0');
    expect(await refundedOf(order.id)).toBe(paid);
  });

  it('R12 (#578): after an emptying refund, a line the admin adds refunds without the rounding a second time', async () => {
    const session = await openSession();
    const { order, paid, a } = await sellRounded([{ unitPriceMinor: 1000 }, { unitPriceMinor: 503 }], -2, -1);
    expect(paid).toBe(1500);
    await applied(everything(order, session, paid), paid);
    const [payment] = (await readOrder(order.id)).payments;
    expect(payment.refunds).toMatchObject([{ metadata: { tallyRoundingMinor: -3, tallyCashRoundingMinor: -2 } }]);

    await connection.rawConnection.query('UPDATE order_line SET quantity = quantity + 1 WHERE id = $1', [environment.decode(a.id)]);
    await connection.rawConnection.query('UPDATE payment SET amount = amount + 1000 WHERE id = $1', [environment.decode(payment.id)]);
    const again = await readOrder(order.id);
    const a2 = again.lines.find(line => line.id === a.id)!;
    expect(a2).toMatchObject({ quantity: 2, proratedLinePriceWithTax: 2000 });
    await mismatch(refundFor(again, session, [{ line: a2, quantity: 1 }], 997), again.id, 1000);
    await refused(refundFor(again, session, [{ line: a2, quantity: 1 }], 998, 2, -2), again.id, 'amount_mismatch',
      REFUND_ROUNDING_RETURNED_MESSAGE, { expectedRoundingMinor: 0, requestedRoundingMinor: -2 });

    const added = refundFor(again, session, [{ line: a2, quantity: 1 }], 1000, 2);
    await applied(added, 1000);
    const newest = (await readOrder(order.id)).payments[0].refunds.find(refund => refund.metadata.tallyClientRefundId === added.payload.clientRefundId)!;
    expect(newest.metadata).not.toHaveProperty('tallyRoundingMinor');
    expect(newest.metadata).not.toHaveProperty('tallyCashRoundingMinor');
    expect(await refundedOf(order.id)).toBe(2500);
  });

  describe('order.refund v2: cashRoundingMinor (TallyUI ADR-080 amendment 4)', () => {
    it('V1: a full refund returns the negative rounding and records it on the first Refund', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 1002 }], -2);
      await applied(refundFor(order, session, [{ line: a }], paid, 2, -2), paid);
      const refunds = (await readOrder(order.id)).payments.flatMap(payment => payment.refunds);
      expect(refunds.map(refund => refund.metadata.tallyCashRoundingMinor)).toEqual([-2]);
      expect(await refundedOf(order.id)).toBe(paid);
    });

    it('V2: a full refund to cash returns the positive rounding', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 1003 }], 2);
      const command = refundFor(order, session, [{ line: a }], paid, 2, 2);
      command.payload.destination = 'cash';
      await applied(command, paid);
      expect(await refundedOf(order.id)).toBe(paid);
    });

    it('V3: only the last of two units returns the rounding', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 501, quantity: 2 }], -2);
      await applied(refundFor(order, session, [{ line: a, quantity: 1 }], 501, 2), 501);
      await applied(refundFor(order, session, [{ line: a, quantity: 1 }], 499, 2, -2), 499);
      expect(await refundedOf(order.id)).toBe(paid);
    });

    it('V15 (#1425): the last of two units returns the rounding after the dashboard refunded the first over card and cash', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 501, quantity: 2 }], -2, 0, 300);
      async function dashboardRefund(method: string, amount: number) {
        const paymentId = order.payments.find(payment => payment.method === method)!.id;
        const input = { paymentId, amount, lines: [{ orderLineId: a.id, quantity: 1 }], shipping: 0, adjustment: 0, reason: 'Dashboard' };
        expect(await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
          refundOrder(input: $input) { ... on Refund { total state } ... on ErrorResult { errorCode message } } }`), { input }))
          .toEqual({ refundOrder: { total: amount, state: 'Settled' } });
      }
      await dashboardRefund('card', 300);
      await dashboardRefund('cash-5', 201);
      await applied(refundFor(order, session, [{ line: a, quantity: 1 }], 499, 2, -2), 499);
      expect(await refundedOf(order.id)).toBe(paid);
    });

    it('V16 (#1428): the last of two units returns the rounding after the dashboard returned the first to stock', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 501, quantity: 2 }], -2);
      const lines = [{ orderLineId: a.id, quantity: 1 }], reason = 'Dashboard';
      expect(await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
        cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } } }`),
      { input: { orderId: order.id, lines, reason } })).toEqual({ cancelOrder: { state: 'Delivered' } });
      const input = { paymentId: order.payments[0].id, amount: 501, lines, shipping: 0, adjustment: 0, reason };
      expect(await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
        refundOrder(input: $input) { ... on Refund { total state } ... on ErrorResult { errorCode message } } }`), { input }))
        .toEqual({ refundOrder: { total: 501, state: 'Settled' } });
      await applied(refundFor(order, session, [{ line: a, quantity: 1 }], 499, 2, -2), 499);
      expect(await refundedOf(order.id)).toBe(paid);
    });

    it('V4: a full refund includes the bridge in its total but not its cash rounding', async () => {
      const session = await openSession();
      const { order, paid, a, b } = await sellRounded([{ unitPriceMinor: 1000 }, { unitPriceMinor: 503 }], -2, -1);
      await applied(refundFor(order, session, [{ line: a }, { line: b }], paid, 2, -2), paid);
      expect(await refundedOf(order.id)).toBe(paid);
    });

    it('V5: an emptying refund missing the rounding is refused for good, and a corrected new one is paid', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 1002 }], -2);
      const command = refundFor(order, session, [{ line: a }], paid, 2);
      await refused(command, order.id, 'amount_mismatch', "The cash rounding differs from the sale's.",
        { expectedRoundingMinor: -2, requestedRoundingMinor: 0 });
      await refused(command, order.id, 'amount_mismatch', "The cash rounding differs from the sale's.",
        { expectedRoundingMinor: -2, requestedRoundingMinor: 0 });
      await applied(refundFor(order, session, [{ line: a }], paid, 2, -2), paid);
    });

    it('V6: an emptying refund cannot reverse the sign of the rounding', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 1002 }], -2);
      await refused(refundFor(order, session, [{ line: a }], paid, 2, 2), order.id, 'amount_mismatch',
        "The cash rounding differs from the sale's.", { expectedRoundingMinor: -2, requestedRoundingMinor: 2 });
    });

    it('V7: a partial refund must leave out the cash rounding', async () => {
      const session = await openSession();
      const { order, a } = await sellRounded([{ unitPriceMinor: 600 }, { unitPriceMinor: 402 }], -2);
      const command = refundFor(order, session, [{ line: a }], 600, 2, -2);
      await refused(command, order.id, 'amount_mismatch',
        "The cash rounding goes back only on the refund that takes every line's remaining quantity.",
        { expectedRoundingMinor: 0, requestedRoundingMinor: -2 });
      await applied(refundFor(order, session, [{ line: a }], 600, 2), 600);
    });

    it('V8: a card-only sale has no cash rounding to refund', async () => {
      const session = await openSession();
      const total = 1002;
      const card = { method: 'external' as const, methodId: 'card', amountMinor: total };
      const sale = await post({ ...orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: total, taxInclusive: true }], [card]), version: 10 });
      expect(sale).toMatchObject({ status: 'applied' });
      const order = await readOrder(sale.serverRefs!.orderId);
      await refused(refundFor(order, session, [{ line: order.lines[0] }], total, 2, -2), order.id, 'amount_mismatch',
        'This sale took no cash rounding to hand back.', { expectedRoundingMinor: 0, requestedRoundingMinor: -2 });
    });

    it('V9: v1 refuses cashRoundingMinor even when it matches the sale', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 1002 }], -2);
      await refused(refundFor(order, session, [{ line: a }], paid, 1, -2), order.id, 'invalid_payload',
        'cashRoundingMinor: unknown field for order.refund version 1');
    });

    it('V10: explicit zero and fractional rounding are invalid', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 1002 }], -2);
      for (const minor of [0, 1.5]) {
        await refused(refundFor(order, session, [{ line: a }], paid, 2, minor), order.id, 'invalid_payload',
          'cashRoundingMinor: expected a non-zero safe integer');
      }
    });

    it('V11: matching negative rounding that consumes the last line is still unpayable', async () => {
      const session = await openSession();
      const { order, a, b } = await sellRounded([{ unitPriceMinor: 1000 }, { unitPriceMinor: 2 }], -2);
      await applied(refundFor(order, session, [{ line: a }], 1000, 2), 1000);
      await refused(refundFor(order, session, [{ line: b }], 0, 2, -2), order.id, 'rounding_exceeds_rest',
        REFUND_ROUNDING_EXCEEDS_MESSAGE, { roundingMinor: -2, restMinor: 2 });
    });

    it('V12: a split sale returns positive shares, with rounding only on the emptying refund', async () => {
      const session = await openSession();
      const { order, paid, a, b } = await sellRounded([{ unitPriceMinor: 600 }, { unitPriceMinor: 402 }], -2, 0, 500);
      const first = refundFor(order, session, [{ line: a }], 600, 2);
      first.payload.destination = 'cash';
      await applied(first, 600);
      const second = refundFor(order, session, [{ line: b }], 400, 2, -2);
      second.payload.destination = 'cash';
      await applied(second, 400);
      const { payments } = await readOrder(order.id);
      const firstRefunds = payments.flatMap(payment => payment.refunds
        .filter(refund => refund.metadata.tallyClientRefundId === first.payload.clientRefundId)
        .map(refund => ({ method: payment.method, refund })));
      expect(firstRefunds).toHaveLength(2);
      expect(firstRefunds).toEqual(expect.arrayContaining([
        { method: 'card', refund: expect.objectContaining({ total: 500 }) },
        { method: 'cash-5', refund: expect.objectContaining({ total: 100 }) },
      ]));
      for (const { refund } of firstRefunds) expect(refund.metadata).not.toHaveProperty('tallyCashRoundingMinor');
      const refunds = payments.flatMap(payment => payment.refunds);
      expect(refunds).toHaveLength(3);
      expect(refunds.filter(refund => refund.metadata.tallyClientRefundId === second.payload.clientRefundId))
        .toMatchObject([{ total: 400, metadata: { tallyCashRoundingMinor: -2 } }]);
      expect(await refundedOf(order.id)).toBe(paid);
    });

    it('V14 (#1036): an emptying refund split across two legs marks only the first Refund', async () => {
      const session = await openSession();
      const { order, a, b } = await sellRounded([{ unitPriceMinor: 600 }, { unitPriceMinor: 402 }], -2, 0, 500);
      const command = refundFor(order, session, [{ line: a }, { line: b }], 1000, 2, -2);
      command.payload.destination = 'cash';
      const result = await post(command);
      expect(result).toMatchObject({ id: command.id, status: 'applied', refund: { totalMinor: 1000 } });
      const { payments } = await readOrder(order.id);
      const byPayment = payments.map(payment => payment.refunds.filter(refund => refund.metadata.tallyClientRefundId === command.payload.clientRefundId));
      expect(byPayment.map(refunds => refunds.length)).toEqual([1, 1]);
      const [first, second] = result.refund!.refunds.map(leg => byPayment.flat().find(refund => refund.id === leg.id)!);
      expect(first.metadata).toMatchObject({ tallyRoundingMinor: -2, tallyCashRoundingMinor: -2 });
      expect(second.metadata).not.toHaveProperty('tallyRoundingMinor');
      expect(second.metadata).not.toHaveProperty('tallyCashRoundingMinor');
    });

    it('V13: resending the same envelope replays the result without a second Refund', async () => {
      const session = await openSession();
      const { order, paid, a } = await sellRounded([{ unitPriceMinor: 1002 }], -2);
      const command = refundFor(order, session, [{ line: a }], paid, 2, -2);
      const result = await post(command);
      expect(result).toMatchObject({ id: command.id, status: 'applied', refund: { totalMinor: paid } });
      expect(await post(command)).toEqual({ ...result, status: 'duplicate' });
      const refunds = (await readOrder(order.id)).payments.flatMap(payment => payment.refunds);
      expect(refunds.map(refund => refund.id)).toEqual(result.refund!.refunds.map(refund => refund.id));
    });
  });
});
