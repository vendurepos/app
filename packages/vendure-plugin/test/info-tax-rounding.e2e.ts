import {
  DefaultMoneyStrategy, DefaultOrderTaxCalculationStrategy, DefaultTaxLineCalculationStrategy, OrderLevelTaxCalculationStrategy,
} from '@vendure/core';
import type { Order, OrderTaxCalculationStrategy } from '@vendure/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaxRounding } from '../src/service/tax-rounding';
import { createPluginTestEnvironment } from './env';

// Each rounds exactly as its parent, but is not the class /info can describe, so each is custom.
class RoundedOrderLevelTax extends OrderLevelTaxCalculationStrategy {}
class OwnOrderTax implements OrderTaxCalculationStrategy {
  private readonly inner = new DefaultOrderTaxCalculationStrategy();
  calculateOrderTotals(order: Order) { return this.inner.calculateOrderTotals(order); }
  calculateTaxSummary(order: Order) { return this.inner.calculateTaxSummary(order); }
}
class OwnMoney extends DefaultMoneyStrategy {}
class OwnTaxLines extends DefaultTaxLineCalculationStrategy {}

const custom = { granularity: 'custom' } as const;
const cases: Array<[string, Parameters<typeof createPluginTestEnvironment>[0], TaxRounding]> = [
  ['the default tax strategy', {}, { granularity: 'per_line_items', mode: 'half_up' }],
  ['OrderLevelTaxCalculationStrategy', { taxOptions: { orderTaxCalculationStrategy: new OrderLevelTaxCalculationStrategy() } },
    { granularity: 'per_rate_group_items', mode: 'half_up' }],
  ['a subclass of OrderLevelTaxCalculationStrategy', { taxOptions: { orderTaxCalculationStrategy: new RoundedOrderLevelTax() } }, custom],
  ['an unrelated custom order tax strategy', { taxOptions: { orderTaxCalculationStrategy: new OwnOrderTax() } }, custom],
  ['a custom money strategy', { entityOptions: { moneyStrategy: new OwnMoney() } }, custom],
  ['a custom tax line strategy', { taxOptions: { taxLineCalculationStrategy: new OwnTaxLines() } }, custom],
];

for (const [name, override, taxRounding] of cases) {
  describe(`GET /tally/v1/info with ${name}`, () => {
    const environment = createPluginTestEnvironment(override);
    const { server, adminClient } = environment;
    beforeAll(() => environment.init());
    afterAll(() => server.destroy());

    it(`advertises taxRounding ${JSON.stringify(taxRounding)} beside unchanged contracts`, async () => {
      const response = await fetch(`${await server.app.getUrl()}/tally/v1/info`, {
        headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` },
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      // Never absent, and `custom` carries no mode: exact keys, not just a matching shape.
      expect(Object.keys(body)).toEqual(['contracts', 'taxRounding', 'storeEpoch', 'taxZone', 'maxShippingLines', 'shippingMethods', 'receiptStore', 'lineTax', 'customerDisplay', 'paymentMethods', 'cashRounding', 'chargeTaxMode', 'productEdit', 'parkedTakeover', 'parkedDiscard', 'terminalFind', 'registerApprovalCounted', 'droppedCommands', 'refundRelease', 'refundItemsLeft', 'tillClockAtSale', 'taxExempt', 'taxExemptReason', 'taxExemptCoupons', 'coupons', 'permissions', 'cashierCheck', 'moneyUnits', 'storeTime']);
      expect(Object.keys(body.taxRounding).sort()).toEqual(Object.keys(taxRounding).sort());
      expect(body).toEqual({ contracts: { 'order.create': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17], register: [1, 2, 3, 4, 5, 6, 7, 8], 'order.refund': [1, 2, 3, 4, 5] }, taxRounding,
        storeEpoch: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        taxZone: { byAddress: false, countries: ['DK'], strategy: 'default' }, // env.ts: the default strategy, and the zone Denmark holds only DK.
        maxShippingLines: 1, shippingMethods: [], receiptStore: { v: 1, name: '', address: '', phone: '' },lineTax: { none: true, classes: true }, customerDisplay: { v: 1, snapshot: 1 }, paymentMethods: [], cashRounding: { v: 1 },
        chargeTaxMode: { v: 1 }, productEdit: { v: 1 }, parkedTakeover: { v: 1 }, parkedDiscard: { v: 1 }, terminalFind: { v: 1 }, registerApprovalCounted: { v: 1 }, droppedCommands: { v: 1, maxCommands: 50, maxBytes: 65536, maxRowBytes: 1048576 }, refundRelease: { v: 2 }, refundItemsLeft: { v: 1 }, tillClockAtSale: { v: 1 }, taxExempt: true, taxExemptReason: 'required', taxExemptCoupons: false, coupons: true, permissions: expect.arrayContaining(['SuperAdmin', 'TallyPosSell']), cashierCheck: { v: 2 }, moneyUnits: 'store', storeTime: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) });
    });
  });
}
