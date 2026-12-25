// #886 desk ruling: the plugin wire carries Vendure raw money units.
// The TallyUI connector converts between those units and ISO minor units.
import { randomUUID } from 'node:crypto';
import { ConfigService, DefaultMoneyStrategy } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

class ZeroDecimalMoneyStrategy extends DefaultMoneyStrategy { readonly precision = 0; }

describe('a precision-0 store selling JPY: refund and product edit compare raw yen (#886)', () => {
  const { init, server, adminClient, variantIds, run } = createPluginTestEnvironment({
    entityOptions: { moneyStrategy: new ZeroDecimalMoneyStrategy() },
  });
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
      id: $id, prices: [{ currencyCode: JPY, price: 1200 }]
    }]) { id } }`), { id: mug });
    mugProduct = (await adminClient.query(parse('query($id: ID!) { productVariant(id: $id) { product { id } } }'),
      { id: mug })).productVariant.product.id;
    const opened = await post(envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 }));
    expect(opened).toMatchObject({ status: 'applied' });
    const command = orderCommand([{ variantId: mug, quantity: 1, unitPriceMinor: 1200 }]);
    command.payload.currency = 'JPY';
    command.payload.display!.currency = 'JPY';
    command.payload.display!.exponent = 0;
    T = command.payload.totalMinor;
    expect(T).toBe(1500);
    command.payload.payments = [{ clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: T }];
    const result = await run(command);
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    orderId = result.serverRefs!.orderId;
    const order = await adminOrder();
    expect(order.totalWithTax).toBe(T);
    lines = order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true }));
  });
  afterAll(() => server.destroy());

  it('the store runs at precision 0', () => {
    expect(server.app.get(ConfigService).entityOptions.moneyStrategy.precision).toBe(0);
  });

  it('r1: refuses a refund one raw unit short without recording a refund', async () => {
    const command = refund(T - 1);
    expect(await post(command)).toEqual({ id: command.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
      message: "Refund total 1499 does not match the server's 1500", data: { expectedMinor: 1499, serverMinor: 1500 } } });
    expect((await adminOrder()).payments.flatMap(payment => payment.refunds)).toEqual([]);
  });

  it('r2: refuses a refund rescaled to cents without recording a refund', async () => {
    const command = refund(T * 100);
    expect(await post(command)).toEqual({ id: command.id, status: 'rejected', released: true, error: { code: 'amount_mismatch',
      message: "Refund total 150000 does not match the server's 1500", data: { expectedMinor: 150000, serverMinor: 1500 } } });
    expect((await adminOrder()).payments.flatMap(payment => payment.refunds)).toEqual([]);
  });

  it('r3: settles the external refund for the raw order total', async () => {
    expect(await post(refund(T))).toMatchObject({ status: 'applied', refund: {
      byMethod: { external: 1500 }, refunds: [{ state: 'Settled', totalMinor: 1500 }],
    } });
    expect((await adminOrder()).payments.flatMap(payment => payment.refunds)).toEqual([{ total: 1500 }]);
  });

  it('e1: reads the raw stored base price', async () => {
    expect((await read(mugProduct)).body.snapshot.basePrice).toEqual({ amount: 1200, currency: 'JPY', taxInclusive: false });
  });

  it('e2: compares raw base prices for conflict, saved and already', async () => {
    const change = { field: 'basePrice', from: 1200, to: 1300, basis: { currency: 'JPY', taxInclusive: false } };
    expect((await edit(mugProduct, { change: { ...change, from: 120000 } })).body)
      .toMatchObject({ status: 'conflict', snapshot: { basePrice: { amount: 1200 } } });
    expect((await adminVariant(mug)).price).toBe(1200);
    expect((await edit(mugProduct, { change })).body).toMatchObject({ status: 'saved', snapshot: { basePrice: { amount: 1300 } } });
    expect((await adminVariant(mug)).price).toBe(1300);
    expect((await edit(mugProduct, { change })).body).toMatchObject({ status: 'already', snapshot: { basePrice: { amount: 1300 } } });
  });
});
