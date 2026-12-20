import { randomUUID } from 'node:crypto';
import { Channel, Order, ShippingMethod, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { IsNull } from 'typeorm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

describe('shipping methods', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, decode, run } = environment;
  let connection: TransactionalConnection;
  let base: string;
  let defaultChannelId: string;
  let second: { id: string; token: string };
  const created: string[] = [];

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    base = await server.app.getUrl();
    const { activeChannel, zones } = await adminClient.query<{
      activeChannel: { id: string }; zones: { items: Array<{ id: string; name: string }> };
    }>(parse('query { activeChannel { id } zones { items { id name } } }'));
    defaultChannelId = decode(activeChannel.id);
    const denmark = zones.items.find(zone => zone.name === 'Denmark')!.id;
    const { createChannel } = await adminClient.query<{ createChannel: { id: string; token: string } }>(parse(`
      mutation Channel($input: CreateChannelInput!) { createChannel(input: $input) { ... on Channel { id token } } }`), { input: {
      code: 'shipping-second', token: 'shipping-second-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: denmark, defaultShippingZoneId: denmark,
    } });
    second = { id: decode(createChannel.id), token: createChannel.token };
  });
  afterEach(async () => {
    if (created.length) await connection.rawConnection.getRepository(ShippingMethod).delete(created.splice(0));
  });
  afterAll(() => server.destroy());

  async function createMethod(code: string, name: string) {
    const { createShippingMethod } = await adminClient.query<{ createShippingMethod: { id: string } }>(parse(`
      mutation Create($input: CreateShippingMethodInput!) { createShippingMethod(input: $input) { id } }`), { input: {
      code, fulfillmentHandler: 'manual-fulfillment',
      checker: { code: 'default-shipping-eligibility-checker', arguments: [{ name: 'orderMinimum', value: '0' }] },
      calculator: { code: 'default-shipping-calculator', arguments: [
        { name: 'rate', value: '900' }, { name: 'includesTax', value: 'auto' }, { name: 'taxRate', value: '0' },
      ] },
      translations: [{ languageCode: 'en', name, description: '' }],
    } });
    created.push(decode(createShippingMethod.id));
    return createShippingMethod.id;
  }
  const info = async (headers: Record<string, string> = {}) => (await fetch(`${base}/tally/v1/info`, {
    headers: { Authorization: `Bearer ${adminClient.getAuthToken()}`, ...headers } })).json();

  it('S1 returns an empty list when the channel has only tally-in-store', async () => {
    expect(await connection.rawConnection.getRepository(ShippingMethod).countBy({
      code: 'tally-in-store', deletedAt: IsNull(), channels: { id: defaultChannelId },
    })).toBe(1);
    expect((await info()).shippingMethods).toEqual([]);
  });

  it('S2 lists codes and translated names in creation order', async () => {
    await createMethod('courier', 'Courier');
    await createMethod('pickup', 'Collect later');
    expect((await info()).shippingMethods).toEqual([
      { id: 'courier', name: 'Courier' }, { id: 'pickup', name: 'Collect later' },
    ]);
  });

  it('S3 lists a second-channel method only with that channel’s token', async () => {
    const id = await createMethod('local', 'Local delivery');
    // Vendure refuses to remove a method from the default channel through the Admin API.
    const methods = connection.rawConnection.getRepository(ShippingMethod);
    const row = await methods.findOneOrFail({ where: { id: decode(id) }, relations: ['channels'] });
    row.channels = [{ id: second.id } as Channel];
    await methods.save(row);
    expect((await info()).shippingMethods).toEqual([]);
    expect((await info({ 'vendure-token': second.token })).shippingMethods).toEqual([{ id: 'local', name: 'Local delivery' }]);
  });

  it('S4 stops listing a deleted method', async () => {
    const id = await createMethod('post', 'Post');
    expect((await info()).shippingMethods).toEqual([{ id: 'post', name: 'Post' }]);
    await adminClient.query(parse('mutation Delete($id: ID!) { deleteShippingMethod(id: $id) { result } }'), { id });
    expect((await info()).shippingMethods).toEqual([]);
  });

  it('S5 omits both methods sharing a code and keeps the others', async () => {
    await createMethod('shared', 'First');
    await createMethod('post', 'Post');
    await createMethod('shared', 'Second');
    expect((await info()).shippingMethods).toEqual([{ id: 'post', name: 'Post' }]);
  });

  it('S6 lists a 64-character code but omits empty and 65-character codes', async () => {
    await createMethod('', 'Empty');
    await createMethod('a'.repeat(65), 'Too long');
    await createMethod('a'.repeat(64), 'At limit');
    expect((await info()).shippingMethods).toEqual([{ id: 'a'.repeat(64), name: 'At limit' }]);
  });

  it('S7 records the listed id while tally-in-store prices the ShippingLine at the typed amount', async () => {
    await createMethod('courier', 'Courier');
    const [method] = (await info()).shippingMethods;
    expect(method.id).toBe('courier');
    const command = { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]), version: 5 as const };
    const payload = command.payload;
    const clientShippingId = randomUUID();
    payload.shipping = [{ clientShippingId, name: method.name, methodId: method.id, amountMinor: 500, taxStatus: 'none', taxMinor: 0 }];
    payload.totalMinor += 500;
    payload.payments[0].amountMinor = payload.totalMinor;
    payload.display!.shipping = [{ clientShippingId, amountMinor: 500 }];
    payload.display!.totalMinor = payload.totalMinor;
    payload.taxByRate!.push({ ratePpm: 0, netMinor: 500, taxMinor: 0, grossMinor: 500 });
    const result = await run(command);
    expect(result.status).toBe('applied');
    const order = await connection.rawConnection.getRepository(Order).findOneOrFail({
      where: { id: decode(result.serverRefs!.orderId) }, relations: ['shippingLines', 'shippingLines.shippingMethod'],
    });
    expect(JSON.parse(order.customFields.tallyShipping!)).toMatchObject({ methodId: 'courier', amountMinor: 500 });
    expect(order.shippingLines).toHaveLength(1);
    expect(order.shippingLines[0].shippingMethod.code).toBe('tally-in-store');
    expect(order.shippingLines[0].price).toBe(500);
  });

  it('S8 omits a method without a usable name and keeps the others', async () => {
    await createMethod('post', 'Post');
    await createMethod('nameless', '');
    await createMethod('long-name', 'a'.repeat(256));
    await createMethod('at-limit', 'a'.repeat(255));
    expect((await info()).shippingMethods).toEqual([
      { id: 'post', name: 'Post' },
      { id: 'at-limit', name: 'a'.repeat(255) },
    ]);
  });

  it('S9 answers when a method has no translation rows', async () => {
    await createMethod('post', 'Post');
    const id = decode(await createMethod('untranslated', 'Untranslated'));
    const relation = connection.rawConnection.getMetadata(ShippingMethod).findRelationWithPropertyPath('translations')!;
    const translations = connection.rawConnection.getRepository(relation.inverseEntityMetadata.target);
    await translations.delete({ base: { id } });
    expect(await translations.countBy({ base: { id } })).toBe(0);

    const response = await fetch(`${base}/tally/v1/info`, {
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).shippingMethods).toEqual([{ id: 'post', name: 'Post' }]);
  });
});
