import { randomUUID } from 'node:crypto';
import { AddressBasedTaxZoneStrategy, Order, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrderCreateService, TallyCommand } from '../src';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { TEST_HOOKS_ENV } from '../src/service/order-create.service';
import type { StripePaymentIntent, StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Sale = ReturnType<typeof orderCommand>;

// #1370: a kept refusal answers a late copy of its command, so that copy records no sale and captures no card.
describe('order.create: a late copy of a refused command (#1370)', () => {
  const intents = new Map<string, StripePaymentIntent>();
  const capture = vi.fn(async (id: string, amount: number) =>
    Object.assign(intents.get(id)!, { status: 'succeeded', amount_received: amount, amount_capturable: 0 }));
  const clientFor = () => ({ retrievePaymentIntent: async (id: string) => intents.get(id)!, capturePaymentIntent: capture }) as unknown as StripeTerminalClient;
  const { server, adminClient, variantIds, decode, init } = createPluginTestEnvironment({
    paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] },
    taxOptions: { taxZoneStrategy: new AddressBasedTaxZoneStrategy() },
  });
  const channelId = 'T_1'; // the default channel
  let connection: TransactionalConnection['rawConnection'], recipe: OrderCreateService, store: any, rateId: string, readerId: string;

  const gql = (query: string, variables?: object): Promise<any> => adminClient.query(parse(query), variables);
  /** An admin create or update, which make the causes and put them right; an ErrorResult has no id and fails here. */
  async function write(name: 'create' | 'update', type: string, input: object): Promise<string> {
    const { result } = await gql(`mutation($input: ${name === 'create' ? 'Create' : 'Update'}${type}Input!) {
      result: ${name}${type}(input: $input) { ... on ${type} { id } } }`, { input });
    expect(result.id, `${name}${type}`).toBeTruthy();
    return result.id;
  }
  const setRate = (value: number) => write('update', 'TaxRate', { id: rateId, value });
  const named = (name: string) => ({ enabled: true, translations: [{ languageCode: 'en', name, description: '' }] });
  const percent = (value: string) => ({ actions: [{ code: 'order_percentage_discount', arguments: [{ name: 'discount', value }] }] });
  const cash = (increment: string) => ({ handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'cash' },
    { name: 'roundingIncrement', value: increment }, { name: 'roundingMode', value: 'nearest' }] } });

  beforeAll(async () => {
    await init();
    connection = server.app.get(TransactionalConnection).rawConnection;
    recipe = Object.assign(server.app.get(OrderCreateService), { clientFor });
    store = await gql(`{ zones { items { id name } } countries { items { id code } }
      taxRates { items { id zone { name } category { name } } } }`);
    rateId = store.taxRates.items.find((rate: any) => rate.zone.name === 'Denmark' && rate.category.name === 'Standard').id;
    readerId = await write('create', 'PaymentMethod', { code: 'reader', ...named('reader'), handler: { code: 'tally-stripe-terminal',
      arguments: [{ name: 'secretKey', value: 'sk_test_order' }, { name: 'locationId', value: 'tml_test' }] } });
    await write('update', 'ProductVariant', { id: variantIds.mug[0], stockOnHand: 1000 });
  });
  afterAll(() => server.destroy());
  afterEach(async () => { capture.mockClear(); recipe.testHooks = {}; delete process.env[TEST_HOOKS_ENV]; await adminClient.asSuperAdmin(); });

  const send = async (command: Sale) => fetch(`${await server.app.getUrl()}/tally/v1/commands`, { method: 'POST', body: JSON.stringify({ commands: [command] }),
    headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` } });
  const post = async (command: Sale): Promise<CommandResult> => (await (await send(command)).json()).results[0];
  const row = (command: Sale) => connection.getRepository(TallyCommand).findOneBy({ id: command.id });
  const orders = (command: Sale) => connection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } });

  function sale(version = 10, line: object = {}, fields: object = {}): Sale {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800, ...line }]);
    Object.assign(command.payload, fields);
    return Object.assign(command, { version });
  }
  const exemptSale = () => sale(13, { ratePpm: 0 }, { taxExempt: true, taxExemptReason: { text: 'Registered charity 12345' } });
  /** The sale paid by a card held on a reader: authorised at Stripe, captured when the sale is recorded. */
  function onCard(command: Sale) {
    const [payment] = command.payload.payments;
    const id = `pi_${randomUUID().replaceAll('-', '')}`;
    intents.set(id, { object: 'payment_intent', id, status: 'requires_capture', amount: payment.amountMinor, amount_capturable: payment.amountMinor,
      amount_received: 0, currency: 'eur', metadata: { tally_client_payment_id: payment.clientPaymentId } });
    Object.assign(payment, { method: 'external', methodId: 'reader', reference: id });
    return command;
  }
  /** One mug at 8.00 with a 10 % coupon. */
  async function couponSale(code: string) {
    const couponId = await write('create', 'Promotion', { couponCode: code, conditions: [], ...named(code), ...percent('10') });
    const command = sale(10, { discountMinor: 80 });
    const { payload } = command, [line] = payload.lines, discount = { discountMinor: 80, discountTaxMinor: 20 };
    Object.assign(payload, { discountMinor: undefined, coupons: [{ code, couponId, ...discount, lines: [{ clientLineId: line.clientLineId, ...discount }] }] });
    line.discountMinor = undefined;
    Object.assign(payload.display!, { coupons: [{ code, amountMinor: 80 }], lines: [{ clientLineId: line.clientLineId, amountMinor: 800, discounts: [] }] });
    return { command, couponId };
  }
  /** Sent and refused, the cause put right, then the same command again: the first refusal, no order, no capture. */
  async function expectKept(command: Sale, code: string, putRight: () => Promise<unknown>) {
    const first = await post(command);
    const kept = await row(command);
    expect(first).toMatchObject({ id: command.id, status: 'rejected', error: { code } });
    await putRight();
    const late = await post(command);
    expect({ late, orders: await orders(command), captures: capture.mock.calls.length }).toEqual({ late: first, orders: 0, captures: 0 });
    expect(kept).toMatchObject({ status: 'rejected', channelId: decode(channelId), clientOrderId: command.payload.clientOrderId, result: first });
    expect(await row(command)).toEqual(kept);
    return first;
  }
  async function expectApplied(command: Sale) {
    expect(await post(command)).toMatchObject({ id: command.id, status: 'applied' });
    expect(await orders(command)).toBe(1);
  }
  /** The same sale under a new command id is recorded, which also shows that the cause was put right. */
  const expectSold = (command: Sale) => expectApplied({ ...command, id: orderCommand([]).id });
  /** Sent and refused with no row, the cause put right, then the same command again: applied. */
  async function expectNotKept(command: Sale, code: string, putRight: () => Promise<unknown>) {
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code } });
    expect(await row(command)).toBeNull();
    await putRight();
    await expectApplied(command);
  }
  /** s1's refusal: the store taxes the mug at 30 % and the till's total holds 25 %, so the bridge is 40 over a bound of 2. */
  async function refusedOnCard() {
    const command = onCard(sale());
    await setRate(30);
    const first = await expectKept(command, 'total_mismatch', () => setRate(25)).finally(() => setRate(25));
    expect(first.error!.data).toEqual({ expectedMinor: 1000, serverMinor: 1040, bridgeMinor: -40, boundMinor: 2 });
    return { command, first };
  }
  /** Runs `step` once, after the command's own transaction rolled back and before its refusal is kept. */
  function beforeKeeping(step: () => Promise<unknown>) {
    process.env[TEST_HOOKS_ENV] = '1';
    recipe.testHooks.beforeStoringRejection = async () => { recipe.testHooks = {}; await step(); };
  }

  it('s1: total_mismatch from a bridge over its bound, on a held card', async () => { await refusedOnCard(); });
  it.each([
    ['s2: total_mismatch from the coupon amounts', 'total_mismatch', /^The POS coupon amounts differ from the server's$/, percent('20'), percent('10')],
    ['s3: coupon_invalid, the coupon disabled and then enabled', 'coupon_invalid', /./, { enabled: false }, { enabled: true }],
  ])('%s, on a held card', async (title, code, message, cause, putRight) => {
    const { command, couponId: id } = await couponSale(title.slice(0, 2));
    await write('update', 'Promotion', { id, ...cause });
    const first = await expectKept(onCard(command), code, () => write('update', 'Promotion', { id, ...putRight }));
    expect(first.error!.message).toMatch(message);
    await expectSold(command);
  });

  it('s4: tax_zone_mismatch, then the address\'s country is moved into the till\'s zone', async () => {
    const command = sale(11, {}, { customer: { email: 's4@example.com', shipping: { firstName: 'Ada', address1: 'Hauptstr. 1', city: 'Berlin', country: 'DE' } } });
    const [from, to] = ['Germany', 'Denmark'].map(name => store.zones.items.find((zone: any) => zone.name === name).id);
    await expectKept(command, 'tax_zone_mismatch', () => gql(`mutation($from: ID!, $to: ID!, $ids: [ID!]!) {
      removeMembersFromZone(zoneId: $from, memberIds: $ids) { id } addMembersToZone(zoneId: $to, memberIds: $ids) { id } }`,
    { from, to, ids: [store.countries.items.find((country: any) => country.code === 'DE').id] }));
    await expectSold(command);
  });

  it.each([
    // The leg is no multiple of 5, but is one of 2; an entry of 10 reaches the bound of 5 (10), but not that of 10 (20).
    ['invalid_payload', 1006, 2, '2'], ['total_mismatch', 1010, -10, '10'],
  ] as const)('s5: %s from the cash rounding check, then the method\'s rounding is changed', async (code, goodsMinor, minor, increment) => {
    const id = await write('create', 'PaymentMethod', { code, ...named(code), ...cash('5') });
    const command = sale(10, { variantId: undefined, custom: { name: 'Item', taxStatus: 'none' }, unitPriceMinor: goodsMinor, ratePpm: 0 });
    const { payload } = command, [payment] = payload.payments;
    payload.totalMinor = payload.display!.totalMinor = payment.amountMinor = goodsMinor + minor;
    Object.assign(payment, { methodId: code });
    Object.assign(payload, { cashRoundings: [{ paymentId: payment.clientPaymentId, minor }] });
    await expectKept(command, code, () => write('update', 'PaymentMethod', { id, ...cash(increment) }));
    await expectSold(command);
  });

  it('s6: forbidden, then the right to exempt is given', async () => {
    const id = await write('create', 'Role', { code: 's6', description: 'Till', permissions: ['TallyPosSell'], channelIds: [channelId] });
    await write('create', 'Administrator', { firstName: 'Till', lastName: 'Seller', emailAddress: 's6@till.example', password: 'till-password', roleIds: [id] });
    const asSeller = () => adminClient.asUserWithCredentials('s6@till.example', 'till-password');
    const command = exemptSale();
    await asSeller();
    await expectKept(command, 'forbidden', async () => {
      await adminClient.asSuperAdmin();
      await write('update', 'Role', { id, permissions: ['TallyPosSell', 'TallyPosTaxExempt'] });
      await asSeller();
    });
    await expectSold(command);
  });

  it('s7: tax_exempt_prices_include_tax, then the channel\'s mode is changed', async () => {
    const command = exemptSale();
    await write('update', 'Channel', { id: channelId, pricesIncludeTax: true });
    await expectKept(command, 'tax_exempt_prices_include_tax', () => write('update', 'Channel', { id: channelId, pricesIncludeTax: false }));
    await expectSold(command);
  });

  it('s8: the same sale under a new command id with the same held card is applied and captured once', async () => {
    const { command } = await refusedOnCard();
    await expectSold(command);
    expect(capture.mock.calls.map(([id, amount]) => [id, amount])).toEqual([[command.payload.payments[0].reference, 1000]]);
  });
  it('s9: after that sale, the first command once more still answers its refusal', async () => {
    const { command, first } = await refusedOnCard();
    await expectSold(command);
    expect(await post(command)).toEqual(first);
    expect([await orders(command), capture.mock.calls.length]).toEqual([1, 1]);
  });

  it('s10: store_configuration is not kept: put right, the same command is applied and captured once', async () => {
    await write('update', 'PaymentMethod', { id: readerId, enabled: false });
    await expectNotKept(onCard(sale()), 'store_configuration', () => write('update', 'PaymentMethod', { id: readerId, enabled: true }));
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('s11: unsupported_currency is not kept: put right, the same command is applied', async () => {
    const command = sale();
    command.payload.currency = command.payload.display!.currency = 'USD';
    const setCurrency = (defaultCurrencyCode: string) => write('update', 'Channel', { id: channelId, availableCurrencyCodes: ['EUR', 'USD'], defaultCurrencyCode });
    await expectNotKept(command, 'unsupported_currency', () => setCurrency('USD')).finally(() => setCurrency('EUR'));
  });

  it.each<[string, (command: Sale) => unknown]>([
    ['shape', ({ payload }) => Reflect.deleteProperty(payload, 'payments')],
    ['amounts', ({ payload }) => { payload.totalMinor += 1; }],
    ['client time', ({ payload }) => { payload.createdAt = '2001-01-01T00:00:00.000Z'; }],
    ['lone surrogate', ({ payload }) => { payload.cashierRef = 'till \ud800'; }],
  ])('s12: invalid_payload from the payload\'s own %s is refused again and keeps no row', async (_what, spoil) => {
    const command = sale();
    spoil(command);
    // #1483: the refusal of the client time names the store's clock plus a day, to the second.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const first = await post(command);
      expect(first).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } });
      expect(await post(command)).toEqual(first);
    } finally { clock.mockRestore(); }
    expect([await row(command), await orders(command)]).toEqual([null, 0]);
  });

  it('s13: a copy applied before the other keeps its refusal: the other answers duplicate with its order', async () => {
    const command = sale();
    await setRate(30);
    let applied: CommandResult | undefined;
    beforeKeeping(async () => { await setRate(25); applied = await post(command); });
    const second = await post(command).finally(() => setRate(25));
    expect(applied).toMatchObject({ status: 'applied', serverRefs: { orderId: expect.any(String) } });
    expect(second).toEqual({ ...applied, status: 'duplicate' });
    expect([await orders(command), await row(command)]).toEqual([1, expect.objectContaining({ status: 'applied' })]);
  });

  it.each([
    ['fails', (table: string) => `ALTER TABLE "${table}" RENAME TO s14`],
    ['waits too long', (table: string) => `BEGIN; LOCK TABLE "${table}"`],
  ])('s14: the write of the refusal %s: try again, no row, and the next send is judged afresh', async (_how, stop) => {
    const command = sale();
    const { tableName } = connection.getRepository(TallyCommand).metadata;
    const other = connection.createQueryRunner();
    await setRate(30);
    beforeKeeping(() => other.query(stop(tableName)));
    const response = await send(command).finally(async () => {
      await other.query(`ROLLBACK; ALTER TABLE IF EXISTS s14 RENAME TO "${tableName}"`);
      await other.release();
      await setRate(40); // so a refusal judged afresh names 1120, not the 1040 of the one that was not kept
    });
    const left = await row(command);
    const next = await post(command).finally(() => setRate(25));
    expect([response.status, await response.json()]).toEqual([503, expect.objectContaining({ code: 'transient', id: command.id })]);
    expect(left).toBeNull();
    expect(next).toMatchObject({ status: 'rejected', error: { code: 'total_mismatch', data: { serverMinor: 1120 } } });
    expect([await orders(command), await row(command)]).toEqual([0, expect.objectContaining({ status: 'rejected' })]);
  });
});
