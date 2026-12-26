import { randomUUID } from 'node:crypto';
import { dummyPaymentHandler, Order, Refund, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReportService, type TallyRefundRow, type TallySalesReportV7 } from '../src/service/report.service';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';
import { createStorefrontMethods, guestOrder } from './shop';

type Session = { registerId: string; sessionId: string };
type ReadOrder = { id: string; code: string; lines: Array<{ id: string; quantity: number }>; payments: Array<{ id: string }> };
type Changes = { reason?: string; total?: number; state?: 'Pending' | 'Failed'; observed?: number };

describe('GET /tally/v1/reports/sales/v7', () => {
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [dummyPaymentHandler] } });
  const { server, adminClient, shopClient, variantIds, decode } = environment;
  const [A, B] = [randomUUID(), randomUUID()];
  const start = Date.now() - 3_600_000;
  const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
  const range = (from: number, to = from + 1) => ({ from: at(from), to: at(to) });
  const reason = '  Returned at till  ';
  let base: string, session: Session;
  let till: Record<string, string>, reporter: Record<string, string>;
  let cash: TallyRefundRow, noReason: TallyRefundRow, rounded: TallyRefundRow, split: TallyRefundRow[];
  let zero: TallyRefundRow, pending: TallyRefundRow, failed: TallyRefundRow, correction: TallyRefundRow;
  let dashboard: TallyRefundRow, away: TallyRefundRow, tied: TallyRefundRow, tiedFailed: TallyRefundRow;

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
    session = await openSession(A);
    const second = await openSession(B);

    // Create the first two refunds in reverse time order. Till commands require a reason and a positive total.
    [noReason] = await refund(await sell(), 3, { reason: '' });
    [cash] = await refund(await sell(), 2);
    [rounded] = await refund(await sell('rounded'), 4);
    split = await refund(await sell('split'), 5);
    [zero] = await refund(await sell(), 6, { total: 0 });
    [pending] = await refund(await sell('card'), 7, { state: 'Pending' });
    [failed] = await refund(await sell('card'), 8, { state: 'Failed', observed: 9 });
    correction = { ...failed, kind: 'correction', amountMinor: -1000, at: at(9) };
    // T_10 sorts before T_9. The original and correction for T_10 also tie on time and id.
    [tied] = await refund(await sell(), 18);
    [tiedFailed] = await refund(await sell('card'), 18, { state: 'Failed', observed: 18 });
    await refund(await sell('card'), 10, { state: 'Failed' });
    dashboard = await dashboardRefund(await sell(), 11);
    [away] = await refund(await sell(), 12, {}, second);

    const other = await sell();
    await refund(other, 13);
    const { zones, activeChannel } = await adminClient.query<{ zones: { items: Array<{ id: string; name: string }> }; activeChannel: { id: string } }>(
      parse('query { zones { items { id name } } activeChannel { id } }'));
    const denmark = zones.items.find(zone => zone.name === 'Denmark')!.id;
    const { createChannel } = await adminClient.query<{ createChannel: { id: string } }>(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { id } ... on ErrorResult { message } }
    }`), { input: { code: 'v7-second', token: 'v7-second-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: denmark, defaultShippingZoneId: denmark } });
    await server.app.get(TransactionalConnection).rawConnection.createQueryBuilder().relation(Order, 'channels')
      .of(decode(other.id)).addAndRemove(decode(createChannel.id), decode(activeChannel.id));

    const storefront = await createStorefrontMethods(adminClient);
    const online = await guestOrder(shopClient, variantIds.mug[0], `v7-${randomUUID()}@customer.example`);
    await online.setShipping(storefront.standardShippingId);
    await online.arrangePayment();
    const paid = await online.pay(storefront.dummyPaymentCode);
    expect(paid).toMatchObject({ state: 'PaymentSettled' });
    await dashboardRefund(await readOrder(paid.id!), 13);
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
      id code lines { id quantity } payments { id }
    } }`), { id });
    return order;
  }
  async function sell(method: 'cash' | 'card' | 'rounded' | 'split' = 'cash') {
    const rounding = method === 'rounded' ? 2 : 0;
    const command = orderCommand([{ variantId: variantIds.mug[0], unitPriceMinor: 1000 - rounding, quantity: 1, taxInclusive: true }]);
    const cashLeg = { clientPaymentId: randomUUID(), methodId: 'cash-5', method: 'cash', amountMinor: method === 'split' ? 400 : 1000 };
    const cardLeg = { clientPaymentId: randomUUID(), methodId: 'card', method: 'external', amountMinor: method === 'split' ? 600 : 1000 };
    Object.assign(command.payload, { createdAt: at(0), registerId: A, cashierRef: 'cashier-1', totalMinor: 1000,
      payments: method === 'split' ? [cashLeg, cardLeg] : [method === 'card' ? cardLeg : cashLeg],
      ...(rounding ? { cashRoundings: [{ paymentId: cashLeg.clientPaymentId, minor: rounding }] } : {}),
    });
    command.payload.display!.totalMinor += rounding;
    const result = await post({ ...command, version: 10, createdAt: at(0) });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    return readOrder(result.serverRefs!.orderId);
  }
  async function setRefund(id: string, minute: number, { observed, ...changes }: Changes) {
    const repo = server.app.get(TransactionalConnection).rawConnection.getRepository(Refund);
    const original = await repo.findOneByOrFail({ id: decode(id) });
    const metadata = { ...original.metadata, ...(observed === undefined ? {} : { tallyFailedObservedAt: at(observed) }) };
    await repo.createQueryBuilder().update().set({
      ...changes, createdAt: () => `TIMESTAMPTZ '${at(minute)}' AT TIME ZONE current_setting('TimeZone')`, metadata: () => ':metadata',
    }).whereInIds(original.id).setParameter('metadata', JSON.stringify(metadata)).execute();
  }
  async function refund(order: ReadOrder, minute: number, changes: Changes = {}, where = session): Promise<TallyRefundRow[]> {
    const createdAt = new Date().toISOString();
    const result = await post({ id: randomUUID(), type: 'order.refund', version: 1, createdAt, deviceId: 'report-till', attempt: 1, payload: {
      clientRefundId: randomUUID(), orderId: order.id, ...where, cashierRef: where.registerId === A ? 'cashier-1' : 'cashier-2', createdAt,
      lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
      shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason, totalMinor: 1000,
    } satisfies OrderRefundPayload });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    const rows: TallyRefundRow[] = [];
    for (const { id, totalMinor } of result.refund!.refunds) {
      await setRefund(id, minute, changes);
      rows.push({ kind: 'refund', id, orderId: order.id, orderCode: order.code, reason: changes.reason === '' ? null : reason,
        amountMinor: changes.total ?? totalMinor, at: at(minute) });
    }
    return rows;
  }
  async function dashboardRefund(order: ReadOrder, minute: number): Promise<TallyRefundRow> {
    const { refundOrder } = await adminClient.query<{ refundOrder: { id: string; total: number; state: string } }>(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { id total state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId: order.payments[0].id, amount: 500, shipping: 0, adjustment: 0, reason: 'Back office' } });
    expect(refundOrder).toMatchObject({ id: expect.any(String), total: 500 });
    expect(['Settled', 'Pending']).toContain(refundOrder.state);
    await setRefund(refundOrder.id, minute, {});
    return { kind: 'refund', id: refundOrder.id, orderId: order.id, orderCode: order.code, reason: 'Back office', amountMinor: 500, at: at(minute) };
  }
  async function report(params: Record<string, string>, version = 7, headers = reporter, status = 200) {
    const response = await fetch(`${base}/tally/v1/reports/sales/v${version}?${new URLSearchParams(params)}`, { headers });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    if (status === 200) {
      expect(body.version).toBe(version);
      if (version === 7) {
        const { refundRows, refunds } = body as TallySalesReportV7;
        if (refundRows !== null) {
          expect(refundRows.filter(row => row.kind === 'refund')).toHaveLength(refunds.count);
          expect(refundRows.reduce((sum, row) => sum + row.amountMinor, 0)).toBe(refunds.totalMinor);
        }
      }
    }
    return body;
  }

  it('r1: no refunds', async () => {
    expect((await report(range(0))).refundRows).toEqual([]);
  });
  it('r2: till cash refunds with the stored reason and with no reason', async () => {
    expect((await report(range(2, 4))).refundRows).toEqual([cash, noReason]);
  });
  it('r3: cash rounding is included in the refund total once', async () => {
    const body = await report(range(4));
    expect(body.cashRounding.refundedMinor).toBe(2);
    expect(body.refundRows).toEqual([{ ...rounded, amountMinor: 1000 }]);
  });
  it('r4: split cash and card give one row per Vendure refund', async () => {
    expect(split.map(row => row.amountMinor).sort()).toEqual([400, 600]);
    expect((await report(range(5))).refundRows).toEqual(split.slice().sort((a, b) => a.id < b.id ? -1 : 1));
  });
  it('r5: a zero refund counts', async () => {
    expect((await report(range(6))).refundRows).toEqual([zero]);
  });
  it('r6: a pending card refund counts', async () => {
    expect((await report(range(7))).refundRows).toEqual([pending]);
  });
  it('r7: a card refund and its observed failure cancel with count one', async () => {
    const body = await report(range(8, 10));
    expect(body.refundRows).toEqual([failed, correction]);
    expect(body.refunds).toMatchObject({ count: 1, totalMinor: 0 });
  });
  it('r8: only the correction falls in the period', async () => {
    expect((await report(range(9))).refundRows).toEqual([correction]);
    expect((await report({ ...range(9), registerId: A, cashierId: 'cashier-1' })).refundRows).toEqual([correction]);
    expect((await report({ ...range(9), registerId: B })).refundRows).toEqual([]);
    expect((await report({ ...range(9), cashierId: 'cashier-2' })).refundRows).toEqual([]);
  });
  it('r9: the failure is observed after the period', async () => {
    expect((await report(range(8))).refundRows).toEqual([failed]);
  });
  it('r10: a failure without an observation does not count', async () => {
    expect((await report(range(10))).refundRows).toEqual([]);
  });
  it('r11: a dashboard refund follows the sale register and cashier', async () => {
    expect((await report(range(11))).refundRows).toEqual([dashboard]);
    expect((await report({ ...range(11), registerId: A, cashierId: 'cashier-1' })).refundRows).toEqual([dashboard]);
    expect((await report({ ...range(11), registerId: B })).refundRows).toEqual([]);
    expect((await report({ ...range(11), cashierId: 'cashier-2' })).refundRows).toEqual([]);
  });
  it('r12: a till refund follows its own register and cashier only', async () => {
    expect((await report({ ...range(12), registerId: B, cashierId: 'cashier-2' })).refundRows).toEqual([away]);
    expect((await report({ ...range(12), registerId: A })).refundRows).toEqual([]);
    expect((await report({ ...range(12), cashierId: 'cashier-1' })).refundRows).toEqual([]);
  });
  it('r13: another channel and an online order contribute no refunds', async () => {
    expect((await report(range(13))).refundRows).toEqual([]);
  });
  it('r14: from is inclusive and to exclusive', async () => {
    expect((await report(range(2, 3))).refundRows).toEqual([cash]);
  });
  it('r15: three rows fit, four refunds or three plus a correction omit the list', async () => {
    const service = server.app.get(ReportService) as unknown as { refundRowsMax: number };
    const max = service.refundRowsMax;
    try {
      service.refundRowsMax = 3;
      expect((await report(range(2, 5))).refundRows).toEqual([cash, noReason, rounded]);
      expect((await report(range(3, 6))).refundRows).toBeNull();
      expect((await report(range(6, 10))).refundRows).toBeNull();
    } finally {
      service.refundRowsMax = max;
    }
  });
  it('r16: v7 matches v6 except for version and refundRows', async () => {
    const params = range(0, 20);
    const { refundRows, version, ...rest } = await report(params);
    expect({ ...rest, version: 6 }).toEqual(await report(params, 6));
  });
  it('r17: missing ReadOrder and bad queries have the same errors as v6', async () => {
    const params = range(2), bad = { ...params, cashierId: '' };
    expect(await report(params, 7, till, 403)).toEqual(await report(params, 6, till, 403));
    expect(await report(bad, 7, reporter, 400)).toEqual(await report(bad, 6, reporter, 400));
  });
  it('r18: ties sort by encoded id, then refund before correction', async () => {
    expect(tiedFailed.id < tied.id).toBe(true);
    expect((await report(range(18))).refundRows).toEqual([
      tiedFailed, { ...tiedFailed, kind: 'correction', amountMinor: -1000 }, tied,
    ]);
  });
});
