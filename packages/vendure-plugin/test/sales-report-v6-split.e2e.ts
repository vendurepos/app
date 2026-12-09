import { randomUUID } from 'node:crypto';
import { dummyPaymentHandler, ProductVariant, TransactionalConnection } from '@vendure/core';
import type { Channel, ID, Injector, Order, OrderLine, OrderSellerStrategy, RequestContext, SplitOrderContents } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TallySalesReportV6 } from '../src/service/report.service';
import { createPluginTestEnvironment } from './env';
import { createStorefrontMethods, guestOrder } from './shop';

// A line's seller is the `seller-` channel its variant is in; at placement each seller's lines become a Seller order.
class TestSellerStrategy implements OrderSellerStrategy {
  private connection!: TransactionalConnection;

  init(injector: Injector) {
    this.connection = injector.get(TransactionalConnection);
  }

  async setOrderLineSellerChannel(ctx: RequestContext, orderLine: OrderLine): Promise<Channel | undefined> {
    const variant = await this.connection.getRepository(ctx, ProductVariant)
      .findOne({ where: { id: orderLine.productVariant.id }, relations: ['channels'] });
    return variant?.channels.find(channel => channel.code.startsWith('seller-'));
  }

  splitOrder(ctx: RequestContext, order: Order): SplitOrderContents[] {
    const groups = new Map<ID, OrderLine[]>();
    for (const line of order.lines) {
      const channelId = line.sellerChannelId ?? ctx.channelId;
      groups.set(channelId, [...(groups.get(channelId) ?? []), line]);
    }
    return [...groups].map(([channelId, lines]) => ({
      channelId, state: order.state, lines,
      shippingLines: order.shippingLines.filter(shipping => lines.some(line => line.shippingLineId === shipping.id)),
    }));
  }
}

// An order as Vendure's Admin API reads it back: every expected figure is derived from these.
type RawOrder = { id: string; type: string; state: string; subTotalWithTax: number; shippingWithTax: number };
type RawAggregate = RawOrder & { sellerOrders: Array<RawOrder & { channels: Array<{ code: string }> }> };

const HOUR = 3_600_000;
const total = (order: Pick<RawOrder, 'subTotalWithTax' | 'shippingWithTax'>) => order.subTotalWithTax + order.shippingWithTax;

/**
 * vendurepos/app#784: two sellers' channels, seller-a selling the mug and seller-b the beans, and two storefront checkouts
 * in the default channel, each with one mug and one beans; the second checkout's aggregate is then cancelled.
 */
describe('GET /tally/v1/reports/sales/v6 with split orders (vendurepos/app#784)', () => {
  const environment = createPluginTestEnvironment({
    paymentOptions: { paymentMethodHandlers: [dummyPaymentHandler] },
    orderOptions: { orderSellerStrategy: new TestSellerStrategy() },
  });
  const { server, adminClient, shopClient, variantIds } = environment;
  let base: string;
  let superadmin: Record<string, string>;
  const tokens = { 'seller-a': `seller-a-${randomUUID()}`, 'seller-b': `seller-b-${randomUUID()}` };
  let range: { from: string; to: string };
  let checkouts: [RawAggregate, RawAggregate];

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    superadmin = { Authorization: `Bearer ${adminClient.getAuthToken()}` };
    const storefront = await createStorefrontMethods(adminClient);
    const { activeChannel } = await adminClient.query<{ activeChannel: {
      defaultCurrencyCode: string; pricesIncludeTax: boolean; defaultLanguageCode: string;
      defaultTaxZone: { id: string }; defaultShippingZone: { id: string };
    } }>(parse(`query { activeChannel {
      defaultCurrencyCode pricesIncludeTax defaultLanguageCode defaultTaxZone { id } defaultShippingZone { id }
    } }`));
    for (const [code, variantId] of [['seller-a', variantIds.mug[0]], ['seller-b', variantIds.beans[0]]] as const) {
      const { createSeller } = await adminClient.query<{ createSeller: { id: string } }>(parse(`mutation Seller($input: CreateSellerInput!) {
        createSeller(input: $input) { id }
      }`), { input: { name: code } });
      const { createChannel } = await adminClient.query<{ createChannel: { id: string } }>(parse(`mutation Channel($input: CreateChannelInput!) {
        createChannel(input: $input) { ... on Channel { id } ... on ErrorResult { message } }
      }`), { input: {
        code, token: tokens[code], sellerId: createSeller.id, defaultLanguageCode: activeChannel.defaultLanguageCode,
        pricesIncludeTax: activeChannel.pricesIncludeTax, defaultCurrencyCode: activeChannel.defaultCurrencyCode,
        availableCurrencyCodes: [activeChannel.defaultCurrencyCode],
        defaultTaxZoneId: activeChannel.defaultTaxZone.id, defaultShippingZoneId: activeChannel.defaultShippingZone.id,
      } });
      expect(createChannel.id, JSON.stringify(createChannel)).toEqual(expect.any(String));
      const { productVariant } = await adminClient.query<{ productVariant: { product: { id: string } } }>(parse(`query Variant($id: ID!) {
        productVariant(id: $id) { product { id } }
      }`), { id: variantId });
      await adminClient.query(parse(`mutation Assign($input: AssignProductsToChannelInput!) {
        assignProductsToChannel(input: $input) { id }
      }`), { input: { productIds: [productVariant.product.id], channelId: createChannel.id, priceFactor: 1 } });
    }

    const now = Date.now();
    range = { from: new Date(now - 3 * HOUR).toISOString(), to: new Date(now + HOUR).toISOString() };
    async function checkout() {
      const order = await guestOrder(shopClient, variantIds.mug[0], `v6-split-${randomUUID()}@customer.example`);
      const { addItemToOrder } = await shopClient.query<{ addItemToOrder: { state?: string; errorCode?: string } }>(parse(`mutation($id: ID!) {
        addItemToOrder(productVariantId: $id, quantity: 1) { ... on Order { state } ... on ErrorResult { errorCode message } }
      }`), { id: variantIds.beans[0] });
      expect(addItemToOrder, JSON.stringify(addItemToOrder)).toMatchObject({ state: 'AddingItems' });
      await order.setShipping(storefront.standardShippingId);
      await order.arrangePayment();
      const paid = await order.pay(storefront.dummyPaymentCode);
      expect(paid, JSON.stringify(paid)).toMatchObject({ state: 'PaymentSettled' });
      return paid.id!;
    }
    const first = await checkout();
    const second = await checkout();
    const { cancelOrder } = await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } }
    }`), { input: { orderId: second, reason: 'test' } });
    expect(cancelOrder).toMatchObject({ state: 'Cancelled' });
    checkouts = [await readAggregate(first), await readAggregate(second)];
  });
  afterAll(() => server.destroy());

  async function readAggregate(id: string): Promise<RawAggregate> {
    const { order } = await adminClient.query<{ order: RawAggregate }>(parse(`query Order($id: ID!) { order(id: $id) {
      id type state subTotalWithTax shippingWithTax
      sellerOrders { id type state subTotalWithTax shippingWithTax channels { code } }
    } }`), { id });
    return order;
  }
  async function v6(channel: Record<string, string> = {}): Promise<TallySalesReportV6> {
    const response = await fetch(`${base}/tally/v1/reports/sales/v6?${new URLSearchParams({ timezone: 'UTC', ...range })}`,
      { headers: { ...superadmin, ...channel } });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  }
  const sellerOrder = (aggregate: RawAggregate, code: string) =>
    aggregate.sellerOrders.find(order => order.channels.some(channel => channel.code === code))!;

  it('1. the default channel counts a split checkout once, at its aggregate, and a cancelled aggregate not at all', async () => {
    const [placed, cancelled] = checkouts;
    expect([placed.type, placed.state]).toEqual(['Aggregate', 'PaymentSettled']);
    const channelsOf = (aggregate: RawAggregate) =>
      aggregate.sellerOrders.map(order => `${order.type}:${order.channels.map(channel => channel.code).sort().join(',')}`).sort();
    expect(channelsOf(placed)).toEqual(['Seller:__default_channel__,seller-a', 'Seller:__default_channel__,seller-b']);
    expect([cancelled.type, cancelled.state]).toEqual(['Aggregate', 'Cancelled']);
    expect(channelsOf(cancelled)).toEqual(channelsOf(placed));
    expect(cancelled.sellerOrders.map(order => order.state)).not.toContain('Cancelled');
    expect((await v6()).online).toEqual({ orderCount: 1, salesMinor: total(placed) });
  });

  it('2. seller channels A and B each count only their own seller order', async () => {
    const [placed] = checkouts;
    for (const code of ['seller-a', 'seller-b'] as const) {
      expect((await v6({ 'vendure-token': tokens[code] })).online, code).toEqual({ orderCount: 1, salesMinor: total(sellerOrder(placed, code)) });
    }
  });
});
