import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

// #533: the front desk ruled on 2026-11-26 not to widen the per-rate tolerance.
// This pins a known difference between Vendure and the till, not a wanted behaviour.
describe('12 % inclusive prices with per_line_items', () => {
  const environment = createPluginTestEnvironment();
  const { adminClient, run, server, variantIds } = environment;

  beforeAll(async () => {
    await environment.init();
    const { taxRates } = await adminClient.query<{
      taxRates: { items: Array<{ id: string; zone: { name: string }; category: { name: string } }> };
    }>(parse('query { taxRates { items { id zone { name } category { name } } } }'));
    const rate = taxRates.items.find(rate => rate.zone.name === 'Denmark' && rate.category.name === 'Reduced')!;
    await adminClient.query(parse(`mutation SetRate($id: ID!) {
      updateTaxRate(input: { id: $id, value: 12 }) { id }
    }`), { id: rate.id });
  });
  afterAll(() => server.destroy());

  function sale(grossPerLine: number, taxMinor: number, lineCount = 2) {
    const command = orderCommand(variantIds.beans.slice(0, lineCount).map(variantId => ({
      variantId, quantity: 1, unitPriceMinor: grossPerLine, ratePpm: 120000,
    })), undefined, undefined, { pricesIncludeTax: true });
    command.version = 4;
    const { payload } = command;
    payload.subtotalMinor = payload.totalMinor - taxMinor;
    payload.taxMinor = taxMinor;
    payload.display!.taxMinor = taxMinor;
    payload.taxByRate = [{ ratePpm: 120000, netMinor: payload.subtotalMinor, taxMinor, grossMinor: payload.totalMinor }];
    return command;
  }

  it('gross 14: warns about net and tax but stores the same total', async () => {
    const result = await run(sale(14, 2));
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied' });
    expect(result.warnings).not.toContainEqual(expect.objectContaining({ code: 'total_mismatch' }));
    expect(result.warnings).toContainEqual({ code: 'figures_mismatch', fields: [
      { field: 'subtotalMinor', tillMinor: 26, serverMinor: 24 },
      { field: 'taxMinor', tillMinor: 2, serverMinor: 4 },
    ] });
    expect(result.warnings).toContainEqual({ code: 'tax_rate_mismatch', ratePpm: 120000, expectedMinor: 2, serverMinor: 4 });

    const { order } = await adminClient.query(parse(`query Order($id: ID!) {
      order(id: $id) { totalWithTax subTotal taxSummary { taxRate taxBase taxTotal } surcharges { sku } }
    }`), { id: result.serverRefs!.orderId });
    expect(order).toMatchObject({ totalWithTax: 28, subTotal: 24 });
    expect(order.surcharges).toEqual([]);
    expect(order.taxSummary).toContainEqual({ taxRate: 12, taxBase: 24, taxTotal: 4 });
  });

  it('one line at gross 14: warns about figures but not the tax rate', async () => {
    const result = await run(sale(14, 1, 1));
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied' });
    expect(result.warnings).toContainEqual({ code: 'figures_mismatch', fields: [
      { field: 'subtotalMinor', tillMinor: 13, serverMinor: 12 },
      { field: 'taxMinor', tillMinor: 1, serverMinor: 2 },
    ] });
    expect(result.warnings).not.toContainEqual(expect.objectContaining({ code: 'tax_rate_mismatch' }));
  });

  it('gross 15: the till and Vendure agree on net and tax', async () => {
    const result = await run(sale(15, 4));
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied' });
    const warnings = result.warnings ?? [];
    expect(warnings).not.toContainEqual(expect.objectContaining({ code: 'figures_mismatch' }));
    expect(warnings).not.toContainEqual(expect.objectContaining({ code: 'tax_rate_mismatch' }));
  });
});
