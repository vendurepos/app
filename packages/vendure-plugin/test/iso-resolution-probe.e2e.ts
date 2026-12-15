import { DefaultMoneyStrategy } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

class ThreeDecimalMoneyStrategy extends DefaultMoneyStrategy { readonly precision = 3; }

function scaleMinorAmounts(value: unknown, factor: number) {
  if (value === null || typeof value !== 'object') return;
  const fields = value as Record<string, unknown>;
  for (const [key, field] of Object.entries(fields)) {
    if (key.endsWith('Minor') && typeof field === 'number') fields[key] = field * factor;
    else scaleMinorAmounts(field, factor);
  }
}

describe.each([
  { name: 'control: a precision-2 EUR store', precision: 2, currency: 'EUR', rawPrice: 1543, isoPrice: 1543, factor: 1, total: 1929 },
  { name: 'p3 EUR (a)', precision: 3, currency: 'EUR', rawPrice: 15421, isoPrice: 1542, factor: 10, total: 19280 },
  { name: 'p3 EUR (b)', precision: 3, currency: 'EUR', rawPrice: 15431, isoPrice: 1543, factor: 10, total: 19290 },
  { name: 'p2 JPY', precision: 2, currency: 'JPY', rawPrice: 15531, isoPrice: 155, factor: 100, total: 19400 },
])('$name', ({ precision, currency, rawPrice, isoPrice, factor, total }) => {
  const { init, server, variantIds, adminClient, run } = createPluginTestEnvironment(precision === 3
    ? { entityOptions: { moneyStrategy: new ThreeDecimalMoneyStrategy() } } : undefined);

  beforeAll(async () => { await init(); });
  afterAll(() => server.destroy());

  it('applies the ISO-resolution sale at the scaled till price without warnings', async () => {
    const mug = variantIds.mug[0];
    if (currency === 'JPY') {
      const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }'));
      const { updateChannel } = await adminClient.query(parse(`mutation($id: ID!) { updateChannel(input: {
        id: $id, availableCurrencyCodes: [EUR, JPY], defaultCurrencyCode: JPY, pricesIncludeTax: false
      }) { ... on Channel { defaultCurrencyCode } } }`), { id: activeChannel.id });
      expect(updateChannel.defaultCurrencyCode).toBe('JPY');
    }
    const price = currency === 'JPY' ? { prices: [{ currencyCode: 'JPY', price: rawPrice }] } : { price: rawPrice };
    await adminClient.query(parse(`mutation($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [{ id: mug, ...price }] });

    const command = orderCommand([{ variantId: mug, quantity: 1, unitPriceMinor: isoPrice }]);
    if (currency === 'JPY') {
      command.payload.currency = 'JPY';
      command.payload.display!.currency = 'JPY';
      command.payload.display!.exponent = 0;
    }
    scaleMinorAmounts(command.payload, factor);
    expect(command.payload.totalMinor).toBe(total);

    const result = await run(command);
    const message = JSON.stringify(result);
    expect(result.status, message).toBe('applied');
    expect(result.warnings ?? [], message).toEqual([]);
    const { order } = await adminClient.query(parse(`query($id: ID!) {
      order(id: $id) { totalWithTax lines { unitPrice } }
    }`), { id: result.serverRefs!.orderId });
    expect(order.totalWithTax, message).toBe(command.payload.totalMinor);
    expect(order.lines, message).toEqual([{ unitPrice: isoPrice * factor }]);
  });
});
