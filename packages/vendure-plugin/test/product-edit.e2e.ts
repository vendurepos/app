import { randomUUID } from 'node:crypto';
import { TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ProductEditService } from '../src/service/product-edit.service';
import { createPluginTestEnvironment } from './env';

// 10.2n (TallyUI/tallyui#2031): GET and POST /tally/v1/products/:id/edit, TallyUI's ProductEdit contract, one field per write,
// compare-and-set against the store's fresh value.
describe('10.2n: /tally/v1/products/:id/edit', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, serviceIds } = environment;
  const products = { mug: '', beans: '', print: '' }; // as the Admin API gives them
  let channel: { defaultCurrencyCode: string; pricesIncludeTax: boolean };
  beforeAll(async () => {
    await environment.init();
    for (const key of ['mug', 'beans', 'print'] as const) {
      products[key] = (await adminClient.query(parse('query($id: ID!) { productVariant(id: $id) { product { id } } }'),
        { id: variantIds[key][0] })).productVariant.product.id;
    }
    channel = (await adminClient.query(parse('query { activeChannel { defaultCurrencyCode pricesIncludeTax } }'))).activeChannel;
  });
  afterEach(async () => {
    await adminClient.query(parse('mutation($input: UpdateProductInput!) { updateProduct(input: $input) { id } }'),
      { input: { id: products.mug, translations: [{ languageCode: 'en', name: 'Mug' }] } });
    await adminClient.query(parse('mutation($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }'),
      { input: [{ id: variantIds.mug[0], stockOnHand: 10 }, { id: variantIds.beans[0], price: 500 }] });
  });
  afterAll(() => server.destroy());

  // stock-edit.e2e.ts's helpers.
  const call = async (path: string, body?: unknown, method = 'POST', headers: Record<string, string> = {}) => {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}`, 'X-Tally-Protocol': '1', ...headers } });
    return { status: response.status, body: await response.json() };
  };
  const tokenWith = async (permissions: string[]) => {
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }')), emailAddress = `${randomUUID()}@till.example`;
    const { createRole } = await adminClient.query(parse('mutation($input: CreateRoleInput!) { createRole(input: $input) { id } }'),
      { input: { code: `r102n-${randomUUID()}`, description: '10.2n', permissions, channelIds: [activeChannel.id] } });
    await adminClient.query(parse('mutation($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }'),
      { input: { firstName: 'Till', lastName: '10.2n', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const login = await fetch(`${await server.app.getUrl()}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") { ... on CurrentUser { id } } }` }) });
    return { Authorization: `Bearer ${login.headers.get('vendure-auth-token')}` };
  };

  const read = (product: string, variantId?: string, headers?: Record<string, string>) =>
    call(`products/${product}/edit${variantId ? `?variantId=${variantId}` : ''}`, undefined, 'GET', headers);
  const edit = (product: string, body: unknown, headers?: Record<string, string>) => call(`products/${product}/edit`, body, 'POST', headers);
  const adminProduct = async (id: string) => (await adminClient.query(parse(`query($id: ID!) { product(id: $id) { name slug enabled
    variants { sku price trackInventory stockOnHand } } }`), { id })).product;
  const adminVariant = async (id: string) =>
    (await adminClient.query(parse('query($id: ID!) { productVariant(id: $id) { price stockLevels { stockOnHand } } }'), { id })).productVariant;
  const basis = () => ({ currency: channel.defaultCurrencyCode, taxInclusive: channel.pricesIncludeTax });
  const categoriesReason = 'Vendure sets a product\'s collections by each collection\'s filters; change them in the Vendure Admin.';
  const metaReason = 'Custom fields are edited in the Vendure Admin.';

  it('GET /tally/v1/info advertises productEdit v1', async () => {
    const { body } = await call('info', undefined, 'GET');
    expect(body.productEdit).toEqual({ v: 1 });
  });

  it('1: the mug, a product target with one variant, reads every editable key', async () => {
    const { status, body } = await read(products.mug);
    expect(status).toBe(200);
    expect(body.snapshot).toEqual({
      name: { value: 'Mug' },
      status: { value: 'enabled', options: [{ value: 'enabled', label: 'Enabled', leavesTill: false }, { value: 'disabled', label: 'Disabled', leavesTill: true }] },
      sku: { value: 'mug-800' },
      basePrice: { amount: 800, currency: channel.defaultCurrencyCode, taxInclusive: channel.pricesIncludeTax },
      stockOnHand: { quantity: 10, location: { id: expect.any(String), name: expect.any(String) } },
      manageStock: { value: 'on' },
      readOnly: { categories: { reason: categoriesReason }, meta: { reason: metaReason } },
    });
    for (const key of ['categories', 'meta', 'salePrice']) expect(body.snapshot).not.toHaveProperty(key);
  });

  it('2: the beans, two variants: the product target has no variant keys; the variant target has only them', async () => {
    const product = (await read(products.beans)).body.snapshot;
    expect(Object.keys(product).sort()).toEqual(['name', 'readOnly', 'status']);
    expect(product.name).toEqual({ value: 'Beans' });
    const variant = (await read(products.beans, variantIds.beans[1])).body.snapshot;
    expect(variant).toMatchObject({ sku: { value: 'beans-900' }, basePrice: { amount: 900 } });
    for (const key of ['name', 'status', 'readOnly']) expect(variant).not.toHaveProperty(key);
  });

  it('3: not found: a variant of another product, and an unknown product, each with its code', async () => {
    expect(await read(products.mug, variantIds.beans[1])).toMatchObject({ status: 404, body: { code: 'variant_not_found' } });
    expect(await read('T_999999')).toMatchObject({ status: 404, body: { code: 'product_not_found' } });
  });

  it('4: a till without catalogue rights reads null and is refused forbidden; nothing written', async () => {
    const headers = await tokenWith(['CreateOrder']);
    expect(await read(products.mug, undefined, headers)).toEqual({ status: 200, body: { snapshot: null } });
    expect(await edit(products.mug, { change: { field: 'name', from: 'Mug', to: 'Mine' } }, headers))
      .toEqual({ status: 200, body: { status: 'refused', code: 'forbidden' } });
    expect((await adminProduct(products.mug)).name).toBe('Mug');
  });

  it('5: name: saved, then already, then a stale from is a conflict', async () => {
    const slug = (await adminProduct(products.mug)).slug;
    const saved = await edit(products.mug, { change: { field: 'name', from: 'Mug', to: 'Mug 2' } });
    expect(saved).toMatchObject({ status: 200, body: { status: 'saved', snapshot: { name: { value: 'Mug 2' } } } });
    expect(await adminProduct(products.mug)).toMatchObject({ name: 'Mug 2', slug });
    expect((await edit(products.mug, { change: { field: 'name', from: 'Mug', to: 'Mug 2' } })).body).toMatchObject({ status: 'already' });
    expect((await edit(products.mug, { change: { field: 'name', from: 'Mug', to: 'Mug 3' } })).body)
      .toMatchObject({ status: 'conflict', snapshot: { name: { value: 'Mug 2' } } });
    expect((await adminProduct(products.mug)).name).toBe('Mug 2');
  });

  it('6: basePrice on the beans 500 variant: saved, the sibling unchanged; another currency is a conflict', async () => {
    const [cheap, dear] = variantIds.beans;
    expect((await edit(products.beans, { variantId: cheap, change: { field: 'basePrice', from: 500, to: 650, basis: basis() } })).body)
      .toMatchObject({ status: 'saved', snapshot: { basePrice: { amount: 650 } } });
    expect([(await adminVariant(cheap)).price, (await adminVariant(dear)).price]).toEqual([650, 900]);
    const other = channel.defaultCurrencyCode === 'USD' ? 'EUR' : 'USD';
    expect((await edit(products.beans, { variantId: cheap, change: { field: 'basePrice', from: 650, to: 700,
      basis: { ...basis(), currency: other } } })).body).toMatchObject({ status: 'conflict', snapshot: { basePrice: { amount: 650 } } });
    expect((await adminVariant(cheap)).price).toBe(650);
  });

  it('7: stockOnHand on the mug: saved; a stale from and a wrong location are conflicts', async () => {
    const locationId = (await read(products.mug)).body.snapshot.stockOnHand.location.id;
    expect((await edit(products.mug, { change: { field: 'stockOnHand', from: 10, to: 7, locationId } })).body)
      .toMatchObject({ status: 'saved', snapshot: { stockOnHand: { quantity: 7 } } });
    expect((await adminVariant(variantIds.mug[0])).stockLevels).toEqual([{ stockOnHand: 7 }]);
    expect((await edit(products.mug, { change: { field: 'stockOnHand', from: 10, to: 5, locationId } })).body)
      .toMatchObject({ status: 'conflict', snapshot: { stockOnHand: { quantity: 7 } } });
    expect((await edit(products.mug, { change: { field: 'stockOnHand', from: 7, to: 5, locationId: 'T_999999' } })).body)
      .toMatchObject({ status: 'conflict' });
    expect((await adminVariant(variantIds.mug[0])).stockLevels).toEqual([{ stockOnHand: 7 }]);
  });

  it('8: manageStock and status on the print; a status outside the options is invalid from the current status, a conflict from a stale one', async () => {
    expect((await edit(products.print, { change: { field: 'manageStock', from: 'on', to: 'off' } })).body)
      .toMatchObject({ status: 'saved', snapshot: { manageStock: { value: 'off' } } });
    expect((await adminProduct(products.print)).variants[0].trackInventory).toBe('FALSE');
    expect((await edit(products.print, { change: { field: 'status', from: 'enabled', to: 'disabled' } })).body)
      .toMatchObject({ status: 'saved', snapshot: { status: { value: 'disabled' } } });
    expect((await adminProduct(products.print)).enabled).toBe(false);
    expect((await edit(products.print, { change: { field: 'status', from: 'disabled', to: 'archived' } })).body)
      .toMatchObject({ status: 'refused', code: 'invalid' });
    expect((await edit(products.print, { change: { field: 'status', from: 'enabled', to: 'archived' } })).body)
      .toMatchObject({ status: 'conflict', snapshot: { status: { value: 'disabled' } } });
    expect((await adminProduct(products.print)).enabled).toBe(false);
  });

  it('9: sku on the print to null is saved as Vendure\'s empty sku', async () => {
    expect((await edit(products.print, { change: { field: 'sku', from: 'print-4500', to: null } })).body)
      .toMatchObject({ status: 'saved', snapshot: { sku: { value: null } } });
    expect((await adminProduct(products.print)).variants[0].sku).toBe('');
  });

  it('10: refused invalid, nothing written', async () => {
    const before = [await adminProduct(products.mug), await adminProduct(products.beans)];
    const { name, variants: [{ sku }] } = before[0];
    for (const [product, body] of [
      [products.mug, { change: { field: 'categories', from: [], to: ['T_1'] } }],
      [products.mug, { change: { field: 'meta', key: 'a', from: null, to: 'b' } }],
      [products.mug, { change: { field: 'name', from: 'Mug', to: 'Mine' }, extra: 1 }],
      [products.mug, { change: { field: 'name', from: 'Mug', to: '   ' } }],
      [products.mug, { change: { field: 'sku', from: sku, to: '' } }],
      [products.mug, { change: { field: 'name', from: name, to: `${name}\u0000` } }],
    ] as const) {
      expect((await edit(product, body)).body, JSON.stringify(body)).toMatchObject({ status: 'refused', code: 'invalid', message: expect.any(String) });
    }
    expect([await adminProduct(products.mug), await adminProduct(products.beans)]).toEqual(before);
  });

  it('11: a field the target lacks is a conflict with the fresh snapshot; nothing written', async () => {
    const before = await adminProduct(products.beans);
    const onVariant = await edit(products.beans, { variantId: variantIds.beans[1], change: { field: 'name', from: before.name, to: 'Mine' } });
    expect(onVariant).toEqual({ status: 200, body: { status: 'conflict', snapshot: (await read(products.beans, variantIds.beans[1])).body.snapshot } });
    expect(onVariant.body.snapshot).not.toHaveProperty('name');
    const onProduct = await edit(products.beans, { change: { field: 'sku', from: before.variants[0].sku, to: 'mine' } });
    expect(onProduct).toEqual({ status: 200, body: { status: 'conflict', snapshot: (await read(products.beans)).body.snapshot } });
    expect(onProduct.body.snapshot).not.toHaveProperty('sku');
    expect(await adminProduct(products.beans)).toEqual(before);
  });

  it('12: UpdateProduct alone, and UpdateCatalog alone, each read a snapshot and save a name', async () => {
    for (const permission of ['UpdateProduct', 'UpdateCatalog']) {
      const headers = await tokenWith([permission]);
      const { name } = (await read(products.mug, undefined, headers)).body.snapshot;
      const to = `${name.value} ${permission}`;
      expect((await edit(products.mug, { change: { field: 'name', from: name.value, to } }, headers)).body, permission)
        .toMatchObject({ status: 'saved', snapshot: { name: { value: to } } });
      expect((await adminProduct(products.mug)).name).toBe(to);
    }
  });

  it('13: a basePrice edit leaves the variant\'s price in a second currency unchanged', async () => {
    const mug = variantIds.mug[0];
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { id defaultCurrencyCode availableCurrencyCodes } }'));
    const main = activeChannel.defaultCurrencyCode, second = main === 'USD' ? 'EUR' : 'USD';
    const updateChannel = (availableCurrencyCodes: string[]) => adminClient.query(parse(`mutation($input: UpdateChannelInput!) {
      updateChannel(input: $input) { ... on Channel { id } } }`), { input: { id: activeChannel.id, availableCurrencyCodes } });
    const setPrices = (prices: unknown[]) => adminClient.query(parse(`mutation($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id } }`), { input: [{ id: mug, prices }] });
    const priceIn = async (currency: string): Promise<{ currencyCode: string; price: number } | undefined> => (await adminClient.query(
      parse('query($id: ID!) { productVariant(id: $id) { prices { currencyCode price } } }'), { id: mug }))
      .productVariant.prices.find((price: { currencyCode: string }) => price.currencyCode === currency);
    const base = (await priceIn(main))!.price;
    await updateChannel([...new Set([...activeChannel.availableCurrencyCodes, main, second])]);
    try {
      await setPrices([{ currencyCode: second, price: base + 100 }]);
      const secondBefore = await priceIn(second);
      expect(secondBefore).toBeDefined();
      expect((await edit(products.mug, { change: { field: 'basePrice', from: base, to: base + 50, basis: basis() } })).body)
        .toMatchObject({ status: 'saved', snapshot: { basePrice: { amount: base + 50 } } });
      expect((await priceIn(main))!.price).toBe(base + 50);
      expect(await priceIn(second)).toEqual(secondBefore);
    } finally {
      await setPrices([{ currencyCode: main, price: base }, { currencyCode: second, price: base + 100, delete: true }]);
      await updateChannel(activeChannel.availableCurrencyCodes);
    }
  });

  it('14: a rename keeps the slug and the description', async () => {
    const query = parse('query($id: ID!) { product(id: $id) { name slug description } }');
    const original = (await adminClient.query(query, { id: products.mug })).product;
    const setDescription = (description: string) => adminClient.query(parse('mutation($input: UpdateProductInput!) { updateProduct(input: $input) { id } }'),
      { input: { id: products.mug, translations: [{ languageCode: 'en', description }] } });
    await setDescription(`${original.description}<p>Kept by 14.</p>`); // the fixtures' descriptions are empty
    try {
      const before = (await adminClient.query(query, { id: products.mug })).product;
      const to = `${before.name} renamed`;
      expect((await edit(products.mug, { change: { field: 'name', from: before.name, to } })).body).toMatchObject({ status: 'saved' });
      expect((await adminClient.query(query, { id: products.mug })).product).toEqual({ ...before, name: to });
    } finally {
      await setDescription(original.description);
    }
  });

  it('15: a target that vanishes after the write is an error and the write rolls back, never a committed not_found (#800)', async () => {
    const service = server.app.get(ProductEditService) as never as { build: (...args: unknown[]) => Promise<unknown> };
    const original = service.build.bind(service);
    let calls = 0;
    // Call 1 is locate's read, call 2 the fresh read under the lock, call 3 the post-write re-read, which misses here.
    const build = vi.spyOn(service, 'build').mockImplementation((...args: unknown[]) => (++calls === 3 ? Promise.resolve('product') : original(...args)));
    try {
      const response = await edit(products.mug, { change: { field: 'name', from: 'Mug', to: 'Mug 800' } });
      expect(build).toHaveBeenCalledTimes(3);
      expect(response.status).toBe(500);
      expect(response.body).not.toMatchObject({ status: 'saved' });
      expect(response.body).not.toMatchObject({ status: 'refused' });
      expect((await adminProduct(products.mug)).name).toBe('Mug');
    } finally {
      build.mockRestore();
    }
  });

  it('16: an Admin price change in flight holds the price row; the edit waits, then answers conflict with the Admin\'s price (#885)', async () => {
    const connection = server.app.get(TransactionalConnection);
    const holder = connection.rawConnection.createQueryRunner();
    const beansId = serviceIds.beans[0];
    try {
      await holder.startTransaction();
      await holder.query('SELECT id FROM product_variant_price WHERE "variantId" = $1 FOR UPDATE', [beansId]);
      await holder.query('UPDATE product_variant_price SET price = 777 WHERE "variantId" = $1 AND "currencyCode" = $2', [beansId, channel.defaultCurrencyCode]);
      const pending = edit(products.beans, { variantId: variantIds.beans[0], change: { field: 'basePrice', from: 500, to: 650, basis: basis() } });
      let waiting = false;
      for (const start = performance.now(); !waiting && performance.now() - start < 3_000;) {
        const [{ n }] = await connection.rawConnection.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`);
        waiting = n > 0;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(waiting).toBe(true);
      await holder.commitTransaction();
      expect((await pending).body).toMatchObject({ status: 'conflict', snapshot: { basePrice: { amount: 777 } } });
      expect((await adminVariant(variantIds.beans[0])).price).toBe(777);
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await holder.release();
    }
  }, 30_000);

  it('17: an Admin rename in flight holds the translation row; the edit waits, then answers conflict with the Admin\'s name (#885)', async () => {
    const connection = server.app.get(TransactionalConnection);
    const holder = connection.rawConnection.createQueryRunner();
    try {
      await holder.startTransaction();
      const [{ productId }] = await holder.query('SELECT "productId" FROM product_variant WHERE id = $1', [serviceIds.mug[0]]);
      await holder.query(`SELECT id FROM product_translation WHERE "baseId" = $1 AND "languageCode" = 'en' FOR UPDATE`, [productId]);
      await holder.query(`UPDATE product_translation SET name = 'Mug Admin' WHERE "baseId" = $1 AND "languageCode" = 'en'`, [productId]);
      const pending = edit(products.mug, { change: { field: 'name', from: 'Mug', to: 'Mug 2' } });
      let waiting = false;
      for (const start = performance.now(); !waiting && performance.now() - start < 3_000;) {
        const [{ n }] = await connection.rawConnection.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`);
        waiting = n > 0;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(waiting).toBe(true);
      await holder.commitTransaction();
      expect((await pending).body).toMatchObject({ status: 'conflict', snapshot: { name: { value: 'Mug Admin' } } });
      expect((await adminProduct(products.mug)).name).toBe('Mug Admin');
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await holder.release();
    }
  }, 30_000);
});
