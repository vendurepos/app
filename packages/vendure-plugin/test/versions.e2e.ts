import { Order, TransactionalConnection } from '@vendure/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TallyCommand, TallyPosPlugin } from '../src';
import { ORDER_CREATE_VERSIONS } from '../src/service/constants';
import type { CommandEnvelope, OrderCreatePayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

describe('the order.create versions are the plugin\'s own, not the vendored list', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, run } = environment;
  let connection: TransactionalConnection;
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
  });
  afterAll(() => server.destroy());

  it('GET /tally/v1/info advertises order.create 1 to 17', async () => {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/info`, {
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contracts: { 'order.create': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17], register: [1, 2, 3, 4, 5, 6, 7, 8], 'order.refund': [1, 2, 3, 4, 5] }, taxRounding: { granularity: 'per_line_items', mode: 'half_up' },
      storeEpoch: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      taxZone: { byAddress: false, countries: ['DK'], strategy: 'default' },
      maxShippingLines: 1, shippingMethods: [], receiptStore: { v: 1, name: '', address: '', phone: '' },lineTax: { none: true, classes: true }, customerDisplay: { v: 1, snapshot: 1 }, paymentMethods: [], cashRounding: { v: 1 }, chargeTaxMode: { v: 1 },
      productEdit: { v: 1 },
      parkedTakeover: { v: 1 },
      parkedDiscard: { v: 1 },
      terminalFind: { v: 1 },
      registerApprovalCounted: { v: 1 },
      droppedCommands: { v: 1, maxCommands: 50, maxBytes: 65536, maxRowBytes: 1048576 },
      refundRelease: { v: 2 },
      refundItemsLeft: { v: 1 },
      tillClockAtSale: { v: 1 },
      taxExempt: true, taxExemptReason: 'required', taxExemptCoupons: false, coupons: true,
      permissions: expect.arrayContaining(['SuperAdmin', 'TallyPosSell']),
      cashierCheck: { v: 2 }, moneyUnits: 'store', storeTime: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    });
  });

  it('/info advertises registerApproval only while the option is set (#332)', async () => {
    const info = async () => (await fetch(`${await server.app.getUrl()}/tally/v1/info`, {
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` } })).json();
    expect(await info()).not.toHaveProperty('registerApproval');
    TallyPosPlugin.options.registerApproval = { thresholdMinor: 500 };
    try {
      expect(await info()).toMatchObject({ contracts: { register: [1, 2, 3, 4, 5, 6, 7, 8] }, registerApproval: { thresholdMinor: 500 } });
    } finally {
      delete TallyPosPlugin.options.registerApproval;
    }
  });

  it('without init({ receiptEmail: true }), the receipt-email route answers 404 receipt_email_disabled', async () => {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/orders/ANY/receipt-email`, { method: 'POST', headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` } });
    expect([response.status, (await response.json()).code]).toEqual([404, 'receipt_email_disabled']);
  });

  it('a version 18 order.create is rejected as unsupported_version and writes no order', async () => {
    const counts = async () => ({
      orders: await connection.rawConnection.getRepository(Order).count(),
      commands: await connection.rawConnection.getRepository(TallyCommand).count(),
    });
    const before = await counts();
    const command = { ...orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]), version: 18 };
    const result = await run(command as unknown as CommandEnvelope<OrderCreatePayload>);
    expect(result.status).toBe('rejected');
    expect(result.error?.code).toBe('unsupported_version');
    expect(result.error?.data).toEqual({ orderCreate: 17 });
    expect(await counts()).toEqual(before);
  });

  it('ORDER_CREATE_VERSIONS is [1..17]', () => {
    expect(ORDER_CREATE_VERSIONS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
  });
});
