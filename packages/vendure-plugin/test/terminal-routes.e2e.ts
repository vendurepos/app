import { randomUUID } from 'node:crypto';
import { Logger, RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { STRIPE_INTENT_LOCK_NAMESPACE, STRIPE_TERMINAL_SETUP_REFUSAL } from '../src/service/constants';
import { loggerCtx } from '../src/service/errors';
import { PaymentMethodsService } from '../src/service/payment-methods.service';
import { StripeConfigurationError, StripeRequestError, type StripePaymentIntent, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { TallyTerminalService } from '../src/service/terminal.service';
import { createPluginTestEnvironment } from './env';

describe('the till’s Stripe Terminal routes', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient } = environment;
  const methodId = 'stripe-routes';
  const reader = { object: 'terminal.reader' as const, id: 'tmr_A1', location: 'tml_routes', action: null };
  const pending = { paymentIntentId: 'pi_route1', state: 'pending' };
  const fake = {
    listReaders: vi.fn<StripeTerminalClient['listReaders']>(), retrieveReader: vi.fn<StripeTerminalClient['retrieveReader']>(),
    createPaymentIntent: vi.fn<StripeTerminalClient['createPaymentIntent']>(), retrievePaymentIntent: vi.fn<StripeTerminalClient['retrievePaymentIntent']>(),
    processPaymentIntent: vi.fn<StripeTerminalClient['processPaymentIntent']>(),
    cancelReaderAction: vi.fn<StripeTerminalClient['cancelReaderAction']>(), cancelPaymentIntent: vi.fn<StripeTerminalClient['cancelPaymentIntent']>(),
  };
  let base: string, methodEntityId: string, cur: string;
  let channel: { id: string; defaultCurrencyCode: string; availableCurrencyCodes: string[] };
  let connection: TransactionalConnection;
  let seller: Record<string, string>, service: TallyTerminalService, intent: StripePaymentIntent;

  async function createMethod() {
    const { createPaymentMethod } = await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) {
      createPaymentMethod(input: $input) { id }
    }`), { input: { code: methodId, enabled: true, checker: { code: 'tally-pos', arguments: [] }, handler: { code: 'tally-stripe-terminal',
      arguments: [{ name: 'secretKey', value: 'sk_test_routes' }, { name: 'locationId', value: 'tml_routes' }] },
      translations: [{ languageCode: 'en', name: 'Reader', description: '' }] } });
    return createPaymentMethod.id;
  }
  async function tokenWith(permissions: string[]) {
    const { createRole } = await adminClient.query(parse('mutation Role($input: CreateRoleInput!) { createRole(input: $input) { id } }'),
      { input: { code: `routes-${randomUUID()}`, description: 'Terminal route test', permissions, channelIds: [channel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse('mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }'),
      { input: { firstName: 'Till', lastName: 'Seller', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const login = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") { ... on CurrentUser { id } } }` }) });
    expect((await login.json()).data.login).toMatchObject({ id: expect.any(String) });
    expect(login.headers.get('vendure-auth-token')).toBeTruthy();
    return { Authorization: `Bearer ${login.headers.get('vendure-auth-token')}` };
  }
  async function post(path: string, body: unknown, headers = seller) {
    const response = await fetch(`${base}/tally/v1/terminal/${path}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text };
  }
  const leg = () => ({ methodId, readerId: reader.id, amountMinor: 1250, currency: cur, clientOrderId: randomUUID(), clientPaymentId: randomUUID() });
  const noStripe = () => { for (const mock of Object.values(fake)) expect(mock).not.toHaveBeenCalled(); };
  const action = (status: string, payment_intent: string) => ({ ...reader,
    action: { type: 'process_payment_intent', status, process_payment_intent: { payment_intent } } });
  function mockIntent(overrides: Partial<StripePaymentIntent> = {}) {
    intent = { object: 'payment_intent', id: 'pi_route1', status: 'requires_payment_method', amount: 1500, currency: cur.toLowerCase(),
      amount_capturable: 0, amount_received: 0, metadata: { tally_client_payment_id: randomUUID() }, ...overrides };
    fake.retrievePaymentIntent.mockImplementation(async () => intent);
  }
  const ask = (path: string, overrides = {}) => post(path, { methodId, readerId: 'tmr_A1', paymentIntentId: 'pi_route1',
    clientPaymentId: intent.metadata.tally_client_payment_id, ...overrides });

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    methodEntityId = await createMethod();
    channel = (await adminClient.query(parse('query { activeChannel { id defaultCurrencyCode availableCurrencyCodes } }'))).activeChannel;
    cur = channel.defaultCurrencyCode;
    seller = await tokenWith(['TallyPosSell']);
    service = server.app.get(TallyTerminalService);
    connection = server.app.get(TransactionalConnection);
    service.clientFor = () => fake as unknown as StripeTerminalClient;
  });
  afterAll(() => server.destroy());
  beforeEach(() => {
    for (const mock of Object.values(fake)) mock.mockReset();
    service.moneyPrecision = () => 2;
    service.pollDelayMs = 0;
    service.lockTimeout = '5s';
    fake.cancelPaymentIntent.mockImplementation(async () => ({ ...intent, status: 'canceled' }));
    fake.retrieveReader.mockResolvedValue(reader);
    fake.processPaymentIntent.mockResolvedValue(reader);
    fake.createPaymentIntent.mockImplementation(async ({ amount, currency, metadata }) => {
      intent = { object: 'payment_intent', id: 'pi_route1', status: 'requires_payment_method', amount, currency: currency.toLowerCase(),
        capture_method: 'manual', amount_capturable: 0, amount_received: 0, metadata };
      return intent;
    });
    fake.retrievePaymentIntent.mockImplementation(async () => intent);
  });

  it("lists the method's readers at its location", async () => {
    fake.listReaders.mockResolvedValue({ object: 'list', has_more: false, data: [
      { ...reader, label: 'Front', status: 'online', device_type: 'bbpos_wisepos_e' }, { ...reader, id: 'tmr_B2', label: null, status: 'unknown' },
    ] });
    const { status, body, text } = await post('readers', { methodId });
    expect({ status, body }).toEqual({ status: 200, body: { readers: [
      { id: reader.id, label: 'Front', status: 'online', deviceType: 'bbpos_wisepos_e' },
      { id: 'tmr_B2', label: null, status: null, deviceType: null },
    ] } });
    expect(fake.listReaders.mock.calls).toEqual([['tml_routes']]);
    expect(text).not.toContain('sk_test_routes');
    expect(text).not.toContain('tml_routes');
  });

  it('refuses an unknown, disabled or shared method', async () => {
    for (const code of ['unknown', 'tally-pos']) {
      expect(await post('readers', { methodId: code })).toMatchObject({ status: 404, body: { code: 'unknown_method' } });
    }
    const enable = (enabled: boolean) => adminClient.query(parse(`mutation Update($input: UpdatePaymentMethodInput!) {
      updatePaymentMethod(input: $input) { id }
    }`), { input: { id: methodEntityId, enabled } });
    await enable(false);
    try { expect(await post('readers', { methodId })).toMatchObject({ status: 409, body: { code: 'method_unusable' } }); }
    finally { await enable(true); }
    const methods = server.app.get(PaymentMethodsService);
    const real = await methods.stripeTerminalMethods(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
    const spy = vi.spyOn(methods, 'stripeTerminalMethods').mockResolvedValueOnce(Object.assign([...real], { shared: new Set(['stripe-routes']), held: new Map() }));
    try { expect(await post('readers', { methodId })).toMatchObject({ status: 409, body: { code: 'method_unusable' } }); }
    finally { spy.mockRestore(); }
    noStripe();
  });

  it('refuses a caller with neither TallyPosSell nor CreateOrder', async () => {
    const headers = await tokenWith(['ReadCatalog']);
    expect((await post('readers', { methodId }, headers)).status).toBe(403);
    expect((await post('collect', leg(), headers)).status).toBe(403);
    noStripe();
  });

  it('lets a CreateOrder role use the routes, and refuses status and cancel without a till permission', async () => {
    mockIntent();
    const body = { methodId, readerId: reader.id, paymentIntentId: intent.id, clientPaymentId: intent.metadata.tally_client_payment_id };
    const headers = await tokenWith(['ReadCatalog']);
    expect((await post('status', body, headers)).status).toBe(403);
    expect((await post('cancel', body, headers)).status).toBe(403);
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    fake.listReaders.mockResolvedValueOnce({ object: 'list', has_more: false, data: [] });
    expect((await post('readers', { methodId }, await tokenWith(['CreateOrder']))).status).toBe(200);
  });

  it('rejects a malformed collect without calling Stripe', async () => {
    const valid = leg(), { readerId, ...missing } = valid;
    for (const [input, message] of [
      [{ ...valid, extra: true }, 'unexpected key extra'], [missing, 'missing key readerId'],
      ...[0, 12.5, 100000000].map(amountMinor => [{ ...valid, amountMinor }, 'amountMinor: expected an integer from 1 to 99999999']),
      [{ ...valid, currency: 'eur' }, expect.stringMatching(/^currency: /)], [{ ...valid, readerId: 'rdr_1' }, expect.stringMatching(/^readerId: /)],
      ...['a'.repeat(129), 'a/b'].map(clientPaymentId => [{ ...valid, clientPaymentId }, expect.stringMatching(/^clientPaymentId: /)]),
    ]) expect(await post('collect', input)).toMatchObject({ status: 400, body: { code: 'invalid_payload', message } });
    expect(await post('readers', { methodId, extra: true })).toMatchObject({ status: 400, body: { code: 'invalid_payload', message: 'unexpected key extra' } });
    noStripe();
  });

  it('refuses a currency the channel or Stripe cannot take', async () => {
    const currency = channel.availableCurrencyCodes.includes('CAD') ? 'NZD' : 'CAD';
    expect(await post('collect', { ...leg(), currency })).toMatchObject({ status: 422, body: { code: 'unsupported_currency' } });
    const setCurrencies = async (availableCurrencyCodes: string[]) => {
      const { updateChannel } = await adminClient.query(parse(`mutation Update($input: UpdateChannelInput!) {
        updateChannel(input: $input) { ... on Channel { availableCurrencyCodes } }
      }`), { input: { id: channel.id, availableCurrencyCodes } });
      expect(updateChannel.availableCurrencyCodes).toEqual(availableCurrencyCodes);
    };
    await setCurrencies([...channel.availableCurrencyCodes, 'JPY']);
    const warn = vi.spyOn(Logger, 'warn');
    try {
      const jpy = await post('collect', { ...leg(), currency: 'JPY' });
      expect({ status: jpy.status, body: jpy.body }).toEqual({ status: 409, body: { code: 'store_configuration', message: STRIPE_TERMINAL_SETUP_REFUSAL } });
      expect(warn.mock.calls.filter(([message]) => ['store_configuration', 'currency JPY', 'money precision 2;'].every(part => String(message).includes(part)))).toHaveLength(1);
      service.moneyPrecision = () => 3;
      const precisionThree = await post('collect', leg());
      expect({ status: precisionThree.status, body: precisionThree.body }).toEqual({ status: 409, body: { code: 'store_configuration', message: STRIPE_TERMINAL_SETUP_REFUSAL } });
      expect(warn.mock.calls.filter(([message]) => ['store_configuration', 'money precision 3'].every(part => String(message).includes(part)))).toHaveLength(1);
    } finally { warn.mockRestore(); await setCurrencies(channel.availableCurrencyCodes); }
    noStripe();
  });

  it('creates a manual PaymentIntent and sends it to the reader', async () => {
    const input = leg();
    const { status, body } = await post('collect', input);
    expect({ status, body }).toEqual({ status: 200, body: pending });
    expect(fake.createPaymentIntent.mock.calls).toEqual([[{ amount: 1250, currency: cur, metadata: {
      tally_client_payment_id: input.clientPaymentId, tally_client_order_id: input.clientOrderId } }, `tally-collect-${input.clientPaymentId}`]]);
    expect(fake.retrievePaymentIntent.mock.calls).toEqual([['pi_route1']]);
    expect(fake.retrieveReader.mock.calls).toEqual([['tmr_A1']]);
    expect(fake.processPaymentIntent.mock.calls).toEqual([['tmr_A1', 'pi_route1', expect.stringMatching(new RegExp(`^tally-process-${input.clientPaymentId}-[0-9a-f-]{36}$`))]]);
  });

  it('does not send the payment again while the reader works on it', async () => {
    fake.retrieveReader.mockResolvedValueOnce(action('in_progress', 'pi_route1'));
    expect(await post('collect', leg())).toMatchObject({ status: 200, body: pending });
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('answers pending when another request for the leg sent it first', async () => {
    const input = leg(), busy = new StripeRequestError('busy', 400, 'terminal_reader_busy', false);
    fake.processPaymentIntent.mockRejectedValueOnce(busy);
    fake.retrieveReader.mockResolvedValueOnce(reader).mockResolvedValueOnce(action('in_progress', 'pi_route1'));
    expect(await post('collect', input)).toMatchObject({ status: 200, body: pending });
    expect(fake.retrieveReader).toHaveBeenCalledTimes(2);

    const refused = { status: 409, body: { code: 'reader_busy', paymentIntentId: 'pi_route1' } };
    fake.processPaymentIntent.mockRejectedValueOnce(busy);
    expect(await post('collect', input)).toMatchObject(refused);
    fake.processPaymentIntent.mockClear();
    fake.retrieveReader.mockResolvedValueOnce(action('in_progress', 'pi_other'));
    expect(await post('collect', input)).toMatchObject(refused);
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('answers pending when the re-read after a busy answer shows the card approved', async () => {
    fake.processPaymentIntent.mockRejectedValueOnce(new StripeRequestError('busy', 400, 'terminal_reader_busy', false));
    fake.retrieveReader.mockResolvedValueOnce(reader).mockResolvedValueOnce(action('succeeded', 'pi_route1'));
    expect(await post('collect', leg())).toMatchObject({ status: 200, body: pending });
    expect(fake.retrieveReader).toHaveBeenCalledTimes(2);
  });

  it('answers authorized without the reader once the card is approved', async () => {
    fake.retrievePaymentIntent.mockImplementationOnce(async () => ({ ...intent, status: 'requires_capture' }));
    const { status, body } = await post('collect', leg());
    expect({ status, body }).toEqual({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'authorized' } });
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('sends the same PaymentIntent again after a decline, under a new process key', async () => {
    const input = leg();
    expect(await post('collect', input)).toMatchObject({ status: 200, body: pending });
    fake.retrieveReader.mockResolvedValueOnce(action('failed', 'pi_route1'));
    fake.retrievePaymentIntent.mockImplementationOnce(async () => ({ ...intent, last_payment_error: { code: 'card_declined' } }));
    expect(await post('collect', input)).toMatchObject({ status: 200, body: pending });
    // TallyUI#2466: retries reuse the leg's recorded PaymentIntent.
    expect(fake.createPaymentIntent.mock.calls.map(([, key]) => key)).toEqual([`tally-collect-${input.clientPaymentId}`]);
    const sends = fake.processPaymentIntent.mock.calls;
    expect(sends.map(([, id]) => id)).toEqual(['pi_route1', 'pi_route1']);
    expect(sends[1][2]).not.toBe(sends[0][2]);
  });

  it('refuses a cancelled or captured PaymentIntent', async () => {
    for (const [status, code] of [['canceled', 'payment_cancelled'], ['succeeded', 'already_captured']]) {
      fake.retrievePaymentIntent.mockImplementationOnce(async () => ({ ...intent, status }));
      expect(await post('collect', leg())).toMatchObject({ status: 409, body: { code } });
    }
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('answers pending without the reader while Stripe is processing', async () => {
    fake.retrievePaymentIntent.mockImplementationOnce(async () => ({ ...intent, status: 'processing' }));
    expect(await post('collect', leg())).toMatchObject({ status: 200, body: pending });
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('refuses when the reader is busy or offline', async () => {
    fake.retrieveReader.mockResolvedValueOnce(action('in_progress', 'pi_other'));
    expect(await post('collect', leg())).toMatchObject({ status: 409, body: { code: 'reader_busy' } });
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
    for (const code of ['reader_busy', 'reader_offline']) {
      fake.processPaymentIntent.mockRejectedValueOnce(new StripeRequestError('busy', 400, `terminal_${code}`, false));
      expect(await post('collect', leg())).toMatchObject({ status: 409, body: { code } });
    }
  });

  it('names the PaymentIntent on every Stripe refusal once it exists', async () => {
    fake.processPaymentIntent.mockRejectedValueOnce(new StripeRequestError('offline', 400, 'terminal_reader_offline', false));
    expect(await post('collect', leg())).toMatchObject({
      status: 409, body: { code: 'reader_offline', paymentIntentId: 'pi_route1' },
    });

    fake.processPaymentIntent.mockRejectedValueOnce(new StripeRequestError('invalid', 400, 'parameter_invalid', false));
    expect(await post('collect', leg())).toMatchObject({
      status: 502, body: { code: 'stripe_refused', stripeCode: 'parameter_invalid', paymentIntentId: 'pi_route1' },
    });

    fake.processPaymentIntent.mockRejectedValueOnce(new StripeRequestError('busy', 400, 'terminal_reader_busy', false));
    fake.retrieveReader.mockResolvedValueOnce(reader).mockResolvedValueOnce(action('in_progress', 'pi_other'));
    expect(await post('collect', leg())).toMatchObject({
      status: 409, body: { code: 'reader_busy', paymentIntentId: 'pi_route1' },
    });

    fake.retrievePaymentIntent.mockRejectedValueOnce(new StripeRequestError('invalid', 400, 'parameter_invalid', false));
    expect(await post('collect', leg())).toMatchObject({
      status: 502, body: { code: 'stripe_refused', stripeCode: 'parameter_invalid', paymentIntentId: 'pi_route1' },
    });

    fake.retrieveReader.mockRejectedValueOnce(new StripeRequestError('invalid', 400, 'parameter_invalid', false));
    expect(await post('collect', leg())).toMatchObject({
      status: 502, body: { code: 'stripe_refused', paymentIntentId: 'pi_route1' },
    });

    fake.retrieveReader.mockRejectedValueOnce(new StripeRequestError('offline', 400, 'terminal_reader_offline', false));
    expect(await post('collect', leg())).toMatchObject({
      status: 409, body: { code: 'reader_offline', paymentIntentId: 'pi_route1' },
    });

    const clientFor = service.clientFor;
    service.clientFor = () => { throw new StripeConfigurationError('Stripe secret key must start with sk_ or rk_'); };
    const warn = vi.spyOn(Logger, 'warn');
    try {
      const { status, body } = await post('collect', { ...leg(), paymentIntentId: 'pi_route1' });
      expect({ status, body }).toEqual({
        status: 409, body: { code: 'store_configuration', message: STRIPE_TERMINAL_SETUP_REFUSAL, paymentIntentId: 'pi_route1' },
      });
      expect(warn.mock.calls.filter(([message]) => ['store_configuration', 'PaymentIntent pi_route1', 'Stripe secret key must start with sk_ or rk_'].every(part => String(message).includes(part)))).toHaveLength(1);
    } finally { warn.mockRestore(); service.clientFor = clientFor; }

    mockIntent();
    fake.retrieveReader.mockRejectedValueOnce(new StripeRequestError('busy', 400, 'terminal_reader_busy', false));
    expect(await ask('status')).toMatchObject({
      status: 409, body: { code: 'reader_busy', paymentIntentId: 'pi_route1' },
    });
  });

  it('answers stripe_refused without an id only when the create itself is refused', async () => {
    fake.createPaymentIntent.mockRejectedValueOnce(new StripeRequestError('invalid', 400, 'parameter_invalid', false));
    const { status, body } = await post('collect', leg());
    expect(status).toBe(502);
    expect(body.code).toBe('stripe_refused');
    expect(body).not.toHaveProperty('paymentIntentId');
    expect(fake.retrievePaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it("answers uncertain when Stripe's answer is lost, and the retry converges", async () => {
    const input = leg();
    const uncertain = { code: 'stripe_uncertain', retryable: true,
      message: "Stripe's answer was lost, so the payment may or may not have reached the reader; send the same request again" };
    fake.createPaymentIntent.mockRejectedValueOnce(new StripeRequestError('lost', undefined, undefined, true));
    const create = await post('collect', input);
    expect(create.status).toBe(503);
    expect(create.body).toEqual(uncertain);
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
    fake.processPaymentIntent.mockRejectedValueOnce(new StripeRequestError('timed out', 400, 'terminal_reader_timeout', true));
    const send = await post('collect', input);
    expect(send.status).toBe(503);
    expect(send.body).toEqual({ ...uncertain, paymentIntentId: 'pi_route1' });
    fake.retrieveReader.mockResolvedValueOnce(action('in_progress', 'pi_route1'));
    expect(await post('collect', input)).toMatchObject({ status: 200, body: pending });
    // TallyUI#2466: retries reuse the leg's recorded PaymentIntent.
    expect(fake.createPaymentIntent.mock.calls.map(([, key]) => key)).toEqual(Array(2).fill(`tally-collect-${input.clientPaymentId}`));
    expect(fake.processPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('refuses a payment id reused for another amount', async () => {
    fake.createPaymentIntent.mockRejectedValueOnce(new StripeRequestError('Keys for idempotent requests…', 400, undefined, false, 'idempotency_error'));
    expect(await post('collect', leg())).toMatchObject({ status: 409, body: { code: 'client_payment_id_reused' } });
    expect(fake.retrievePaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('refuses other Stripe errors and a malformed key without exposing them', async () => {
    fake.createPaymentIntent.mockRejectedValueOnce(new StripeRequestError('refused sk_test_routes', 400, 'parameter_invalid_integer', false));
    const { status, body, text } = await post('collect', leg());
    expect({ status, body }).toEqual({ status: 502, body: { code: 'stripe_refused', message: 'Stripe refused the request', stripeCode: 'parameter_invalid_integer' } });
    expect(text).not.toContain('sk_test_routes');
    const clientFor = service.clientFor;
    service.clientFor = () => { throw new StripeConfigurationError('Stripe secret key must start with sk_ or rk_'); };
    const warn = vi.spyOn(Logger, 'warn');
    try {
      for (const result of [await post('collect', leg()), await post('readers', { methodId })]) {
        expect({ status: result.status, body: result.body }).toEqual({ status: 409, body: { code: 'store_configuration', message: STRIPE_TERMINAL_SETUP_REFUSAL } });
        expect(result.text).not.toContain('sk_');
      }
      const causes = warn.mock.calls.map(([message]) => String(message)).filter(message => message.includes('Stripe secret key must start with sk_ or rk_'));
      expect(causes).toHaveLength(2);
      expect(causes.some(message => message.includes('PaymentIntent'))).toBe(false);
    } finally { warn.mockRestore(); service.clientFor = clientFor; }
  });

  it('(#1081) logs the cause of a stripe_refused answer and leaves the answer unchanged', async () => {
    const warn = vi.spyOn(Logger, 'warn');
    const refusedWarnings = () => warn.mock.calls.filter(([message]) => String(message).includes('stripe_refused'));
    try {
      fake.createPaymentIntent.mockRejectedValueOnce(new StripeRequestError('No such location: tml_x', 404, 'resource_missing', false, 'invalid_request_error', 'req_route1081a'));
      const create = await post('collect', leg());
      expect({ status: create.status, body: create.body }).toEqual({ status: 502, body: { code: 'stripe_refused', message: 'Stripe refused the request', stripeCode: 'resource_missing' } });
      expect(refusedWarnings()).toHaveLength(1);
      expect(refusedWarnings()[0][1]).toBe(loggerCtx);
      const createMessage = String(refusedWarnings()[0][0]);
      for (const part of ['stripe_refused', 'Stripe answered 404', 'code resource_missing', 'req_route1081a', 'No such location']) expect(createMessage).toContain(part);
      expect(createMessage).not.toContain('PaymentIntent');

      fake.processPaymentIntent.mockRejectedValueOnce(new StripeRequestError('Your card was declined.', 402, 'card_declined', false, 'card_error', 'req_route1081b'));
      const process = await post('collect', leg());
      expect({ status: process.status, body: process.body }).toEqual({ status: 502, body: { code: 'stripe_refused', message: 'Stripe refused the request', stripeCode: 'card_declined', paymentIntentId: 'pi_route1' } });
      expect(refusedWarnings()).toHaveLength(2);
      expect(refusedWarnings()[1][1]).toBe(loggerCtx);
      const processMessage = String(refusedWarnings()[1][0]);
      for (const part of ['stripe_refused', 'PaymentIntent pi_route1', 'Stripe answered 402', 'code card_declined', 'req_route1081b', 'Your card was declined.']) expect(processMessage).toContain(part);

      const beforeOffline = refusedWarnings().length;
      fake.processPaymentIntent.mockRejectedValueOnce(new StripeRequestError('offline', 400, 'terminal_reader_offline', false));
      expect(await post('collect', leg())).toMatchObject({ status: 409, body: { code: 'reader_offline' } });
      expect(refusedWarnings()).toHaveLength(beforeOffline);
    } finally { warn.mockRestore(); }
  });

  it('(Y2b) answers 409 store_configuration when Stripe refuses the key with 401 or 403, on every route', async () => {
    const setup = { code: 'store_configuration', message: STRIPE_TERMINAL_SETUP_REFUSAL };
    const setupWithIntent = { ...setup, paymentIntentId: 'pi_route1' };
    const invalidKey = 'Invalid API Key provided: sk_test_****y2b1';
    const warn = vi.spyOn(Logger, 'warn');
    try {
      mockIntent({ status: 'requires_payment_method' });
      for (const [mock, request, stripeStatus, code, requestId, message, expectedBody] of [
        [fake.listReaders, () => post('readers', { methodId }), 401, undefined, 'req_y2b_readers', invalidKey, setup],
        [fake.createPaymentIntent, () => post('collect', leg()), 401, undefined, 'req_y2b_create', invalidKey, setup],
        [fake.processPaymentIntent, () => post('collect', leg()), 403, 'secret_key_required', 'req_y2b_process', 'restricted key', setupWithIntent],
        [fake.retrievePaymentIntent, () => ask('status'), 403, 'secret_key_required', 'req_y2b_status', 'restricted key', setupWithIntent],
        [fake.cancelPaymentIntent, () => ask('cancel'), 401, undefined, 'req_y2b_cancel', invalidKey, setupWithIntent],
      ] as const) {
        warn.mockClear();
        mock.mockRejectedValueOnce(new StripeRequestError(message, stripeStatus, code, false, 'invalid_request_error', requestId));
        const { status, body, text } = await request();
        expect({ status, body }).toEqual({ status: 409, body: expectedBody });
        expect(text).not.toContain('sk_test');
        expect(warn.mock.calls).toHaveLength(1);
        const [warning, context] = warn.mock.calls[0];
        expect(context).toBe(loggerCtx);
        for (const part of ['store_configuration', `Stripe answered ${stripeStatus}`, `code ${code ?? 'none'}`, requestId, message]) expect(warning).toContain(part);
        if ('paymentIntentId' in expectedBody) expect(warning).toContain('PaymentIntent pi_route1');
        expect(warning).not.toContain('stripe_refused');
      }
    } finally { warn.mockRestore(); }
  });

  const stripeRefused = { code: 'stripe_refused', message: 'Stripe refused the request' };
  const stripeUncertain = { status: 503, body: { code: 'stripe_uncertain', retryable: true,
    message: "Stripe's answer was lost, so the payment may or may not have reached the reader; send the same request again" } };
  it.each([
    ['402 card_declined', fake.createPaymentIntent, 402, 'card_declined', false, { status: 502, body: { ...stripeRefused, stripeCode: 'card_declined' } }],
    ['404 resource_missing', fake.createPaymentIntent, 404, 'resource_missing', false, { status: 502, body: { ...stripeRefused, stripeCode: 'resource_missing' } }],
    ['400 without a code', fake.createPaymentIntent, 400, undefined, false, { status: 502, body: { ...stripeRefused, stripeCode: null } }],
    ['429 rate_limit', fake.createPaymentIntent, 429, 'rate_limit', true, stripeUncertain],
    ['500 without a code', fake.createPaymentIntent, 500, undefined, true, stripeUncertain],
    ['no status, uncertain', fake.createPaymentIntent, undefined, undefined, true, stripeUncertain],
    ['no status, not uncertain', fake.createPaymentIntent, undefined, undefined, false, { status: 502, body: { ...stripeRefused, stripeCode: null } }],
    ['401 marked uncertain (precedence)', fake.createPaymentIntent, 401, undefined, true, stripeUncertain],
    ['403 terminal_reader_offline', fake.processPaymentIntent, 403, 'terminal_reader_offline', false,
      { status: 409, body: { code: 'reader_offline', message: 'The reader is offline', paymentIntentId: 'pi_route1' } }],
  ] as const)('(Y2b) leaves every neighbouring Stripe answer unchanged: %s', async (label, mock, stripeStatus, code, uncertain, expected) => {
    mock.mockRejectedValueOnce(new StripeRequestError(label, stripeStatus, code, uncertain));
    const { status, body } = await post('collect', leg());
    expect({ status, body }).toEqual(expected);
  });

  it('(r1) reuses the named PaymentIntent and sends it to the reader', async () => {
    const input = { ...leg(), paymentIntentId: 'pi_route1' };
    mockIntent({ metadata: { tally_client_payment_id: input.clientPaymentId }, amount: input.amountMinor, currency: input.currency.toLowerCase() });
    const { status, body } = await post('collect', input);
    expect({ status, body }).toEqual({ status: 200, body: pending });
    expect(fake.createPaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrievePaymentIntent.mock.calls).toEqual([['pi_route1']]);
    expect(fake.processPaymentIntent.mock.calls).toEqual([['tmr_A1', 'pi_route1', expect.stringMatching(
      new RegExp(`^tally-process-${input.clientPaymentId}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`))]]);
  });

  it("(r2) answers from the named PaymentIntent's status without creating one", async () => {
    const input = { ...leg(), paymentIntentId: 'pi_route1' };
    for (const status of ['requires_capture', 'processing', 'requires_confirmation', 'requires_action']) {
      mockIntent({ status, metadata: { tally_client_payment_id: input.clientPaymentId }, amount: input.amountMinor });
      expect(await post('collect', input)).toMatchObject({ status: 200, body: {
        paymentIntentId: input.paymentIntentId, state: status === 'requires_capture' ? 'authorized' : 'pending',
      } });
    }
    expect(fake.createPaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('(r3) refuses a named PaymentIntent of another leg, amount or currency', async () => {
    const input = { ...leg(), paymentIntentId: 'pi_route1' };
    mockIntent({ metadata: { tally_client_payment_id: randomUUID() }, amount: input.amountMinor });
    const unknown = await post('collect', input);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ code: 'unknown_payment', message: 'No payment with this id belongs to this leg' });
    mockIntent({ metadata: {}, amount: input.amountMinor });
    const emptyMetadata = await post('collect', input);
    expect(emptyMetadata.status).toBe(404);
    expect(emptyMetadata.body).toEqual({ code: 'unknown_payment', message: 'No payment with this id belongs to this leg' });
    mockIntent({ amount: input.amountMinor });
    delete (intent as Partial<StripePaymentIntent>).metadata;
    const missingMetadata = await post('collect', input);
    expect(missingMetadata.status).toBe(404);
    expect(missingMetadata.body).toEqual({ code: 'unknown_payment', message: 'No payment with this id belongs to this leg' });
    const currency = channel.availableCurrencyCodes.find(code => code !== cur) ?? (cur === 'EUR' ? 'USD' : 'EUR');
    for (const mismatch of [{ amount: input.amountMinor + 1 }, { currency: currency.toLowerCase() }]) {
      mockIntent({ metadata: { tally_client_payment_id: input.clientPaymentId }, amount: input.amountMinor, ...mismatch });
      expect(await post('collect', input)).toMatchObject({ status: 409, body: { code: 'client_payment_id_reused', paymentIntentId: input.paymentIntentId } });
    }
    expect(fake.createPaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('(r4) refuses a named PaymentIntent that is cancelled or captured', async () => {
    const input = { ...leg(), paymentIntentId: 'pi_route1' };
    for (const [status, code] of [['canceled', 'payment_cancelled'], ['succeeded', 'already_captured']]) {
      mockIntent({ status, metadata: { tally_client_payment_id: input.clientPaymentId }, amount: input.amountMinor });
      expect(await post('collect', input)).toMatchObject({ status: 409, body: { code, paymentIntentId: input.paymentIntentId } });
    }
    expect(fake.createPaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('(r5) maps a missing or failing named PaymentIntent', async () => {
    const input = { ...leg(), paymentIntentId: 'pi_route1' };
    fake.retrievePaymentIntent.mockRejectedValueOnce(new StripeRequestError('missing', 404, 'resource_missing', false));
    const missing = await post('collect', input);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ code: 'unknown_payment', message: 'No payment with this id belongs to this leg' });
    fake.retrievePaymentIntent.mockRejectedValueOnce(new StripeRequestError('lost', undefined, undefined, true));
    expect(await post('collect', input)).toMatchObject({ status: 503, body: { code: 'stripe_uncertain', retryable: true, paymentIntentId: input.paymentIntentId } });
    expect(fake.createPaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('(r6) rejects a malformed paymentIntentId on collect without calling Stripe', async () => {
    const input = leg();
    for (const paymentIntentId of ['nope', 42]) {
      expect(await post('collect', { ...input, paymentIntentId })).toMatchObject({ status: 400,
        body: { code: 'invalid_payload', message: 'paymentIntentId: expected a Stripe PaymentIntent id' } });
    }
    expect(await post('collect', { ...input, paymentIntentId: 'pi_route1', extra: true })).toMatchObject({ status: 400,
      body: { code: 'invalid_payload', message: 'unexpected key extra' } });
    noStripe();
  });

  it('rejects a malformed status or cancel without calling Stripe', async () => {
    mockIntent();
    for (const route of ['status', 'cancel']) {
      for (const overrides of [{ extra: true }, { paymentIntentId: undefined }, { paymentIntentId: 'ch_1' }, { readerId: 'rdr_1' }]) {
        expect(await ask(route, overrides)).toMatchObject({ status: 400, body: { code: 'invalid_payload' } });
      }
    }
    noStripe();
  });

  it('refuses a reader at another location, but still cancels the payment', async () => {
    mockIntent();
    fake.retrieveReader.mockResolvedValue({ ...action('in_progress', 'pi_route1'), location: 'tml_other' });
    const refused = { status: 404, body: { code: 'unknown_reader' } };
    expect(await post('collect', { ...leg(), clientPaymentId: intent.metadata.tally_client_payment_id }))
      .toMatchObject({ ...refused, body: { ...refused.body, paymentIntentId: 'pi_route1' } });
    expect(await ask('status')).toMatchObject(refused);
    expect(await ask('cancel')).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
    expect(fake.cancelReaderAction).not.toHaveBeenCalled();
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it("never reads out or cancels another leg's PaymentIntent", async () => {
    mockIntent();
    for (const route of ['status', 'cancel']) {
      const refused = { status: 404, body: { code: 'unknown_payment' } };
      expect(await ask(route, { clientPaymentId: randomUUID() })).toMatchObject(refused);
      fake.retrievePaymentIntent.mockRejectedValueOnce(new StripeRequestError('No such payment_intent', 404, 'resource_missing', false));
      expect(await ask(route)).toMatchObject(refused);
    }
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.cancelReaderAction).not.toHaveBeenCalled();
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it('reports an approved card with its brand and last 4', async () => {
    mockIntent({ status: 'requires_capture', amount_capturable: 1250,
      latest_charge: { payment_method_details: { card_present: { brand: 'visa', last4: '4242' } } } });
    const { status, body } = await ask('status');
    expect({ status, body }).toEqual({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'authorized', amountMinor: 1250,
      currency: cur, brand: 'visa', last4: '4242' } });
    intent.latest_charge = 'ch_1';
    expect(await ask('status')).toMatchObject({ status: 200, body: { ...body, brand: null, last4: null } });
    expect(fake.retrieveReader).not.toHaveBeenCalled();
  });

  it('reports a decline, and a retry in progress as pending', async () => {
    mockIntent();
    const failed = action('failed', 'pi_route1');
    fake.retrieveReader.mockResolvedValueOnce({ ...failed, action: { ...failed.action, failure_code: 'card_declined' } });
    intent.last_payment_error = { code: 'card_declined', decline_code: 'insufficient_funds' };
    expect(await ask('status')).toMatchObject({ status: 200, body: { state: 'declined', failureReason: 'card_declined' } });
    expect(await ask('status')).toMatchObject({ status: 200, body: { state: 'declined', failureReason: 'insufficient_funds' } });
    fake.retrieveReader.mockResolvedValueOnce(action('in_progress', 'pi_route1'));
    expect(await ask('status')).toMatchObject({ status: 200, body: { ...pending, amountMinor: intent.amount, currency: cur } });
    intent.last_payment_error = null;
    expect(await ask('status')).toMatchObject({ status: 200, body: { ...pending, amountMinor: intent.amount, currency: cur } });
  });

  it('does not report an approval in flight as a decline, or send it again', async () => {
    mockIntent({ last_payment_error: { code: 'card_declined' } });
    fake.retrieveReader.mockResolvedValue(action('succeeded', 'pi_route1'));
    expect(await ask('status')).toMatchObject({ status: 200, body: pending });
    fake.createPaymentIntent.mockResolvedValueOnce(intent);
    expect(await post('collect', { ...leg(), clientPaymentId: intent.metadata.tally_client_payment_id })).toMatchObject({ status: 200, body: pending });
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('falls back to the decline code Stripe gives', async () => {
    mockIntent({ last_payment_error: { code: 'expired_card' } });
    expect(await ask('status')).toMatchObject({ status: 200, body: { state: 'declined', failureReason: 'expired_card' } });
  });

  it('reports a captured PaymentIntent as authorized, and cancelled and processing ones, without the reader (#1143)', async () => {
    mockIntent({ status: 'succeeded', amount_received: 1250 });
    expect(await ask('status')).toMatchObject({ status: 200, body: { state: 'authorized', amountMinor: 1250, currency: cur, brand: null, last4: null } });
    for (const [status, state] of [['canceled', 'cancelled'], ['processing', 'pending']]) {
      intent.status = status;
      expect(await ask('status')).toMatchObject({ status: 200, body: { state, amountMinor: intent.amount, currency: cur } });
    }
    expect(fake.retrieveReader).not.toHaveBeenCalled();
  });

  it('stops the reader, then cancels the PaymentIntent', async () => {
    mockIntent();
    fake.retrieveReader.mockResolvedValue(action('in_progress', 'pi_route1'));
    fake.cancelReaderAction.mockResolvedValue(reader);
    const { status, body } = await ask('cancel');
    expect({ status, body }).toEqual({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    expect(fake.cancelReaderAction.mock.calls).toEqual([['tmr_A1']]);
    expect(fake.cancelPaymentIntent.mock.calls).toEqual([['pi_route1', expect.stringMatching(/^tally-cancel-pi_route1-[0-9a-f-]{36}$/)]]);
    expect(fake.cancelReaderAction.mock.invocationCallOrder[0]).toBeLessThan(fake.cancelPaymentIntent.mock.invocationCallOrder[0]);
    expect(await ask('cancel')).toMatchObject({ status, body });
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(2);
    expect(fake.cancelPaymentIntent.mock.calls[1][1]).not.toBe(fake.cancelPaymentIntent.mock.calls[0][1]);
  });

  it('waits out an authorisation before cancelling, and asks for a retry if it does not end', async () => {
    mockIntent();
    const working = action('in_progress', 'pi_route1');
    fake.cancelReaderAction.mockRejectedValue(new StripeRequestError('busy', 400, 'terminal_reader_busy', false));
    fake.retrieveReader.mockResolvedValueOnce(working).mockResolvedValueOnce(working).mockResolvedValueOnce(working).mockResolvedValueOnce(reader);
    expect(await ask('cancel')).toMatchObject({ status: 200, body: { state: 'cancelled' } });
    expect(fake.retrieveReader).toHaveBeenCalledTimes(4);
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
    expect(fake.retrieveReader.mock.invocationCallOrder[3]).toBeLessThan(fake.cancelPaymentIntent.mock.invocationCallOrder[0]);
    fake.retrieveReader.mockClear().mockResolvedValue(working);
    fake.cancelPaymentIntent.mockClear();
    expect(await ask('cancel')).toMatchObject({ status: 503, body: { code: 'stripe_uncertain', retryable: true, paymentIntentId: 'pi_route1' } });
    expect(fake.retrieveReader).toHaveBeenCalledTimes(1 + 5);
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("releases an approved card's hold", async () => {
    mockIntent({ status: 'requires_capture', amount_capturable: 1250 });
    expect(await ask('cancel')).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
    expect(fake.cancelReaderAction).not.toHaveBeenCalled();
  });

  it('releases a hold when the reader moved, vanished or cannot be read', async () => {
    fake.retrieveReader.mockResolvedValueOnce({ ...reader, location: 'tml_other' })
      .mockRejectedValueOnce(new StripeRequestError('No such reader', 404, 'resource_missing', false))
      .mockRejectedValueOnce(new StripeRequestError('lost', undefined, undefined, true));
    for (let attempt = 0; attempt < 3; attempt++) {
      mockIntent({ status: 'requires_capture', amount_capturable: 1250 });
      expect(await ask('cancel')).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    }
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(3);
    expect(fake.cancelReaderAction).not.toHaveBeenCalled();
  });

  it('goes on to the cancel when the reader moves mid-authorisation', async () => {
    mockIntent();
    const working = action('in_progress', 'pi_route1');
    fake.retrieveReader.mockResolvedValueOnce(working).mockResolvedValueOnce({ ...working, location: 'tml_other' });
    fake.cancelReaderAction.mockRejectedValueOnce(new StripeRequestError('busy', 400, 'terminal_reader_busy', false));
    expect(await ask('cancel')).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    expect(fake.retrieveReader).toHaveBeenCalledTimes(2);
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('cancels the payment when the reader cannot be stopped', async () => {
    mockIntent();
    fake.retrieveReader.mockResolvedValue(action('in_progress', 'pi_route1'));
    fake.cancelReaderAction.mockRejectedValueOnce(new StripeRequestError('offline', 400, 'terminal_reader_offline', false));
    expect(await ask('cancel')).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    expect(fake.retrieveReader).toHaveBeenCalledTimes(1);
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('waits for a sale recording the payment before cancelling it', async () => {
    mockIntent({ status: 'requires_capture', amount_capturable: 1500 });
    const runner = connection.rawConnection.createQueryRunner();
    await runner.startTransaction();
    let cancel: ReturnType<typeof ask>;
    try {
      await runner.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, 'pi_route1']);
      cancel = ask('cancel');
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const [{ n }] = await connection.rawConnection.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (n >= 1) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(waiting).toBe(true);
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    expect(await cancel).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('asks for a retry when a sale holds the payment too long', async () => {
    service.lockTimeout = '100ms';
    mockIntent();
    const runner = connection.rawConnection.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, 'pi_route1']);
      expect(await ask('cancel')).toMatchObject({ status: 503, body: { code: 'payment_busy', retryable: true, paymentIntentId: 'pi_route1' } });
      expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('does not cancel a captured or already cancelled payment', async () => {
    mockIntent({ status: 'succeeded' });
    expect(await ask('cancel')).toMatchObject({ status: 409, body: { code: 'already_captured', paymentIntentId: 'pi_route1' } });
    intent.status = 'canceled';
    expect(await ask('cancel')).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    expect(fake.retrieveReader).not.toHaveBeenCalled();
    expect(fake.cancelReaderAction).not.toHaveBeenCalled();
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("lets Stripe's state decide when the cancel fails", async () => {
    mockIntent();
    const unexpected = new StripeRequestError('unexpected', 400, 'payment_intent_unexpected_state', false);
    for (const [error, reread, expected] of [
      [unexpected, 'canceled', { status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } }],
      [unexpected, 'succeeded', { status: 409, body: { code: 'already_captured' } }],
      [new StripeRequestError('lost', undefined, undefined, true), 'requires_payment_method',
        { status: 503, body: { code: 'stripe_uncertain', retryable: true, paymentIntentId: 'pi_route1' } }],
      [new StripeRequestError('invalid', 400, 'parameter_invalid', false), 'requires_payment_method',
        { status: 502, body: { code: 'stripe_refused', stripeCode: 'parameter_invalid', paymentIntentId: 'pi_route1' } }],
    ] as const) {
      fake.cancelPaymentIntent.mockRejectedValueOnce(error);
      fake.retrievePaymentIntent.mockResolvedValueOnce(intent).mockResolvedValueOnce({ ...intent, status: reread });
      expect(await ask('cancel')).toMatchObject(expected);
    }
  });

  it('leaves a reader busy with another payment alone', async () => {
    mockIntent();
    fake.retrieveReader.mockResolvedValue(action('in_progress', 'pi_other'));
    expect(await ask('cancel')).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_route1', state: 'cancelled' } });
    expect(fake.cancelReaderAction).not.toHaveBeenCalled();
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('asks for a retry when Stripe does not report the cancel', async () => {
    mockIntent();
    fake.cancelPaymentIntent.mockResolvedValueOnce({ ...intent, status: 'requires_payment_method' });
    const { status, body } = await ask('cancel');
    expect({ status, body }).toEqual({ status: 503, body: {
      code: 'stripe_uncertain', message: "Stripe's answer was lost, so the payment may or may not have reached the reader; send the same request again",
      retryable: true, paymentIntentId: 'pi_route1',
    } });
    expect(fake.cancelPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('/info lists the Stripe Terminal method after the Tally methods, with a server capture block and no readers, without calling Stripe', async () => {
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) {
      createPaymentMethod(input: $input) { id }
    }`), { input: { code: 'card-terminal', enabled: true, checker: { code: 'tally-pos', arguments: [] },
      handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
      translations: [{ languageCode: 'en', name: 'Card terminal', description: '' }] } });
    await adminClient.query(parse(`mutation Update($input: UpdatePaymentMethodInput!) {
      updatePaymentMethod(input: $input) { id }
    }`), { input: { id: methodEntityId, checker: { code: 'tally-pos', arguments: [] } } });
    const rows = await server.app.get(PaymentMethodsService).stripeTerminalMethods(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
    expect(rows.find(method => method.code === methodId)?.checker?.code).toBe('tally-pos');
    const response = await fetch(`${base}/tally/v1/info`, { headers: seller });
    expect(response.status).toBe(200);
    const text = await response.text();
    const { paymentMethods } = JSON.parse(text);
    expect(paymentMethods.map((method: { code: string }) => method.code).slice(-2)).toEqual(['card-terminal', methodId]);
    expect(paymentMethods.at(-1)).toEqual({ code: methodId, name: 'Reader', kind: 'card', capture: {
      mode: 'server', provider: 'stripe_terminal', hardware: { discovery: 'server', readers: [], defaultReader: null, lockToDefault: false },
    } });
    expect(paymentMethods.filter((method: { code: string }) => method.code === methodId)).toHaveLength(1);
    expect(text).not.toContain('sk_test_routes');
    expect(text).not.toContain('tml_routes');
    noStripe();
  });

  it('/info leaves out a disabled or shared Stripe Terminal method', async () => {
    const enable = (enabled: boolean) => adminClient.query(parse(`mutation Update($input: UpdatePaymentMethodInput!) {
      updatePaymentMethod(input: $input) { id }
    }`), { input: { id: methodEntityId, enabled } });
    await enable(false);
    try {
      const response = await fetch(`${base}/tally/v1/info`, { headers: seller });
      expect(response.status).toBe(200);
      expect((await response.json()).paymentMethods).not.toContainEqual(expect.objectContaining({ code: methodId }));
    } finally { await enable(true); }
    const methods = server.app.get(PaymentMethodsService);
    const real = await methods.stripeTerminalMethods(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
    const spy = vi.spyOn(methods, 'stripeTerminalMethods').mockResolvedValueOnce(Object.assign([...real], { shared: new Set([methodId]), held: real.held }));
    try {
      const response = await fetch(`${base}/tally/v1/info`, { headers: seller });
      expect(response.status).toBe(200);
      expect((await response.json()).paymentMethods).not.toContainEqual(expect.objectContaining({ code: methodId }));
    } finally { spy.mockRestore(); }
    noStripe();
  });

  it('/info leaves out a Stripe Terminal method whose checker is not the Tally one', async () => {
    const methods = server.app.get(PaymentMethodsService);
    const real = await methods.stripeTerminalMethods(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
    const rows = real.map(method => method.code === methodId
      ? Object.assign(Object.create(Object.getPrototypeOf(method)), method, { checker: { code: 'never-eligible', args: [] } }) : method);
    const spy = vi.spyOn(methods, 'stripeTerminalMethods').mockResolvedValueOnce(Object.assign(rows, { shared: real.shared, held: real.held }));
    try {
      const response = await fetch(`${base}/tally/v1/info`, { headers: seller });
      expect(response.status).toBe(200);
      expect((await response.json()).paymentMethods).not.toContainEqual(expect.objectContaining({ code: methodId }));
    } finally { spy.mockRestore(); }
  });

  it('/info never lists a Stripe Terminal method coded tally-pos', async () => {
    const methods = server.app.get(PaymentMethodsService);
    const real = await methods.stripeTerminalMethods(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
    const rows = real.map(method => method.code === methodId
      ? Object.assign(Object.create(Object.getPrototypeOf(method)), method, { code: 'tally-pos' }) : method);
    const spy = vi.spyOn(methods, 'stripeTerminalMethods').mockResolvedValueOnce(Object.assign(rows, { shared: real.shared, held: real.held }));
    try {
      const response = await fetch(`${base}/tally/v1/info`, { headers: seller });
      expect(response.status).toBe(200);
      expect((await response.json()).paymentMethods.some((method: object) => 'capture' in method)).toBe(false);
      expect(spy).toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});
