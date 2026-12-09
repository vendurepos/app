import { randomUUID } from 'node:crypto';
import { dummyPaymentHandler, ProductVariant, TransactionalConnection } from '@vendure/core';
import type { Channel, ID, Injector, Order, OrderLine, OrderSellerStrategy, RequestContext, SplitOrderContents } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TallySalesReportV6 } from '../src/service/report.service';
import { createPluginTestEnvironment } from './env';
import { createStorefrontMethods, guestOrder } from './shop';

// A line's seller is the channel its variant's sku maps to; at placement each seller's lines become a Seller order.
class TestSellerStrategy implements OrderSellerStrategy {
  readonly sellers = new Map<string, string>(); // variant sku → seller channel code, filled from Admin readbacks
  private connection!: TransactionalConnection;

  init(injector: Injector) {
    this.connection = injector.get(TransactionalConnection);
  }

  async setOrderLineSellerChannel(ctx: RequestContext, orderLine: OrderLine): Promise<Channel | undefined> {
    const variant = await this.connection.getRepository(ctx, ProductVariant)
      .findOne({ where: { id: orderLine.productVariant.id }, relations: ['channels'] });
    const code = variant && this.sellers.get(variant.sku);
    return variant?.channels.find(channel => channel.code === code);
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
type RawAggregate = RawOrder & { channels: Array<{ code: string }>; sellerOrders: Array<RawOrder & { channels: Array<{ code: string }> }> };

const HOUR = 3_600_000;
const total = (order: Pick<RawOrder, 'subTotalWithTax' | 'shippingWithTax'>) => order.subTotalWithTax + order.shippingWithTax;

/**
 * vendurepos/app#784: two sellers' channels, seller-a selling the mug and seller-b the beans, and two storefront checkouts
 * in the default channel, each with one mug and one beans; the second checkout's aggregate is then cancelled. seller-a also
 * stocks the beans, and a third checkout of one mug and one beans is placed with seller-a's token.
 */
describe('GET /tally/v1/reports/sales/v6 with split orders (vendurepos/app#784)', () => {
  const strategy = new TestSellerStrategy();
  const environment = createPluginTestEnvironment({
    paymentOptions: { paymentMethodHandlers: [dummyPaymentHandler] },
    orderOptions: { orderSellerStrategy: strategy },
  });
  const { server, adminClient, shopClient, variantIds } = environment;
  let base: string;
  let superadmin: Record<string, string>;
  const tokens = { 'seller-a': `seller-a-${randomUUID()}`, 'seller-b': `seller-b-${randomUUID()}` };
  let range: { from: string; to: string };
  let checkouts: [RawAggregate, RawAggregate, RawAggregate];

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    superadmin = { Authorization: `Bearer ${adminClient.getAuthToken()}` };
    const storefront = await createStorefrontMethods(adminClient);
    const { activeChannel } = await adminClient.query<{ activeChannel: {
      token: string; defaultCurrencyCode: string; pricesIncludeTax: boolean; defaultLanguageCode: string;
      defaultTaxZone: { id: string }; defaultShippingZone: { id: string };
    } }>(parse(`query { activeChannel {
      token defaultCurrencyCode pricesIncludeTax defaultLanguageCode defaultTaxZone { id } defaultShippingZone { id }
    } }`));
    const assignProducts = (productIds: string[], channelId: string) => adminClient.query(parse(`mutation Assign($input: AssignProductsToChannelInput!) {
      assignProductsToChannel(input: $input) { id }
    }`), { input: { productIds, channelId, priceFactor: 1 } });
    const channelIds: Record<string, string> = {}, productIds: Record<string, string> = {};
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
      const { productVariant } = await adminClient.query<{ productVariant: { sku: string; product: { id: string } } }>(parse(`query Variant($id: ID!) {
        productVariant(id: $id) { sku product { id } }
      }`), { id: variantId });
      strategy.sellers.set(productVariant.sku, code);
      [channelIds[code], productIds[code]] = [createChannel.id, productVariant.product.id];
      await assignProducts([productVariant.product.id], createChannel.id);
    }
    // seller-a also stocks the beans; its storefront needs the shipping method, the payment method and the stock location.
    await assignProducts([productIds['seller-b']], channelIds['seller-a']);
    const { paymentMethods, stockLocations } = await adminClient.query<{ paymentMethods: { items: Array<{ id: string; code: string }> };
      stockLocations: { items: Array<{ id: string }> } }>(parse('query { paymentMethods { items { id code } } stockLocations { items { id } } }'));
    // One mutation per request: Vendure decodes ids by argument name across an operation, and each argument is called input.
    const channelId = channelIds['seller-a'];
    for (const [field, input] of Object.entries({
      assignShippingMethodsToChannel: { channelId, shippingMethodIds: [storefront.standardShippingId] },
      assignPaymentMethodsToChannel: { channelId, paymentMethodIds: paymentMethods.items.filter(method => method.code === storefront.dummyPaymentCode).map(method => method.id) },
      assignStockLocationsToChannel: { channelId, stockLocationIds: stockLocations.items.map(item => item.id) },
    })) {
      await adminClient.query(parse(`mutation Setup($input: A${field.slice(1)}Input!) { ${field}(input: $input) { id } }`), { input });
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
    shopClient.setChannelToken(tokens['seller-a']);
    let third: string;
    try {
      third = await checkout();
    } finally {
      shopClient.setChannelToken(activeChannel.token);
    }
    checkouts = [await readAggregate(first), await readAggregate(second), await readAggregate(third)];
  });
  afterAll(() => server.destroy());

  async function readAggregate(id: string): Promise<RawAggregate> {
    const { order } = await adminClient.query<{ order: RawAggregate }>(parse(`query Order($id: ID!) { order(id: $id) {
      id type state subTotalWithTax shippingWithTax channels { code }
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
    const [placed, cancelled, sellerPlaced] = checkouts;
    expect([placed.type, placed.state]).toEqual(['Aggregate', 'PaymentSettled']);
    const channelsOf = (aggregate: RawAggregate) =>
      aggregate.sellerOrders.map(order => `${order.type}:${order.channels.map(channel => channel.code).sort().join(',')}`).sort();
    expect(channelsOf(placed)).toEqual(['Seller:__default_channel__,seller-a', 'Seller:__default_channel__,seller-b']);
    expect([cancelled.type, cancelled.state]).toEqual(['Aggregate', 'Cancelled']);
    expect(channelsOf(cancelled)).toEqual(channelsOf(placed));
    expect(cancelled.sellerOrders.map(order => order.state)).not.toContain('Cancelled');
    expect(sellerPlaced.channels.map(channel => channel.code).sort()).toEqual(['__default_channel__', 'seller-a']);
    expect(channelsOf(sellerPlaced)).toEqual(channelsOf(placed));
    expect((await v6()).online).toEqual({ orderCount: 2, salesMinor: total(placed) + total(sellerPlaced) });
  });

  it('2. seller channels A and B each count only their own seller order, wherever the checkout was placed', async () => {
    const [placed, , sellerPlaced] = checkouts;
    for (const code of ['seller-a', 'seller-b'] as const) {
      expect((await v6({ 'vendure-token': tokens[code] })).online, code)
        .toEqual({ orderCount: 2, salesMinor: total(sellerOrder(placed, code)) + total(sellerOrder(sellerPlaced, code)) });
    }
  });
});
