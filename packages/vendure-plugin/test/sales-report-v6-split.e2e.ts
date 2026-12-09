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
// The Online figure the named orders make up.
const figure = (...orders: RawOrder[]) => ({ orderCount: orders.length, salesMinor: orders.reduce((sum, order) => sum + total(order), 0) });

/**
 * vendurepos/app#784: two sellers' channels, seller-a selling the mug and seller-b the beans, and two storefront checkouts
 * in the default channel, each with one mug and one beans; the second checkout's aggregate is then cancelled. seller-a also
 * stocks the beans, and a third checkout of one mug and one beans is placed with seller-a's token, then a fourth of beans
 * only (vendurepos/app#789). A fifth of one mug and one beans is placed in regional, a channel of the default channel's seller,
 * and a sixth in unowned, a channel created with no seller.
 */
describe('GET /tally/v1/reports/sales/v6 with split orders (vendurepos/app#784, #789)', () => {
  const strategy = new TestSellerStrategy();
  const environment = createPluginTestEnvironment({
    paymentOptions: { paymentMethodHandlers: [dummyPaymentHandler] },
    orderOptions: { orderSellerStrategy: strategy },
  });
  const { server, adminClient, shopClient, variantIds } = environment;
  let base: string;
  let superadmin: Record<string, string>;
  const tokens = { 'seller-a': `seller-a-${randomUUID()}`, 'seller-b': `seller-b-${randomUUID()}`, regional: `regional-${randomUUID()}`,
    unowned: `unowned-${randomUUID()}` };
  let range: { from: string; to: string };
  let checkouts: [RawAggregate, RawAggregate, RawAggregate, RawAggregate, RawAggregate, RawAggregate];

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    superadmin = { Authorization: `Bearer ${adminClient.getAuthToken()}` };
    const storefront = await createStorefrontMethods(adminClient);
    const { activeChannel } = await adminClient.query<{ activeChannel: {
      token: string; defaultCurrencyCode: string; pricesIncludeTax: boolean; defaultLanguageCode: string;
      defaultTaxZone: { id: string }; defaultShippingZone: { id: string }; seller: { id: string };
    } }>(parse(`query { activeChannel {
      token defaultCurrencyCode pricesIncludeTax defaultLanguageCode defaultTaxZone { id } defaultShippingZone { id } seller { id }
    } }`));
    const assignProducts = (productIds: string[], channelId: string) => adminClient.query(parse(`mutation Assign($input: AssignProductsToChannelInput!) {
      assignProductsToChannel(input: $input) { id }
    }`), { input: { productIds, channelId, priceFactor: 1 } });
    const channelIds: Record<string, string> = {}, productIds: Record<string, string> = {};
    async function createChannel(code: keyof typeof tokens, sellerId?: string) {
      const { createChannel: channel } = await adminClient.query<{ createChannel: { id: string } }>(parse(`mutation Channel($input: CreateChannelInput!) {
        createChannel(input: $input) { ... on Channel { id } ... on ErrorResult { message } }
      }`), { input: {
        code, token: tokens[code], ...(sellerId === undefined ? {} : { sellerId }), defaultLanguageCode: activeChannel.defaultLanguageCode,
        pricesIncludeTax: activeChannel.pricesIncludeTax, defaultCurrencyCode: activeChannel.defaultCurrencyCode,
        availableCurrencyCodes: [activeChannel.defaultCurrencyCode],
        defaultTaxZoneId: activeChannel.defaultTaxZone.id, defaultShippingZoneId: activeChannel.defaultShippingZone.id,
      } });
      expect(channel.id, JSON.stringify(channel)).toEqual(expect.any(String));
      return channel.id;
    }
    for (const [code, variantId] of [['seller-a', variantIds.mug[0]], ['seller-b', variantIds.beans[0]]] as const) {
      const { createSeller } = await adminClient.query<{ createSeller: { id: string } }>(parse(`mutation Seller($input: CreateSellerInput!) {
        createSeller(input: $input) { id }
      }`), { input: { name: code } });
      const channelId = await createChannel(code, createSeller.id);
      const { productVariant } = await adminClient.query<{ productVariant: { sku: string; product: { id: string } } }>(parse(`query Variant($id: ID!) {
        productVariant(id: $id) { sku product { id } }
      }`), { id: variantId });
      strategy.sellers.set(productVariant.sku, code);
      [channelIds[code], productIds[code]] = [channelId, productVariant.product.id];
      await assignProducts([productVariant.product.id], channelId);
    }
    // seller-a also stocks the beans, and regional, a channel of the default channel's seller, and unowned, a channel with no
    // seller, sell both; each storefront needs the shipping method, the payment method and the stock location.
    channelIds.regional = await createChannel('regional', activeChannel.seller.id);
    channelIds.unowned = await createChannel('unowned');
    await assignProducts([productIds['seller-b']], channelIds['seller-a']);
    await assignProducts([productIds['seller-a'], productIds['seller-b']], channelIds.regional);
    await assignProducts([productIds['seller-a'], productIds['seller-b']], channelIds.unowned);
    const { paymentMethods, stockLocations } = await adminClient.query<{ paymentMethods: { items: Array<{ id: string; code: string }> };
      stockLocations: { items: Array<{ id: string }> } }>(parse('query { paymentMethods { items { id code } } stockLocations { items { id } } }'));
    // One mutation per request: Vendure decodes ids by argument name across an operation, and each argument is called input.
    for (const channelId of [channelIds['seller-a'], channelIds.regional, channelIds.unowned]) {
      for (const [field, input] of Object.entries({
        assignShippingMethodsToChannel: { channelId, shippingMethodIds: [storefront.standardShippingId] },
        assignPaymentMethodsToChannel: { channelId, paymentMethodIds: paymentMethods.items.filter(method => method.code === storefront.dummyPaymentCode).map(method => method.id) },
        assignStockLocationsToChannel: { channelId, stockLocationIds: stockLocations.items.map(item => item.id) },
      })) {
        await adminClient.query(parse(`mutation Setup($input: A${field.slice(1)}Input!) { ${field}(input: $input) { id } }`), { input });
      }
    }

    const now = Date.now();
    range = { from: new Date(now - 3 * HOUR).toISOString(), to: new Date(now + HOUR).toISOString() };
    async function checkout(beansOnly = false) {
      const order = await guestOrder(shopClient, (beansOnly ? variantIds.beans : variantIds.mug)[0], `v6-split-${randomUUID()}@customer.example`);
      if (!beansOnly) {
        const { addItemToOrder } = await shopClient.query<{ addItemToOrder: { state?: string; errorCode?: string } }>(parse(`mutation($id: ID!) {
          addItemToOrder(productVariantId: $id, quantity: 1) { ... on Order { state } ... on ErrorResult { errorCode message } }
        }`), { id: variantIds.beans[0] });
        expect(addItemToOrder, JSON.stringify(addItemToOrder)).toMatchObject({ state: 'AddingItems' });
      }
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
    let third: string, beansOnly: string, regional: string, unowned: string;
    try {
      shopClient.setChannelToken(tokens['seller-a']);
      third = await checkout();
      beansOnly = await checkout(true);
      shopClient.setChannelToken(tokens.regional);
      regional = await checkout();
      shopClient.setChannelToken(tokens.unowned);
      unowned = await checkout();
    } finally {
      shopClient.setChannelToken(activeChannel.token);
    }
    checkouts = [await readAggregate(first), await readAggregate(second), await readAggregate(third),
      await readAggregate(beansOnly), await readAggregate(regional), await readAggregate(unowned)];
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
  // A channel's seller orders among the named checkouts.
  const sharesOf = (code: string, ...aggregates: RawAggregate[]) =>
    aggregates.flatMap(aggregate => aggregate.sellerOrders.filter(order => order.channels.some(channel => channel.code === code)));
  const codesOf = (order: { channels: Array<{ code: string }> }) => order.channels.map(channel => channel.code).sort();
  // What one checkout adds to a channel's figure: the figure less the named orders of the other checkouts.
  async function added(code: keyof typeof tokens | 'default', ...others: RawOrder[]) {
    const online = (await v6(code === 'default' ? {} : { 'vendure-token': tokens[code] })).online!;
    const rest = figure(...others);
    return { orderCount: online.orderCount - rest.orderCount, salesMinor: online.salesMinor - rest.salesMinor };
  }

  it('1. the default channel counts a split checkout once, at its aggregate, and a cancelled aggregate not at all', async () => {
    const [placed, cancelled, sellerPlaced, beansOnly, regional, unowned] = checkouts;
    expect([placed.type, placed.state]).toEqual(['Aggregate', 'PaymentSettled']);
    const channelsOf = (aggregate: RawAggregate) =>
      aggregate.sellerOrders.map(order => `${order.type}:${order.channels.map(channel => channel.code).sort().join(',')}`).sort();
    expect(channelsOf(placed)).toEqual(['Seller:__default_channel__,seller-a', 'Seller:__default_channel__,seller-b']);
    expect([cancelled.type, cancelled.state]).toEqual(['Aggregate', 'Cancelled']);
    expect(channelsOf(cancelled)).toEqual(channelsOf(placed));
    expect(cancelled.sellerOrders.map(order => order.state)).not.toContain('Cancelled');
    expect(sellerPlaced.channels.map(channel => channel.code).sort()).toEqual(['__default_channel__', 'seller-a']);
    expect(channelsOf(sellerPlaced)).toEqual(channelsOf(placed));
    expect((await v6()).online).toEqual(figure(placed, sellerPlaced, beansOnly, regional, unowned));
  });

  it('2. seller channels A and B each count only their own seller order, wherever the checkout was placed', async () => {
    const [placed, , sellerPlaced, beansOnly, regional, unowned] = checkouts;
    for (const code of ['seller-a', 'seller-b'] as const) {
      expect((await v6({ 'vendure-token': tokens[code] })).online, code)
        .toEqual(figure(...sharesOf(code, placed, sellerPlaced, beansOnly, regional, unowned)));
    }
  });

  it("3. a two-seller checkout placed with seller-a's token counts a's share in seller-a and b's share in seller-b (vendurepos/app#789)", async () => {
    const [placed, , sellerPlaced, beansOnly, regional, unowned] = checkouts;
    const [a, b] = [sellerOrder(sellerPlaced, 'seller-a'), sellerOrder(sellerPlaced, 'seller-b')];
    expect([codesOf(a), codesOf(b)]).toEqual([['__default_channel__', 'seller-a'], ['__default_channel__', 'seller-b']]);
    expect(total(a)).not.toBe(total(b));
    for (const [code, share] of [['seller-a', a], ['seller-b', b]] as const) {
      // The channel's figure less its shares of the first, fourth, fifth and sixth checkouts is its share of this one.
      expect(await added(code, ...sharesOf(code, placed, beansOnly, regional, unowned)), code).toEqual(figure(share));
    }
  });

  it("4. a beans-only checkout placed with seller-a's token counts in seller-b and default, never in seller-a", async () => {
    const [placed, , sellerPlaced, beansOnly, regional, unowned] = checkouts;
    expect([beansOnly.type, codesOf(beansOnly), beansOnly.sellerOrders.map(codesOf)])
      .toEqual(['Aggregate', ['__default_channel__', 'seller-a'], [['__default_channel__', 'seller-b']]]);
    const others = [placed, sellerPlaced, regional, unowned];
    expect(await added('seller-a', ...sharesOf('seller-a', ...others))).toEqual(figure());
    expect(await added('seller-b', ...sharesOf('seller-b', ...others))).toEqual(figure(sellerOrder(beansOnly, 'seller-b')));
    expect(await added('default', ...others)).toEqual(figure(beansOnly));
  });

  it('5. a channel of the default seller counts a checkout placed in it at its aggregate, and each seller channel its share', async () => {
    const [placed, , sellerPlaced, beansOnly, regional, unowned] = checkouts;
    expect([regional.type, codesOf(regional), regional.sellerOrders.map(codesOf).sort()]).toEqual(['Aggregate',
      ['__default_channel__', 'regional'], [['__default_channel__', 'seller-a'], ['__default_channel__', 'seller-b']]]);
    expect(await added('regional')).toEqual(figure(regional));
    const others = [placed, sellerPlaced, beansOnly, unowned];
    for (const code of ['seller-a', 'seller-b'] as const) {
      expect(await added(code, ...sharesOf(code, ...others)), code).toEqual(figure(sellerOrder(regional, code)));
    }
    expect(await added('default', ...others)).toEqual(figure(regional));
  });

  it('6. a channel with no seller is a seller channel: a checkout placed in it counts there not at all, at its aggregate in default and its shares in each seller channel', async () => {
    const [placed, , sellerPlaced, beansOnly, regional, unowned] = checkouts;
    expect([unowned.type, codesOf(unowned), unowned.sellerOrders.map(codesOf).sort()]).toEqual(['Aggregate',
      ['__default_channel__', 'unowned'], [['__default_channel__', 'seller-a'], ['__default_channel__', 'seller-b']]]);
    expect(await added('unowned')).toEqual(figure());
    const others = [placed, sellerPlaced, beansOnly, regional];
    for (const code of ['seller-a', 'seller-b'] as const) {
      expect(await added(code, ...sharesOf(code, ...others)), code).toEqual(figure(sellerOrder(unowned, code)));
    }
    expect(await added('default', ...others)).toEqual(figure(unowned));
  });
});
