import { ConfigService, Order, RequestContextService, StockLevel, TaxCategory, TransactionalConnection, User } from '@vendure/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { markTallyRoute } from '../src/config/strategies';
import { TALLY_CUSTOM_ITEM_SKU } from '../src/service/constants';
import { OrderCreateService } from '../src/service/order-create.service';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

describe('order.create v14 informational custom-line flags', () => {
  const environment = createPluginTestEnvironment();
  const { server, variantIds, serviceIds, decode } = environment;
  let connection: TransactionalConnection;
  let superAdmin: User;
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    const { identifier } = server.app.get(ConfigService).authOptions.superadminCredentials;
    superAdmin = await connection.rawConnection.getRepository(User).findOneOrFail({ where: { identifier }, relations: ['roles', 'roles.channels'] });
    await connection.rawConnection.getRepository(TaxCategory).update({ name: 'Standard' }, { isDefault: true });
  });
  afterAll(() => server.destroy());

  const context = async () => markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom', user: superAdmin }));
  const run = async (command: ReturnType<typeof orderCommand>) => server.app.get(OrderCreateService).create(await context(), command);
  const flags = { virtual: true, downloadable: true };
  function sale(version: number, fields: Record<string, unknown> = {}) {
    const command = orderCommand([
      { variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800, ratePpm: 250000 },
      { custom: { name: 'Gift card', taxStatus: 'taxable', ...fields }, quantity: 1, unitPriceMinor: 500, ratePpm: 250000 },
    ]);
    Object.assign(command, { version });
    return command;
  }
  async function expectRefused(version: number, fields: Record<string, unknown>, message: string) {
    const orders = connection.rawConnection.getRepository(Order);
    const before = await orders.count();
    expect(await run(sale(version, fields))).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload', message: expect.stringContaining(message) } });
    expect(await orders.count()).toBe(before);
  }

  it('V1–V3: flagged and unflagged taxed v14 sales have identical prices, tax, custom fields and mug stock changes', async () => {
    const mugStock = () => connection.rawConnection.getRepository(StockLevel).findOneByOrFail({ productVariantId: serviceIds.mug[0] });
    async function sell(fields: Record<string, unknown>) {
      const before = await mugStock();
      const result = await run(sale(14, fields));
      expect(result.status).toBe('applied');
      expect(result).not.toHaveProperty('warnings');
      const after = await mugStock();
      const order = await connection.rawConnection.getRepository(Order).findOneOrFail({
        where: { id: decode(result.serverRefs!.orderId) }, relations: ['lines', 'lines.productVariant', 'surcharges', 'shippingLines'],
      });
      const custom = order.lines.find(line => line.productVariant.sku === TALLY_CUSTOM_ITEM_SKU)!;
      return { order, custom, onHand: after.stockOnHand - before.stockOnHand, allocated: after.stockAllocated - before.stockAllocated };
    }
    const flagged = await sell(flags);
    const plain = await sell({});
    expect(flagged.order.totalWithTax).toBe(plain.order.totalWithTax);
    expect(flagged.order.total).toBe(plain.order.total);
    const summary = plain.order.taxSummary;
    expect(summary.length).toBeGreaterThan(0);
    const flaggedSummary = flagged.order.taxSummary;
    expect(flaggedSummary.length).toBe(summary.length);
    for (const [index, row] of summary.entries()) {
      for (const field of ['description', 'taxRate', 'taxBase', 'taxTotal'] as const) expect(flaggedSummary[index][field]).toBe(row[field]);
    }
    expect(plain.custom.taxRate).toBe(25);
    for (const field of ['linePrice', 'linePriceWithTax', 'taxRate'] as const) expect(flagged.custom[field]).toBe(plain.custom[field]);
    for (const field of ['tallyCustomName', 'tallyCustomSku'] as const) expect(flagged.custom.customFields[field]).toBe(plain.custom.customFields[field]);
    expect(plain.onHand).toBe(-1);
    expect(plain.allocated).toBe(0);
    expect(flagged.onHand).toBe(plain.onHand);
    expect(flagged.allocated).toBe(plain.allocated);
  });

  it.each(['virtual', 'downloadable'])('V4: a v13 sale cannot send custom.%s', async field => {
    await expectRefused(13, { [field]: true }, `lines[1].custom.${field}: requires order.create version 14, command is version 13`);
  });

  it.each([['virtual', false], ['downloadable', false], ['virtual', 'yes'], ['downloadable', 1], ['virtual', null]] as const)(
    'V5: rejects custom.%s = %j at v14 without writing an order', async (field, value) => {
      await expectRefused(14, { [field]: value }, `lines[1].custom.${field}: expected true`);
    });

  it('V6: an unknown custom field is still refused at v14', async () => {
    await expectRefused(14, { shippable: true }, 'lines[1].custom.shippable: unknown field in order.create version 14');
  });

  it('V7: v15 accepts the flags without a cashierCheckId', async () => {
    expect((await run(sale(15, flags))).status).toBe('applied');
  });

  it('V8: v14 accepts downloadable without virtual', async () => {
    expect((await run(sale(14, { downloadable: true }))).status).toBe('applied');
  });
});
