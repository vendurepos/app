import { Order, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TallyCommand } from '../src';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type AdminOrder = {
  totalWithTax: number;
  currencyCode: string;
  taxSummary: Array<{ taxTotal: number }>;
  surcharges: Array<{ sku: string; price: number; priceWithTax: number; taxLines: Array<{ taxRate: number }> }>;
  payments: Array<{ amount: number }>;
};

describe('cash rounding across channel tax modes and currencies', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, run } = environment;
  let connection: TransactionalConnection;
  let channel: { id: string; availableCurrencyCodes: string[] };
  let methodId: string | undefined;

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    const { activeChannel } = await adminClient.query<{ activeChannel: typeof channel }>(
      parse('query { activeChannel { id availableCurrencyCodes } }'));
    channel = activeChannel;
  });
  afterAll(() => server.destroy());

  async function setChannel(pricesIncludeTax: boolean, defaultCurrencyCode: 'JPY' | 'EUR') {
    const availableCurrencyCodes = defaultCurrencyCode === 'JPY' ? [...channel.availableCurrencyCodes, 'JPY'] : channel.availableCurrencyCodes;
    const { updateChannel } = await adminClient.query(parse(`mutation Update($input: UpdateChannelInput!) {
      updateChannel(input: $input) { ... on Channel { pricesIncludeTax defaultCurrencyCode availableCurrencyCodes }
        ... on ErrorResult { message } }
    }`), { input: { id: channel.id, pricesIncludeTax, defaultCurrencyCode, availableCurrencyCodes } });
    expect(updateChannel).toMatchObject({ pricesIncludeTax, defaultCurrencyCode, availableCurrencyCodes });
  }

  async function createMethod(increment: 5 | 10) {
    const code = `cash-${increment}`;
    const args = { tender: 'cash', roundingIncrement: String(increment), roundingMode: 'nearest' };
    const { createPaymentMethod } = await adminClient.query<{ createPaymentMethod: { id: string } }>(parse(`
      mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code, enabled: true,
      handler: { code: 'tally-pos', arguments: Object.entries(args).map(([name, value]) => ({ name, value })) },
      translations: [{ languageCode: 'en', name: code, description: '' }],
    } });
    methodId = createPaymentMethod.id;
  }

  afterEach(async () => {
    await setChannel(false, 'EUR');
    if (methodId) {
      const { deletePaymentMethod } = await adminClient.query(parse(`mutation Delete($id: ID!) {
        deletePaymentMethod(id: $id) { result message } }`), { id: methodId });
      expect(deletePaymentMethod).toMatchObject({ result: 'DELETED' });
      methodId = undefined;
    }
  });

  function rounded(command: ReturnType<typeof orderCommand>, method: 'cash-5' | 'cash-10', minor: number) {
    const { payload } = command;
    const [payment] = payload.payments;
    return { ...command, version: 10, payload: { ...payload, totalMinor: payment.amountMinor,
      display: { ...payload.display!, totalMinor: payment.amountMinor },
      payments: [{ ...payment, methodId: method }], cashRoundings: [{ paymentId: payment.clientPaymentId, minor }],
    } };
  }
  async function yenSale(minor: number) {
    await setChannel(false, 'JPY');
    await createMethod(10);
    const command = orderCommand([{ custom: { name: 'Item', taxStatus: 'none' }, quantity: 1, unitPriceMinor: 1234, ratePpm: 0 }],
      [{ method: 'cash', amountMinor: 1230 }]);
    command.payload.currency = 'JPY';
    command.payload.display!.currency = 'JPY';
    command.payload.display!.exponent = 0;
    return rounded(command, 'cash-10', minor);
  }

  async function expectApplied(command: ReturnType<typeof rounded>, total: number, cashMinor: number, bridgeMinor?: number) {
    const result = await run(command as ReturnType<typeof orderCommand>);
    expect(result.status, JSON.stringify(result.error)).toBe('applied');
    const { order } = await adminClient.query<{ order: AdminOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      totalWithTax currencyCode taxSummary { taxTotal } payments { amount }
      surcharges { sku price priceWithTax taxLines { taxRate } }
    } }`), { id: result.serverRefs!.orderId });
    expect(order.currencyCode).toBe(command.payload.currency);
    expect(order.totalWithTax).toBe(total);
    expect(order.totalWithTax).toBe(command.payload.totalMinor);
    expect(order.payments.reduce((sum, payment) => sum + payment.amount, 0)).toBe(command.payload.totalMinor);
    expect(order.surcharges.filter(surcharge => surcharge.sku === 'TALLY-CASH-ROUNDING'))
      .toEqual([{ sku: 'TALLY-CASH-ROUNDING', price: cashMinor, priceWithTax: cashMinor, taxLines: [] }]);
    const bridges = order.surcharges.filter(surcharge => surcharge.sku === 'TALLY-ROUNDING');
    if (bridgeMinor === undefined) {
      expect(bridges).toEqual([]);
    } else {
      expect(bridges.map(surcharge => surcharge.priceWithTax)).toEqual([bridgeMinor]);
    }
    return order;
  }

  it('P1: inclusive EUR keeps line tax on gross 1003 and rounds cash to 1005', async () => {
    await setChannel(true, 'EUR');
    await createMethod(5);
    const command = rounded(orderCommand([
      { custom: { name: 'Item', taxClass: 'Standard', taxStatus: 'taxable' }, quantity: 1, unitPriceMinor: 1003, ratePpm: 250000 },
    ], [{ method: 'cash', amountMinor: 1005 }], undefined, { pricesIncludeTax: true }), 'cash-5', 2);
    const order = await expectApplied(command, 1005, 2);
    expect(command.payload.taxMinor).toBe(201);
    expect(order.taxSummary.reduce((sum, rate) => sum + rate.taxTotal, 0)).toBe(command.payload.taxMinor);
  });

  it('J1: rounds 1234 yen to a cash payment of 1230 yen', async () => {
    await expectApplied(await yenSale(-4), 1230, -4);
  });

  it('J2: applies a +1 yen bridge alongside the -5 yen cash rounding', async () => {
    // Payload goods are 1235, one yen off 1234 and inside the bound of 2 (bridge-bound.ts), so order.create writes a +1 bridge.
    await expectApplied(await yenSale(-5), 1230, -5, 1);
  });

  it('J3: three yen off is refused total_mismatch, past the bound of 2', async () => {
    const command = await yenSale(-7);
    const result = await run(command as ReturnType<typeof orderCommand>);
    expect(result).toMatchObject({ status: 'rejected', error: {
      code: 'total_mismatch', data: { expectedMinor: 1237, serverMinor: 1234, bridgeMinor: 3 },
    } });
    expect(await connection.rawConnection.getRepository(TallyCommand).countBy({ id: command.id })).toBe(0);
    expect(await connection.rawConnection.getRepository(Order).count({ where: {
      customFields: { tallyClientOrderId: command.payload.clientOrderId },
    } })).toBe(0);
  });
});
