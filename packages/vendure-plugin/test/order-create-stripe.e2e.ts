import { randomUUID } from 'node:crypto';
import { Order, Refund, RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderCreateService, TallyCommand } from '../src';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { PluginBugError } from '../src/service/errors';
import { TEST_HOOKS_ENV, type OrderCreateResult } from '../src/service/order-create.service';
import type { TenderPayment } from '../src/service/payment-methods.service';
import { isTallyStripePayment } from '../src/service/stripe-marker';
import { StripeRequestError, type StripePaymentIntent, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { TallyTerminalService } from '../src/service/terminal.service';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

describe('order.create on Stripe Terminal tenders', () => {
  const code = 'stripe-terminal';
  const intents = new Map<string, StripePaymentIntent>();
  const reader = { object: 'terminal.reader' as const, id: 'tmr_T1', location: 'tml_test', action: null };
  const fake = {
    createPaymentIntent: vi.fn<StripeTerminalClient['createPaymentIntent']>(async ({ amount, currency, metadata }) => {
      const id = `pi_${randomUUID().replaceAll('-', '')}`;
      const intent: StripePaymentIntent = { object: 'payment_intent', id, status: 'requires_payment_method', amount, currency: currency.toLowerCase(),
        metadata, capture_method: 'manual', amount_capturable: 0, amount_received: 0 };
      intents.set(id, intent);
      return intent;
    }),
    retrieveReader: vi.fn(async () => reader),
    processPaymentIntent: vi.fn(async (_readerId: string, id: string) => {
      const intent = intents.get(id)!;
      Object.assign(intent, { status: 'requires_capture', amount_capturable: intent.amount });
      return reader;
    }),
    cancelReaderAction: vi.fn(), listReaders: vi.fn(),
    retrievePaymentIntent: vi.fn(async (id: string) => intents.get(id)!),
    capturePaymentIntent: vi.fn(async (id: string, amount: number, _key: string) =>
      Object.assign(intents.get(id)!, { status: 'succeeded', amount_received: amount, amount_capturable: 0 })),
    cancelPaymentIntent: vi.fn(async (id: string) => Object.assign(intents.get(id)!, { status: 'canceled', amount_capturable: 0 })),
    listRefunds: vi.fn<StripeTerminalClient['listRefunds']>(), createRefund: vi.fn<StripeTerminalClient['createRefund']>(),
  };
  const clientFor = vi.fn(() => fake as unknown as StripeTerminalClient);
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const { server, adminClient, variantIds, decode } = environment;
  let connection: TransactionalConnection;
  let base: string;
  let seller: Record<string, string>;
  let methodId: string;

  async function createMethod(handler = 'tally-stripe-terminal') {
    const { createPaymentMethod } = await adminClient.query<{ createPaymentMethod: { id: string } }>(parse(`mutation Create($input: CreatePaymentMethodInput!) {
      createPaymentMethod(input: $input) { id }
    }`), { input: { code, enabled: true, checker: { code: 'tally-pos', arguments: [] }, handler: { code: handler,
      arguments: handler === 'tally-pos' ? [] : [{ name: 'secretKey', value: 'sk_test_order' }, { name: 'locationId', value: 'tml_test' }] },
      translations: [{ languageCode: 'en', name: 'Reader', description: '' }] } });
    return createPaymentMethod.id;
  }
  async function removeMethod(id: string) {
    const { deletePaymentMethod } = await adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id, force: true) { result } }'), { id });
    expect(deletePaymentMethod.result).toBe('DELETED');
  }
  const enable = (enabled: boolean) => adminClient.query(parse(`mutation Update($input: UpdatePaymentMethodInput!) {
    updatePaymentMethod(input: $input) { id }
  }`), { input: { id: methodId, enabled } });
  async function tokenWith(permissions: string[]) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `sell-${randomUUID()}`, description: 'Till sale test', permissions, channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse('mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }'),
      { input: { firstName: 'Till', lastName: 'Seller', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") {
        ... on CurrentUser { id } ... on ErrorResult { errorCode } } }` }) });
    expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    return { Authorization: `Bearer ${token}` };
  }
  beforeAll(async () => {
    await environment.init();
    methodId = await createMethod();
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }`),
      { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    const terminal = server.app.get(TallyTerminalService);
    terminal.clientFor = () => fake as unknown as StripeTerminalClient;
    terminal.pollDelayMs = 0;
    terminal.moneyPrecision = () => 2;
    base = await server.app.getUrl();
    seller = await tokenWith(['TallyPosSell']);
  });
  afterAll(() => server.destroy());
  beforeEach(() => { intents.clear(); vi.clearAllMocks(); });

  function sale(...payments: TenderPayment[]) {
    return saleWithQuantity(1, ...payments);
  }
  function saleWithQuantity(quantity: number, ...payments: TenderPayment[]) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity, unitPriceMinor: 800 }]);
    return { ...command, version: 10, payload: { ...command.payload, payments } };
  }
  function card(amountMinor = 1000) {
    const clientPaymentId = orderCommand([]).id;
    const reference = `pi_${randomUUID().replaceAll('-', '')}`;
    intents.set(reference, { object: 'payment_intent', id: reference, status: 'requires_capture', amount: amountMinor,
      amount_capturable: amountMinor, amount_received: 0, currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId },
      latest_charge: { payment_method_details: { card_present: { brand: 'visa', last4: '4242' } } } });
    return { method: 'external' as const, methodId: code, clientPaymentId, amountMinor, reference };
  }
  const cash = (amountMinor: number): TenderPayment => ({ method: 'cash', clientPaymentId: orderCommand([]).id, amountMinor });
  async function route(path: string, body: unknown) {
    const response = await fetch(`${base}/tally/v1/terminal/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...seller }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  async function tillLeg(amountMinor: number) {
    const clientOrderId = orderCommand([]).id, clientPaymentId = orderCommand([]).id;
    const result = await route('collect', { methodId: code, readerId: reader.id, amountMinor, currency: 'EUR', clientOrderId, clientPaymentId });
    expect(result).toMatchObject({ status: 200, body: { state: 'pending', paymentIntentId: expect.any(String) } });
    return { method: 'external' as const, methodId: code, clientPaymentId, amountMinor, reference: result.body.paymentIntentId as string };
  }
  async function request(command: ReturnType<typeof sale>) {
    return fetch(`${base}/tally/v1/commands`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...seller },
      body: JSON.stringify({ commands: [command] }) });
  }
  async function post(command: ReturnType<typeof sale>): Promise<OrderCreateResult> {
    const response = await request(command);
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  const stored = (id: string) => connection.rawConnection.getRepository(TallyCommand).findOneBy({ id });
  const orderOf = (result: OrderCreateResult) => connection.rawConnection.getRepository(Order).findOneOrFail({
    where: { id: decode(result.serverRefs!.orderId) }, relations: ['payments', 'fulfillments'],
  });
  async function transient(command: ReturnType<typeof sale>) {
    const response = await request(command);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'transient', id: command.id });
    expect(await stored(command.id)).toBeNull();
  }
  const uncertain = () => new StripeRequestError('connection lost', undefined, undefined, true);

  it('(c1) captures a reader authorization and delivers the sale', async () => {
    const leg = card();
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    expect(result).not.toHaveProperty('warnings');
    expect(fake.capturePaymentIntent.mock.calls).toEqual([[leg.reference, leg.amountMinor, `tally-capture-${leg.reference}`]]);
    const order = await orderOf(result);
    expect(order.state).toBe('Delivered');
    expect(order.payments).toMatchObject([{ method: code, state: 'Settled', transactionId: leg.reference,
      metadata: { stripe: { paymentIntentId: leg.reference }, tender: { reference: leg.reference } } }]);
    expect(isTallyStripePayment(order.payments[0])).toBe(true);
  });

  it('(c2) settles cash first and captures only the Stripe leg', async () => {
    const leg = card(650);
    const result = await post(sale(cash(350), leg));
    expect(result.status).toBe('applied');
    const order = await orderOf(result);
    expect(order.state).toBe('Delivered');
    expect(order.payments.sort((first, second) => Number(first.id) - Number(second.id))).toMatchObject([
      { method: 'tally-pos', state: 'Settled', amount: 350 }, { method: code, state: 'Settled', amount: 650 },
    ]);
    expect(fake.capturePaymentIntent.mock.calls).toEqual([[leg.reference, 650, `tally-capture-${leg.reference}`]]);
  });

  it('(c3) keeps cash and unknown-method fallback unchanged without a Stripe method', async () => {
    await removeMethod(methodId);
    try {
      const missing = { ...cash(1000), method: 'external' as const, methodId: 'missing' };
      for (const leg of [cash(1000), missing]) {
        const result = await post(sale(leg));
        expect(result.status).toBe('applied');
        expect(result.warnings).toEqual(leg === missing ? [{ code: 'payment_method_fallback', clientPaymentId: leg.clientPaymentId,
          methodId: 'missing', reason: 'unknown' }] : undefined);
        const order = await orderOf(result);
        expect(order.state).toBe('Delivered');
        expect(order.payments).toMatchObject([{ method: 'tally-pos', state: 'Settled' }]);
      }
      for (const spy of [clientFor, ...Object.values(fake)]) expect(spy).not.toHaveBeenCalled();
    } finally { methodId = await createMethod(); }
  });

  it('(c4) stores rejection of a PaymentIntent already used on another sale', async () => {
    const leg = card();
    expect((await post(sale(leg))).status).toBe('applied');
    const second = sale(leg);
    const result = await post(second);
    expect(result).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified' } });
    expect(result.error!.data?.stripeLegs).toBeUndefined();
    expect(await stored(second.id)).toMatchObject({ status: 'rejected' });
    expect(await post(second)).toEqual(result);
    expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['wrong amount', { amount_capturable: 999 }], ['wrong currency', { currency: 'usd' }],
    ['another client payment', { metadata: { tally_client_payment_id: 'another' } }], ['canceled PI', { status: 'canceled' }],
  ] as const)('(c5) rejects %s without creating an order or capturing', async (_label, change) => {
    const leg = card();
    Object.assign(intents.get(leg.reference)!, change);
    const command = sale(leg);
    const result = await post(command);
    expect(result).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified', data: { path: 'payments[0]', clientPaymentId: leg.clientPaymentId } } });
    expect(result.error!.message).not.toMatch(/^payment_unverified: /);
    expect(await connection.rawConnection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it('(c6) replays the applied command without capturing again', async () => {
    const command = sale(card());
    const first = await post(command);
    expect(first.status).toBe('applied');
    expect(await post(command)).toEqual({ ...first, status: 'duplicate' });
    expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('(c7) releases the hold and leaves a refused capture unfulfilled', async () => {
    const leg = card();
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    expect(result.warnings).toEqual([{ code: 'payment_capture_failed', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference, holdReleased: true }]);
    expect(await orderOf(result)).toMatchObject({ state: 'PaymentAuthorized', fulfillments: [], payments: [{ state: 'Error' }] });
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('(c8) leaves an uncertain capture authorized, unfulfilled and uncanceled', async () => {
    const leg = card();
    fake.capturePaymentIntent.mockImplementationOnce(async () => {
      fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
      throw uncertain();
    });
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    expect(result.warnings).toEqual([{ code: 'payment_capture_uncertain', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference }]);
    expect(await orderOf(result)).toMatchObject({ state: 'PaymentAuthorized', fulfillments: [], payments: [{ state: 'Authorized' }] });
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it('(c9) delivers an already captured payment without a second capture', async () => {
    const leg = card();
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_received: leg.amountMinor, amount_capturable: 0 });
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    expect(await orderOf(result)).toMatchObject({ state: 'Delivered', payments: [{ method: code, state: 'Settled' }] });
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'shared'])('(c10) refuses a %s method until configuration is fixed', async problem => {
    const command = sale(card());
    const other = problem === 'shared' ? await createMethod('tally-pos') : undefined;
    if (!other) await enable(false);
    try {
      expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'store_configuration' } });
      expect(await stored(command.id)).toBeNull();
      expect(clientFor).not.toHaveBeenCalled();
    } finally { if (other) await removeMethod(other); else await enable(true); }
    const result = await post(command);
    expect(result.status).toBe('applied');
    expect((await orderOf(result)).payments).toMatchObject([{ method: code, state: 'Settled' }]);
  });

  it('(c11) stores rejection of a Stripe leg after cash covers the total', async () => {
    const leg = card();
    const command = sale(cash(1000), leg);
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified', data: { path: 'payments[1]', clientPaymentId: leg.clientPaymentId } } });
    expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it('(c12) leaves an uncertain pre-sale read retryable', async () => {
    const command = sale(card());
    fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
    await transient(command);
    expect((await post(command)).status).toBe('applied');
  });

  it('(c13) rolls back a verification race, then stores the refusal on resend', async () => {
    const leg = card();
    const command = sale(leg);
    const intent = intents.get(leg.reference)!;
    fake.retrievePaymentIntent.mockResolvedValueOnce({ ...intent });
    intent.status = 'canceled';
    await transient(command);
    const result = await post(command);
    expect(result).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified' } });
    expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    expect(await post(command)).toEqual(result);
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it('(c14) answers store_configuration, unstored, when Stripe refuses the key, and applies once it is fixed', async () => {
    const command = sale(card());
    fake.retrievePaymentIntent.mockRejectedValueOnce(new StripeRequestError('Invalid API Key provided', 401, 'invalid_key', false));
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'store_configuration' } });
    expect(await stored(command.id)).toBeNull();
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
    expect((await post(command)).status).toBe('applied');
  });

  it("(c15) answers a re-queued sale with the first command's result after waiting on its PaymentIntent lock", async () => {
    const first = sale(card());
    const second = { ...first, id: orderCommand([]).id };
    const recipe = server.app.get(OrderCreateService);
    let release!: () => void, reached!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const atHook = new Promise<void>(resolve => { reached = resolve; });
    recipe.testHooks.beforeFirstWrite = async id => {
      if (id === first.id) { reached(); await hold; }
    };
    process.env[TEST_HOOKS_ENV] = '1';
    const firstPost = post(first);
    let secondPost: Promise<OrderCreateResult> | undefined;
    try {
      await atHook;
      secondPost = post(second);
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [{ n }] = await connection.rawConnection.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (n >= 1) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(waiting).toBe(true);
      release();
      const [applied, requeued] = await Promise.all([firstPost, secondPost]);
      expect(applied.status).toBe('applied');
      expect(requeued).toMatchObject({ status: 'applied', serverRefs: { orderId: applied.serverRefs!.orderId } });
      expect(await stored(second.id)).toMatchObject({ status: 'applied' });
      expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
    } finally {
      release();
      delete process.env[TEST_HOOKS_ENV];
      recipe.testHooks = {};
      await Promise.allSettled([firstPost, secondPost]);
    }
  });

  it('(c16) takes a till leg from collect through to a settled sale', async () => {
    const leg = await tillLeg(1000);
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    expect(await route('status', body)).toMatchObject({ status: 200, body: { state: 'authorized', paymentIntentId: leg.reference } });
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    expect(result).not.toHaveProperty('warnings');
    expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
    expect(await orderOf(result)).toMatchObject({ state: 'Delivered', payments: [{ state: 'Settled', transactionId: leg.reference }] });
    expect(await route('cancel', body)).toMatchObject({ status: 409, body: { code: 'already_captured', paymentIntentId: leg.reference } });
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it('(c17) refuses a till cancel of a payment left authorized by an uncertain capture', async () => {
    const leg = await tillLeg(1000);
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    fake.capturePaymentIntent.mockImplementationOnce(async () => {
      fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
      throw uncertain();
    });
    const result = await post(sale(leg));
    expect(result).toMatchObject({ status: 'applied', warnings: [{ code: 'payment_capture_uncertain', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference }] });
    expect(await orderOf(result)).toMatchObject({ payments: [{ state: 'Authorized', transactionId: leg.reference }] });
    expect(await route('cancel', body)).toMatchObject({ status: 409, body: { code: 'payment_recorded', paymentIntentId: leg.reference } });
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(intents.get(leg.reference)?.status).toBe('requires_capture');
  });

  it('(c26) refuses a collect that names a payment a sale has recorded', async () => {
    const leg = await tillLeg(1000);
    fake.capturePaymentIntent.mockImplementationOnce(async () => {
      fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
      throw uncertain();
    });
    const result = await post(sale(leg));
    expect(result).toMatchObject({ status: 'applied', warnings: [{ code: 'payment_capture_uncertain', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference }] });
    expect(await orderOf(result)).toMatchObject({ payments: [{ state: 'Authorized', transactionId: leg.reference }] });
    const creates = fake.createPaymentIntent.mock.calls.length, processes = fake.processPaymentIntent.mock.calls.length;
    expect(await route('collect', { methodId: code, readerId: reader.id, amountMinor: leg.amountMinor, currency: 'EUR',
      clientOrderId: orderCommand([]).id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference,
    })).toMatchObject({ status: 409, body: { code: 'payment_recorded', paymentIntentId: leg.reference } });
    expect(fake.createPaymentIntent).toHaveBeenCalledTimes(creates);
    expect(fake.processPaymentIntent).toHaveBeenCalledTimes(processes);
  });

  it('(c18) lets a till cancel through after a refused capture released the hold', async () => {
    const leg = await tillLeg(1000);
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    const result = await post(sale(leg));
    expect(result).toMatchObject({ status: 'applied', warnings: [{ code: 'payment_capture_failed', holdReleased: true }] });
    expect(await orderOf(result)).toMatchObject({ payments: [{ state: 'Error' }] });
    expect(await route('cancel', body)).toMatchObject({ status: 200, body: { state: 'cancelled', paymentIntentId: leg.reference } });
    expect(fake.cancelPaymentIntent.mock.calls).toEqual([[leg.reference, expect.stringMatching(/^tally-release-/)]]);
  });

  it('(c19) makes a till cancel wait for the sale that is capturing, then refuse', async () => {
    const leg = await tillLeg(1000);
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    let release!: () => void, reached!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const atCapture = new Promise<void>(resolve => { reached = resolve; });
    fake.capturePaymentIntent.mockImplementationOnce(async () => {
      reached();
      await hold;
      fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
      throw uncertain();
    });
    const salePost = post(sale(leg));
    let cancel: ReturnType<typeof route> | undefined;
    try {
      await atCapture;
      cancel = route('cancel', body);
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [{ n }] = await connection.rawConnection.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (n >= 1) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(waiting).toBe(true);
      release();
      expect(await salePost).toMatchObject({ status: 'applied', warnings: [{ code: 'payment_capture_uncertain', paymentIntentId: leg.reference }] });
      expect(await cancel).toMatchObject({ status: 409, body: { code: 'payment_recorded', paymentIntentId: leg.reference } });
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.allSettled([salePost, cancel]);
    }
  });

  it('(c20) lets a till cancel release a hold that a refused capture could not release', async () => {
    const leg = await tillLeg(1000);
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    fake.cancelPaymentIntent.mockRejectedValueOnce(new StripeRequestError('release failed', 500, undefined, false));
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    expect(result.warnings).toEqual([{ code: 'payment_capture_failed', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference, holdReleased: false }]);
    expect((await orderOf(result)).payments).toMatchObject([{ state: 'Error', transactionId: leg.reference, metadata: { stripeHold: 'release_failed' } }]);
    expect(intents.get(leg.reference)?.status).toBe('requires_capture');
    expect(await route('cancel', body)).toMatchObject({ status: 200, body: { state: 'cancelled', paymentIntentId: leg.reference } });
    expect(fake.cancelPaymentIntent.mock.calls).toEqual([
      [leg.reference, `tally-release-${leg.reference}`],
      [leg.reference, expect.stringMatching(/^tally-cancel-/)],
    ]);
  });

  const singularNote = '1 sale is left out of these figures because its card payment was not captured or the capture is unconfirmed. The card may still have been charged: check the order in Stripe and in the Vendure dashboard.';
  const notPaidNote = '1 sale is left out of these figures because its card payment was cancelled or its card hold was released. That card was not charged, so the sale is not fully paid: check the order in the Vendure dashboard.';

  function makeCaptureUncertain() {
    fake.capturePaymentIntent.mockImplementationOnce(async () => {
      fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
      throw uncertain();
    });
  }

  async function reportTill(day: number) {
    const registerId = randomUUID(), sessionId = randomUUID();
    const date = `2026-03-${day}`, createdAt = `${date}T12:00:00Z`;
    const headers = { Authorization: `Bearer ${adminClient.getAuthToken()}` };
    const open = { id: randomUUID(), type: 'register.session.open', version: 1, createdAt, deviceId: 'report-till', attempt: 1,
      payload: { registerId, sessionId, openedAt: createdAt, countedFloatMinor: 0 } };
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' },
      body: JSON.stringify({ commands: [open] }) });
    expect(response.status).toBe(200);
    expect((await response.json()).results[0]).toMatchObject({ status: 'applied' });
    async function read(path: string) {
      const response = await fetch(`${base}/tally/v1/${path}`, { headers });
      expect(response.status).toBe(200);
      return response.json();
    }
    async function sellCommand(command: ReturnType<typeof sale>, cashierRef?: string) {
      Object.assign(command.payload, { registerId, sessionId, createdAt, cashierRef: cashierRef ?? command.payload.cashierRef });
      const result = await post({ ...command, createdAt });
      expect(result).toMatchObject({ status: 'applied' });
      return result;
    }
    return {
      sellCommand,
      sell(...payments: TenderPayment[]) { return sellCommand(sale(...payments)); },
      sellAs(cashierRef: string, ...payments: TenderPayment[]) { return sellCommand(sale(...payments), cashierRef); },
      async session() { return (await read(`registers/${registerId}`)).session; },
      report(version: 'v1' | 'v5' = 'v5', filterRegister = true, cashierId?: string) {
        const params = new URLSearchParams({ from: `${date}T00:00:00Z`, to: `${date}T23:59:59Z`, ...(filterRegister && { registerId }) });
        if (cashierId !== undefined) params.set('cashierId', cashierId);
        return read(`reports/sales${version === 'v1' ? '' : '/v5'}?${params}`);
      },
    };
  }

  it("(c21) leaves a sale with an uncertain capture out of the register's card figure and the report's sales", async () => {
    const till = await reportTill(21), total = sale().payload.totalMinor, leg = card(total - 300);
    makeCaptureUncertain();
    expect(await till.sell(cash(300), leg)).toMatchObject({ warnings: [{ code: 'payment_capture_uncertain' }] });
    const session = await till.session();
    expect(session).toMatchObject({ salesCount: 1, expected: { cash: 300 } });
    expect(session.expected[leg.method] ?? 0).toBe(0);
    const report = await till.report();
    expect(report.orders).toMatchObject({ count: 0, salesMinor: 0 });
    expect(report.byMethod).toEqual([]);
    expect(report.unsettled).toEqual({ orderCount: 1, salesMinor: total, receivedMinor: 300, received: [{ method: 'cash', amountMinor: 300 }], note: singularNote });
    expect(report.notPaid).toEqual({ orderCount: 0, salesMinor: 0, receivedMinor: 0, received: [], note: null });
    for (const key of ['cashiers', 'products', 'taxes', 'categories', 'brands', 'byHour', 'byDay']) {
      expect(report[key], key).toEqual([]);
    }
    expect(report.cashRounding).toMatchObject({ salesMinor: 0, orderCount: 0 });
  });

  it('(c22) leaves a sale with a refused capture out the same way', async () => {
    const till = await reportTill(22), leg = card();
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    const result = await till.sell(leg);
    expect(result).toMatchObject({ warnings: [{ code: 'payment_capture_failed' }] });
    expect((await orderOf(result)).payments).toMatchObject([{ state: 'Error', metadata: { stripeHold: 'released' } }]);
    const session = await till.session();
    expect(session.salesCount).toBe(1);
    expect(session.expected[leg.method] ?? 0).toBe(0);
    for (const version of ['v5', 'v1'] as const) {
      const report = await till.report(version);
      expect(report.orders).toMatchObject({ count: 0, salesMinor: 0 });
      expect(report.byMethod).toEqual([]);
      expect(report.unsettled.orderCount).toBe(0);
      expect(report.notPaid).toEqual({ orderCount: 1, salesMinor: leg.amountMinor, receivedMinor: 0, received: [], note: notPaidNote });
    }
  });

  it('(c23) counts a sale once when an admin settles its uncertain capture later', async () => {
    const till = await reportTill(23), leg = card();
    makeCaptureUncertain();
    const order = await orderOf(await till.sell(leg));
    expect(order.payments).toMatchObject([{ state: 'Authorized' }]);
    expect((await till.report()).unsettled.orderCount).toBe(1);
    const { settlePayment } = await adminClient.query(parse('mutation Settle($id: ID!) { settlePayment(id: $id) { ... on Payment { state } } }'),
      { id: environment.encode(order.payments[0].id) });
    expect(settlePayment).toEqual({ state: 'Settled' });
    expect((await till.session()).expected[leg.method]).toBe(leg.amountMinor);
    const report = await till.report();
    expect(report.orders).toMatchObject({ count: 1, salesMinor: leg.amountMinor });
    expect(report.byMethod).toMatchObject([{ method: leg.method, orderCount: 1, salesMinor: leg.amountMinor }]);
    expect(report.unsettled).toEqual({ orderCount: 0, salesMinor: 0, receivedMinor: 0, received: [], note: null });
    expect(report.notPaid.orderCount).toBe(0);
  });

  it('(c24) counts a sale with a captured Stripe leg as before', async () => {
    const till = await reportTill(24), total = sale().payload.totalMinor, leg = card(total - 300);
    await till.sell(cash(300), leg);
    expect(await till.session()).toMatchObject({ salesCount: 1, expected: { cash: 300, [leg.method]: leg.amountMinor } });
    expect(await till.report()).toMatchObject({ orders: { count: 1, salesMinor: total }, unsettled: { orderCount: 0 } });
  });

  it("(c25) uses the plural note and keeps a register's unsettled line to that register", async () => {
    const first = await reportTill(25), second = await reportTill(25);
    for (const till of [first, first, second]) {
      makeCaptureUncertain();
      await till.sell(card());
    }
    expect((await first.report()).unsettled).toEqual({ orderCount: 2, salesMinor: 2 * sale().payload.totalMinor,
      receivedMinor: 0, received: [],
      note: '2 sales are left out of these figures because their card payments were not captured or the capture is unconfirmed. A card may still have been charged: check the orders in Stripe and in the Vendure dashboard.' });
    expect((await first.report('v5', false)).unsettled.orderCount).toBe(3);
  });

  it('(c27) keeps the unsettled and notPaid lines to the cashier a report asks for', async () => {
    const till = await reportTill(27);
    for (const cashierRef of ['a', 'b', 'b']) {
      makeCaptureUncertain();
      await till.sellAs(cashierRef, card());
    }
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    await till.sellAs('a', card());
    const report = await till.report('v5', true, 'a');
    expect(report.unsettled.orderCount).toBe(1);
    expect(report.orders.count).toBe(0);
    expect((await till.report('v5', true, 'b')).unsettled.orderCount).toBe(2);
    expect((await till.report()).unsettled.orderCount).toBe(3);
    expect(report.notPaid.orderCount).toBe(1);
    expect((await till.report('v5', true, 'b')).notPaid.orderCount).toBe(0);
    expect((await till.report()).notPaid.orderCount).toBe(1);
  });

  it('(c28) keeps a cash entry that shares a clientPaymentId with an unsettled card leg', async () => {
    const till = await reportTill(28), total = sale().payload.totalMinor, leg = card(total - 300);
    makeCaptureUncertain();
    await till.sell({ ...cash(300), clientPaymentId: leg.clientPaymentId }, leg);
    const session = await till.session();
    expect(session.expected.cash).toBe(300);
    expect(session.expected[leg.method] ?? 0).toBe(0);
  });

  it('(c29) ties the settled legs of an excluded sale to the register', async () => {
    const till = await reportTill(29), total = sale().payload.totalMinor, captured = card(300), pending = card(total - 400);
    const capture = fake.capturePaymentIntent.getMockImplementation()!;
    try {
      fake.capturePaymentIntent.mockImplementation(async (id, amount, key) => {
        if (id === pending.reference) throw uncertain();
        return capture(id, amount, key);
      });
      await till.sell(cash(100), captured, pending);
    } finally { fake.capturePaymentIntent.mockImplementation(capture); }
    const { expected } = await till.session();
    expect(expected).toEqual({ cash: 100, [captured.method]: 300 });
    for (const version of ['v5', 'v1'] as const) {
      const report = await till.report(version);
      expect(report.orders.count).toBe(0);
      expect(report.byMethod).toEqual([]);
      expect(report.unsettled).toEqual({ orderCount: 1, salesMinor: total, receivedMinor: 400,
        received: [{ method: 'cash', amountMinor: 100 }, { method: 'external', amountMinor: 300 }], note: singularNote });
      const byMethod: Record<string, number> = {};
      for (const { method, amountMinor } of report.unsettled.received) byMethod[method] = (byMethod[method] ?? 0) + amountMinor;
      expect(byMethod).toEqual(expected);
    }
  });

  it('(c30) keeps capture errors unsettled without a confirmed hold release', async () => {
    const till = await reportTill(30), declined = new StripeRequestError('declined', 402, 'card_declined', false);
    fake.capturePaymentIntent.mockRejectedValueOnce(declined);
    fake.cancelPaymentIntent.mockRejectedValueOnce(new StripeRequestError('release failed', 500, undefined, false));
    expect((await orderOf(await till.sell(card()))).payments).toMatchObject([{ state: 'Error', metadata: { stripeHold: 'release_failed' } }]);
    fake.capturePaymentIntent.mockImplementationOnce(async id => {
      intents.get(id)!.status = 'canceled';
      throw declined;
    });
    const order = await orderOf(await till.sell(card()));
    expect(order.payments).toMatchObject([{ state: 'Error' }]);
    expect(order.payments[0].metadata).not.toHaveProperty('stripeHold');
    const report = await till.report();
    expect(report.unsettled.orderCount).toBe(2);
    expect(report.notPaid.orderCount).toBe(0);
  });

  it('(c31) separates a cancelled card from an order with both released and uncertain legs', async () => {
    const till = await reportTill(31), total = sale().payload.totalMinor, leg = card(total - 300);
    makeCaptureUncertain();
    const order = await orderOf(await till.sell(cash(300), leg));
    const { cancelPayment } = await adminClient.query(parse('mutation Cancel($id: ID!) { cancelPayment(id: $id) { ... on Payment { state } } }'),
      { id: environment.encode(order.payments.find(payment => payment.transactionId === leg.reference)!.id) });
    expect(cancelPayment).toEqual({ state: 'Cancelled' });
    const released = card(300), pending = card(total - 300), capture = fake.capturePaymentIntent.getMockImplementation()!;
    try {
      fake.capturePaymentIntent.mockImplementation(async (id, amount, key) => {
        if (id === released.reference) throw new StripeRequestError('declined', 402, 'card_declined', false);
        if (id === pending.reference) throw uncertain();
        return capture(id, amount, key);
      });
      const mixed = await orderOf(await till.sell(released, pending));
      expect(mixed.payments.find(payment => payment.transactionId === released.reference)).toMatchObject({ state: 'Error', metadata: { stripeHold: 'released' } });
      expect(mixed.payments.find(payment => payment.transactionId === pending.reference)?.state).toBe('Authorized');
    } finally { fake.capturePaymentIntent.mockImplementation(capture); }
    const report = await till.report();
    expect(report.notPaid).toEqual({ orderCount: 1, salesMinor: total, receivedMinor: 300, received: [{ method: 'cash', amountMinor: 300 }], note: notPaidNote });
    expect(report.unsettled.orderCount).toBe(1);
    expect(report.orders.count).toBe(0);
    const { expected } = await till.session();
    expect(expected.cash).toBe(300);
    expect(expected.external ?? 0).toBe(0);
  });

  it('(c32) explains multiple sales left out with released holds', async () => {
    const till = await reportTill(12);
    for (const leg of [card(), card()]) {
      fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
      await till.sell(leg);
    }
    expect((await till.report()).notPaid).toMatchObject({ orderCount: 2,
      note: '2 sales are left out of these figures because their card payments were cancelled or their card holds were released. Those cards were not charged, so these sales are not fully paid: check the orders in the Vendure dashboard.' });
  });

  async function payRestByHand(orderId: string) {
    const transition = parse(`mutation Transition($orderId: ID!, $state: String!) { transitionOrderToState(id: $orderId, state: $state) {
      ... on Order { state } ... on OrderStateTransitionError { message transitionError } } }`);
    const arranging = await adminClient.query(transition, { orderId, state: 'ArrangingAdditionalPayment' });
    expect(arranging.transitionOrderToState).toEqual({ state: 'ArrangingAdditionalPayment' });
    const { addManualPaymentToOrder } = await adminClient.query(parse(`mutation Pay($orderId: ID!, $transactionId: String!) {
      addManualPaymentToOrder(input: { orderId: $orderId, method: "cash", transactionId: $transactionId, metadata: {} }) {
        ... on Order { state } ... on ErrorResult { message } } }`), { orderId, transactionId: `manual-${randomUUID()}` });
    expect(addManualPaymentToOrder).toEqual({ state: 'ArrangingAdditionalPayment' });
    const paid = await adminClient.query(transition, { orderId, state: 'PaymentSettled' });
    expect(paid.transitionOrderToState).toEqual({ state: 'PaymentSettled' });
  }

  it('(c33) counts a declined, released sale once when it is paid in full by hand', async () => {
    const till = await reportTill(13), leg = card();
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    const order = await orderOf(await till.sell(leg));
    for (const version of ['v5', 'v1'] as const) expect((await till.report(version)).notPaid.orderCount).toBe(1);
    await payRestByHand(environment.encode(order.id));
    for (const version of ['v5', 'v1'] as const) {
      const report = await till.report(version);
      expect(report.orders).toMatchObject({ count: 1, salesMinor: leg.amountMinor });
      expect(report.byMethod).toMatchObject([{ method: 'cash', salesMinor: leg.amountMinor }]);
      expect(report.notPaid).toEqual({ orderCount: 0, salesMinor: 0, receivedMinor: 0, received: [], note: null });
      expect(report.unsettled.orderCount).toBe(0);
    }
  });

  it('(c34) counts a split sale once when its cancelled card is paid by hand', async () => {
    const till = await reportTill(14), total = sale().payload.totalMinor, leg = card(total - 300);
    makeCaptureUncertain();
    const order = await orderOf(await till.sell(cash(300), leg));
    const { cancelPayment } = await adminClient.query(parse('mutation Cancel($id: ID!) { cancelPayment(id: $id) { ... on Payment { state } } }'),
      { id: environment.encode(order.payments.find(payment => payment.transactionId === leg.reference)!.id) });
    expect(cancelPayment).toEqual({ state: 'Cancelled' });
    for (const version of ['v5', 'v1'] as const) expect((await till.report(version)).notPaid).toMatchObject({ orderCount: 1, receivedMinor: 300 });
    await payRestByHand(environment.encode(order.id));
    for (const version of ['v5', 'v1'] as const) {
      const report = await till.report(version);
      expect(report.orders).toMatchObject({ count: 1, salesMinor: total });
      expect(report.byMethod).toMatchObject([{ method: 'cash', salesMinor: total }]);
      expect(report.notPaid.orderCount).toBe(0);
    }
  });

  it('(c35) keeps a sale paid by hand under unsettled while a card may have been charged', async () => {
    const till = await reportTill(15), leg = card();
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    fake.cancelPaymentIntent.mockRejectedValueOnce(new StripeRequestError('release failed', 500, undefined, false));
    const order = await orderOf(await till.sell(leg));
    expect((await till.report()).unsettled.orderCount).toBe(1);
    await payRestByHand(environment.encode(order.id));
    for (const version of ['v5', 'v1'] as const) {
      const report = await till.report(version);
      expect(report.unsettled).toMatchObject({ orderCount: 1, receivedMinor: leg.amountMinor });
      expect(report.orders.count).toBe(0);
      expect(report.notPaid.orderCount).toBe(0);
    }
  });

  it('(c36) keeps the received amounts of the left-out lines to the cashier', async () => {
    const till = await reportTill(16), total = sale().payload.totalMinor;
    makeCaptureUncertain();
    await till.sellAs('a', cash(300), card(total - 300));
    makeCaptureUncertain();
    await till.sellAs('b', cash(200), card(total - 200));
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    await till.sellAs('a', cash(100), card(total - 100));
    const cashierA = await till.report('v5', true, 'a'), cashierB = await till.report('v5', true, 'b');
    expect(cashierA.unsettled).toMatchObject({ orderCount: 1, receivedMinor: 300, received: [{ method: 'cash', amountMinor: 300 }] });
    expect(cashierA.notPaid).toMatchObject({ orderCount: 1, receivedMinor: 100, received: [{ method: 'cash', amountMinor: 100 }] });
    expect(cashierB.unsettled.received).toEqual([{ method: 'cash', amountMinor: 200 }]);
    expect(cashierB.notPaid.orderCount).toBe(0);
  });

  it('(c37) counts a sale paid by hand once when its failed card leg is cancelled afterwards', async () => {
    const till = await reportTill(17), leg = card();
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    fake.cancelPaymentIntent.mockRejectedValueOnce(new StripeRequestError('release failed', 500, undefined, false));
    const order = await orderOf(await till.sell(leg));
    const payment = order.payments.find(payment => payment.transactionId === leg.reference)!;
    expect(payment.state).toBe('Error');
    await payRestByHand(environment.encode(order.id));
    expect(await till.report()).toMatchObject({ unsettled: { orderCount: 1 }, orders: { count: 0 } });
    const { cancelPayment } = await adminClient.query(parse('mutation Cancel($id: ID!) { cancelPayment(id: $id) { ... on Payment { state } } }'),
      { id: environment.encode(payment.id) });
    expect(cancelPayment).toEqual({ state: 'Cancelled' });
    for (const version of ['v5', 'v1'] as const) {
      const report = await till.report(version);
      expect(report.orders).toMatchObject({ count: 1, salesMinor: leg.amountMinor });
      expect(report.byMethod).toHaveLength(1);
      expect(report.byMethod).toMatchObject([{ method: 'cash', salesMinor: leg.amountMinor }]);
      expect(report).toMatchObject({ unsettled: { orderCount: 0 }, notPaid: { orderCount: 0 } });
    }
  });

  it('(c38) counts a sale once when cash covers it before its authorised card is cancelled', async () => {
    const till = await reportTill(18), unit = sale().payload.totalMinor, command = saleWithQuantity(2);
    const total2 = command.payload.totalMinor, leg = card(total2 - unit);
    command.payload.payments.push(cash(unit), leg);
    makeCaptureUncertain();
    const order = await orderOf(await till.sellCommand(command)), id = environment.encode(order.id);
    const payment = order.payments.find(payment => payment.transactionId === leg.reference)!;
    expect(payment.state).toBe('Authorized');
    const details = await adminClient.query(parse('query Lines($id: ID!) { order(id: $id) { lines { id } } }'), { id });
    const { cancelOrder } = await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { __typename ... on ErrorResult { errorCode message } }
    }`), { input: { orderId: id, lines: [{ orderLineId: details.order.lines[0].id, quantity: 1 }], reason: 'One unit cancelled' } });
    expect(cancelOrder).toEqual({ __typename: 'Order' });
    expect(await till.report()).toMatchObject({ unsettled: { orderCount: 1 }, orders: { count: 0 } });
    const { cancelPayment } = await adminClient.query(parse('mutation Cancel($id: ID!) { cancelPayment(id: $id) { ... on Payment { state } } }'),
      { id: environment.encode(payment.id) });
    expect(cancelPayment).toEqual({ state: 'Cancelled' });
    const updated = await adminClient.query(parse('query Total($id: ID!) { order(id: $id) { subTotalWithTax shippingWithTax } }'), { id });
    const newTotal = updated.order.subTotalWithTax + updated.order.shippingWithTax;
    expect(newTotal).toBe(unit);
    for (const version of ['v5', 'v1'] as const) {
      const report = await till.report(version);
      expect(report.orders).toMatchObject({ count: 1, salesMinor: newTotal });
      expect(report.byMethod).toHaveLength(1);
      expect(report.byMethod).toMatchObject([{ method: 'cash', salesMinor: unit }]);
      expect(report).toMatchObject({ unsettled: { orderCount: 0 }, notPaid: { orderCount: 0 } });
    }
  });

  it('(c39) keeps a covered sale in sales once after a back-office refund', async () => {
    const till = await reportTill(19), total = sale().payload.totalMinor, leg = card(total - 300);
    makeCaptureUncertain();
    const order = await orderOf(await till.sell(cash(300), leg));
    const { cancelPayment } = await adminClient.query(parse('mutation Cancel($id: ID!) { cancelPayment(id: $id) { ... on Payment { state } } }'),
      { id: environment.encode(order.payments.find(payment => payment.transactionId === leg.reference)!.id) });
    expect(cancelPayment).toEqual({ state: 'Cancelled' });
    await payRestByHand(environment.encode(order.id));
    expect((await till.report()).orders.count).toBe(1);
    const cashLeg = order.payments.find(payment => payment.amount === 300 && payment.state === 'Settled')!;
    const { refundOrder } = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId: environment.encode(cashLeg.id), amount: 100, shipping: 0, adjustment: 0, reason: 'Back office' } });
    expect(refundOrder).toEqual({ state: 'Settled' });
    for (const version of ['v5', 'v1'] as const) {
      const report = await till.report(version);
      expect(report.orders).toMatchObject({ count: 1, salesMinor: total });
      expect(report).toMatchObject({ notPaid: { orderCount: 0 }, unsettled: { orderCount: 0 } });
    }
  });

  const setVariantEnabled = parse(`mutation Enable($id: ID!, $enabled: Boolean!) {
    updateProductVariants(input: [{ id: $id, enabled: $enabled }]) { id enabled }
  }`);

  it('(c40) stores the captured leg on a refused resend and replays it without checking Stripe', async () => {
    const leg = card(), command = sale(leg), recipe = server.app.get(OrderCreateService);
    recipe.testHooks.afterCaptures = async id => {
      if (id !== command.id) return;
      delete recipe.testHooks.afterCaptures;
      throw new Error('late failure');
    };
    vi.stubEnv(TEST_HOOKS_ENV, '1');
    let result: OrderCreateResult;
    try {
      await transient(command);
      expect(intents.get(leg.reference)?.status).toBe('succeeded');
      await adminClient.query(setVariantEnabled, { id: variantIds.mug[0], enabled: false });
      result = await post(command);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant' } });
      expect(result.error!.data?.stripeLegs).toEqual([{ path: 'payments[0]', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.reference, amountMinor: leg.amountMinor, state: 'captured' }]);
      expect(result.error!.message).toContain('was captured and is on no order');
      expect((await stored(command.id))?.result).toEqual(result);
    } finally {
      delete recipe.testHooks.afterCaptures;
      vi.unstubAllEnvs();
      await adminClient.query(setVariantEnabled, { id: variantIds.mug[0], enabled: true });
    }
    fake.retrievePaymentIntent.mockClear();
    expect(await post(command)).toEqual(result);
    expect(fake.retrievePaymentIntent).not.toHaveBeenCalled();
    expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it('(c41) names only the captured leg when a released second card refuses the resend', async () => {
    const first = card(400), second = card(600), command = sale(first, second), recipe = server.app.get(OrderCreateService);
    fake.capturePaymentIntent.mockImplementationOnce(fake.capturePaymentIntent.getMockImplementation()!)
      .mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    recipe.testHooks.afterCaptures = async id => {
      if (id !== command.id) return;
      delete recipe.testHooks.afterCaptures;
      throw new Error('late failure');
    };
    vi.stubEnv(TEST_HOOKS_ENV, '1');
    try {
      await transient(command);
      expect(intents.get(first.reference)?.status).toBe('succeeded');
      expect(intents.get(second.reference)?.status).toBe('canceled');
      const result = await post(command);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified', data: { path: 'payments[1]' } } });
      expect(result.error!.data?.stripeLegs).toEqual([{ path: 'payments[0]', clientPaymentId: first.clientPaymentId,
        paymentIntentId: first.reference, amountMinor: first.amountMinor, state: 'captured' }]);
    } finally {
      delete recipe.testHooks.afterCaptures;
      vi.unstubAllEnvs();
    }
  });

  it('(c42) names only the card and its applied amount when Stripe cannot check it', async () => {
    const leg = card(650), command = sale(cash(350), { ...leg, amountMinor: 1000 }), recipe = server.app.get(OrderCreateService);
    recipe.testHooks.afterCaptures = async id => {
      if (id !== command.id) return;
      delete recipe.testHooks.afterCaptures;
      throw new Error('late failure');
    };
    vi.stubEnv(TEST_HOOKS_ENV, '1');
    try {
      await transient(command);
      expect(intents.get(leg.reference)?.status).toBe('succeeded');
      await adminClient.query(setVariantEnabled, { id: variantIds.mug[0], enabled: false });
      fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
      const result = await post(command);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant' } });
      expect(result.error!.data?.stripeLegs).toEqual([{ path: 'payments[1]', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.reference, amountMinor: 650, state: 'unverified' }]);
      expect(result.error!.message).toContain('could not be checked at Stripe');
    } finally {
      delete recipe.testHooks.afterCaptures;
      vi.unstubAllEnvs();
      await adminClient.query(setVariantEnabled, { id: variantIds.mug[0], enabled: true });
    }
  });

  it('(c43) stores the captured leg with a pre-write internal error', async () => {
    const leg = card(), command = sale(leg), recipe = server.app.get(OrderCreateService);
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_received: leg.amountMinor, amount_capturable: 0 });
    recipe.testHooks.beforeFirstWrite = async id => { if (id === command.id) throw new PluginBugError('bug'); };
    vi.stubEnv(TEST_HOOKS_ENV, '1');
    try {
      const result = await post(command);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'internal_error', data: { correlationId: expect.any(String) } } });
      expect(result.error!.data?.stripeLegs).toEqual([{ path: 'payments[0]', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.reference, amountMinor: leg.amountMinor, state: 'captured' }]);
      expect((await stored(command.id))?.result).toEqual(result);
    } finally {
      delete recipe.testHooks.beforeFirstWrite;
      vi.unstubAllEnvs();
    }
  });

  it('(c44) names the uncaptured card as held in the rejection', async () => {
    const leg = card(), variantId = variantIds.mug[0];
    try {
      await adminClient.query(setVariantEnabled, { id: variantId, enabled: false });
      const result = await post(sale(leg));
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant', message: `Variant ${variantId} is missing or disabled; PaymentIntent ${leg.reference} (payments[0], ${leg.amountMinor}) is held and not captured: the till may resend the sale with it; cancel it in Stripe only if the sale will not be resent` } });
      expect(result.error!.data?.stripeLegs).toEqual([{ path: 'payments[0]', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.reference, amountMinor: leg.amountMinor, state: 'held' }]);
    } finally {
      await adminClient.query(setVariantEnabled, { id: variantId, enabled: true });
    }
  });

  it('(h1) stores and replays the held leg without capturing or releasing it', async () => {
    const leg = card(), command = sale(leg), id = variantIds.mug[0];
    try {
      await adminClient.query(setVariantEnabled, { id, enabled: false });
      const result = await post(command);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant' } });
      expect(result.error!.message).toContain(`; PaymentIntent ${leg.reference} (payments[0], ${leg.amountMinor}) is held and not captured: the till may resend the sale with it; cancel it in Stripe only if the sale will not be resent`);
      expect(result.error!.data?.stripeLegs).toEqual([{ path: 'payments[0]', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.reference, amountMinor: leg.amountMinor, state: 'held' }]);
      expect((await stored(command.id))?.result).toEqual(result);
      const reads = fake.retrievePaymentIntent.mock.calls.length;
      expect(await post(command)).toEqual(result);
      expect(fake.retrievePaymentIntent).toHaveBeenCalledTimes(reads);
      expect(intents.get(leg.reference)?.status).toBe('requires_capture');
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
    } finally {
      await adminClient.query(setVariantEnabled, { id, enabled: true });
    }
  });

  it('(h2) applies a new sale using the held leg from a rejected sale', async () => {
    const leg = card(), id = variantIds.mug[0];
    try {
      await adminClient.query(setVariantEnabled, { id, enabled: false });
      expect(await post(sale(leg))).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant' } });
      expect(intents.get(leg.reference)?.status).toBe('requires_capture');
      await adminClient.query(setVariantEnabled, { id, enabled: true });
      expect(await post(sale(leg))).toMatchObject({ status: 'applied' });
      expect(intents.get(leg.reference)?.status).toBe('succeeded');
      expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    } finally {
      await adminClient.query(setVariantEnabled, { id, enabled: true });
    }
  });

  it('(h3) names an unreadable leg and a held leg in payment order', async () => {
    const first = card(400), second = card(600), id = variantIds.mug[0];
    try {
      await adminClient.query(setVariantEnabled, { id, enabled: false });
      fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
      const result = await post(sale(first, second));
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant' } });
      expect(result.error!.data?.stripeLegs).toEqual([
        { path: 'payments[0]', clientPaymentId: first.clientPaymentId, paymentIntentId: first.reference, amountMinor: first.amountMinor, state: 'unverified' },
        { path: 'payments[1]', clientPaymentId: second.clientPaymentId, paymentIntentId: second.reference, amountMinor: second.amountMinor, state: 'held' },
      ]);
      expect(result.error!.message).toContain('could not be checked at Stripe');
      expect(result.error!.message).toContain(`; PaymentIntent ${second.reference} (payments[1], ${second.amountMinor}) is held and not captured: the till may resend the sale with it; cancel it in Stripe only if the sale will not be resent`);
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    } finally {
      fake.retrievePaymentIntent.mockReset();
      await adminClient.query(setVariantEnabled, { id, enabled: true });
    }
  });

  it('(h4) does not name a canceled PaymentIntent', async () => {
    const leg = card(), id = variantIds.mug[0];
    intents.get(leg.reference)!.status = 'canceled';
    try {
      await adminClient.query(setVariantEnabled, { id, enabled: false });
      const result = await post(sale(leg));
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant' } });
      expect(result.error!.data?.stripeLegs).toBeUndefined();
      expect(result.error!.message).not.toContain('PaymentIntent');
    } finally {
      await adminClient.query(setVariantEnabled, { id, enabled: true });
    }
  });

  it('(h5) stores the held leg with a pre-write internal error', async () => {
    const leg = card(), command = sale(leg), recipe = server.app.get(OrderCreateService);
    recipe.testHooks.beforeFirstWrite = async id => { if (id === command.id) throw new PluginBugError('bug'); };
    vi.stubEnv(TEST_HOOKS_ENV, '1');
    try {
      const result = await post(command);
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'internal_error' } });
      expect(result.error!.data?.stripeLegs).toEqual([{ path: 'payments[0]', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.reference, amountMinor: leg.amountMinor, state: 'held' }]);
      expect(result.error!.message).toContain(`; PaymentIntent ${leg.reference} (payments[0], ${leg.amountMinor}) is held and not captured: the till may resend the sale with it; cancel it in Stripe only if the sale will not be resent`);
      expect((await stored(command.id))?.result).toEqual(result);
      expect(intents.get(leg.reference)?.status).toBe('requires_capture');
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
    } finally {
      delete recipe.testHooks.beforeFirstWrite;
      vi.unstubAllEnvs();
    }
  });

  it('(r1) releases a held card before rejecting the sale', async () => {
    const leg = card(), command = sale(leg);
    try {
      makeCaptureUncertain();
      const result = await post(command);
      expect(result.status).toBe('applied');
      await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      await server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note');
      expect(intents.get(leg.reference)?.status).toBe('canceled');
      expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Cancelled' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally {
      fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset();
    }
  });

  it('(r2) leaves the sale for an admin when Stripe cannot release the hold', async () => {
    const leg = card(), command = sale(leg);
    try {
      makeCaptureUncertain();
      const result = await post(command);
      expect(result.status).toBe('applied');
      await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
      fake.cancelPaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 400, 'payment_intent_unexpected_state', false));
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      await expect(server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note'))
        .rejects.toThrow(/is not rejected: .*was not released/);
      expect(intents.get(leg.reference)?.status).toBe('requires_capture');
      expect(await orderOf(result)).toMatchObject({ state: expect.not.stringMatching(/^Cancelled$/), payments: [{ state: 'Authorized' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
    } finally {
      fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.cancelPaymentIntent.mockReset();
    }
  });

  it('(r3) requires an explicit full refund of a captured card', async () => {
    const command = sale(card()), result = await post(command);
    expect(result.status).toBe('applied');
    const [payment] = (await orderOf(result)).payments;
    await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    await expect(server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note'))
      .rejects.toThrow(`refund payment ${payment.id} in full from the order first`);
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
  });

  it('(r4) skips a captured card that the admin already refunded in full', async () => {
    const command = sale(card()), result = await post(command);
    expect(result.status).toBe('applied');
    const [payment] = (await orderOf(result)).payments;
    await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
    try {
      fake.listRefunds.mockResolvedValueOnce({ object: 'list', data: [], has_more: false });
      fake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_full', status: 'succeeded', payment_intent: payment.transactionId, amount: payment.amount });
      const { refundOrder } = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
        refundOrder(input: $input) { ... on Refund { state } ... on ErrorResult { errorCode message } }
      }`), { input: { paymentId: environment.encode(payment.id), amount: payment.amount, shipping: 0, adjustment: 0, reason: 'Back office' } });
      expect(refundOrder).toEqual({ state: 'Settled' });
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      await server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note');
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Settled' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally {
      fake.listRefunds.mockReset(); fake.createRefund.mockReset();
    }
  });

  it('(r5) names both captured cards without cancelling the hold or cash', async () => {
    const held = card(200), first = card(300), second = card(400), command = sale(cash(100), held, first, second);
    try {
      makeCaptureUncertain();
      const result = await post(command);
      expect(result.status).toBe('applied');
      await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
      const { payments } = await orderOf(result);
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      const rejection = server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note');
      for (const leg of [first, second]) {
        const payment = payments.find(payment => payment.transactionId === leg.reference)!;
        await expect(rejection).rejects.toThrow(`payment ${payment.id} was captured by Stripe Terminal`);
      }
      await expect(rejection).rejects.toThrow('then reject again; payment ');
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(intents.get(held.reference)?.status).toBe('requires_capture');
      expect((await orderOf(result)).payments.find(payment => payment.method === 'tally-pos')?.state).toBe('Settled');
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
    } finally {
      fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset();
    }
  });

  it('(r6) refuses a held card with its Stripe method disabled', async () => {
    const command = sale(card());
    try {
      makeCaptureUncertain();
      expect((await post(command)).status).toBe('applied');
      await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
      await enable(false);
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      const rejection = server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note');
      await expect(rejection).rejects.toThrow(`its method ${code} is disabled`);
      await expect(rejection).rejects.not.toThrow('Tally POS');
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    } finally {
      fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset();
      await enable(true);
    }
  });

  it('(r7) counts only Settled refunds and Pending refunds with a transaction id toward a captured card', async () => {
    const command = sale(card()), result = await post(command);
    expect(result.status).toBe('applied');
    const [payment] = (await orderOf(result)).payments;
    await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
    try {
      fake.listRefunds.mockResolvedValueOnce({ object: 'list', data: [], has_more: false });
      fake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_full', status: 'succeeded', payment_intent: payment.transactionId, amount: payment.amount });
      const { refundOrder } = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
        refundOrder(input: $input) { ... on Refund { state } ... on ErrorResult { errorCode message } }
      }`), { input: { paymentId: environment.encode(payment.id), amount: payment.amount, shipping: 0, adjustment: 0, reason: 'Back office' } });
      expect(refundOrder).toEqual({ state: 'Settled' });
      const refunds = connection.rawConnection.getRepository(Refund);
      const refund = await refunds.findOneByOrFail({ paymentId: payment.id });
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      for (const update of [
        { state: 'Failed' },
        { state: 'Pending', transactionId: null! },
        { state: 'Settled', transactionId: 're_full', total: payment.amount - 1 },
      ] as const) {
        await refunds.update(refund.id, update);
        await expect(server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note'))
          .rejects.toThrow(`refund payment ${payment.id} in full from the order first`);
        expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
      }
      await refunds.update(refund.id, { state: 'Pending', transactionId: 're_full', total: payment.amount });
      await server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note');
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Settled' }] });
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    } finally {
      fake.listRefunds.mockReset(); fake.createRefund.mockReset();
    }
  });

  it('(r8) refuses a held card whose code an enabled Tally POS method holds', async () => {
    const command = sale(card());
    let other: string | undefined;
    try {
      makeCaptureUncertain();
      const result = await post(command);
      expect(result.status).toBe('applied');
      await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
      await enable(false);
      other = await createMethod('tally-pos');
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      await expect(server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note'))
        .rejects.toThrow('is the code of an enabled Tally POS payment method in this channel, but this payment needs a Stripe Terminal one');
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(await orderOf(result)).toMatchObject({ payments: [{ state: 'Authorized' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
    } finally {
      fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset();
      if (other) await removeMethod(other);
      await enable(true);
    }
  });

  it('(r9) advises settle then refund for a held card that Stripe already captured', async () => {
    const leg = card(), command = sale(leg);
    try {
      makeCaptureUncertain();
      const result = await post(command);
      expect(result.status).toBe('applied');
      const [payment] = (await orderOf(result)).payments;
      await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
      fake.cancelPaymentIntent.mockImplementationOnce(async id => {
        Object.assign(intents.get(id)!, { status: 'succeeded', amount_received: leg.amountMinor, amount_capturable: 0 });
        throw new StripeRequestError('already captured', 400, 'payment_intent_unexpected_state', false);
      });
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      const rejection = server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note');
      await expect(rejection).rejects.toThrow(`payment ${payment.id} was captured by Stripe Terminal (PaymentIntent ${payment.transactionId}); settle payment ${payment.id}, refund it in full from the order, then reject again`);
      await expect(rejection).rejects.not.toThrow('cancel it in Stripe');
      expect(await orderOf(result)).toMatchObject({ payments: [{ state: 'Authorized' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });

      const { settlePayment } = await adminClient.query(parse('mutation Settle($id: ID!) { settlePayment(id: $id) { ... on Payment { state } } }'),
        { id: environment.encode(payment.id) });
      expect(settlePayment).toEqual({ state: 'Settled' });
      fake.listRefunds.mockResolvedValueOnce({ object: 'list', data: [], has_more: false });
      fake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_full', status: 'succeeded', payment_intent: payment.transactionId, amount: payment.amount });
      const { refundOrder } = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
        refundOrder(input: $input) { ... on Refund { state } ... on ErrorResult { errorCode message } }
      }`), { input: { paymentId: environment.encode(payment.id), amount: payment.amount, shipping: 0, adjustment: 0, reason: 'Back office' } });
      expect(refundOrder).toEqual({ state: 'Settled' });
      await server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note');
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Settled' }] });
    } finally {
      fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.cancelPaymentIntent.mockReset();
      fake.listRefunds.mockReset(); fake.createRefund.mockReset();
    }
  });
});
