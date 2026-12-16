import { DefaultMoneyStrategy } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isoResolutionFactor } from '../src/service/bridge-bound';
import { ORDER_CREATE_VERSIONS } from '../src/service/constants';
import { createPluginTestEnvironment } from './env';
import { displayAtIso, orderCommand } from './payloads';

class ThreeDecimalMoneyStrategy extends DefaultMoneyStrategy { readonly precision = 3; }
const newestVersion = Math.max(...ORDER_CREATE_VERSIONS) as ReturnType<typeof orderCommand>['version'];

it('isoResolutionFactor', () => {
  for (const [precision, currency, expected] of [
    [2, 'EUR', 1], [3, 'EUR', 10], [2, 'JPY', 100], [2, 'KWD', 1], [0, 'EUR', 1], [4, 'JPY', 10000],
  ] as const) expect(isoResolutionFactor(precision, currency)).toBe(expected);
});

function scaleMinorAmounts(value: unknown, factor: number) {
  if (value === null || typeof value !== 'object') return;
  const fields = value as Record<string, unknown>;
  for (const [key, field] of Object.entries(fields)) {
    if (key.endsWith('Minor') && typeof field === 'number') fields[key] = field * factor;
    else if (key !== 'display') scaleMinorAmounts(field, factor);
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

  beforeAll(async () => {
    await init();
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
  });
  afterAll(() => server.destroy());

  it.each([3, newestVersion] as const)('v%i applies the ISO-resolution sale at the scaled till price without warnings', async version => {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: isoPrice }]);
    command.version = version;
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
    if (currency === 'JPY' && version === newestVersion) {
      // DefaultMoneyStrategy gives per_line_items, so the v4 figures compare runs here.
      const info = await fetch(`${await server.app.getUrl()}/tally/v1/info`, {
        headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` },
      });
      expect((await info.json()).taxRounding.granularity).toBe('per_line_items');
    }
    const { order } = await adminClient.query(parse(`query($id: ID!) {
      order(id: $id) { totalWithTax lines { unitPrice } }
    }`), { id: result.serverRefs!.orderId });
    expect(order.totalWithTax, message).toBe(command.payload.totalMinor);
    expect(order.lines, message).toEqual([{ unitPrice: isoPrice * factor }]);
  });

  function shiftedSale(rawOffset: number) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    const { payload } = command;
    if (currency === 'JPY') {
      payload.currency = 'JPY';
      payload.display!.currency = 'JPY';
      payload.display!.exponent = 0;
    }
    displayAtIso(payload, precision);
    if (rawOffset % factor !== 0) throw new Error('shiftedSale: rawOffset is not on the ISO grid');
    payload.taxMinor += rawOffset;
    payload.totalMinor += rawOffset;
    payload.display!.taxMinor += rawOffset / factor;
    payload.display!.totalMinor += rawOffset / factor;
    payload.taxByRate![0].taxMinor += rawOffset;
    payload.taxByRate![0].grossMinor += rawOffset;
    payload.payments[0].amountMinor += rawOffset;
    return command;
  }

  if (precision === 2 && currency === 'EUR') {
    it("p2 stores keep today's allowances", async () => {
      expect(await run(shiftedSale(3))).toMatchObject({
        status: 'rejected', error: { code: 'total_mismatch', data: { bridgeMinor: 3, boundMinor: 2 } },
      });
      expect(await run(shiftedSale(1))).toMatchObject({
        status: 'applied', warnings: [{ code: 'total_mismatch', bridgeMinor: 1 }],
      });
    });

    it('p2 stores still compare v4 figures exactly', async () => {
      // Pin #38's exact compare on p2 stores: #911's slack applies only when F > 1.
      const command = shiftedSale(1);
      command.version = newestVersion;
      const result = await run(command);
      expect(result.status).toBe('applied');
      expect(result.warnings).toContainEqual({
        code: 'figures_mismatch', fields: [{ field: 'taxMinor', tillMinor: 201, serverMinor: 200 }],
      });
    });
  }

  async function refusesOffGridTotal() {
    const command = shiftedSale(0);
    command.payload.totalMinor += 1;
    command.payload.payments[0].amountMinor += 1;
    expect(await run(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: expect.stringContaining("display.totalMinor: expected payload.totalMinor at the store's precision") } });
  }

  if (rawPrice === 15421) {
    it('refuses a payload total one raw unit off the ISO grid as invalid_payload', refusesOffGridTotal);
    it('p3 discounted sale has no discount figures warning', async () => {
      const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 15420, discountMinor: 1020 }]);
      displayAtIso(command.payload, 3);
      command.version = newestVersion;
      const result = await run(command);
      expect(result.status, JSON.stringify(result)).toBe('applied');
      expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({
        code: 'figures_mismatch', fields: expect.arrayContaining([expect.objectContaining({ field: 'discountMinor' })]),
      }));
    });

    it('p3 refuses a bridge beyond the scaled bound', async () => {
      expect(await run(shiftedSale(30))).toMatchObject({
        status: 'rejected', error: { code: 'total_mismatch', data: { bridgeMinor: 30, boundMinor: 20 } },
      });
    });

    it('p3 applies a bridge at the scaled bound', async () => {
      const result = await run(shiftedSale(20));
      expect(result.status).toBe('applied');
      expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'total_mismatch', bridgeMinor: 20 }));
    });

    it('p3 refuses a bridge one raw unit past the scaled bound', async () => {
      // U = 799: server tax 200, server total 999; till total 1020 gives a bridge of 21.
      const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 799 }]);
      const { payload } = command;
      const display = payload.display!;
      payload.subtotalMinor = payload.taxByRate![0].netMinor = display.subtotalMinor = display.lines[0].amountMinor = 820;
      payload.totalMinor = payload.taxByRate![0].grossMinor = display.totalMinor = payload.payments[0].amountMinor = 1020;
      displayAtIso(payload, precision);
      expect(await run(command)).toMatchObject({
        status: 'rejected', error: { code: 'total_mismatch', data: { bridgeMinor: 21, boundMinor: 20 } },
      });
    });
  }

  if (currency === 'JPY') {
    it('refuses a payload total one raw unit off the ISO grid as invalid_payload', refusesOffGridTotal);
    it('JPY p2 refuses a bridge beyond the scaled bound', async () => {
      expect(await run(shiftedSale(300))).toMatchObject({
        status: 'rejected', error: { code: 'total_mismatch', data: { bridgeMinor: 300, boundMinor: 200 } },
      });
    });

    it('JPY p2 discounted sale has no discount figures warning', async () => {
      const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 15500, discountMinor: 300 }]);
      command.version = newestVersion;
      command.payload.currency = currency;
      command.payload.display!.currency = currency;
      command.payload.display!.exponent = 0;
      displayAtIso(command.payload, 2);
      const result = await run(command);
      expect(result.status, JSON.stringify(result)).toBe('applied');
      expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({
        code: 'figures_mismatch', fields: expect.arrayContaining([expect.objectContaining({ field: 'discountMinor' })]),
      }));
    });

    it('JPY p2 refuses an order discount that is not the line sum, so discount figures are exact by construction', async () => {
      const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 15500, discountMinor: 300 }]);
      command.version = newestVersion;
      command.payload.currency = currency;
      command.payload.display!.currency = currency;
      command.payload.display!.exponent = 0;
      displayAtIso(command.payload, 2);
      command.payload.discountMinor! += 1;
      const result = await run(command);
      // This refusal is why the figures compare holds discount at 0 slack (#911, desk 2026-12-15).
      expect(result).toMatchObject({
        status: 'rejected',
        error: { code: 'invalid_payload', message: 'discountMinor: expected the sum of lines[].discountMinor' },
      });
    });

    it('JPY p2 applies a bridge at the scaled bound', async () => {
      const result = await run(shiftedSale(200));
      expect(result.status).toBe('applied');
      expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'total_mismatch', bridgeMinor: 200 }));
    });

    it('JPY p2 refuses a bridge one raw unit past the scaled bound', async () => {
      // U = 799: server tax 200, server total 999; till total 1200 gives a bridge of 201.
      const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 799 }]);
      const { payload } = command;
      const display = payload.display!;
      display.currency = payload.currency = 'JPY';
      display.exponent = 0;
      payload.subtotalMinor = payload.taxByRate![0].netMinor = display.subtotalMinor = display.lines[0].amountMinor = 1000;
      payload.totalMinor = payload.taxByRate![0].grossMinor = display.totalMinor = payload.payments[0].amountMinor = 1200;
      displayAtIso(payload, precision);
      expect(await run(command)).toMatchObject({
        status: 'rejected', error: { code: 'total_mismatch', data: { bridgeMinor: 201, boundMinor: 200 } },
      });
    });

    it('JPY p2 warns one raw unit past the scaled tax slack', async () => {
      // U = 396: server tax 99, server total 495; till total 500 gives a silent bridge of 5.
      // Till tax 200 differs by 101 for both the order and its only rate; the subtotal differs by just 96.
      const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 396 }]);
      command.version = newestVersion;
      const { payload } = command;
      const display = payload.display!;
      display.currency = payload.currency = 'JPY';
      display.exponent = 0;
      payload.subtotalMinor = payload.taxByRate![0].netMinor = display.subtotalMinor = display.lines[0].amountMinor = 300;
      payload.taxMinor = payload.taxByRate![0].taxMinor = display.taxMinor = 200;
      payload.totalMinor = payload.taxByRate![0].grossMinor = display.totalMinor = payload.payments[0].amountMinor = 500;
      displayAtIso(payload, precision);
      const result = await run(command);
      expect(result.status, JSON.stringify(result)).toBe('applied');
      expect(result.warnings).toContainEqual({ code: 'figures_mismatch', fields: [{ field: 'taxMinor', tillMinor: 200, serverMinor: 99 }] });
      expect(result.warnings).toContainEqual({ code: 'tax_rate_mismatch', ratePpm: 250000, expectedMinor: 200, serverMinor: 99 });
      expect(result.warnings).not.toContainEqual(expect.objectContaining({ code: 'total_mismatch' }));
    });

    it('JPY p2 refuses an off-grid cash rounding without storing the order', async () => {
      const command = shiftedSale(0);
      command.version = newestVersion;
      const { payload } = command;
      // The unrounded goods total is 1000 (display 10 JPY); the cash leg takes off 5 raw units.
      Object.assign(payload.payments[0], { methodId: 'tally-pos' });
      payload.totalMinor = payload.payments[0].amountMinor = 995;
      Object.assign(payload, { cashRoundings: [{ paymentId: payload.payments[0].clientPaymentId, minor: -5 }] });
      const count = parse('query { orders { totalItems } }');
      const before = await adminClient.query(count);
      const args = { tender: 'cash', roundingIncrement: '20', roundingMode: 'nearest' };
      const { createPaymentMethod } = await adminClient.query<{ createPaymentMethod: { id: string } }>(parse(`
        mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
        code: 'cash-20', enabled: true,
        handler: { code: 'tally-pos', arguments: Object.entries(args).map(([name, value]) => ({ name, value })) },
        translations: [{ languageCode: 'en', name: 'cash-20', description: '' }],
      } });
      try {
        expect(await run(command)).toMatchObject({
          status: 'rejected', error: { code: 'invalid_payload',
            message: expect.stringContaining("cashRoundings[0].minor: expected a whole ISO minor unit at the store's precision") },
        });
        const after = await adminClient.query(count);
        expect(after.orders.totalItems).toBe(before.orders.totalItems);
      } finally {
        await adminClient.query(parse(`mutation Update($input: UpdatePaymentMethodInput!) {
          updatePaymentMethod(input: $input) { id }
        }`), { input: { id: createPaymentMethod.id, enabled: false } });
      }
    });

    it('JPY p2 figures at the scaled slack edge do not warn', async () => {
      // Slack is the rate tolerance × F (here 1 × 100), so 100 is inside it; a slack of F − 1 would warn.
      const command = shiftedSale(100);
      command.version = newestVersion;
      const result = await run(command);
      expect(result.status).toBe('applied');
      expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'figures_mismatch' }));
    });

    it('JPY p2 figures beyond the scaled slack still warn', async () => {
      const command = shiftedSale(200);
      command.version = newestVersion;
      const result = await run(command);
      expect(result.status).toBe('applied');
      expect(result.warnings).toContainEqual({
        code: 'figures_mismatch', fields: [{ field: 'taxMinor', tillMinor: 400, serverMinor: 200 }],
      });
    });
  }
});
