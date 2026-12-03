import { randomUUID } from 'node:crypto';
import { RequestContextService } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
  };
  let base: string, methodEntityId: string, cur: string;
  let channel: { id: string; defaultCurrencyCode: string; availableCurrencyCodes: string[] };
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

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    methodEntityId = await createMethod();
    channel = (await adminClient.query(parse('query { activeChannel { id defaultCurrencyCode availableCurrencyCodes } }'))).activeChannel;
    cur = channel.defaultCurrencyCode;
    seller = await tokenWith(['TallyPosSell']);
    service = server.app.get(TallyTerminalService);
    service.clientFor = () => fake as unknown as StripeTerminalClient;
  });
  afterAll(() => server.destroy());
  beforeEach(() => {
    for (const mock of Object.values(fake)) mock.mockReset();
    service.moneyPrecision = () => 2;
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
    try { expect(await post('collect', { ...leg(), currency: 'JPY' })).toMatchObject({ status: 409, body: { code: 'store_configuration' } }); }
    finally { await setCurrencies(channel.availableCurrencyCodes); }
    service.moneyPrecision = () => 3;
    expect(await post('collect', leg())).toMatchObject({ status: 409, body: { code: 'store_configuration' } });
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
    expect(fake.createPaymentIntent.mock.calls.map(([, key]) => key)).toEqual(Array(2).fill(`tally-collect-${input.clientPaymentId}`));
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
    expect(fake.createPaymentIntent.mock.calls.map(([, key]) => key)).toEqual(Array(3).fill(`tally-collect-${input.clientPaymentId}`));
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
    try {
      for (const result of [await post('collect', leg()), await post('readers', { methodId })]) {
        expect(result).toMatchObject({ status: 409, body: { code: 'store_configuration' } });
        expect(result.text).not.toContain('sk_');
      }
    } finally { service.clientFor = clientFor; }
  });
});
