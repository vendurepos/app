// #886 desk ruling: the plugin wire carries Vendure raw money units.
// The TallyUI connector converts between those units and ISO minor units.
// #911: Vendure's default precision 2 selling JPY, so ¥1,200 is raw 120000 and raw is not ISO yen.
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { displayAtIso, orderCommand } from './payloads';

describe('a precision-2 store selling JPY: refund and product edit compare raw units, not ISO yen (#911)', () => {
  const { init, server, adminClient, variantIds, run } = createPluginTestEnvironment();
  const session = { registerId: randomUUID(), sessionId: randomUUID() };
  let mug: string, mugProduct: string, orderId: string, T: number;
  let lines: OrderRefundPayload['lines'];

  const call = async (path: string, body?: unknown, method = 'POST', headers: Record<string, string> = {}) => {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}`, 'X-Tally-Protocol': '1', ...headers } });
    return { status: response.status, body: await response.json() };
  };
  const read = (product: string, variantId?: string, headers?: Record<string, string>) =>
    call(`products/${product}/edit${variantId ? `?variantId=${variantId}` : ''}`, undefined, 'GET', headers);
  const edit = (product: string, body: unknown, headers?: Record<string, string>) => call(`products/${product}/edit`, body, 'POST', headers);
  const adminVariant = async (id: string) =>
    (await adminClient.query(parse('query($id: ID!) { productVariant(id: $id) { price stockLevels { stockOnHand } } }'), { id })).productVariant;
  const envelope = (type: string, payload: unknown) => ({
    id: randomUUID(), type, version: 1, createdAt: new Date().toISOString(), deviceId: 'refund-till', attempt: 1, payload,
  });
  async function post(command: ReturnType<typeof envelope>) {
    const response = await call('commands', { commands: [command] });
    expect(response.status).toBe(200);
    return response.body.results[0];
  }
  function refund(totalMinor: number) {
    return envelope('order.refund', { clientRefundId: randomUUID(), orderId, ...session, createdAt: new Date().toISOString(),
      lines, shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor,
    } satisfies OrderRefundPayload);
  }
  async function adminOrder() {
    const { order } = await adminClient.query<{ order: { totalWithTax: number; lines: { id: string; quantity: number }[];
      payments: { refunds: { total: number }[] }[] } }>(parse(`query($id: ID!) { order(id: $id) {
        totalWithTax lines { id quantity } payments { refunds { total } }
      } }`), { id: orderId });
    return order;
  }

  beforeAll(async () => {
    await init();
    mug = variantIds.mug[0];
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }'));
    const { updateChannel } = await adminClient.query(parse(`mutation($id: ID!) { updateChannel(input: {
      id: $id, availableCurrencyCodes: [EUR, JPY], defaultCurrencyCode: JPY, pricesIncludeTax: false
    }) { ... on Channel { defaultCurrencyCode } } }`), { id: activeChannel.id });
    expect(updateChannel.defaultCurrencyCode).toBe('JPY');
    await adminClient.query(parse(`mutation($id: ID!) { updateProductVariants(input: [{
      id: $id, prices: [{ currencyCode: JPY, price: 120000 }]
    }]) { id } }`), { id: mug });
    mugProduct = (await adminClient.query(parse('query($id: ID!) { productVariant(id: $id) { product { id } } }'),
      { id: mug })).productVariant.product.id;
    const opened = await post({ ...envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 }), version: 6 });
    expect(opened).toMatchObject({ status: 'applied' });
    const command = orderCommand([{ variantId: mug, quantity: 1, unitPriceMinor: 120000 }]);
    command.payload.currency = 'JPY';
    command.payload.display!.currency = 'JPY';
    command.payload.display!.exponent = 0;
    displayAtIso(command.payload, 2);
    T = command.payload.totalMinor;
    expect(T).toBe(150000);
    command.payload.payments = [{ clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: T }];
    const result = await run(command);
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    orderId = result.serverRefs!.orderId;
    const order = await adminOrder();
    expect(order.totalWithTax).toBe(T);
    lines = order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true }));
  });
  afterAll(() => server.destroy());

  it('the store runs at precision 2', () => {
    expect(server.app.get(ConfigService).entityOptions.moneyStrategy.precision).toBe(2);
  });

  it('o1: a sale whose display is in raw units, as a till before the cutover sends it, is refused invalid_payload', async () => {
    const command = orderCommand([{ variantId: mug, quantity: 1, unitPriceMinor: 120000 }],
      [{ method: 'external', reference: 'card-1', amountMinor: 150000 }]);
    command.payload.currency = 'JPY';
    Object.assign(command.payload.display!, { currency: 'JPY', exponent: 0 });
    const result = await run(command);
    expect(result).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: expect.stringContaining("display.totalMinor: expected payload.totalMinor at the store's precision") } });
    expect(result).not.toHaveProperty('serverRefs');
  });

  it('r1: refuses a refund one raw unit short without recording a refund', async () => {
    const command = refund(T - 1);
    expect(await post(command)).toEqual({ id: command.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
      message: "Refund total 149999 does not match the server's 150000", data: { expectedMinor: 149999, serverMinor: 150000 } } });
    expect((await adminOrder()).payments.flatMap(payment => payment.refunds)).toEqual([]);
  });

  it('r2: refuses a refund in ISO yen (raw / 100) without recording a refund', async () => {
    const command = refund(T / 100);
    expect(await post(command)).toEqual({ id: command.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
      message: "Refund total 1500 does not match the server's 150000", data: { expectedMinor: 1500, serverMinor: 150000 } } });
    expect((await adminOrder()).payments.flatMap(payment => payment.refunds)).toEqual([]);
  });

  it('r3: settles the external refund for the raw order total', async () => {
    expect(await post(refund(T))).toMatchObject({ status: 'applied', refund: {
      byMethod: { external: 150000 }, refunds: [{ state: 'Settled', totalMinor: 150000 }],
    } });
    expect((await adminOrder()).payments.flatMap(payment => payment.refunds)).toEqual([{ total: 150000 }]);
  });

  it('e1: reads the raw stored base price', async () => {
    expect((await read(mugProduct)).body.snapshot.basePrice).toEqual({ amount: 120000, currency: 'JPY', taxInclusive: false });
  });

  it('e2: compares raw base prices for conflict, saved and already', async () => {
    const change = { field: 'basePrice', from: 120000, to: 130000, basis: { currency: 'JPY', taxInclusive: false } };
    expect((await edit(mugProduct, { change: { ...change, from: 1200 } })).body)
      .toMatchObject({ status: 'conflict', snapshot: { basePrice: { amount: 120000 } } });
    expect((await adminVariant(mug)).price).toBe(120000);
    expect((await edit(mugProduct, { change })).body).toMatchObject({ status: 'saved', snapshot: { basePrice: { amount: 130000 } } });
    expect((await adminVariant(mug)).price).toBe(130000);
    expect((await edit(mugProduct, { change })).body).toMatchObject({ status: 'already', snapshot: { basePrice: { amount: 130000 } } });
  });
});
