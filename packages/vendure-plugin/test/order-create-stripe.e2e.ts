import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isGraphQlErrorResult, Logger, Order, OrderService, Payment, Refund, RequestContextService, type RequestContext, StockMovementService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderCreateService, TallyCommand, TallyPosPlugin } from '../src';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { STRIPE_INTENT_LOCK_NAMESPACE, STRIPE_TERMINAL_SETUP_REFUSAL } from '../src/service/constants';
import { PluginBugError } from '../src/service/errors';
import { STOCK_LOCK_TIMEOUT, TEST_HOOKS_ENV, type OrderCreateResult } from '../src/service/order-create.service';
import type { TenderPayment } from '../src/service/payment-methods.service';
import { isTallyStripePayment } from '../src/service/stripe-marker';
import { STRIPE_READ_LIMIT_MS, startStripeReadBudget, withinStripeReadBudget } from '../src/service/stripe-read-budget';
import { stripeRecordingNote } from '../src/service/stripe-recording-note';
import { StripeRequestError, StripeTerminalClient, type FetchLike, type StripeDispute, type StripePaymentIntent, type StripeRefund } from '../src/service/stripe-terminal-client';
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
    cancelPaymentIntent: vi.fn(async (id: string, _key: string) => Object.assign(intents.get(id)!, { status: 'canceled', amount_capturable: 0 })),
    listDisputes: vi.fn<StripeTerminalClient['listDisputes']>(),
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
    server.app.get(OrderCreateService).clientFor = () => fake as unknown as StripeTerminalClient;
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
  function card(amountMinor = 1000, idPrefix = '') {
    const clientPaymentId = orderCommand([]).id;
    // idPrefix fixes a leg's place in order.create's PaymentIntent lock order (#1030), which sorts by id.
    const reference = `pi_${idPrefix}${randomUUID().replaceAll('-', '')}`;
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
    expect(await orderOf(result)).toMatchObject({ state: 'PaymentAuthorized', fulfillments: [],
      payments: [{ state: 'Authorized', metadata: expect.objectContaining({ stripeCapture: 'uncertain' }) }] });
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
    fake.retrievePaymentIntent.mockResolvedValueOnce({ ...intent }).mockResolvedValueOnce({ ...intent });
    intent.status = 'canceled';
    await transient(command);
    const result = await post(command);
    expect(result).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified' } });
    expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    expect(await post(command)).toEqual(result);
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("(t1019) refuses and stores a PaymentIntent cancelled between the precheck's read and its lock", async () => {
    const leg = card();
    const command = sale(leg);
    const intent = intents.get(leg.reference)!;
    fake.retrievePaymentIntent.mockResolvedValueOnce({ ...intent });
    intent.status = 'canceled';
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified' } });
    expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it('(c14) answers store_configuration, unstored, when Stripe refuses the key, and applies once it is fixed', async () => {
    const leg = card();
    const command = sale(leg);
    fake.retrievePaymentIntent.mockRejectedValueOnce(new StripeRequestError('Invalid API Key provided', 401, 'invalid_key', false, undefined, 'req_c14'));
    const warn = vi.spyOn(Logger, 'warn');
    const answer = await post(command);
    expect(answer).toMatchObject({ status: 'rejected', error: { code: 'store_configuration', message: STRIPE_TERMINAL_SETUP_REFUSAL,
      data: { path: 'payments[0]', clientPaymentId: leg.clientPaymentId } } });
    expect(JSON.stringify(answer)).not.toContain('Invalid API Key provided');
    expect(warn.mock.calls.filter(([message]) => [command.id, 'payments[0]', 'Invalid API Key provided', 'req_c14'].every(part => message.includes(part)))).toHaveLength(1);
    warn.mockRestore();
    expect(await stored(command.id)).toBeNull();
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
    expect((await post(command)).status).toBe('applied');
  });

  it('(c14b) answers store_configuration, unstored, when Stripe refuses the key between the precheck and the recipe', async () => {
    const leg = card();
    const command = sale(leg);
    const intent = intents.get(leg.reference)!;
    fake.retrievePaymentIntent.mockResolvedValueOnce({ ...intent });
    fake.retrievePaymentIntent.mockResolvedValueOnce({ ...intent });
    fake.retrievePaymentIntent.mockRejectedValueOnce(new StripeRequestError('Invalid API Key provided', 401, 'invalid_key', false, undefined, 'req_c14b'));
    const warn = vi.spyOn(Logger, 'warn');
    const answer = await post(command);
    expect(answer).toMatchObject({ status: 'rejected', error: { code: 'store_configuration', message: STRIPE_TERMINAL_SETUP_REFUSAL } });
    expect(JSON.stringify(answer)).not.toContain('Invalid API Key provided');
    expect(warn.mock.calls.filter(([message]) => [command.id, 'payments[0]', 'Invalid API Key provided', 'req_c14b'].every(part => message.includes(part)))).toHaveLength(1);
    warn.mockRestore();
    expect(await stored(command.id)).toBeNull();
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
    expect((await post(command)).status).toBe('applied');
  });

  it.each([
    ['card only', () => [card()]],
    ['cash and card', () => [cash(400), card(600)]],
  ])("(c15) answers a re-queued sale with the first command's result after waiting on its PaymentIntent lock (%s)", async (_label, legs) => {
    const first = sale(...legs());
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

  it('(c16a) answers a captured till leg as authorized with the received amount, and records it without a second capture (#1143)', async () => {
    const leg = await tillLeg(1000);
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_capturable: 0, amount_received: 1000,
      latest_charge: { payment_method_details: { card_present: { brand: 'visa', last4: '4242' } } } });
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    const findBody = { clientPaymentId: leg.clientPaymentId };
    const answer = { status: 200, body: { paymentIntentId: leg.reference, state: 'authorized', amountMinor: 1000, currency: 'EUR', brand: 'visa', last4: '4242' } };
    expect(await route('status', body)).toEqual(answer);
    expect(await route('find', findBody)).toEqual(answer);
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    expect(await orderOf(result)).toMatchObject({ state: 'Delivered', payments: [{ state: 'Settled', transactionId: leg.reference }] });
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it.each([900, 1100])('(c16b) answers a captured till leg with %i received as authorized, and refuses it at order record (#1143)', async received => {
    const leg = await tillLeg(1000);
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_capturable: 0, amount_received: received });
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    const findBody = { clientPaymentId: leg.clientPaymentId };
    const answer = { status: 200, body: { state: 'authorized', amountMinor: received } };
    expect(await route('status', body)).toMatchObject(answer);
    expect(await route('find', findBody)).toMatchObject(answer);
    const command = sale(leg);
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified', data: { path: 'payments[0]', clientPaymentId: leg.clientPaymentId } } });
    expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    expect(await connection.rawConnection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
    expect(await connection.rawConnection.getRepository(Payment).countBy({ transactionId: leg.reference, state: 'Settled' })).toBe(0);
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("(c16f) refuses a captured till leg whose received amount is the PaymentIntent's but not the payment's (#1157)", async () => {
    // amount_received equals pi.amount here, so only the comparison against the payment's amount refuses it.
    const leg = await tillLeg(1000);
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_capturable: 0, amount_received: 1000 });
    const command = sale({ ...leg, amountMinor: 900 }, cash(100));
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified', data: { path: 'payments[0]', clientPaymentId: leg.clientPaymentId } } });
    expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    expect(await connection.rawConnection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
    expect(await connection.rawConnection.getRepository(Payment).countBy({ transactionId: leg.reference, state: 'Settled' })).toBe(0);
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("(c16g) refuses a held till leg whose capturable amount is the PaymentIntent's but not the payment's (#1157)", async () => {
    // amount_capturable equals pi.amount here, so only the comparison against the payment's amount refuses it.
    const leg = await tillLeg(1000);
    const command = sale({ ...leg, amountMinor: 900 }, cash(100));
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified', data: { path: 'payments[0]', clientPaymentId: leg.clientPaymentId } } });
    expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    expect(await connection.rawConnection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
    expect(await connection.rawConnection.getRepository(Payment).countBy({ transactionId: leg.reference, state: 'Settled' })).toBe(0);
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("(c16c) answers another payment's captured PaymentIntent as unknown, never authorized (#1143)", async () => {
    const leg = await tillLeg(1000);
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_capturable: 0, amount_received: 1000,
      metadata: { tally_client_payment_id: 'another' } });
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    const findBody = { clientPaymentId: leg.clientPaymentId };
    const status = await route('status', body);
    const find = await route('find', findBody);
    expect(status).toMatchObject({ status: 404, body: { code: 'unknown_payment' } });
    expect(find).toMatchObject({ status: 409, body: { code: 'store_configuration' } });
    expect(status.body).not.toHaveProperty('state');
    expect(find.body).not.toHaveProperty('state');
  });

  it('(c16d) answers a partially refunded captured till leg as authorized for the full received amount (#1143)', async () => {
    const leg = await tillLeg(1000);
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_capturable: 0, amount_received: 1000 });
    fake.listRefunds.mockResolvedValue({ object: 'list', data: [stripeRefund(leg.reference, 300, 'succeeded')], has_more: false });
    try {
      const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
      const findBody = { clientPaymentId: leg.clientPaymentId };
      const answer = { status: 200, body: { state: 'authorized', amountMinor: 1000 } };
      expect(await route('status', body)).toMatchObject(answer);
      expect(await route('find', findBody)).toMatchObject(answer);
      expect(fake.listRefunds).not.toHaveBeenCalled();
      const result = await post(sale(leg));
      expect(result.status).toBe('applied');
      // order.create records the payment in full whatever Stripe shows was given back; #1153 only adds a private note.
      expect(await orderOf(result)).toMatchObject({ payments: [{ state: 'Settled', amount: 1000 }] });
    } finally { fake.listRefunds.mockReset(); }
  });

  it('(c16e) answers a disputed captured till leg as authorized (#1143)', async () => {
    const leg = await tillLeg(1000);
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_capturable: 0, amount_received: 1000,
      latest_charge: { disputed: true, payment_method_details: { card_present: { brand: 'visa', last4: '4242' } } } });
    const body = { methodId: code, readerId: reader.id, clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.reference };
    const findBody = { clientPaymentId: leg.clientPaymentId };
    expect(await route('status', body)).toEqual({ status: 200, body: { paymentIntentId: leg.reference, state: 'authorized', amountMinor: 1000, currency: 'EUR', brand: 'visa', last4: '4242' } });
    expect(await route('find', findBody)).toMatchObject({ status: 200, body: { state: 'authorized', amountMinor: 1000 } });
    expect(fake.listRefunds).not.toHaveBeenCalled();
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    // order.create records the payment in full whatever Stripe shows was given back; #1153 only adds a private note.
    expect(await orderOf(result)).toMatchObject({ payments: [{ state: 'Settled', amount: 1000 }] });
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
      [leg.reference, expect.stringMatching(new RegExp(`^tally-release-${leg.reference}-[0-9a-f-]{36}$`))],
      [leg.reference, expect.stringMatching(/^tally-cancel-/)],
    ]);
  });

  const singularNote = '1 sale is left out of these figures because its card payment was not captured or the capture is unconfirmed. The card may still have been charged: check the order in Stripe and in the Vendure dashboard.';
  const notPaidNote = '1 sale is left out of these figures because a payment on it was cancelled or its card hold was released. That payment was not taken, so the sale is not fully paid: check the order in the Vendure dashboard.';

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
    async function apply(type: string, version: number, fields: Record<string, unknown>) {
      const command = { id: randomUUID(), type, version, createdAt, deviceId: 'report-till', attempt: 1,
        payload: { registerId, sessionId, openedAt: createdAt, ...fields } };
      const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' },
        body: JSON.stringify({ commands: [command] }) });
      expect(response.status).toBe(200);
      expect((await response.json()).results[0]).toMatchObject({ status: 'applied' });
    }
    await apply('register.session.open', 1, { countedFloatMinor: 0 });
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
      sessionId,
      sellCommand,
      sell(...payments: TenderPayment[]) { return sellCommand(sale(...payments)); },
      sellAs(cashierRef: string, ...payments: TenderPayment[]) { return sellCommand(sale(...payments), cashierRef); },
      async session() { return (await read(`registers/${registerId}`)).session; },
      async close(fields: Record<string, unknown>) {
        await apply('register.closure.submit', 8, { closureId: randomUUID(), number: 1, closedAt: createdAt,
          periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
          unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.0.0-next.1', movementIds: [], ...fields });
        const { closures } = await read(`registers/${registerId}`);
        return closures.items.find((item: { sessionId: string }) => item.sessionId === sessionId);
      },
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
    expect(report.notPaid).toEqual({ orderCount: 0, salesMinor: 0, receivedMinor: 0, received: [], note: null, orders: [] });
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
      expect(report.notPaid).toEqual({ orderCount: 1, salesMinor: leg.amountMinor, receivedMinor: 0, received: [], note: notPaidNote,
        orders: [{ code: result.serverRefs!.displayId, amountMinor: leg.amountMinor }] });
    }
  });

  it.each([
    { name: 'uncertain', prepare: makeCaptureUncertain, warning: 'payment_capture_uncertain', state: 'Authorized' },
    { name: 'refused', prepare: () => { fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false)); },
      warning: 'payment_capture_failed', state: 'Error' },
  ])('(c22b) closes at version 8 with a card that is $name: the store leaves it out of expected on its own', async ({ prepare, warning, state }) => {
    const till = await reportTill(20), leg = card(sale().payload.totalMinor - 300), command = sale(cash(300), leg);
    prepare();
    const result = await till.sellCommand(command);
    expect(result).toMatchObject({ warnings: [{ code: warning }] });
    expect((await orderOf(result)).payments.find(payment => payment.transactionId === leg.reference)?.state).toBe(state);
    const orderIds = [command.payload.clientOrderId], sent = { leftOut: { orderIds, paymentIds: [leg.clientPaymentId] }, latePayments: [] };
    const item = await till.close({ orderIds, tillExpected: { cash: 300 }, counted: { cash: 300 }, ...sent });
    expect(item).toMatchObject({ expected: { cash: 300 }, variance: { cash: 0 } });
    expect(item.expected.external ?? 0).toBe(0);
    expect(item.variance.external ?? 0).toBe(0);
    expect({ leftOut: item.leftOut, latePayments: item.latePayments }).toEqual(sent);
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

  // #1163: the capture was uncertain, then somebody raised the authorization in Stripe and captured the raised amount.
  it('(c23b) does not settle an uncertain capture for which Stripe received more than the payment', async () => {
    const leg = card(), raised = leg.amountMinor + 100;
    makeCaptureUncertain();
    const result = await post(sale(leg));
    const [payment] = (await orderOf(result)).payments;
    expect(payment).toMatchObject({ state: 'Authorized', amount: leg.amountMinor });
    Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount: raised, amount_received: raised, amount_capturable: 0 });
    const { settlePayment } = await adminClient.query(parse(`mutation Settle($id: ID!) { settlePayment(id: $id) {
      ... on Payment { state } ... on ErrorResult { errorCode } ... on SettlePaymentError { paymentErrorMessage } } }`),
    { id: environment.encode(payment.id) });
    expect(settlePayment).toEqual({ errorCode: 'SETTLE_PAYMENT_ERROR',
      paymentErrorMessage: `capture_failed: PaymentIntent ${leg.reference} is succeeded, received ${raised} of ${leg.amountMinor}` });
    expect((await orderOf(result)).payments).toMatchObject([{ id: payment.id, state: 'Error' }]);
    expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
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

  it('c26: a card payment taken by till 1 on till 2’s sale counts only in till 1 after settlement', async () => {
    const first = await reportTill(26), second = await reportTill(26);
    const leg = { ...card(sale().payload.totalMinor - 300), sessionId: first.sessionId };
    makeCaptureUncertain();
    const result = await second.sellCommand({ ...sale(cash(300), leg), version: 17 });
    expect(result).toMatchObject({ warnings: [{ code: 'payment_capture_uncertain' }] });
    expect((await first.session()).expected[leg.method] ?? 0).toBe(0);
    const before = await second.session();
    expect(before.expected).toEqual({ cash: 300 });
    expect(before.expected[leg.method] ?? 0).toBe(0);
    const order = await orderOf(result);
    const payment = order.payments.find(p => p.transactionId === leg.reference)!;
    expect(payment.state).toBe('Authorized');
    const { settlePayment } = await adminClient.query(parse('mutation Settle($id: ID!) { settlePayment(id: $id) { ... on Payment { state } } }'),
      { id: environment.encode(payment.id) });
    expect(settlePayment).toEqual({ state: 'Settled' });
    expect((await first.session()).expected[leg.method]).toBe(leg.amountMinor);
    expect((await second.session()).expected[leg.method] ?? 0).toBe(0);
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
    expect(report.notPaid).toEqual({ orderCount: 1, salesMinor: total, receivedMinor: 300, received: [{ method: 'cash', amountMinor: 300 }], note: notPaidNote,
      orders: [{ code: order.code, amountMinor: total }] });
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
      note: '2 sales are left out of these figures because payments on them were cancelled or their card holds were released. Those payments were not taken, so these sales are not fully paid: check the orders in the Vendure dashboard.' });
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
      expect(report.notPaid).toEqual({ orderCount: 0, salesMinor: 0, receivedMinor: 0, received: [], note: null, orders: [] });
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

  it('(n1) keeps an uncertain capture unsettled after cash is cancelled until the card is cancelled too', async () => {
    const till = await reportTill(10), leg = card(sale().payload.totalMinor - 300);
    makeCaptureUncertain();
    const order = await orderOf(await till.sell(cash(300), leg));
    const cancel = parse('mutation Cancel($id: ID!) { cancelPayment(id: $id) { ... on Payment { state } } }');
    const cashLeg = order.payments.find(payment => payment.state === 'Settled')!;
    const cardLeg = order.payments.find(payment => payment.transactionId === leg.reference)!;
    expect((await adminClient.query(cancel, { id: environment.encode(cashLeg.id) })).cancelPayment).toEqual({ state: 'Cancelled' });
    expect(await till.report()).toMatchObject({ unsettled: { orderCount: 1 }, notPaid: { orderCount: 0 }, orders: { count: 0 } });
    expect((await adminClient.query(cancel, { id: environment.encode(cardLeg.id) })).cancelPayment).toEqual({ state: 'Cancelled' });
    expect(await till.report()).toMatchObject({ unsettled: { orderCount: 0 }, notPaid: { orderCount: 1 }, orders: { count: 0 } });
  });

  it('(n2) keeps the original amount on notPaid when the order is cancelled after a released hold', async () => {
    const till = await reportTill(11), leg = card();
    fake.capturePaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 402, 'card_declined', false));
    const order = await orderOf(await till.sell(leg));
    expect(order.payments).toMatchObject([{ state: 'Error', metadata: { stripeHold: 'released' } }]);
    const { cancelOrder } = await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { __typename ... on ErrorResult { errorCode message } }
    }`), { input: { orderId: environment.encode(order.id), reason: 'Sale cancelled' } });
    expect(cancelOrder).toEqual({ __typename: 'Order' });
    const report = await till.report();
    expect(report.orders.count).toBe(0);
    expect(report.notPaid).toMatchObject({ orderCount: 1, salesMinor: leg.amountMinor, orders: [{ code: order.code, amountMinor: leg.amountMinor }] });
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
    const first = card(400, 'z'), second = card(600, 'a'), id = variantIds.mug[0];
    try {
      await adminClient.query(setVariantEnabled, { id, enabled: false });
      let unread = true;
      fake.retrievePaymentIntent.mockImplementation(async (id: string) => {
        if (id === first.reference && unread) { unread = false; throw uncertain(); }
        return intents.get(id)!;
      });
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

  async function adminSale(...legs: TenderPayment[]) {
    const command = sale(...legs), result = await post(command);
    expect(result.status).toBe('applied');
    await connection.rawConnection.getRepository(TallyCommand).update(command.id, { status: 'needs_admin' });
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    return { command, result, reject: () => server.app.get(OrderCreateService).resolveNeedsAdmin(ctx, command.id, 'rejected', 'note') };
  }

  async function errorLeg(leg: ReturnType<typeof card>, hold?: 'release_failed' | 'released') {
    const repo = connection.rawConnection.getRepository(Payment);
    const payment = await repo.findOneByOrFail({ transactionId: leg.reference });
    expect(payment.state).toBe(hold === 'release_failed' ? 'Authorized' : 'Settled');
    const metadata: Payment['metadata'] = { ...payment.metadata, stripeCapture: 'failed', ...(hold && { stripeHold: hold }) };
    await repo.update(payment.id, { state: 'Error', metadata });
    if (!hold) intents.get(leg.reference)!.amount_received = leg.amountMinor + 100;
    return payment.id;
  }

  function stripeRefund(pi: string, amount: number, status: string) {
    return { object: 'refund' as const, id: 're_error', payment_intent: pi, amount, status };
  }

  it('(e1) releases a hold whose earlier release failed, using the payment cancel key once', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const { result, command, reject } = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      await reject();
      expect(intents.get(pi)?.status).toBe('canceled');
      expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(fake.cancelPaymentIntent).toHaveBeenCalledWith(pi, expect.stringMatching(new RegExp(`^tally-cancel-${pi}-${id}-[0-9a-f-]{36}$`)));
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Cancelled' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e1r) rejects on retry after Stripe saved the first cancel failure', async () => {
    const leg = card(), pi = leg.reference;
    const real = fake.cancelPaymentIntent.getMockImplementation()!;
    try {
      makeCaptureUncertain();
      const { result, command, reject } = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      const failed = new Set<string>();
      fake.cancelPaymentIntent.mockImplementation(async (intentId, key) => {
        if (!failed.size || failed.has(key)) {
          failed.add(key);
          throw new StripeRequestError('declined', 400, 'payment_intent_unexpected_state', false);
        }
        return real(intentId, key);
      });
      await expect(reject()).rejects.toThrow('was not released');
      await reject();
      const keys = fake.cancelPaymentIntent.mock.calls.map(([, key]) => key);
      const matcher = expect.stringMatching(new RegExp(`^tally-cancel-${pi}-${id}-[0-9a-f-]{36}$`));
      expect(keys).toEqual([matcher, matcher]);
      expect(keys[1]).not.toBe(keys[0]);
      expect(intents.get(pi)?.status).toBe('canceled');
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Cancelled' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.cancelPaymentIntent.mockImplementation(real); }
  });

  it('(e1s) releases on a second settle after Stripe saved the first release failure', async () => {
    const leg = await tillLeg(1000), pi = leg.reference;
    const real = fake.cancelPaymentIntent.getMockImplementation()!;
    try {
      fake.capturePaymentIntent.mockRejectedValue(new StripeRequestError('declined', 402, 'card_declined', false));
      const failed = new Set<string>();
      fake.cancelPaymentIntent.mockImplementation(async (intentId, key) => {
        if (!failed.size || failed.has(key)) {
          failed.add(key);
          throw new StripeRequestError('declined', 400, 'payment_intent_unexpected_state', false);
        }
        return real(intentId, key);
      });
      const result = await post(sale(leg));
      expect(result).toMatchObject({ status: 'applied', warnings: [{ code: 'payment_capture_failed', holdReleased: false }] });
      expect(intents.get(pi)?.status).toBe('requires_capture');
      const order = await orderOf(result);
      await adminClient.query(parse('mutation Settle($id: ID!) { settlePayment(id: $id) { __typename } }'),
        { id: environment.encode(order.payments[0].id) });
      const keys = fake.cancelPaymentIntent.mock.calls.map(([, key]) => key);
      expect(keys).toHaveLength(2);
      expect(keys[1]).not.toBe(keys[0]);
      const matcher = expect.stringMatching(new RegExp(`^tally-release-${pi}-[0-9a-f-]{36}$`));
      expect(keys).toEqual([matcher, matcher]);
      expect(intents.get(pi)?.status).toBe('canceled');
    } finally { fake.capturePaymentIntent.mockReset(); fake.cancelPaymentIntent.mockImplementation(real); }
  });

  it('(e2) refuses rejection when the Error payment still has a live hold', async () => {
    const leg = card();
    try {
      makeCaptureUncertain();
      const { result, command, reject } = await adminSale(leg);
      await errorLeg(leg, 'release_failed');
      fake.cancelPaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 400, 'payment_intent_unexpected_state', false));
      const rejection = reject();
      for (const text of ['was not released', 'cancel it in Stripe', leg.reference]) await expect(rejection).rejects.toThrow(text);
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
      const order = await orderOf(result);
      expect(order.state).not.toBe('Cancelled');
      expect(order.payments).toMatchObject([{ state: 'Error' }]);
      expect(intents.get(leg.reference)?.status).toBe('requires_capture');
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.cancelPaymentIntent.mockReset(); }
  });

  it('(e3) refuses a charged Error payment until Stripe covers the amount actually received', async () => {
    const leg = card(), pi = leg.reference, charged = leg.amountMinor + 100;
    try {
      const { result, command, reject } = await adminSale(leg);
      const id = await errorLeg(leg);
      fake.listRefunds.mockResolvedValue({ object: 'list', data: [], has_more: false });
      await expect(reject()).rejects.toThrow(new Error(`Command ${command.id} is not rejected: payment ${id}: the card was charged ${charged} on PaymentIntent ${pi}; refund it in Stripe, then reject again`));
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
      fake.listRefunds.mockResolvedValue({ object: 'list', data: [stripeRefund(pi, charged, 'succeeded')], has_more: false });
      await reject();
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Error' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally { fake.listRefunds.mockReset(); }
  });

  it('(e4) needs a complete list covering the charge in succeeded or pending Stripe refunds', async () => {
    const leg = card(), pi = leg.reference, charged = leg.amountMinor + 100;
    try {
      const { command, reject } = await adminSale(leg);
      await errorLeg(leg);
      for (const refund of [stripeRefund(pi, charged, 'failed'), stripeRefund(pi, charged - 1, 'succeeded')]) {
        fake.listRefunds.mockResolvedValue({ object: 'list', data: [refund], has_more: false });
        await expect(reject()).rejects.toThrow(`the card was charged ${charged} on PaymentIntent ${pi}`);
      }
      const data = [stripeRefund(pi, charged, 'pending')];
      fake.listRefunds.mockResolvedValue({ object: 'list', data, has_more: true });
      await expect(reject()).rejects.toThrow(`could not read PaymentIntent ${pi} from Stripe (Stripe lists more than 100 refunds for ${pi})`);
      fake.listRefunds.mockResolvedValue({ object: 'list', data, has_more: false });
      await reject();
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally { fake.listRefunds.mockReset(); }
  });

  it('(e5) skips released and canceled Error payments, reading only the unmarked hold', async () => {
    const released = card(500), canceled = card(500);
    try {
      const { result, reject } = await adminSale(released, canceled);
      await errorLeg(released, 'released');
      await errorLeg(canceled);
      for (const leg of [released, canceled]) Object.assign(intents.get(leg.reference)!, { status: 'canceled', amount_received: 0 });
      fake.retrievePaymentIntent.mockClear();
      await reject();
      expect(fake.retrievePaymentIntent).toHaveBeenCalledTimes(1);
      expect(fake.retrievePaymentIntent).toHaveBeenCalledWith(canceled.reference);
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect((await orderOf(result)).payments.map(payment => payment.state)).toEqual(['Error', 'Error']);
    } finally { fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e6) names both charged blockers before cancelling either a hold or cash', async () => {
    const held = card(200), charged = card(300), settled = card(400);
    try {
      makeCaptureUncertain();
      const { result, command, reject } = await adminSale(cash(100), held, charged, settled);
      await errorLeg(held, 'release_failed');
      const chargedId = await errorLeg(charged);
      const captured = (await orderOf(result)).payments.find(payment => payment.transactionId === settled.reference)!;
      fake.listRefunds.mockResolvedValue({ object: 'list', data: [], has_more: false });
      const errorText = `payment ${chargedId}: the card was charged ${charged.amountMinor + 100} on PaymentIntent ${charged.reference}; refund it in Stripe, then reject again`;
      const settledText = `payment ${captured.id} was captured by Stripe Terminal (PaymentIntent ${settled.reference}, ${captured.amount}); refund payment ${captured.id} in full from the order first, then reject again`;
      const prefix = `Command ${command.id} is not rejected: `;
      await expect(reject()).rejects.toHaveProperty('message', expect.toSatisfy((message: string) =>
        message === `${prefix}${errorText}; ${settledText}` || message === `${prefix}${settledText}; ${errorText}`));
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(intents.get(held.reference)?.status).toBe('requires_capture');
      expect((await orderOf(result)).payments.find(payment => payment.method === 'tally-pos')?.state).toBe('Settled');
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.listRefunds.mockReset(); }
  });

  it('(e7) leaves the sale for an admin when Stripe cannot read the Error payment', async () => {
    const leg = card();
    try {
      const { command, reject } = await adminSale(leg);
      await errorLeg(leg);
      fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain());
      await expect(reject()).rejects.toThrow(`could not read PaymentIntent ${leg.reference} from Stripe`);
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
    } finally { fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e8) requires a Stripe refund instead of cancelling a failed release that was captured', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const { reject } = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      Object.assign(intents.get(pi)!, { status: 'succeeded', amount_received: leg.amountMinor, amount_capturable: 0 });
      fake.listRefunds.mockResolvedValue({ object: 'list', data: [], has_more: false });
      await expect(reject()).rejects.toThrow(`payment ${id}: the card was charged ${leg.amountMinor} on PaymentIntent ${pi}; refund it in Stripe, then reject again`);
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.listRefunds.mockReset(); }
  });

  it('(e9) advises a Stripe refund when cancel discovers a capture after the read', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const { command, reject } = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      fake.cancelPaymentIntent.mockImplementationOnce(async intentId => {
        Object.assign(intents.get(intentId)!, { status: 'succeeded', amount_received: leg.amountMinor, amount_capturable: 0 });
        throw new StripeRequestError('already captured', 400, 'payment_intent_unexpected_state', false);
      });
      await expect(reject()).rejects.toThrow(new Error(`Command ${command.id} is not rejected: payment ${id}: the card was charged on PaymentIntent ${pi}; refund it in Stripe, then reject again`));
      fake.listRefunds.mockResolvedValue({ object: 'list', data: [stripeRefund(pi, leg.amountMinor, 'succeeded')], has_more: false });
      await reject();
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
      expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
    } finally {
      fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.cancelPaymentIntent.mockReset(); fake.listRefunds.mockReset();
    }
  });

  it('(e10) refuses a disabled method before reading an Error payment', async () => {
    const leg = card();
    try {
      const { reject } = await adminSale(leg);
      await errorLeg(leg);
      await enable(false);
      fake.retrievePaymentIntent.mockClear();
      await expect(reject()).rejects.toThrow('is disabled');
      expect(fake.retrievePaymentIntent).not.toHaveBeenCalled();
    } finally { fake.retrievePaymentIntent.mockReset(); await enable(true); }
  });

  it('(e11) blocks rejection for an unread Error payment and reads it on retry', async () => {
    const leg = card();
    const { result, command, reject } = await adminSale(leg);
    const id = await errorLeg(leg);
    const read = vi.spyOn(server.app.get(OrderCreateService) as unknown as { readErrorPayments: () => Promise<Map<string, unknown>> }, 'readErrorPayments')
      .mockResolvedValueOnce(new Map());
    try {
      await expect(reject()).rejects.toThrow(new Error(`Command ${command.id} is not rejected: payment ${id}: PaymentIntent ${leg.reference} was not read from Stripe before the rejection; reject again`));
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
      expect((await orderOf(result)).state).not.toBe('Cancelled');
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      fake.listRefunds.mockResolvedValueOnce({ object: 'list', data: [], has_more: false });
      await expect(reject()).rejects.toThrow(new Error(`Command ${command.id} is not rejected: payment ${id}: the card was charged ${leg.amountMinor + 100} on PaymentIntent ${leg.reference}; refund it in Stripe, then reject again`));
    } finally { read.mockRestore(); fake.listRefunds.mockReset(); }
  });

  it('(e12) retries the Error hold before releasing the Authorized hold', async () => {
    const a = card(400), b = card(600);
    try {
      makeCaptureUncertain();
      makeCaptureUncertain();
      const { result, command, reject } = await adminSale(a, b);
      expect((await orderOf(result)).payments.map(payment => payment.state)).toEqual(['Authorized', 'Authorized']);
      for (const leg of [a, b]) expect(intents.get(leg.reference)?.status).toBe('requires_capture');
      await errorLeg(b, 'release_failed');
      fake.cancelPaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 400, 'payment_intent_unexpected_state', false));
      const rejection = reject();
      await expect(rejection).rejects.toThrow('was not released');
      await expect(rejection).rejects.toThrow(b.reference);
      expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(fake.cancelPaymentIntent.mock.calls[0][0]).toBe(b.reference);
      expect(intents.get(a.reference)?.status).toBe('requires_capture');
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
      const order = await orderOf(result);
      expect(order.state).not.toBe('Cancelled');
      expect(order.payments.map(payment => payment.state)).not.toContain('Cancelled');

      await reject();
      for (const leg of [a, b]) expect(intents.get(leg.reference)?.status).toBe('canceled');
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
      expect((await orderOf(result)).state).toBe('Cancelled');
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.cancelPaymentIntent.mockReset(); }
  });

  it('(e13) releases an Error payment moved there by hand while its hold is live', async () => {
    const leg = card();
    try {
      makeCaptureUncertain();
      const { result, command, reject } = await adminSale(leg);
      const { id, state } = (await orderOf(result)).payments[0];
      expect(state).toBe('Authorized');
      const { transitionPaymentToState } = await adminClient.query(parse('mutation T($id: ID!) { transitionPaymentToState(id: $id, state: "Error") { ... on Payment { state metadata } ... on ErrorResult { message } } }'),
        { id: environment.encode(id) });
      expect(transitionPaymentToState.state).toBe('Error');
      expect(transitionPaymentToState.metadata.stripeHold).toBeUndefined();
      expect(intents.get(leg.reference)?.status).toBe('requires_capture');
      await reject();
      expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(fake.cancelPaymentIntent).toHaveBeenCalledWith(leg.reference, expect.stringMatching(new RegExp(`^tally-cancel-${leg.reference}-${id}-[0-9a-f-]{36}$`)));
      expect(intents.get(leg.reference)?.status).toBe('canceled');
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Cancelled' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e14) refuses when the hand-moved Error hold cannot be released, then releases it on retry', async () => {
    const leg = card();
    try {
      makeCaptureUncertain();
      const { result, command, reject } = await adminSale(leg);
      const { id, state } = (await orderOf(result)).payments[0];
      expect(state).toBe('Authorized');
      const { transitionPaymentToState } = await adminClient.query(parse('mutation T($id: ID!) { transitionPaymentToState(id: $id, state: "Error") { ... on Payment { state metadata } ... on ErrorResult { message } } }'),
        { id: environment.encode(id) });
      expect(transitionPaymentToState.state).toBe('Error');
      expect(transitionPaymentToState.metadata.stripeHold).toBeUndefined();
      expect(intents.get(leg.reference)?.status).toBe('requires_capture');
      fake.cancelPaymentIntent.mockRejectedValueOnce(new StripeRequestError('declined', 400, 'payment_intent_unexpected_state', false));
      const rejection = reject();
      for (const text of ['was not released', 'cancel it in Stripe', leg.reference]) await expect(rejection).rejects.toThrow(text);
      expect(await stored(command.id)).toMatchObject({ status: 'needs_admin' });
      const order = await orderOf(result);
      expect(order.state).not.toBe('Cancelled');
      expect(order.payments).toMatchObject([{ state: 'Error' }]);
      expect(intents.get(leg.reference)?.status).toBe('requires_capture');
      await reject();
      expect(intents.get(leg.reference)?.status).toBe('canceled');
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.cancelPaymentIntent.mockReset(); }
  });

  it('(e15) still releases a release_failed payment whose PaymentIntent was cancelled in Stripe', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const { result, command, reject } = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      Object.assign(intents.get(pi)!, { status: 'canceled', amount_capturable: 0 });
      await reject();
      expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(fake.cancelPaymentIntent).toHaveBeenCalledWith(pi, expect.stringMatching(new RegExp(`^tally-cancel-${pi}-${id}-[0-9a-f-]{36}$`)));
      expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ state: 'Cancelled' }] });
      expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  // #704: the till resends an Error leg's PaymentIntent in a new sale B, which records it Authorized.
  async function resend(leg: ReturnType<typeof card>) {
    makeCaptureUncertain();
    const result = await post(sale(leg));
    expect(result.status).toBe('applied');
    const order = await orderOf(result);
    expect(order.payments).toMatchObject([{ state: 'Authorized', transactionId: leg.reference }]);
    return { result, code: order.code, paymentId: order.payments[0].id };
  }
  async function handMovedError(result: OrderCreateResult) {
    const { id, state } = (await orderOf(result)).payments[0];
    expect(state).toBe('Authorized');
    const { transitionPaymentToState } = await adminClient.query(parse('mutation T($id: ID!) { transitionPaymentToState(id: $id, state: "Error") { ... on Payment { state metadata } ... on ErrorResult { message } } }'),
      { id: environment.encode(id) });
    expect(transitionPaymentToState.state).toBe('Error');
    expect(transitionPaymentToState.metadata.stripeHold).toBeUndefined();
    return id;
  }
  async function privateNotes(result: OrderCreateResult): Promise<string[]> {
    const { order } = await adminClient.query<{ order: { history: { items: Array<{ type: string; isPublic: boolean; data: { note?: string } }> } } }>(
      parse('query Notes($id: ID!) { order(id: $id) { history { items { type isPublic data } } } }'), { id: result.serverRefs!.orderId });
    return order.history.items.filter(item => item.type === 'ORDER_NOTE' && !item.isPublic).map(item => item.data.note ?? '');
  }
  async function expectSkipped(a: { result: OrderCreateResult; command: { id: string } }, aPaymentId: Payment['id'], b: Awaited<ReturnType<typeof resend>>, bState: string) {
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(await orderOf(a.result)).toMatchObject({ state: 'Cancelled', payments: [{ id: aPaymentId, state: 'Error' }] });
    expect(await orderOf(b.result)).toMatchObject({ payments: [{ id: b.paymentId, state: bState }] });
    expect(await stored(a.command.id)).toMatchObject({ status: 'rejected' });
    expect(await privateNotes(a.result)).toContainEqual(expect.stringContaining(`is held by order ${b.code} (payment ${b.paymentId})`));
  }

  it('(e16) leaves a release_failed hold that another sale holds Authorized and notes the order', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      const b = await resend(leg);
      await a.reject();
      expect(intents.get(pi)?.status).toBe('requires_capture');
      await expectSkipped(a, id, b, 'Authorized');
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e17) leaves a hand-moved Error hold that another sale holds Authorized', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = await handMovedError(a.result);
      const b = await resend(leg);
      intents.get(pi)!.status = 'requires_capture';
      await a.reject();
      expect(intents.get(pi)?.status).toBe('requires_capture');
      await expectSkipped(a, id, b, 'Authorized');
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e18) asks for no Stripe refund of a PaymentIntent another sale captured', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      const b = await resend(leg);
      const { settlePayment } = await adminClient.query(parse('mutation Settle($id: ID!) { settlePayment(id: $id) { ... on Payment { state } } }'),
        { id: environment.encode(b.paymentId) });
      expect(settlePayment).toEqual({ state: 'Settled' });
      expect(intents.get(pi)?.status).toBe('succeeded');
      fake.listRefunds.mockResolvedValue({ object: 'list', data: [], has_more: false });
      await a.reject();
      await expectSkipped(a, id, b, 'Settled');
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); fake.listRefunds.mockReset(); }
  });

  it('(e19) still releases the hold when the other sale\'s payment on it is Cancelled', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      const b = await resend(leg);
      await connection.rawConnection.getRepository(Payment).update(b.paymentId, { state: 'Cancelled' });
      await a.reject();
      expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(fake.cancelPaymentIntent).toHaveBeenCalledWith(pi, expect.stringMatching(new RegExp(`^tally-cancel-${pi}-${id}-[0-9a-f-]{36}$`)));
      expect(await orderOf(a.result)).toMatchObject({ state: 'Cancelled', payments: [{ id, state: 'Cancelled' }] });
      expect(await stored(a.command.id)).toMatchObject({ status: 'rejected' });
      expect((await privateNotes(a.result)).filter(text => text.includes('was not released'))).toEqual([]);
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e20) refuses to reject an Authorized hold another order also holds Authorized', async () => {
    const leg = card(), other = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = (await orderOf(a.result)).payments[0].id;
      const b = await resend(other);
      await connection.rawConnection.getRepository(Payment).update(b.paymentId, { transactionId: pi });
      await expect(a.reject()).rejects.toThrow(new Error(`Command ${a.command.id} is not rejected: payment ${id}: PaymentIntent ${pi} is also recorded on order ${b.code} (payment ${b.paymentId}); resolve that order's payment first, then reject again`));
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(intents.get(pi)?.status).toBe('requires_capture');
      const order = await orderOf(a.result);
      expect(order.state).not.toBe('Cancelled');
      expect(order.payments).toMatchObject([{ id, state: 'Authorized' }]);
      expect(await stored(a.command.id)).toMatchObject({ status: 'needs_admin' });
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  for (const [row, status] of [['e21', 'processing'], ['e22', 'requires_payment_method']] as const) {
    it(`(${row}) leaves a hand-moved Error payment alone when its PaymentIntent reads ${status}`, async () => {
      const leg = card(), pi = leg.reference;
      try {
        makeCaptureUncertain();
        const { result, command, reject } = await adminSale(leg);
        const id = await handMovedError(result);
        intents.get(pi)!.status = status;
        await reject();
        expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
        expect(await orderOf(result)).toMatchObject({ state: 'Cancelled', payments: [{ id, state: 'Error' }] });
        expect(await stored(command.id)).toMatchObject({ status: 'rejected' });
      } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
    });
  }

  // #704 sibling path: the dashboard's cancelPayment on an Error payment reaches the handler's cancelPayment.
  async function adminCancel(paymentId: Payment['id']) {
    const { cancelPayment } = await adminClient.query(parse(`mutation Cancel($id: ID!) { cancelPayment(id: $id) {
      ... on Payment { state } ... on ErrorResult { errorCode message } ... on CancelPaymentError { paymentErrorMessage } } }`),
    { id: environment.encode(paymentId) });
    return cancelPayment;
  }

  it('(e23) refuses an admin cancel of an Error payment whose PaymentIntent another sale holds Authorized', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      const b = await resend(leg);
      expect(await adminCancel(id)).toMatchObject({ errorCode: 'CANCEL_PAYMENT_ERROR',
        paymentErrorMessage: `cancel_held_elsewhere: PaymentIntent ${pi} is held by order ${b.code} (payment ${b.paymentId}); it was not cancelled` });
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(intents.get(pi)?.status).toBe('requires_capture');
      expect((await orderOf(a.result)).payments).toMatchObject([{ id, state: 'Error' }]);
      expect((await orderOf(b.result)).payments).toMatchObject([{ id: b.paymentId, state: 'Authorized' }]);
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e24) lets an admin cancel an Error payment whose PaymentIntent no other order holds', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      expect(await adminCancel(id)).toEqual({ state: 'Cancelled' });
      expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(fake.cancelPaymentIntent).toHaveBeenCalledWith(pi, expect.stringMatching(new RegExp(`^tally-cancel-${pi}-${id}-[0-9a-f-]{36}$`)));
      expect(intents.get(pi)?.status).toBe('canceled');
      expect((await orderOf(a.result)).payments).toMatchObject([{ id, state: 'Cancelled' }]);
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e25) the rejection holds the PI lock while it waits for stock, top-ups included', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      const b = await resend(leg);
      const variantId = String(decode(variantIds.mug[0]));
      const [{ stockLocationId }] = await connection.rawConnection.query('SELECT "stockLocationId" FROM stock_level WHERE "productVariantId" = $1 ORDER BY "stockLocationId" LIMIT 1', [variantId]);
      await connection.rawConnection.getRepository(TallyCommand).update(a.command.id, { topUps: [{ variantId, stockLocationId: String(stockLocationId), quantity: 1 }] });
      const onHand = async () => (await connection.rawConnection.query('SELECT "stockOnHand" FROM stock_level WHERE "productVariantId" = $1 AND "stockLocationId" = $2', [variantId, stockLocationId]))[0].stockOnHand as number;
      const before = await onHand();
      const holder = connection.rawConnection.createQueryRunner();
      let rejection: Promise<unknown>, ok: boolean;
      await holder.startTransaction();
      try {
        await holder.query('SELECT id FROM stock_level WHERE "productVariantId" = $1 ORDER BY "stockLocationId" FOR UPDATE', [decode(variantIds.mug[0])]);
        rejection = a.reject().then(result => ({ result }), error => ({ error }));
        await delay(500);
        [{ ok }] = await holder.query('SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS ok', [STRIPE_INTENT_LOCK_NAMESPACE, pi]);
      } finally { await holder.rollbackTransaction(); await holder.release(); }
      const outcome = await Promise.race([rejection, delay(10_000, 'rejection timed out', { ref: false })]);
      expect(ok).toBe(false);
      expect(outcome).toHaveProperty('result');
      // #1020 review: the rejection takes the top-up back out of stock (a dropped takeBackTopUps leaves it in).
      expect(await onHand()).toBe(before - 1);
      expect(intents.get(pi)?.status).toBe('requires_capture');
      await expectSkipped(a, id, b, 'Authorized');
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(e26) waits for the PaymentIntent lock before skipping a shared hold on rejection', async () => {
    const leg = card(), pi = leg.reference;
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      const id = await errorLeg(leg, 'release_failed');
      const b = await resend(leg);
      const holder = connection.rawConnection.createQueryRunner();
      let rejection: Promise<unknown>, settledEarly: boolean;
      await holder.startTransaction();
      try {
        await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, pi]);
        rejection = a.reject().then(result => ({ result }), error => ({ error }));
        settledEarly = await Promise.race([rejection.then(() => true), delay(500, false)]);
      } finally { await holder.rollbackTransaction(); await holder.release(); }
      const outcome = await rejection;
      expect(settledEarly).toBe(false);
      expect(outcome).toHaveProperty('result');
      expect(intents.get(pi)?.status).toBe('requires_capture');
      await expectSkipped(a, id, b, 'Authorized');
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it("(e27) a resend during the rejection's stock wait does not deadlock", async () => {
    const leg = card();
    try {
      makeCaptureUncertain();
      const a = await adminSale(leg);
      await errorLeg(leg, 'release_failed');
      const holder = connection.rawConnection.createQueryRunner();
      let rejection: Promise<unknown>, resent: Promise<{ status: number; body: string } | { error: string }>;
      await holder.startTransaction();
      try {
        await holder.query('SELECT id FROM stock_level WHERE "productVariantId" = $1 ORDER BY "stockLocationId" FOR UPDATE', [decode(variantIds.mug[0])]);
        rejection = a.reject().then(result => ({ result }), error => ({ error: String(error) }));
        await delay(400);
        makeCaptureUncertain();
        resent = request(sale(leg)).then(async response => ({ status: response.status, body: await response.text() }), error => ({ error: String(error) }));
        await delay(600);
      } finally { await holder.rollbackTransaction(); await holder.release(); }
      const [outcome, response] = await Promise.all([rejection, resent]);
      expect(outcome).toHaveProperty('result');
      expect(response).not.toHaveProperty('error');
      expect(response).toHaveProperty('status', 200);
      expect(response).toHaveProperty('body', expect.stringContaining('payment_unverified'));
    } finally { fake.capturePaymentIntent.mockReset(); fake.retrievePaymentIntent.mockReset(); }
  });

  it('(u1030) takes split-sale locks without deadlocking against a rejection', async () => {
    const [lo, hi] = [card(), card()].sort((left, right) => left.reference < right.reference ? -1 : 1);
    const holder = connection.rawConnection.createQueryRunner();
    let posted: Promise<unknown> | undefined;
    await holder.startTransaction();
    try {
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, lo.reference]);
      posted = post(saleWithQuantity(2, hi, lo)).catch(error => ({ error }));
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [{ n }] = await holder.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (n >= 1) { waiting = true; break; }
        await delay(50);
      }
      expect(waiting).toBe(true);
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, hi.reference]);
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
      await posted;
    }
    expect(await posted).toMatchObject({ status: 'applied' });
  });

  it('(u1030) reads split-sale PaymentIntents in reference order', async () => {
    const [lo, hi] = [card(), card()].sort((left, right) => left.reference < right.reference ? -1 : 1);
    expect(await post(saleWithQuantity(2, hi, lo))).toMatchObject({ status: 'applied' });
    const reads = fake.retrievePaymentIntent.mock.calls.map(([id]) => id);
    expect([...new Set(reads)]).toEqual([lo.reference, hi.reference]);
  });

  it('(u1030) checks refused legs in reference order but reports holds in payload order', async () => {
    const [lo, mid, hi] = [card(), card(), card()].sort((left, right) => left.reference < right.reference ? -1 : 1);
    intents.get(mid.reference)!.status = 'canceled';
    const result = await post(saleWithQuantity(3, hi, mid, lo));
    expect(result).toMatchObject({ status: 'rejected', error: { code: 'payment_unverified', data: {
      path: 'payments[1]', stripeLegs: [{ path: 'payments[0]', paymentIntentId: hi.reference, state: 'held' },
        { path: 'payments[2]', paymentIntentId: lo.reference, state: 'held' }],
    } } });
    const reads = fake.retrievePaymentIntent.mock.calls.map(([id]) => id);
    const sorted = [lo.reference, mid.reference, hi.reference];
    expect([...new Set(reads)]).toEqual(sorted);
    expect(reads.filter((id, index) => reads.lastIndexOf(id) === index)).toEqual(sorted);
    expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
  });

  it('(u1030) reports the sorted-first canceled leg at its payload path', async () => {
    const [lo, hi] = [card(), card()].sort((left, right) => left.reference < right.reference ? -1 : 1);
    intents.get(lo.reference)!.status = 'canceled';
    intents.get(hi.reference)!.status = 'canceled';
    expect(await post(saleWithQuantity(2, hi, lo))).toMatchObject({ status: 'rejected',
      error: { code: 'payment_unverified', data: { path: 'payments[1]' } } });
  });

  describe('the private note when Stripe had already captured the card (#1153)', () => {
    afterEach(() => { fake.listRefunds.mockReset(); fake.listDisputes.mockReset(); });

    const capturedCard = (amountMinor = 1000) => {
      const leg = card(amountMinor);
      Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_received: amountMinor, amount_capturable: 0 });
      return leg;
    };
    const refundOf = (pi: string, id: string, amount: number, status = 'succeeded') => ({ ...stripeRefund(pi, amount, status), id });
    const disputeOf = (pi: string, id: string, amount: number, currency = 'eur'): StripeDispute =>
      ({ object: 'dispute', id, payment_intent: pi, amount, currency, status: 'needs_response' });
    type Given = { refunds?: Array<[id: string, amount: number, status?: string]> | Error; disputes?: Array<[id: string, amount: number, currency?: string]> | Error };
    /** Answers both lookups per PaymentIntent. */
    function stripeShows(given: Record<string, Given>) {
      fake.listRefunds.mockImplementation(async pi => {
        const refunds = given[pi].refunds ?? [];
        if (refunds instanceof Error) throw refunds;
        return { object: 'list', data: refunds.map(refund => refundOf(pi, ...refund)), has_more: false };
      });
      fake.listDisputes.mockImplementation(async pi => {
        const disputes = given[pi].disputes ?? [];
        if (disputes instanceof Error) throw disputes;
        return { object: 'list', data: disputes.map(dispute => disputeOf(pi, ...dispute)), has_more: false };
      });
    }
    const start = (pi: string) => `Stripe had already captured card payment ${pi} when the till recorded this sale,`;
    const shows = (pi: string, entries: string) => `${start(pi)} and Stripe shows: ${entries}. Vendure shows the payment as paid in full. Check it in Stripe before you give money back.`;
    const unread = (pi: string, what: string) => `${start(pi)} but its ${what}. Check in Stripe whether money was given back.`;
    async function expectRecorded(result: OrderCreateResult, legs: Array<ReturnType<typeof card>>, notes: string[]) {
      expect(result.status).toBe('applied');
      expect(result).not.toHaveProperty('warnings');
      const order = await orderOf(result);
      expect(order.state).toBe('Delivered');
      expect(order.payments).toHaveLength(legs.length);
      expect(order.payments).toEqual(expect.arrayContaining(legs.map(leg =>
        expect.objectContaining({ state: 'Settled', amount: leg.amountMinor, transactionId: leg.reference }))));
      expect(await privateNotes(result)).toEqual(notes);
    }
    /** Per list the PaymentIntents asked for, and whether the deadline is above 0 and at most the limit: the reads before used some of it (#1302). */
    const lookups = () => [fake.listRefunds.mock.calls, fake.listDisputes.mock.calls].map(calls =>
      (calls as unknown as Array<[string, number]>).map(([pi, deadlineMs]) => [pi, deadlineMs > 0 && deadlineMs <= STRIPE_READ_LIMIT_MS]));
    const oneEach = (...legs: Array<ReturnType<typeof card>>) => Array(2).fill(legs.map(leg => [leg.reference, true]));

    it('(n-A) a held card, the normal sale: no lookup and no note', async () => {
      const leg = card();
      await expectRecorded(await post(sale(leg)), [leg], []);
      expect(lookups()).toEqual([[], []]);
      expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
    });

    const failedOnly: Given = { refunds: [['re_1', 1000, 'failed'], ['re_2', 1000, 'canceled']] };
    it.each<[row: string, given: Given, note?: (pi: string) => string]>([
      ['B: nothing given back', {}],
      ['C: refunded in full', { refunds: [['re_1', 1000]] }, pi => shows(pi, 'refund re_1 of 10.00 EUR (succeeded)')],
      ['D: refunded in part, twice', { refunds: [['re_1', 300], ['re_2', 205, 'pending']] },
        pi => shows(pi, 'refund re_1 of 3.00 EUR (succeeded); refund re_2 of 2.05 EUR (pending)')],
      ['E: disputed', { disputes: [['du_1', 1000]] }, pi => shows(pi, 'dispute du_1 of 10.00 EUR (needs_response)')],
      ['F: only failed and canceled refunds', failedOnly],
      ['G: refunds unreadable', { refunds: new Error('no refunds') }, pi => unread(pi, 'refunds could not be read (no refunds)')],
      ['H: disputes unreadable, one refund', { refunds: [['re_1', 300]], disputes: new Error('no disputes') },
        pi => `${shows(pi, 'refund re_1 of 3.00 EUR (succeeded)')} Its disputes could not be read (no disputes).`],
      ['I: both unreadable', { refunds: new Error('no refunds'), disputes: new Error('no disputes') },
        pi => unread(pi, 'refunds and disputes could not be read (no refunds)')],
      ['M: a refund, and a dispute in a currency without two decimals', { refunds: [['re_1', 300]], disputes: [['du_1', 1650, 'jpy']] },
        pi => shows(pi, "refund re_1 of 3.00 EUR (succeeded); dispute du_1 of 1650 JPY in Stripe's minor units (needs_response)")],
    ])('(n-%s)', async (_row, given, note) => {
      const leg = capturedCard();
      stripeShows({ [leg.reference]: given });
      await expectRecorded(await post(sale(leg)), [leg], note ? [note(leg.reference)] : []);
      expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
      // Rows B and F have no note, so the next test pins their lookups.
      if (note) expect(lookups()).toEqual(oneEach(leg));
    });

    it.each([['B', {}], ['F', failedOnly]])('(n-%s) reads both lists once, with the short deadline', async (_row, given) => {
      const leg = capturedCard();
      stripeShows({ [leg.reference]: given });
      expect((await post(sale(leg))).status).toBe('applied');
      expect(lookups()).toEqual(oneEach(leg));
    });

    it('(n-J) one note with a sentence for each of two captured cards', async () => {
      const first = capturedCard(400), second = capturedCard(600);
      stripeShows({ [first.reference]: { refunds: [['re_1', 400]] }, [second.reference]: { disputes: [['du_1', 655, 'usd']] } });
      await expectRecorded(await post(sale(first, second)), [first, second],
        [`${shows(first.reference, 'refund re_1 of 4.00 EUR (succeeded)')} ${shows(second.reference, 'dispute du_1 of 6.55 USD (needs_response)')}`]);
      expect(lookups()).toEqual(oneEach(first, second));
      expect(fake.capturePaymentIntent).not.toHaveBeenCalled();
    });

    it('(n-K) a replay of the applied sale reads nothing and adds no second note', async () => {
      const leg = capturedCard(), command = sale(leg);
      stripeShows({ [leg.reference]: { refunds: [['re_1', 1000]] } });
      const first = await post(command);
      fake.listRefunds.mockClear(); fake.listDisputes.mockClear();
      expect(await post(command)).toEqual({ ...first, status: 'duplicate' });
      expect(lookups()).toEqual([[], []]);
      await expectRecorded(first, [leg], [shows(leg.reference, 'refund re_1 of 10.00 EUR (succeeded)')]);
    });

    it('(n-L) a sale that rolled back after its capture and was refunded in Stripe', async () => {
      const leg = card(), command = sale(leg), recipe = server.app.get(OrderCreateService);
      stripeShows({ [leg.reference]: { refunds: [['re_1', 1000]] } });
      recipe.testHooks.afterCaptures = async id => {
        if (id !== command.id) return;
        delete recipe.testHooks.afterCaptures;
        throw new Error('late failure');
      };
      vi.stubEnv(TEST_HOOKS_ENV, '1');
      try { await transient(command); } finally { delete recipe.testHooks.afterCaptures; vi.unstubAllEnvs(); }
      expect(lookups()).toEqual([[], []]);
      await expectRecorded(await post(command), [leg], [shows(leg.reference, 'refund re_1 of 10.00 EUR (succeeded)')]);
      expect(lookups()).toEqual(oneEach(leg));
      expect(fake.capturePaymentIntent).toHaveBeenCalledTimes(1);
    });

    it('keeps the secret key out of the note and the one warning, also where the message is cut', async () => {
      const leg = capturedCard(), command = sale(leg), filler = 'x'.repeat(190);
      stripeShows({ [leg.reference]: { refunds: new Error(`${filler}sk_test_order was refused`) } });
      const warn = vi.spyOn(Logger, 'warn');
      const note = unread(leg.reference, `refunds could not be read (${filler}[redacted])`);
      try {
        await expectRecorded(await post(command), [leg], [note]);
        expect(warn.mock.calls.map(([message]) => message).filter(message => message.includes(command.id))).toEqual([`order.create ${command.id}: ${note}`]);
      } finally { warn.mockRestore(); }
    });

    it('turns every failure into text, and says when Stripe lists more', async () => {
      const note = (refunds: StripeRefund[], has_more: boolean) => stripeRecordingNote([{ paymentIntentId: 'pi_1', clientFor: () => ({
        listRefunds: async () => ({ object: 'list', data: refunds, has_more }), listDisputes: async () => ({ object: 'list', data: [], has_more: false }),
      }) as unknown as StripeTerminalClient }], 'EUR');
      expect(await stripeRecordingNote([{ paymentIntentId: 'pi_1', clientFor: () => { throw new Error('bad key'); } }], 'EUR'))
        .toBe(unread('pi_1', 'refunds and disputes could not be read (bad key)'));
      expect(await note([refundOf('pi_1', 're_1', 1), refundOf('pi_1', 're_2', 2)], true))
        .toBe(shows('pi_1', 'refund re_1 of 0.01 EUR (succeeded); refund re_2 of 0.02 EUR (succeeded) and more'));
      expect(await note([refundOf('pi_1', 're_1', 1, 'failed')], true)).toBe(unread('pi_1', 'refunds could not be read (Stripe lists more than 1 refunds)'));
      expect(await note([refundOf('pi_1', 're_1', 1e300)], false)).toBe(unread('pi_1', 'refunds could not be read (minor must be a safe integer)'));
    });

    it.each<[row: string, amount: number, currency: string, note: string]>([
      ['1', 1650, 'jpy', shows('pi_1', "dispute du_1 of 1650 JPY in Stripe's minor units (needs_response)")],
      ['2', 3400, 'kwd', shows('pi_1', "dispute du_1 of 3400 KWD in Stripe's minor units (needs_response)")],
      ['5', 1e300, 'jpy', unread('pi_1', 'disputes could not be read (minor must be a safe integer)')],
      // Stripe sends these two in hundredths, although they have no decimals (docs.stripe.com/currencies, "Special cases").
      ['6', 50000, 'isk', shows('pi_1', 'dispute du_1 of 500.00 ISK (needs_response)')],
      ['7', 50000, 'ugx', shows('pi_1', 'dispute du_1 of 500.00 UGX (needs_response)')],
    ])('(n-N%s) a dispute of %d %s is read in the unit Stripe sends', async (_row, amount, currency, note) => {
      expect(await stripeRecordingNote([{ paymentIntentId: 'pi_1', clientFor: () => ({
        listRefunds: async () => ({ object: 'list', data: [], has_more: false }),
        listDisputes: async () => ({ object: 'list', data: [disputeOf('pi_1', 'du_1', amount, currency)], has_more: false }),
      }) as unknown as StripeTerminalClient }], 'EUR')).toBe(note);
    });

    it('gives up before another sale of the same variant stops waiting for its stock rows', () => {
      const [, seconds] = /^(\d+)s$/.exec(STOCK_LOCK_TIMEOUT)!;
      expect(STRIPE_READ_LIMIT_MS).toBeLessThan(Number(seconds) * 1000);
    });
  });

  describe('one limit for the waits on Stripe while a sale holds its stock rows (#1302)', () => {
    const LIMIT = 800;
    // Room for timers and a busy machine, well below the gaps between the times the rows use.
    const SLACK = 300;
    // Beyond every limit here: a call without a deadline is answered then, and one with a deadline is aborted long before.
    const NEVER = 7_000;
    const UNANSWERED = 'Stripe did not answer in time. This attempt did not charge the card.';
    /** The delay of the nth read of a PaymentIntent in one attempt (1 and 2 are the pre-check's, 3 and 4 the recipe's), and of the lists. */
    type Slow = { read?: (nth: number, pi: string) => number; lists?: number };
    let slow: Slow;
    let calls: Array<{ what: string; pi: string; nth: number; ms: number }>;
    let posts: string[];
    let refunds: StripeRefund[];

    const stripeFetch: FetchLike = async (url, { method, signal }) => {
      const { pathname, searchParams } = new URL(url);
      const [, , resource, id, action] = pathname.split('/');
      const what = [method, resource, action].filter(Boolean).join(' '), pi = id ?? searchParams.get('payment_intent') ?? '';
      const call = { what, pi, nth: calls.filter(other => other.what === what && other.pi === pi).length + 1, ms: 0 };
      calls.push(call);
      if (method === 'POST') posts.push(`${what} ${pi}`);
      const isList = resource === 'refunds' || resource === 'disputes', startedAt = performance.now();
      try { await delay((method === 'POST' ? 0 : isList ? slow.lists : slow.read?.(call.nth, pi)) ?? 0, undefined, { signal }); }
      finally { call.ms = performance.now() - startedAt; }
      const intent = intents.get(pi)!;
      if (action === 'capture') Object.assign(intent, { status: 'succeeded', amount_received: intent.amount, amount_capturable: 0 });
      const body = isList ? { object: 'list', data: resource === 'refunds' ? refunds : [], has_more: false } : structuredClone(intent);
      return { status: 200, json: async () => body };
    };
    const setClient = (client: StripeTerminalClient) => {
      clientFor.mockImplementation(() => client);
      server.app.get(OrderCreateService).clientFor = () => client;
    };
    beforeEach(() => {
      [slow, calls, posts, refunds] = [{}, [], [], []];
      setClient(new StripeTerminalClient('sk_test_order', stripeFetch));
      TallyPosPlugin.options.stripeReadLimitMs = LIMIT;
    });
    afterEach(() => {
      setClient(fake as unknown as StripeTerminalClient);
      delete TallyPosPlugin.options.stripeReadLimitMs;
    });

    const captured = (leg: ReturnType<typeof card>) => {
      Object.assign(intents.get(leg.reference)!, { status: 'succeeded', amount_received: leg.amountMinor, amount_capturable: 0 });
      return leg;
    };
    const capture = (leg: ReturnType<typeof card>) => `POST payment_intents capture ${leg.reference}`;
    const inRecipe = (ms: number) => (nth: number) => nth > 2 ? ms : 0;
    async function send(command: ReturnType<typeof sale>, given: Slow = {}) {
      [slow, calls] = [given, []];
      const response = await request(command);
      return { status: response.status, body: await response.json() };
    }
    /** How long the last attempt waited for the recipe's reads, one after the other, and for the lists, side by side. */
    const waited = () => calls.filter(({ what, nth }) => what === 'GET payment_intents' && nth > 2).reduce((sum, { ms }) => sum + ms, 0)
      + Math.max(0, ...calls.filter(({ what }) => what === 'GET refunds' || what === 'GET disputes').map(({ ms }) => ms));
    const shop = async () => (await connection.rawConnection.query(`SELECT (SELECT count(*)::int FROM payment) AS payments,
      sum("stockOnHand")::int AS "onHand", sum("stockAllocated")::int AS allocated FROM stock_level WHERE "productVariantId" = $1`,
      [decode(variantIds.mug[0])]))[0] as { payments: number; onHand: number; allocated: number };
    const ordersOf = (command: ReturnType<typeof sale>) =>
      connection.rawConnection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } });
    /** The answer is an applied sale with exactly these payments, delivered, and one mug less than `before`. */
    async function expectApplied(answer: Awaited<ReturnType<typeof send>>, command: ReturnType<typeof sale>, before: Awaited<ReturnType<typeof shop>>) {
      expect(answer).toMatchObject({ status: 200, body: { results: [{ status: 'applied' }] } });
      const [result] = answer.body.results as OrderCreateResult[], { payments } = command.payload;
      expect(result).not.toHaveProperty('warnings');
      const order = await orderOf(result);
      expect(order.state).toBe('Delivered');
      expect(order.payments).toHaveLength(payments.length);
      expect(order.payments).toEqual(expect.arrayContaining(payments.map(({ amountMinor, method, reference }) => expect.objectContaining(
        { state: 'Settled', amount: amountMinor, ...(method === 'cash' ? { method: 'tally-pos' } : { method: code, transactionId: reference }) }))));
      expect(await shop()).toEqual({ ...before, payments: before.payments + payments.length, onHand: before.onHand - 1 });
      return result;
    }
    /** Past the limit in a read the sale is undone and nothing moves at Stripe; the till's resend then completes it on the same PaymentIntents. */
    async function expectUndoneThenApplied(command: ReturnType<typeof sale>, given: Slow, held: Array<ReturnType<typeof card>>) {
      const before = await shop(), stripe = structuredClone(intents);
      expect(await send(command, given)).toEqual({ status: 503, body: { code: 'transient', id: command.id, message: UNANSWERED } });
      expect(waited()).toBeLessThan(LIMIT + SLACK);
      expect(await shop()).toEqual(before);
      expect(await ordersOf(command)).toBe(0);
      expect(await stored(command.id)).toBeNull();
      expect(posts).toEqual([]);
      expect(intents).toEqual(stripe);
      const result = await expectApplied(await send(command), command, before);
      expect(await ordersOf(command)).toBe(1);
      // Every POST of both attempts: no new PaymentIntent, no cancel, one capture per held card.
      expect(posts).toEqual(held.map(capture));
      expect(await privateNotes(result)).toEqual([]);
    }
    const unreadNote = (leg: ReturnType<typeof card>) => expect.stringMatching(new RegExp(
      `^Stripe had already captured card payment ${leg.reference} when the till recorded this sale, but its refunds and disputes could not be read \\(`));

    it('(1) one held card, Stripe quick: applied', async () => {
      const leg = card(), command = sale(leg), before = await shop();
      expect(await privateNotes(await expectApplied(await send(command), command, before))).toEqual([]);
      expect(posts).toEqual([capture(leg)]);
    });

    it.each([['2', 'first', 3], ['3', 'second', 4]] as const)('(%s) the %s read under the stock lock is never answered: 503, and the resend completes the sale', async (_row, _which, hung) => {
      const leg = card();
      await expectUndoneThenApplied(sale(leg), { read: nth => nth === hung ? NEVER : 0 }, [leg]);
    });

    it('(4) two held cards, whose four reads are above the limit only together: 503, and the resend completes the sale', async () => {
      const legs = [card(400), card(600)];
      await expectUndoneThenApplied(sale(...legs), { read: inRecipe(350) }, legs);
    });

    it('(5) two held cards, whose four reads stay below the limit together: applied', async () => {
      const legs = [card(400), card(600)], command = sale(...legs), before = await shop();
      await expectApplied(await send(command, { read: inRecipe(100) }), command, before);
      expect(posts).toEqual(legs.map(capture));
    });

    it('(6) cash and one held card that is never answered: 503 without the cash, and the resend completes the sale', async () => {
      const leg = card(650);
      await expectUndoneThenApplied(sale(cash(350), leg), { read: inRecipe(NEVER) }, [leg]);
    });

    it('(7) a captured card whose lists are never answered: applied, and the note says so', async () => {
      const leg = captured(card()), command = sale(leg), before = await shop();
      const result = await expectApplied(await send(command, { lists: NEVER }), command, before);
      expect(posts).toEqual([]);
      expect(await privateNotes(result)).toEqual([unreadNote(leg)]);
    });

    it('(8) as 7 after reads that used most of the limit: the lists get only what is left', async () => {
      const leg = captured(card()), command = sale(leg), before = await shop();
      const result = await expectApplied(await send(command, { read: inRecipe(300), lists: NEVER }), command, before);
      expect(posts).toEqual([]);
      expect(await privateNotes(result)).toEqual([unreadNote(leg)]);
      expect(waited()).toBeLessThan(LIMIT + SLACK);
    });

    it('(9) one captured card, and a held card that is never answered: 503, and the resend captures only the held one', async () => {
      const first = captured(card(400)), second = card(600);
      await expectUndoneThenApplied(sale(first, second), { read: (nth, pi) => pi === second.reference && nth > 2 ? NEVER : 0 }, [second]);
    });

    it('(10) at the default limit, a cash sale of the same product that waits for the stock rows is applied', async () => {
      delete TallyPosPlugin.options.stripeReadLimitMs;
      const leg = captured(card()), before = await shop();
      const cardSale = send(sale(leg), { read: () => 1_200, lists: NEVER });
      // The recipe's first read starts after its stock lock.
      await vi.waitFor(() => expect(calls.some(({ nth }) => nth === 3)).toBe(true), { timeout: 10_000, interval: 10 });
      const cashSale = await request(sale(cash(1000)));
      const answer = await cardSale;
      expect({ status: cashSale.status, body: await cashSale.json() }).toMatchObject({ status: 200, body: { results: [{ status: 'applied' }] } });
      expect(answer).toMatchObject({ status: 200, body: { results: [{ status: 'applied' }] } });
      expect(await privateNotes(answer.body.results[0])).toEqual([unreadNote(leg)]);
      expect(waited()).toBeGreaterThan(3_000 - SLACK);
      expect(waited()).toBeLessThan(3_000 + SLACK);
      expect(await shop()).toEqual({ ...before, payments: before.payments + 2, onHand: before.onHand - 2 });
    });

    it("(11) the pre-check's reads take longer than the limit, the recipe's are quick: applied", async () => {
      const leg = card(), command = sale(leg), before = await shop();
      await expectApplied(await send(command, { read: nth => nth > 2 ? 0 : LIMIT + 100 }), command, before);
      expect(posts).toEqual([capture(leg)]);
    });

    it('(12) only a custom line, so no stock rows, and reads longer than the limit: applied', async () => {
      const leg = card(), before = await shop();
      const custom = orderCommand([{ custom: { name: 'Item', taxStatus: 'none' }, quantity: 1, unitPriceMinor: 1000, ratePpm: 0 }]);
      const command = { ...custom, version: 10, payload: { ...custom.payload, payments: [leg] } };
      // No mug is sold here.
      await expectApplied(await send(command, { read: inRecipe(LIMIT + 100) }), command, { ...before, onHand: before.onHand + 1 });
      expect(posts).toEqual([capture(leg)]);
    });

    it('(13) a pause longer than the limit outside Stripe does not count: the lists are read', async () => {
      const leg = captured(card()), command = sale(leg), before = await shop(), recipe = server.app.get(OrderCreateService);
      refunds = [stripeRefund(leg.reference, 300, 'succeeded')];
      recipe.testObserver = async stage => { if (stage === 'finalPass') await delay(LIMIT + 200); };
      try {
        const result = await expectApplied(await send(command), command, before);
        expect(await privateNotes(result)).toEqual([expect.stringContaining('and Stripe shows: refund re_error of 3.00 EUR (succeeded).')]);
      } finally { recipe.testObserver = undefined; }
    });

    it('(14) with no time left Stripe is not called, and the note says why the lists could not be read', async () => {
      const ctx = {} as RequestContext, reason = "Stripe's answers for this sale took longer than 20 ms together";
      startStripeReadBudget(ctx, 20);
      // A read that fails uses up time like one that answers.
      await expect(withinStripeReadBudget(ctx, async deadlineMs => { await delay(40); throw new Error(`deadline ${deadlineMs}`); })).rejects.toThrow('deadline 20');
      const read = vi.fn(async () => 'answer'), list = vi.fn();
      const refusal = await withinStripeReadBudget(ctx, read).catch(error => error);
      expect(refusal).toBeInstanceOf(StripeRequestError);
      expect(refusal).toMatchObject({ uncertain: true, message: reason });
      expect(read).not.toHaveBeenCalled();
      expect(await stripeRecordingNote([{ paymentIntentId: 'pi_1', clientFor: () => ({ listRefunds: list, listDisputes: list }) as unknown as StripeTerminalClient }], 'EUR', ctx))
        .toBe(`Stripe had already captured card payment pi_1 when the till recorded this sale, but its refunds and disputes could not be read (${reason}). Check in Stripe whether money was given back.`);
      expect(list).not.toHaveBeenCalled();
    });

    it('(14) without a budget a read has no deadline, and each list gets the whole limit', async () => {
      const ctx = {} as RequestContext, list = vi.fn(async () => ({ object: 'list', data: [], has_more: false }));
      expect(await withinStripeReadBudget(ctx, async deadlineMs => deadlineMs)).toBeUndefined();
      expect(await stripeRecordingNote([{ paymentIntentId: 'pi_1', clientFor: () => ({ listRefunds: list, listDisputes: list }) as unknown as StripeTerminalClient }], 'EUR', ctx, 700))
        .toBeUndefined();
      expect(list.mock.calls).toEqual([['pi_1', 700], ['pi_1', 700]]);
    });
  });

  it('(Z, #1276) of two cancels at once of a line an admin added to a till order, the second is refused', async () => {
    const admin = async (query: string, variables: Record<string, unknown>): Promise<any> => {
      const response = await fetch(`${base}/admin-api`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}` }, body: JSON.stringify({ query, variables }) });
      const { data, errors } = await response.json();
      return errors ? { errors: errors.map((error: { message: string }) => error.message) } : Object.values(data)[0];
    };
    // Only a sale whose card is still authorized can be modified, so the capture stays uncertain.
    const leg = await tillLeg(1000);
    fake.capturePaymentIntent.mockImplementationOnce(async () => { fake.retrievePaymentIntent.mockRejectedValueOnce(uncertain()); throw uncertain(); });
    const id = (await post(sale(leg))).serverRefs!.orderId;
    const read = () => admin(`query($id: ID!) { order(id: $id) { state lines { id quantity productVariant { id } customFields { tallyClientLineId } }
      payments { id state } } }`, { id });
    const to = async (state: string) => expect(await admin(`mutation($id: ID!, $state: String!) { transitionOrderToState(id: $id, state: $state) {
      ... on Order { state } ... on OrderStateTransitionError { transitionError } } }`, { id, state })).toEqual({ state });
    const variant = decode(variantIds.beans[0]);
    await connection.rawConnection.query('UPDATE stock_level SET "stockOnHand" = 1000 WHERE "productVariantId" = $1', [variant]);

    await to('Modifying');
    expect(await admin('mutation($input: ModifyOrderInput!) { modifyOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode } } }',
      { input: { dryRun: false, orderId: id, addItems: [{ productVariantId: variantIds.beans[0], quantity: 2 }] } })).toEqual({ state: 'Modifying' });
    await to('ArrangingAdditionalPayment');
    expect(await admin('mutation($input: ManualPaymentInput!) { addManualPaymentToOrder(input: $input) { ... on Order { id } ... on ErrorResult { errorCode } } }',
      { input: { orderId: id, method: 'cash-desk', transactionId: 'added', metadata: {} } })).toEqual({ id });
    await to('PaymentAuthorized');
    const held = (await read()).payments.find((payment: { state: string }) => payment.state === 'Authorized');
    expect(await admin('mutation($id: ID!) { settlePayment(id: $id) { ... on Payment { state } ... on ErrorResult { errorCode } } }', { id: held.id }))
      .toEqual({ state: 'Settled' });
    const { state, lines } = await read();
    expect(state).toBe('PaymentSettled');
    const fulfillment = await admin('mutation($input: FulfillOrderInput!) { addFulfillmentToOrder(input: $input) { ... on Fulfillment { id } ... on ErrorResult { errorCode } } }',
      { input: { lines: lines.map((line: { id: string; quantity: number }) => ({ orderLineId: line.id, quantity: line.quantity })),
        handler: { code: 'manual-fulfillment', arguments: [{ name: 'method', value: 'x' }, { name: 'trackingCode', value: '' }] } } });
    for (const next of ['Shipped', 'Delivered']) {
      expect(await admin(`mutation($id: ID!, $state: String!) { transitionFulfillmentToState(id: $id, state: $state) {
        ... on Fulfillment { state } ... on ErrorResult { errorCode } } }`, { id: fulfillment.id, state: next })).toEqual({ state: next });
    }
    const added = lines.find((line: { productVariant: { id: string } }) => line.productVariant.id === variantIds.beans[0]);
    expect(added.customFields).toEqual({ tallyClientLineId: null });
    const counts = async () => (await connection.rawConnection.query(`SELECT
      (SELECT sum("stockOnHand")::int FROM stock_level WHERE "productVariantId" = $1) AS stock,
      (SELECT coalesce(sum(quantity), 0)::int FROM stock_movement WHERE type = 'CANCELLATION' AND "orderLineId" = $2) AS cancelled`, [variant, decode(added.id)]))[0];
    expect(await counts()).toEqual({ stock: 998, cancelled: 0 });

    // The first cancel is held after its restock, inside its transaction, until the second waits for the order.
    const movements = server.app.get(StockMovementService);
    const original = movements.createCancellationsForOrderLines.bind(movements);
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    // As cancelInService in cancel-restock-race: without the resolver's lock (#1299), so the stock strategy has to refuse.
    const cancel = async () => {
      try {
        const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
        const result = await connection.withTransaction(ctx, tx => server.app.get(OrderService).cancelOrder(tx,
          { orderId: decode(id), lines: [{ orderLineId: decode(added.id), quantity: 2 }] }));
        return isGraphQlErrorResult(result) ? { errorCode: result.errorCode } : { state: result.state };
      } catch (error) { return { errors: [(error as Error).message] }; }
    };
    let spy!: { mockRestore(): void };
    let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
    try {
      const reached = new Promise<void>(resolve => {
        spy = vi.spyOn(movements, 'createCancellationsForOrderLines').mockImplementationOnce(async (...args) => {
          const result = await original(...args);
          resolve();
          await released;
          return result;
        });
      });
      first = cancel();
      await Promise.race([reached, first.then(answer => { throw new Error(`Never held: ${JSON.stringify(answer)}`); })]);
      second = cancel();
      let waiting = false;
      for (let attempt = 0; attempt < 200 && !waiting; attempt++) {
        waiting = (await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND query LIKE 'SELECT "order".%' AND cardinality(pg_blocking_pids(pid)) > 0`)).length > 0;
        if (!waiting) await delay(25);
      }
      expect(waiting).toBe(true);
    } finally {
      release();
      await Promise.allSettled([first, second]);
      spy.mockRestore();
    }
    expect(await counts()).toEqual({ stock: 1000, cancelled: 2 });
    expect(await first).toEqual({ state: 'Delivered' });
    expect(await second).toEqual({ errors: [`Order line ${decode(added.id)}: 2 would go back into stock, but only 0 of it is still out. `
      + 'Nothing was changed; reload the order. If a fulfilment cannot be cancelled, cancel the order instead.'] });
  });
});
