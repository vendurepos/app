import { randomUUID } from 'node:crypto';
import { Order, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TallyCommand } from '../src';
import { createPluginTestEnvironment } from './env';
import { displayAtIso, orderCommand } from './payloads';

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

  async function createMethod(increment: 5 | 10 | 1000) {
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

  function rounded(command: ReturnType<typeof orderCommand>, method: 'cash-5' | 'cash-10' | 'cash-1000', minor: number) {
    const { payload } = command;
    const [payment] = payload.payments;
    return { ...command, version: 10, payload: { ...payload, totalMinor: payment.amountMinor,
      display: { ...payload.display!, totalMinor: payment.amountMinor },
      payments: [{ ...payment, methodId: method }], cashRoundings: [{ paymentId: payment.clientPaymentId, minor }],
    } };
  }
  async function yenSale(minor: number, unitPriceMinor = 123400) {
    await setChannel(false, 'JPY');
    await createMethod(1000);
    const command = orderCommand([{ custom: { name: 'Item', taxStatus: 'none' }, quantity: 1, unitPriceMinor, ratePpm: 0 }],
      [{ method: 'cash', amountMinor: 123000 }]);
    command.payload.currency = 'JPY';
    command.payload.display!.currency = 'JPY';
    command.payload.display!.exponent = 0;
    const sale = rounded(command, 'cash-1000', minor);
    displayAtIso(sale.payload, 2);
    return sale;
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

  it('J1: rounds ¥1234 to a cash payment of ¥1230 (raw 123400 to 123000)', async () => {
    await expectApplied(await yenSale(-400), 123000, -400);
  });

  it('J2: applies a +1 yen bridge alongside the -5 yen cash rounding', async () => {
    // Payload goods are 123500, one yen over the line's 123400 and inside the bound of 2 × 100 raw.
    await expectApplied(await yenSale(-500), 123000, -500, 100);
  });

  it('J3: a 3-raw bridge on a JPY p2 store is below one yen: applied, no total_mismatch', async () => {
    const command = await yenSale(-400, 123397);
    await expectApplied(command, 123000, -400, 3);
    const { result } = await connection.rawConnection.getRepository(TallyCommand).findOneByOrFail({ id: command.id });
    expect(result!.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'total_mismatch' }));
  });

  it('#1495 row 16: two refunds from the same view of a yen cash sale pay for one item', async () => {
    await setChannel(false, 'JPY');
    const sale = orderCommand([{ custom: { name: 'Item', taxStatus: 'none' }, quantity: 2, unitPriceMinor: 10000, ratePpm: 0 }]);
    sale.version = 5;
    sale.payload.currency = 'JPY';
    sale.payload.display!.currency = 'JPY';
    sale.payload.display!.exponent = 0;
    displayAtIso(sale.payload, 2);
    const result = await run(sale);
    expect(result.status).toBe('applied');
    const orderId = result.serverRefs!.orderId;
    const read = () => adminClient.query(parse(`query Order($id: ID!) { order(id: $id) {
      currencyCode lines { id quantity } payments { refunds { total state } }
    } }`), { id: orderId });
    const { order } = await read();
    expect(order).toMatchObject({ currencyCode: 'JPY', lines: [{ quantity: 2 }], payments: [{ refunds: [] }] });
    const post = async (type: string, version: number, payload: object) => {
      const response = await fetch(`${await server.app.getUrl()}/tally/v1/commands`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` },
        body: JSON.stringify({ commands: [{ id: randomUUID(), type, version, createdAt: new Date().toISOString(), deviceId: 'yen-till', attempt: 1, payload }] }) });
      expect(response.status).toBe(200);
      return (await response.json()).results[0];
    };
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post('register.session.open', 1, { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 0 })).toMatchObject({ status: 'applied' });
    const refund = () => post('order.refund', 5, { ...session, orderId, clientRefundId: randomUUID(), createdAt: new Date().toISOString(),
      lines: [{ orderLineId: order.lines[0].id, quantity: 1, restock: false }], shippingMinor: 0, adjustmentMinor: 0, totalMinor: 10000,
      destination: 'cash', reason: 'Returned at till', seenRefundIds: [] });
    expect(await refund()).toMatchObject({ status: 'applied', refund: { totalMinor: 10000 } });
    expect(await refund()).toMatchObject({ status: 'rejected', error: { code: 'refunds_changed' } });
    expect((await read()).order.payments).toEqual([{ refunds: [{ total: 10000, state: 'Settled' }] }]);
  });
});
