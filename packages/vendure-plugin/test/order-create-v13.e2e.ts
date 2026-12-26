import { randomUUID } from 'node:crypto';
import { ConfigService, Logger, Order, RequestContextService, TransactionalConnection, User } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { markTallyRoute } from '../src/config/strategies';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { OrderCreateService } from '../src/service/order-create.service';
import { RefundService } from '../src/service/refund.service';
import { RegisterService } from '../src/service/register.service';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

describe('order.create 12 and 13', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds } = environment;
  let connection: TransactionalConnection;
  let superAdmin: User;
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    const { identifier } = server.app.get(ConfigService).authOptions.superadminCredentials;
    superAdmin = await connection.rawConnection.getRepository(User).findOneOrFail({ where: { identifier }, relations: ['roles', 'roles.channels'] });
  });
  afterAll(() => server.destroy());

  const context = async () => markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom', user: superAdmin }));
  type Sale = ReturnType<typeof orderCommand>;
  const run = async (command: Sale) => server.app.get(OrderCreateService).create(await context(), command);
  const reason = { text: 'Registered charity 12345', certificateId: 'CERT-0001' };
  const markers = { text: 'REASON-MARKER-7f3a', certificateId: 'CERT-MARKER-7f3a' };
  const required = 'taxExemptReason: required on a tax-exempt sale by this server (order.create 13)';
  function mug(version = 13, exempt = true) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800, ratePpm: exempt ? 0 : 250000 }]);
    Object.assign(command, { version });
    if (exempt) Object.assign(command.payload, { taxExempt: true, ...(version >= 13 ? { taxExemptReason: reason } : {}) });
    return command;
  }
  const readOrder = async (id: string) => (await adminClient.query(parse(`query Order($id: ID!) { order(id: $id) {
    customFields { tallyTaxExemptReason tallyTaxExemptCertificateId tallySnapshot } totalWithTax total lines { id } payments { amount metadata }
  } }`), { id })).order;
  const fields = { tallyTaxExemptReason: reason.text, tallyTaxExemptCertificateId: reason.certificateId };
  async function appliedOrder(command: Sale) {
    const result = await run(command);
    expect(result.status).toBe('applied');
    return readOrder(result.serverRefs!.orderId);
  }
  /** `kept`: the command rows the refusal leaves, one for both sends when it is stored (#1370). */
  async function expectRefused(command: Sale, message: string, code = 'invalid_payload', send = run, kept = 0) {
    const counts = async () => [await connection.rawConnection.getRepository(Order).count(),
      await connection.rawConnection.getRepository(TallyCommand).count()];
    const [orders, rows] = await counts();
    const result = await send(command);
    expect(result).toMatchObject({ status: 'rejected', error: { code, message: expect.stringContaining(message) } });
    expect(await send({ ...command, attempt: 2 })).toEqual(result);
    expect(await counts()).toEqual([orders, rows + kept]);
    return result;
  }

  it('R1: an exempt v13 sale stores both staff fields and charges no tax', async () => {
    const order = await appliedOrder(mug());
    expect(order).toMatchObject({ total: 800, totalWithTax: 800, customFields: fields });
    for (const value of Object.values(reason)) expect(order.customFields.tallySnapshot).not.toContain(value);
  });

  it('R2: text alone stores a null certificate', async () => {
    const command = mug();
    Object.assign(command.payload, { taxExemptReason: { text: reason.text } });
    expect((await appliedOrder(command)).customFields).toMatchObject({ tallyTaxExemptReason: reason.text, tallyTaxExemptCertificateId: null });
  });

  it('R3: an exempt v13 sale needs a reason', async () => {
    const command = mug();
    Reflect.deleteProperty(command.payload, 'taxExemptReason');
    await expectRefused(command, required);
  });

  it.each([3, 11, 12])('R4: an exempt v%i sale cannot omit the reason', async version => {
    await expectRefused(mug(version), required);
  });

  it('R5: a v12 sale cannot send the reason', async () => {
    const command = mug(12);
    Object.assign(command.payload, { taxExemptReason: reason });
    await expectRefused(command, 'taxExemptReason: requires order.create version 13, command is version 12');
  });

  it('R6: a taxed sale cannot send a reason', async () => {
    const command = mug(13, false);
    Object.assign(command.payload, { taxExemptReason: reason });
    await expectRefused(command, 'taxExemptReason: expected only on a tax-exempt order');
  });

  const textError = 'taxExemptReason.text: expected a non-empty trimmed string';
  const certificateError = 'taxExemptReason.certificateId: expected a non-empty trimmed string';
  it.each([
    [{}, textError], [{ text: '' }, textError], [{ text: '   ' }, textError], [{ text: ' a' }, textError], [{ text: 5 }, textError],
    [{ text: 'a'.repeat(201) }, 'taxExemptReason.text: expected at most 200 characters'],
    [{ text: 'a' + '😀'.repeat(100) }, 'taxExemptReason.text: expected at most 200 characters'],
    [{ text: 'ok', certificateId: '' }, certificateError], [{ text: 'ok', certificateId: ' ' }, certificateError],
    [{ text: 'ok', certificateId: 'a ' }, certificateError], [{ text: 'ok', certificateId: 5 }, certificateError],
    [{ text: 'ok', certificateId: 'c'.repeat(65) }, 'taxExemptReason.certificateId: expected at most 64 characters'],
    ['text', 'taxExemptReason: expected an object'], [{ text: 'ok', note: 'x' }, 'taxExemptReason.note: unknown field in order.create version 13'],
  ] as const)('R7: invalid reason %#', async (value, message) => {
    const command = mug();
    Object.assign(command.payload, { taxExemptReason: value });
    expect((await expectRefused(command, message)).error?.message).toBe(message);
  });

  it.each([{ text: 'a'.repeat(200) }, { text: 'ok', certificateId: 'c'.repeat(64) }])('R7: stores a reason at the limit %#', async value => {
    const command = mug();
    Object.assign(command.payload, { taxExemptReason: value });
    expect((await appliedOrder(command)).customFields).toMatchObject({ tallyTaxExemptReason: value.text, tallyTaxExemptCertificateId: value.certificateId ?? null });
  });

  it('R8: a reason does not grant exemption permission', async () => {
    await expectRefused(mug(), 'TallyPosTaxExempt is required to exempt a sale from tax', 'forbidden', environment.run, 1);
  });

  it('R9: an inclusive channel still refuses exemption', async () => {
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }'));
    const setMode = async (pricesIncludeTax: boolean) => {
      const result = await adminClient.query(parse(`mutation Mode($input: UpdateChannelInput!) {
        updateChannel(input: $input) { ... on Channel { pricesIncludeTax } } }`), { input: { id: activeChannel.id, pricesIncludeTax } });
      expect(result).toMatchObject({ updateChannel: { pricesIncludeTax } });
    };
    try {
      await setMode(true);
      await expectRefused(mug(), 'Tax exemption is unavailable on a channel whose prices include tax', 'tax_exempt_prices_include_tax', run, 1);
    } finally {
      await setMode(false);
    }
  });

  describe('recorded exemption', () => {
    let command: Sale;
    let applied: Awaited<ReturnType<typeof run>>;
    beforeAll(async () => {
      command = mug();
      applied = await run(command);
      expect(applied.status).toBe('applied');
    });
    it('R10: a replay is a duplicate; changing the reason is a mismatch and leaves the original intact', async () => {
      expect(await run(command)).toEqual({ ...applied, status: 'duplicate' });
      await expectRefused({ ...command, payload: { ...command.payload, taxExemptReason: { text: 'Another reason' } } } as Sale,
        'Command id was already used with a different payload', 'idempotency_mismatch');
      expect((await readOrder(applied.serverRefs!.orderId)).customFields).toMatchObject(fields);
    });

    it('R11: neither invalid reasons nor a mismatch disclose the reason in results, logs or ledger rows', async () => {
      const spies = (['warn', 'error', 'info', 'verbose', 'debug'] as const).map(level => vi.spyOn(Logger, level));
      try {
        for (const [sale, value, code] of [
          [mug(), { ...markers, text: markers.text + 'x'.repeat(190) }, 'invalid_payload'],
          [mug(), { ...markers, certificateId: markers.certificateId + 'x'.repeat(60) }, 'invalid_payload'],
          [command, markers, 'idempotency_mismatch'],
        ] as const) {
          const result = await run({ ...sale, payload: { ...sale.payload, taxExemptReason: value } } as Sale);
          expect(result).toMatchObject({ status: 'rejected', error: { code } });
          const rows = await connection.rawConnection.getRepository(TallyCommand).findBy({ id: sale.id });
          for (const marker of Object.values(markers)) {
            for (const item of [result, rows, ...spies.map(spy => spy.mock.calls)]) expect(JSON.stringify(item)).not.toContain(marker);
          }
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  it('R12: cash and card split the untaxed total', async () => {
    const command = mug();
    command.payload.payments[0].amountMinor = 300;
    command.payload.payments.push({ clientPaymentId: randomUUID(), method: 'external', reference: 'card-1', amountMinor: 500 });
    const order = await appliedOrder(command);
    expect(order).toMatchObject({ total: 800, totalWithTax: 800, customFields: fields });
    expect(order.payments).toHaveLength(2);
    expect(order.payments).toEqual(expect.arrayContaining(command.payload.payments.map(tender =>
      expect.objectContaining({ amount: tender.amountMinor, metadata: expect.objectContaining({ tender }) }))));
  });

  it('R13: refunding an exempt line preserves its order’s exemption fields', async () => {
    const ctx = await context();
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    const createdAt = new Date().toISOString();
    const envelope = { version: 1 as const, createdAt, deviceId: 'refund-till', attempt: 1 };
    expect(await server.app.get(RegisterService).apply(ctx, { ...envelope, id: randomUUID(), type: 'register.session.open',
      payload: { ...session, openedAt: createdAt, countedFloatMinor: 0 } })).toMatchObject({ status: 'applied' });
    const sale = mug();
    Object.assign(sale.payload, session);
    const result = await run(sale);
    expect(result.status).toBe('applied');
    const orderId = result.serverRefs!.orderId;
    const order = await readOrder(orderId);
    expect(order.customFields).toMatchObject(fields);
    const refund = await server.app.get(RefundService).apply(ctx, { ...envelope, id: randomUUID(), type: 'order.refund', payload: {
      ...session, orderId, clientRefundId: randomUUID(), cashierRef: 'refund-cashier', createdAt, destination: 'original_method', reason: 'Returned at till',
      lines: [{ orderLineId: order.lines[0].id, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor: 800,
    } });
    expect(refund).toMatchObject({ status: 'applied', refund: { totalMinor: 800 } });
    const { order: refunded } = await adminClient.query(parse('query($id: ID!) { order(id: $id) { history { items { type data } } } }'), { id: orderId });
    for (const serialized of [JSON.stringify(refund), JSON.stringify(refunded.history)]) {
      for (const value of Object.values(reason)) expect(serialized.includes(value)).toBe(false);
    }
    expect((await readOrder(orderId)).customFields).toMatchObject(fields);
  });

  it.each([12, 13])('V1: v%i refuses each v12 field as unsupported', async version => {
    for (const path of ['meta', 'lines[0].sku', 'customer.taxIds']) {
      const command = mug(version, false);
      if (path === 'meta') Object.assign(command.payload, { meta: { k: 'v' } });
      else if (path === 'lines[0].sku') Object.assign(command.payload.lines[0], { sku: 'SKU-1' });
      else Object.assign(command.payload, { customer: { email: 'customer@example.com', taxIds: [{ type: 'vat', value: 'DK123' }] } });
      await expectRefused(command, `${path}: not supported by this server`);
    }
  });

  it('V2: taxed v12 and v13 sales without v12 fields apply at the v11 total', async () => {
    const control = await appliedOrder(mug(11, false));
    expect(control.totalWithTax).toBe(1000);
    for (const version of [12, 13]) expect(await appliedOrder(mug(version, false))).toMatchObject({ total: control.total, totalWithTax: control.totalWithTax });
  });
});
