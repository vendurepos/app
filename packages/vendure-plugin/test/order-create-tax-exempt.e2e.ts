import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService, Logger, Order, RequestContextService, TransactionalConnection, User } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { markTallyRoute } from '../src/config/strategies';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { TAX_EXEMPT_SUPPORT, TALLY_NO_TAX_CATEGORY } from '../src/service/constants';
import { OrderCreateService } from '../src/service/order-create.service';
import { strictShapeErrors } from '../src/service/strict-shape';
import type { CommandEnvelope, CommandResult, OrderCreatePayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

describe('order.create per-sale tax exemption', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, decode, run: runAnonymous } = environment;
  let connection: TransactionalConnection;
  let superAdmin: User;
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    const { identifier } = server.app.get(ConfigService).authOptions.superadminCredentials;
    superAdmin = await connection.rawConnection.getRepository(User).findOneOrFail({ where: { identifier }, relations: ['roles', 'roles.channels'] });
  });
  afterAll(() => server.destroy());

  async function run(command: CommandEnvelope<OrderCreatePayload>, channelToken?: string) {
    const ctx = markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom', channelOrToken: channelToken, user: superAdmin }));
    return server.app.get(OrderCreateService).create(ctx, command);
  }

  function exemptSale(command: ReturnType<typeof orderCommand>) {
    Object.assign(command, { version: 13 });
    Object.assign(command.payload, { taxExempt: true, taxExemptReason: { text: 'Registered charity 12345', certificateId: 'CERT-0001' } });
    return command;
  }

  function mug(version?: 2 | 3) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800, ratePpm: 0 }],
      undefined, undefined, { version });
    return exemptSale(command);
  }

  function cart(exempt: boolean) {
    const ratePpm = exempt ? 0 : 250000;
    const command = orderCommand([
      { variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800, discountMinor: 100, ratePpm },
      { custom: { name: 'Gift wrap', taxStatus: 'taxable', taxClass: 'Standard' }, quantity: 1, unitPriceMinor: 500, ratePpm },
    ]);
    const { payload } = command;
    const charge = { taxStatus: 'taxable' as const, taxClass: 'Standard' };
    payload.fees = [{ ...charge, clientFeeId: 'fee-1', name: 'Handling', amountMinor: 300, taxMinor: exempt ? 0 : 75 }];
    payload.shipping = [{ ...charge, clientShippingId: 'shipping-1', name: 'Delivery', amountMinor: 452, taxMinor: exempt ? 0 : 113 }];
    const display = payload.display!;
    display.fees = [{ clientFeeId: 'fee-1', amountMinor: 300 }];
    display.shipping = [{ clientShippingId: 'shipping-1', amountMinor: 452 }];
    const rate = payload.taxByRate![0];
    for (const { amountMinor, taxMinor } of [...payload.fees, ...payload.shipping]) {
      rate.netMinor += amountMinor;
      rate.taxMinor += taxMinor;
      rate.grossMinor += amountMinor + taxMinor;
      payload.taxMinor += taxMinor;
      payload.totalMinor += amountMinor + taxMinor;
    }
    display.taxMinor = payload.taxMinor;
    display.totalMinor = payload.totalMinor;
    payload.payments[0].amountMinor = payload.totalMinor;
    return exempt ? exemptSale(command) : { ...command, version: 11 } as unknown as ReturnType<typeof orderCommand>;
  }

  const readOrder = (id: string) => connection.rawConnection.getRepository(Order).findOneOrFail({
    where: { id: decode(id) }, relations: ['lines', 'shippingLines', 'surcharges', 'payments'],
  });

  it('E1: an exempt sale carries zero tax on every line, fee and shipping, and totals the untaxed subtotal', async () => {
    const result = await run(cart(true));
    expect(result).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 2752 } });
    expect(result.warnings ?? []).toEqual([]);
    expect(result.totalWarnings ?? []).toEqual([]);
    const order = await readOrder(result.serverRefs!.orderId);
    expect(JSON.parse(order.customFields.tallySnapshot!)).toMatchObject({ taxExempt: true });
    expect(order.total).toBe(2752);
    expect(order.totalWithTax).toBe(2752);
    expect(order.lines).toHaveLength(2);
    for (const line of order.lines) expect(line.linePriceWithTax).toBe(line.linePrice);
    expect(order.surcharges.map(charge => charge.sku).sort()).toEqual(['TALLY-DISCOUNT', 'TALLY-FEE']);
    expect(order.shippingLines).toHaveLength(1);
    for (const charge of [...order.surcharges, ...order.shippingLines]) expect(charge.priceWithTax).toBe(charge.price);
    for (const row of order.taxSummary) expect(row.taxTotal).toBe(0);
  });

  it('E2: the same cart without taxExempt is taxed (control)', async () => {
    const result = await run(cart(false));
    expect(result).toMatchObject({ status: 'applied' });
    const order = await readOrder(result.serverRefs!.orderId);
    expect(JSON.parse(order.customFields.tallySnapshot!)).not.toHaveProperty('taxExempt');
    expect(order.totalWithTax - order.total).toBe(688);
    expect(order.totalWithTax).toBe(3440);
  });

  it('E3: an exempt sale below order.create 13 is refused invalid_payload, unstored, naming the missing reason', async () => {
    const orders = connection.rawConnection.getRepository(Order);
    const before = await orders.count();
    for (const version of [2, 3, 11, 12]) {
      const command = mug(version === 2 ? 2 : 3);
      Object.assign(command, { version });
      Reflect.deleteProperty(command.payload, 'taxExemptReason');
      const result = await run(command);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
        message: expect.stringContaining('taxExemptReason: required on a tax-exempt sale by this server (order.create 13)') } });
      expect(await connection.rawConnection.getRepository(TallyCommand).countBy({ id: command.id })).toBe(0);
    }
    expect(await orders.count()).toBe(before);
  });

  it('E4: an exempt sale in prices-include-tax mode is refused unstored', async () => {
    const command = mug();
    command.payload.pricesIncludeTax = true;
    expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: 'pricesIncludeTax: expected false on a tax-exempt order' } });
    command.payload.pricesIncludeTax = false;
    expect(await run(command)).toMatchObject({ status: 'applied' });
  });

  it('E5: an exempt sale with an inclusive line, fee or shipping charge is refused', async () => {
    for (const group of ['lines', 'fees', 'shipping'] as const) {
      const command = cart(true);
      const field = group === 'lines' ? 'taxInclusive' : 'amountIncludesTax';
      Object.assign(command.payload[group]![0], { [field]: true });
      expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
        message: `${group}[0].${field}: expected not true on a tax-exempt order` } });
    }
  });

  it('E6: an exempt sale carrying any non-zero tax figure is refused', async () => {
    for (const group of ['', 'fees', 'shipping', 'taxByRate', 'display'] as const) {
      const command = cart(true);
      const row = group === '' ? command.payload : group === 'display' ? command.payload.display! : command.payload[group]![0];
      row.taxMinor = 1;
      const prefix = group === '' ? '' : group === 'display' ? 'display.' : `${group}[0].`;
      expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
        message: `${prefix}taxMinor: expected 0 on a tax-exempt order` } });
    }
  });

  it('E7: taxExempt other than true is refused', async () => {
    const command = mug();
    Object.assign(command.payload, { taxExempt: false });
    Reflect.deleteProperty(command.payload, 'taxExemptReason');
    expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: 'taxExempt: expected true when present' } });
  });

  it('E8: an exempt sale with coupons is refused', async () => {
    const command = cart(true);
    Object.assign(command.payload, { coupons: [{ code: 'SAVE', couponId: '1', discountMinor: 0, discountTaxMinor: 0 }] });
    expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: 'taxExempt with coupons: not supported by this server' } });
  });

  it('E9: an exempt sale the store would tax is refused store_configuration, unstored', async () => {
    type NamedList = { items: Array<{ id: string; name: string }> };
    const { taxCategories, zones } = await adminClient.query<{ taxCategories: NamedList; zones: NamedList }>(parse(`query {
      taxCategories { items { id name } } zones { items { id name } }
    }`));
    const { createTaxRate } = await adminClient.query<{ createTaxRate: { id: string } }>(parse(`mutation Rate($input: CreateTaxRateInput!) {
      createTaxRate(input: $input) { id }
    }`), { input: { name: 'Tax on POS no tax', enabled: true, value: 10, categoryId: taxCategories.items.find(row => row.name === TALLY_NO_TAX_CATEGORY)!.id,
      zoneId: zones.items.find(row => row.name === 'Denmark')!.id } });
    const command = mug();
    const reason = { text: 'REASON-MARKER-7f3a', certificateId: 'CERT-MARKER-7f3a' };
    Object.assign(command.payload, { taxExemptReason: reason });
    const spies = (['warn', 'error', 'info', 'verbose', 'debug'] as const).map(level => vi.spyOn(Logger, level));
    try {
      const result = await run(command);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'store_configuration',
        message: `Tax-exempt order ${command.payload.clientOrderId} would carry tax 80: the "${TALLY_NO_TAX_CATEGORY}" tax category has a rate in this zone` } });
      const rows = await connection.rawConnection.getRepository(TallyCommand).findBy({ id: command.id });
      for (const marker of Object.values(reason)) {
        for (const item of [result, rows, ...spies.map(spy => spy.mock.calls)]) expect(JSON.stringify(item)).not.toContain(marker);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      const updated = await adminClient.query(parse(`mutation Disable($id: ID!) {
        updateTaxRate(input: { id: $id, enabled: false }) { id enabled }
      }`), { id: createTaxRate.id });
      expect(updated).toMatchObject({ updateTaxRate: { enabled: false } });
      const deleted = await adminClient.query(parse(`mutation Delete($id: ID!) { deleteTaxRate(id: $id) { result } }`), { id: createTaxRate.id });
      expect(deleted).toMatchObject({ deleteTaxRate: { result: 'DELETED' } });
    }
    expect(await run(command)).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 800 } });
  });

  it('E10: an applied exempt sale replays unchanged', async () => {
    const command = mug();
    const result = await run(command);
    expect(result).toMatchObject({ status: 'applied' });
    expect(await run(command)).toEqual({ ...result, status: 'duplicate' });
  });

  it('E11: /info and the order.create gate both follow the tax-exempt support constant', async () => {
    const info = async () => {
      const response = await fetch(`${await server.app.getUrl()}/tally/v1/info`, { headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` } });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(TAX_EXEMPT_SUPPORT).toEqual({ taxExempt: true, taxExemptCoupons: false, taxExemptReason: 'required' });
    expect(await info()).toMatchObject(TAX_EXEMPT_SUPPORT);
    const declared = { ...TAX_EXEMPT_SUPPORT };
    try {
      Object.assign(TAX_EXEMPT_SUPPORT, { taxExempt: false });
      const body = await info();
      expect(body).toMatchObject({ taxExempt: false, taxExemptCoupons: false });
      expect(Object.hasOwn(body, 'taxExemptReason')).toBe(false);
      expect(await run(mug())).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
        message: expect.stringContaining('taxExempt: not supported by this server') } });
    } finally {
      Object.assign(TAX_EXEMPT_SUPPORT, declared);
    }
    expect(await run(mug())).toMatchObject({ status: 'applied' });
  });

  it("E12: an exempt sale with a cash rounding stores the till's total untaxed", async () => {
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'cash-5', enabled: true, translations: [{ languageCode: 'en', name: 'cash-5', description: '' }],
      handler: { code: 'tally-pos', arguments: [
        { name: 'tender', value: 'cash' }, { name: 'roundingIncrement', value: '5' }, { name: 'roundingMode', value: 'nearest' },
      ] },
    } });
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 803, ratePpm: 0 }],
      [{ method: 'cash', amountMinor: 805 }]);
    const { payload } = command;
    Object.assign(payload.payments[0], { methodId: 'cash-5' });
    Object.assign(payload, { cashRoundings: [{ paymentId: payload.payments[0].clientPaymentId, minor: 2 }] });
    payload.totalMinor = 805;
    payload.display!.totalMinor = 805;
    const result = await run(exemptSale(command));
    expect(result.status, JSON.stringify(result.error)).toBe('applied');
    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'cash_rounding_unexplained' }));
    const order = await readOrder(result.serverRefs!.orderId);
    expect(order.totalWithTax).toBe(805);
    expect(order.total).toBe(805);
    expect(order.surcharges.find(charge => charge.sku === 'TALLY-CASH-ROUNDING')).toMatchObject({ priceWithTax: 2, price: 2 });
  });

  it('E13: the Admin API order read carries the exemption marker in tallySnapshot, and a taxed order carries none', async () => {
    for (const exempt of [true, false]) {
      const result = await run(cart(exempt));
      expect(result).toMatchObject({ status: 'applied' });
      const { order } = await adminClient.query<{ order: { id: string; customFields: { tallySnapshot: string | null } } }>(
        parse('query Order($id: ID!) { order(id: $id) { id customFields { tallySnapshot } } }'), { id: result.serverRefs!.orderId });
      const snapshot = JSON.parse(order.customFields.tallySnapshot!);
      if (exempt) expect(snapshot.taxExempt).toBe(true);
      else expect(snapshot).not.toHaveProperty('taxExempt');
    }
  });

  it('E14: a zero-tax sale that is not exempt stores no taxExempt marker', async () => {
    const command = { ...orderCommand([
      { custom: { name: 'Book', taxStatus: 'none' }, quantity: 1, unitPriceMinor: 1200, ratePpm: 0 },
    ]), version: 11 } as unknown as ReturnType<typeof orderCommand>;
    const result = await run(command);
    expect(result).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 1200 } });
    const order = await readOrder(result.serverRefs!.orderId);
    expect(order.totalWithTax).toBe(order.total);
    expect(order.total).toBe(1200);
    expect(JSON.parse(order.customFields.tallySnapshot!)).not.toHaveProperty('taxExempt');
  });

  async function setMode(pricesIncludeTax: boolean) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const updated = await adminClient.query(parse(`mutation Mode($input: UpdateChannelInput!) {
      updateChannel(input: $input) { ... on Channel { pricesIncludeTax } }
    }`), { input: { id: activeChannel.id, pricesIncludeTax } });
    expect(updated).toMatchObject({ updateChannel: { pricesIncludeTax } });
  }

  it('E15: /info answers taxExempt false on a prices-include-tax channel', async () => {
    const info = async () => {
      const response = await fetch(`${await server.app.getUrl()}/tally/v1/info`, { headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` } });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      await setMode(true);
      const body = await info();
      expect(body).toMatchObject({ taxExempt: false, taxExemptCoupons: false });
      expect(Object.hasOwn(body, 'taxExemptReason')).toBe(false);
    } finally {
      await setMode(false);
    }
    expect(await info()).toMatchObject({ taxExempt: true, taxExemptReason: 'required' });
  });

  it('E16: an exempt sale from a context without TallyPosTaxExempt is refused forbidden, kept', async () => {
    const command = mug();
    expect(await runAnonymous(command)).toMatchObject({ status: 'rejected',
      error: { code: 'forbidden', message: 'TallyPosTaxExempt is required to exempt a sale from tax' } });
    expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'rejected' });
    expect(await run({ ...command, id: randomUUID() })).toMatchObject({ status: 'applied' });
  });

  it('E17: an exempt sale on a prices-include-tax channel is refused tax_exempt_prices_include_tax, kept, whatever its payload mode', async () => {
    const command = mug();
    try {
      await setMode(true);
      expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'tax_exempt_prices_include_tax',
        message: 'Tax exemption is unavailable on a channel whose prices include tax' } });
      expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'rejected' });

      const next = mug();
      Object.assign(next.payload, { pricesIncludeTax: true });
      expect(await run(next)).toMatchObject({ status: 'rejected', error: { code: 'tax_exempt_prices_include_tax',
        message: 'Tax exemption is unavailable on a channel whose prices include tax' } });
      expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: next.id })).toMatchObject({ status: 'rejected' });
    } finally {
      await setMode(false);
    }
    expect(await run({ ...command, id: randomUUID() })).toMatchObject({ status: 'applied' });
  });

  it('E18: without TallyPosTaxExempt on a prices-include-tax channel, the channel refusal answers', async () => {
    try {
      await setMode(true);
      expect(await runAnonymous(mug())).toMatchObject({ status: 'rejected', error: { code: 'tax_exempt_prices_include_tax' } });
    } finally {
      await setMode(false);
    }
  });

  it('E18a: a 3000-character clientOrderId is rejected without storing the refusal (#1381)', async () => {
    const command = mug();
    command.payload.clientOrderId = randomBytes(1500).toString('hex');
    try {
      await setMode(true);
      expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
        message: expect.stringContaining('clientOrderId: expected at most 255 characters') } });
      expect(await connection.rawConnection.getRepository(TallyCommand).countBy({ id: command.id })).toBe(0);
    } finally {
      await setMode(false);
    }
  });

  it('E18b: a 255-character clientOrderId keeps the channel refusal (#1381)', async () => {
    const command = mug();
    command.payload.clientOrderId = 'a'.repeat(255);
    try {
      await setMode(true);
      expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'tax_exempt_prices_include_tax' } });
      expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'rejected' });
    } finally {
      await setMode(false);
    }
  });

  it('E19: a zero-tax sale at version 2 takes the legacy snapshot and stores no taxExempt marker', async () => {
    const id = variantIds.mug[0];
    const { productVariant, taxCategories } = await adminClient.query<{
      productVariant: { taxCategory: { id: string } }; taxCategories: { items: Array<{ id: string; name: string }> };
    }>(parse(`query Categories($id: ID!) { productVariant(id: $id) { taxCategory { id } } taxCategories { items { id name } } }`), { id });
    const updateCategory = (taxCategoryId: string) => adminClient.query<{ updateProductVariants: Array<{ id: string; taxCategory: { id: string } }> }>(
      parse(`mutation Category($id: ID!, $taxCategoryId: ID!) {
        updateProductVariants(input: [{ id: $id, taxCategoryId: $taxCategoryId }]) { id taxCategory { id } }
      }`), { id, taxCategoryId });
    try {
      await updateCategory(taxCategories.items.find(row => row.name === TALLY_NO_TAX_CATEGORY)!.id);
      const command = orderCommand([{ variantId: id, quantity: 1, unitPriceMinor: 800, ratePpm: 0 }], undefined, undefined, { version: 2 });
      const result = await run(command);
      expect(result).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 800 } });
      const order = await readOrder(result.serverRefs!.orderId);
      expect(order.total).toBe(800);
      expect(order.totalWithTax).toBe(800);
      const snapshot = JSON.parse(order.customFields.tallySnapshot!);
      expect(snapshot).not.toHaveProperty('display');
      expect(snapshot.totalMinor).toBe(800);
      expect(snapshot).not.toHaveProperty('taxExempt');
    } finally {
      expect(await updateCategory(productVariant.taxCategory.id)).toMatchObject({ updateProductVariants: [{ id, taxCategory: productVariant.taxCategory }] });
    }
  });

  it('E20: on a prices-include-tax channel a sale without taxExempt still applies, taxed, with no marker', async () => {
    try {
      await setMode(true);
      const result = await run(cart(false));
      expect(result).toMatchObject({ status: 'applied' });
      const order = await readOrder(result.serverRefs!.orderId);
      expect(order.totalWithTax - order.total).toBe(688);
      expect(order.totalWithTax).toBe(3440);
      expect(JSON.parse(order.customFields.tallySnapshot!)).not.toHaveProperty('taxExempt');
    } finally {
      await setMode(false);
    }
  });

  async function post(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/commands`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` },
      body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  const envelope = (type: string, payload: Record<string, unknown>) => ({
    id: randomUUID(), type, version: 1, createdAt: new Date().toISOString(), deviceId: 'refund-till', attempt: 1, payload,
  });

  it('E21: an exempt sale refunds line by line at the untaxed price paid, and the taxed price is refused', async () => {
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post(envelope('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 })))
      .toMatchObject({ status: 'applied' });
    const result = await post(exemptSale(orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800, ratePpm: 0 }])));
    expect(result).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 1600 } });
    const readSale = () => adminClient.query<{ order: {
      id: string; totalWithTax: number; lines: Array<{ id: string; quantity: number; proratedUnitPriceWithTax: number; proratedLinePriceWithTax: number }>;
      payments: Array<{ id: string; refunds: Array<{ total: number; state: string }> }>;
    } }>(parse(`query Order($id: ID!) { order(id: $id) {
      id totalWithTax lines { id quantity proratedUnitPriceWithTax proratedLinePriceWithTax } payments { id refunds { total state } }
    } }`), { id: result.serverRefs!.orderId });
    const { order } = await readSale();
    expect(order.totalWithTax).toBe(1600);
    expect(order.lines).toMatchObject([{ quantity: 2, proratedUnitPriceWithTax: 800, proratedLinePriceWithTax: 1600 }]);
    const line = order.lines[0];
    const refund = (totalMinor: number) => envelope('order.refund', {
      clientRefundId: randomUUID(), orderId: order.id, ...session, cashierRef: 'refund-cashier', createdAt: new Date().toISOString(),
      lines: [{ orderLineId: line.id, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0,
      destination: 'original_method', reason: 'Returned at till', totalMinor,
    });
    expect(await post(refund(1000))).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch', message: "Refund total 1000 does not match the server's 800" } });
    const applied = { status: 'applied', refund: { totalMinor: 800, byMethod: { cash: 800 } } };
    expect(await post(refund(800))).toMatchObject(applied);
    expect(await post(refund(800))).toMatchObject(applied);
    expect(await post(refund(800))).toMatchObject({ status: 'rejected' });
    const after = await readSale();
    expect(after.order.payments[0].refunds.map(({ total, state }) => ({ total, state }))).toEqual([{ total: 800, state: 'Settled' }, { total: 800, state: 'Settled' }]);
  });

  it('C1: the order.create gate reads the supported argument, not its own constant', () => {
    const withReason = { ...cart(true) };
    const withoutReason = { ...withReason, payload: { ...withReason.payload } };
    Reflect.deleteProperty(withoutReason.payload, 'taxExemptReason');
    expect(strictShapeErrors(withoutReason, 13, { taxExempt: false, taxExemptCoupons: false })).toContain('taxExempt: not supported by this server');
    expect(strictShapeErrors(withoutReason, 13, { ...TAX_EXEMPT_SUPPORT, taxExempt: false })).toEqual(['taxExempt: not supported by this server']);
    expect(strictShapeErrors(withoutReason, 13, { taxExempt: true, taxExemptCoupons: false })).toEqual([]);
    expect(strictShapeErrors(withoutReason, 13, TAX_EXEMPT_SUPPORT)).toContain('taxExemptReason: required on a tax-exempt sale by this server (order.create 13)');
    expect(strictShapeErrors(withReason, 13, TAX_EXEMPT_SUPPORT)).toEqual([]);
  });
});
