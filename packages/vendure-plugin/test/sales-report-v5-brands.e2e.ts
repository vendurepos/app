import { randomUUID } from 'node:crypto';
import { FacetValue, Product, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { In } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TallySalesReportV5 } from '../src/service/report.service';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

// An order as Vendure's Admin API reads it back: every expected row is derived from these.
type RawOrder = {
  id: string; subTotalWithTax: number; shippingWithTax: number;
  customFields: { tallyRegisterId: string; tallyCashierRef: string };
  lines: Array<{ id: string; quantity: number; proratedLinePriceWithTax: number; productVariant: { id: string; productId: string } }>;
};
type Filter = { registerId?: string; cashierId?: string };
type Line = { variantId: string; quantity: number; unitPriceMinor: number; discountMinor?: number };
type Brand = TallySalesReportV5['brands'][number];

const HOUR = 3_600_000;
const MINUTE = 60_000;

/**
 * vendurepos/app#645: the v5 sales report's sold lines by brand (the product's value in the public facet coded 'brand').
 * Products: A (the mug) in Acme, B (the print) in Zenith, C (the beans, both variants) in Acme and Zenith, D (tea, made
 * here) in none. A also carries Elsewhere, the lowest-id brand value, which is in a second channel only, and A and D
 * carry Red, a public 'colour' value with the lowest id of all. Five sales over two
 * registers; cashier-3's mug carries a till discount, and cashier-1's first mug sale is refunded inside the range.
 */
describe('GET /tally/v1/reports/sales/v5 brands (vendurepos/app#645)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, decode } = environment;
  let base: string;
  let till: Record<string, string>;
  let reporter: Record<string, string>;
  const [registerA, registerB] = [randomUUID(), randomUUID()];
  let range: { from: string; to: string };
  let empty: { from: string; to: string };
  let raw: RawOrder[];
  let facetId: string;
  // Red, the one value of a public facet coded 'colour': not a brand.
  let red: string;
  const values: Record<'acme' | 'zenith' | 'elsewhere', string> = { acme: '', zenith: '', elsewhere: '' };
  const products: Record<'a' | 'b' | 'c' | 'd', string> = { a: '', b: '', c: '', d: '' };
  // The values each product carries in the active channel (Elsewhere is not in it).
  let assigned: Map<string, string[]>;

  beforeAll(async () => {
    await environment.init();
    const { taxCategories, zones, activeChannel } = await adminClient.query<{ taxCategories: { items: Array<{ id: string; name: string }> };
      zones: { items: Array<{ id: string; name: string }> }; activeChannel: { id: string } }>(
      parse('query { taxCategories { items { id name } } zones { items { id name } } activeChannel { id } }'));
    const { createProduct } = await adminClient.query<{ createProduct: { id: string } }>(parse(`mutation P($input: CreateProductInput!) {
      createProduct(input: $input) { id }
    }`), { input: { translations: [{ languageCode: 'en', name: 'Tea', slug: 'tea', description: '' }] } });
    const { createProductVariants: [tea] } = await adminClient.query<{ createProductVariants: Array<{ id: string }> }>(parse(`
      mutation V($input: [CreateProductVariantInput!]!) { createProductVariants(input: $input) { id } }`), { input: [{
      productId: createProduct.id, sku: 'tea-300', price: 300, stockOnHand: 10, trackInventory: 'TRUE',
      taxCategoryId: taxCategories.items.find(category => category.name === 'Standard')!.id, translations: [{ languageCode: 'en', name: 'Tea' }],
    }] });
    const { items } = (await adminClient.query<{ products: { items: Array<{ id: string; slug: string }> } }>(
      parse('query { products { items { id slug } } }'))).products;
    const slug = (name: string) => items.find(item => item.slug === name)!.id;
    Object.assign(products, { a: slug('mug'), b: slug('print'), c: slug('beans'), d: createProduct.id });
    // Colour first, so Red has the lowest id of all: without the code rule products A and D would count under it.
    const { createFacet: colour } = await adminClient.query<{ createFacet: { values: Array<{ id: string }> } }>(parse(`mutation F($input: CreateFacetInput!) {
      createFacet(input: $input) { values { id } }
    }`), { input: { code: 'colour', isPrivate: false, translations: [{ languageCode: 'en', name: 'Colour' }],
      values: [{ code: 'red', translations: [{ languageCode: 'en', name: 'Red' }] }] } });
    red = colour.values[0].id;
    // Elsewhere next, so it is the lowest brand id: without the channel rule product A would count under it.
    const { createFacet } = await adminClient.query<{ createFacet: { id: string; values: Array<{ id: string }> } }>(parse(`mutation F($input: CreateFacetInput!) {
      createFacet(input: $input) { id values { id } }
    }`), { input: { code: 'brand', isPrivate: false, translations: [{ languageCode: 'en', name: 'Brand' }],
      values: [{ code: 'elsewhere', translations: [{ languageCode: 'en', name: 'Elsewhere' }] }] } });
    facetId = createFacet.id;
    values.elsewhere = createFacet.values[0].id;
    for (const name of ['Acme', 'Zenith'] as const) {
      const { createFacetValues } = await adminClient.query<{ createFacetValues: Array<{ id: string }> }>(parse(`mutation FV($input: [CreateFacetValueInput!]!) {
        createFacetValues(input: $input) { id }
      }`), { input: [{ facetId, code: name.toLowerCase(), translations: [{ languageCode: 'en', name }] }] });
      values[name === 'Acme' ? 'acme' : 'zenith'] = createFacetValues[0].id;
    }
    assigned = new Map([[products.a, [values.acme]], [products.b, [values.zenith]], [products.c, [values.acme, values.zenith]], [products.d, []]]);
    for (const [id, facetValueIds] of [[products.a, [values.acme, values.elsewhere, red]], [products.b, [values.zenith]],
      [products.c, [values.zenith, values.acme]], [products.d, [red]]] as const) {
      await adminClient.query(parse('mutation U($input: UpdateProductInput!) { updateProduct(input: $input) { id } }'), { input: { id, facetValueIds } });
    }
    // As v3's Elsewhere collection: the value moves to a second channel in the database, after it is on product A.
    const denmark = zones.items.find(zone => zone.name === 'Denmark')!.id;
    const { createChannel } = await adminClient.query<{ createChannel: { id: string } }>(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { id } ... on ErrorResult { message } }
    }`), { input: { code: 'v5-brands-second', token: 'v5-brands-second-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: denmark, defaultShippingZoneId: denmark } });
    await server.app.get(TransactionalConnection).rawConnection.createQueryBuilder().relation(FacetValue, 'channels')
      .of(decode(values.elsewhere)).addAndRemove(decode(createChannel.id), decode(activeChannel.id));

    base = await server.app.getUrl();
    till = await tokenWith(['TallyPosSell', 'TallyPosRefund']);
    reporter = await tokenWith(['TallyPosSell', 'ReadOrder']);
    const sessionA = { registerId: registerA, sessionId: randomUUID() };
    expect(await post({ id: randomUUID(), type: 'register.session.open', version: 1, createdAt: new Date().toISOString(),
      deviceId: 'report-till', attempt: 1, payload: { ...sessionA, openedAt: new Date().toISOString(), countedFloatMinor: 0 } }))
      .toMatchObject({ status: 'applied' });

    const now = Date.now();
    range = { from: new Date(now - 3 * HOUR).toISOString(), to: new Date(now + HOUR).toISOString() };
    empty = { from: new Date(now - 31 * HOUR).toISOString(), to: new Date(now - 29 * HOUR).toISOString() };
    const at = (minutes: number) => new Date(now - 2 * HOUR + minutes * MINUTE).toISOString();
    const line = (variantId: string, unitPriceMinor: number, quantity = 1, discountMinor?: number): Line =>
      ({ variantId, quantity, unitPriceMinor, ...(discountMinor ? { discountMinor } : {}) });
    // Every net price plus 25 %: A 1000; A 1000 less a 125 discount; C 625 + D 375; B 1500 + D 375; C 1125 + A 2 × 500.
    const ids = [
      await sell(at(0), registerA, 'cashier-1', [line(variantIds.mug[0], 800)]),
      await sell(at(1), registerA, 'cashier-3', [line(variantIds.mug[0], 800, 1, 100)]),
      await sell(at(2), registerA, 'cashier-2', [line(variantIds.beans[0], 500), line(tea.id, 300)]),
      await sell(at(3), registerB, 'cashier-2', [line(variantIds.print[0], 1200), line(tea.id, 300)]),
      await sell(at(4), registerB, 'cashier-1', [line(variantIds.beans[1], 900), line(variantIds.mug[0], 400, 2)]),
    ];
    raw = await Promise.all(ids.map(readOrder));
    const refunded = raw[0];
    const createdAt = new Date().toISOString();
    const result = await post({ id: randomUUID(), type: 'order.refund', version: 1, createdAt, deviceId: 'report-till', attempt: 1, payload: {
      clientRefundId: randomUUID(), orderId: refunded.id, ...sessionA, cashierRef: 'cashier-1', createdAt,
      lines: refunded.lines.map(item => ({ orderLineId: item.id, quantity: item.quantity, restock: true })),
      shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor: 1000,
    } satisfies OrderRefundPayload });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
  });
  afterAll(() => server.destroy());

  const headers = (token: Record<string, string>) => ({ 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...token });
  async function post(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, {
      method: 'POST', headers: headers(till), body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function tokenWith(permissions: string[]) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `report-${randomUUID()}`, description: 'Sales report v5 brands test', permissions, channelIds: [activeChannel.id] } });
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
  async function sell(at: string, registerId: string, cashierRef: string, lines: Line[]) {
    // As v3's test: a v4 payload, whose discountMinor is tax-exclusive and becomes the TALLY-DISCOUNT surcharge.
    const command = orderCommand(lines, undefined, undefined, { version: 4 as never });
    Object.assign(command, { createdAt: at });
    Object.assign(command.payload, { createdAt: at, registerId, cashierRef });
    const result = await post(command);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied' });
    return result.serverRefs!.orderId;
  }
  async function readOrder(id: string): Promise<RawOrder> {
    const { order } = await adminClient.query<{ order: RawOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      id subTotalWithTax shippingWithTax customFields { tallyRegisterId tallyCashierRef }
      lines { id quantity proratedLinePriceWithTax productVariant { id productId } }
    } }`), { id });
    return order;
  }
  async function report(path: string, params: Record<string, string>, token: Record<string, string> = reporter) {
    const response = await fetch(`${base}/tally/v1/${path}?${new URLSearchParams({ timezone: 'UTC', ...params })}`, { headers: token });
    return { status: response.status, body: await response.json() };
  }
  async function v5(filter: Filter = {}, within = range): Promise<TallySalesReportV5> {
    const { status, body } = await report('reports/sales/v5', { ...within, ...filter });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.version).toBe(5);
    return body;
  }
  const byId = (a: string, b: string) => Number(decode(a)) - Number(decode(b));
  const nameOf = (facetValueId: string) => (facetValueId === values.acme ? 'Acme' : 'Zenith');
  const matching = (filter: Filter) => raw.filter(order =>
    (filter.registerId === undefined || order.customFields.tallyRegisterId === filter.registerId)
    && (filter.cashierId === undefined || order.customFields.tallyCashierRef === filter.cashierId));
  /** The quantity and line basis of a product's lines in the orders the filter keeps. */
  function soldOf(productId: string, filter: Filter = {}) {
    const lines = matching(filter).flatMap(order => order.lines).filter(item => item.productVariant.productId === productId);
    return { quantity: lines.reduce((sum, item) => sum + item.quantity, 0), salesMinor: lines.reduce((sum, item) => sum + item.proratedLinePriceWithTax, 0) };
  }
  /** The rows worked out from the raw lines and the values the fixture assigned, sorted as the spec says. */
  function expected(filter: Filter): Brand[] {
    const rows = new Map<string, Brand>();
    for (const item of matching(filter).flatMap(order => order.lines)) {
      const [facetValueId] = [...assigned.get(item.productVariant.productId) ?? []].sort(byId);
      if (facetValueId === undefined) continue;
      const row = rows.get(facetValueId) ?? rows.set(facetValueId, { facetValueId, name: nameOf(facetValueId), quantity: 0, salesMinor: 0 }).get(facetValueId)!;
      row.quantity += item.quantity;
      row.salesMinor += item.proratedLinePriceWithTax;
    }
    return [...rows.values()].sort((a, b) => b.salesMinor - a.salesMinor || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      || (a.facetValueId < b.facetValueId ? -1 : 1));
  }

  it('reads back the fixture it was built from', async () => {
    const stored = await server.app.get(TransactionalConnection).rawConnection.getRepository(Product).find({
      where: { id: In(Object.values(products).map(decode)) }, relations: { facetValues: true } });
    const carried = (id: string) => stored.find(product => String(product.id) === decode(id))!.facetValues.map(value => String(value.id)).sort();
    expect(carried(products.a)).toEqual([values.acme, values.elsewhere, red].map(decode).sort());
    expect(carried(products.b)).toEqual([decode(values.zenith)]);
    expect(carried(products.c)).toEqual([values.acme, values.zenith].map(decode).sort());
    expect(carried(products.d)).toEqual([decode(red)]);
    expect([values.elsewhere, values.acme, values.zenith, red].sort(byId)[0]).toBe(red);
    expect(raw.map(order => order.subTotalWithTax + order.shippingWithTax)).toEqual([1000, 875, 1000, 1875, 2125]);
    // The till discount is not in the line: lines are before the order discount, as products count them.
    expect(raw[1].lines[0].proratedLinePriceWithTax).toBe(1000);
  });

  it('answers v4 unchanged plus cashiers and brands', async () => {
    const { brands, cashiers: _cashiers, ...rest } = await v5();
    const four = await report('reports/sales/v4', range);
    expect(four.status).toBe(200);
    expect({ ...rest, version: 4 }).toEqual(four.body);
    expect(brands).toEqual(expected({}));
    expect(brands.map(row => row.facetValueId).sort()).toEqual([values.acme, values.zenith].sort());
  });

  it('counts a product in its lowest-id brand only, and one with none in none', async () => {
    const { brands, products: rows } = await v5();
    const [a, b, c, d] = [products.a, products.b, products.c, products.d].map(id => soldOf(id));
    const [low, high] = [values.acme, values.zenith].sort(byId);
    const own = (value: string) => (value === values.acme ? a : b);
    expect(brands.find(row => row.facetValueId === low)).toMatchObject({
      quantity: own(low).quantity + c.quantity, salesMinor: own(low).salesMinor + c.salesMinor });
    expect(brands.find(row => row.facetValueId === high)).toMatchObject(own(high));
    // Red, a lower id than any brand value on A and D, is not a brand.
    expect(brands.map(row => row.facetValueId)).not.toContain(red);
    expect(d).toEqual({ quantity: 2, salesMinor: 750 });
    expect(brands.reduce((sum, row) => sum + row.salesMinor, 0)).toBe(a.salesMinor + b.salesMinor + c.salesMinor);
    expect(rows.reduce((sum, row) => sum + row.salesMinor, 0) - d.salesMinor).toBe(a.salesMinor + b.salesMinor + c.salesMinor);
  });

  it('uses the pre-discount line basis, and leaves refunds out', async () => {
    const discounted = await v5({ cashierId: 'cashier-3' });
    expect(discounted.orders).toMatchObject({ count: 1, salesMinor: 875, discountsMinor: 125 });
    expect(discounted.brands).toEqual([{ facetValueId: values.acme, name: 'Acme', quantity: 1, salesMinor: 1000 }]);
    const refunded = await v5({ registerId: registerA, cashierId: 'cashier-1' });
    expect(refunded.refunds).toMatchObject({ count: 1, totalMinor: 1000 });
    expect(refunded.brands).toEqual([{ facetValueId: values.acme, name: 'Acme', quantity: 1, salesMinor: 1000 }]);
  });

  it('narrows by register and by cashier', async () => {
    for (const filter of [{ registerId: registerB }, { cashierId: 'cashier-2' }, { registerId: registerA }] as Filter[]) {
      const { brands } = await v5(filter);
      expect(brands, JSON.stringify(filter)).toEqual(expected(filter));
      expect(brands.length).toBeGreaterThan(0);
    }
    // registerB sold A only as the 2 × 500, none of registerA's mugs; C's 1125 joins Acme only when Acme has the lower id.
    const registerOnly = { registerId: registerB };
    expect(soldOf(products.a, registerOnly)).toEqual({ quantity: 2, salesMinor: 1000 });
    const c = byId(values.acme, values.zenith) < 0 ? soldOf(products.c, registerOnly) : { quantity: 0, salesMinor: 0 };
    expect((await v5(registerOnly)).brands.find(row => row.facetValueId === values.acme))
      .toEqual({ facetValueId: values.acme, name: 'Acme', quantity: 2 + c.quantity, salesMinor: 1000 + c.salesMinor });
  });

  it('leaves a private brand facet out', async () => {
    const setPrivate = (isPrivate: boolean) => adminClient.query(parse(`mutation F($input: UpdateFacetInput!) { updateFacet(input: $input) { id } }`),
      { input: { id: facetId, isPrivate } });
    const { brands: before, ...rest } = await v5();
    await setPrivate(true);
    try {
      const { brands: after, ...others } = await v5();
      expect(after).toEqual([]);
      expect(others).toEqual(rest);
    } finally {
      await setPrivate(false);
    }
    expect((await v5()).brands).toEqual(before);
  });

  it('leaves out a brand value of another channel', async () => {
    const elsewhere = await server.app.get(TransactionalConnection).rawConnection.getRepository(FacetValue).findOneOrFail({
      where: { id: decode(values.elsewhere) }, relations: { channels: true } });
    expect(elsewhere.channels.map(channel => channel.code)).toEqual(['v5-brands-second']);
    // The lowest id of the three brand values, so only the channel rule keeps product A out of it.
    expect([values.elsewhere, values.acme, values.zenith].sort(byId)[0]).toBe(values.elsewhere);
    for (const filter of [{}, { registerId: registerA }, { cashierId: 'cashier-1' }] as Filter[]) {
      const { brands } = await v5(filter);
      expect(brands.map(row => row.facetValueId)).not.toContain(values.elsewhere);
      expect(brands, JSON.stringify(filter)).toEqual(expected(filter));
    }
    expect((await v5({ cashierId: 'cashier-3' })).brands).toEqual([{ facetValueId: values.acme, name: 'Acme', quantity: 1, salesMinor: 1000 }]);
  });

  it('answers no brands for an empty range', async () => {
    const body = await v5({}, empty);
    expect(body.orders.count).toBe(0);
    expect(body.brands).toEqual([]);
  });
});
