import { randomUUID } from 'node:crypto';
import { TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeRequestError, type StripePaymentIntent, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { TallyTerminalService } from '../src/service/terminal.service';
import { createPluginTestEnvironment } from './env';

describe('finding a Stripe Terminal leg', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, decode } = environment;
  const methodId = 'stripe-find';
  const reader = { object: 'terminal.reader' as const, id: 'tmr_A1', location: 'tml_routes', action: null };
  const fake = {
    listReaders: vi.fn<StripeTerminalClient['listReaders']>(), retrieveReader: vi.fn<StripeTerminalClient['retrieveReader']>(),
    createPaymentIntent: vi.fn<StripeTerminalClient['createPaymentIntent']>(), retrievePaymentIntent: vi.fn<StripeTerminalClient['retrievePaymentIntent']>(),
    processPaymentIntent: vi.fn<StripeTerminalClient['processPaymentIntent']>(),
    cancelReaderAction: vi.fn<StripeTerminalClient['cancelReaderAction']>(), cancelPaymentIntent: vi.fn<StripeTerminalClient['cancelPaymentIntent']>(),
  };
  let base: string, cur: string, channel: { id: string; defaultCurrencyCode: string };
  let connection: TransactionalConnection, seller: Record<string, string>, intent: StripePaymentIntent;
  let intentId: string;

  async function tokenWith(permissions: string[], channelId = channel.id, headers: Record<string, string> = {}) {
    const { createRole } = await adminClient.query(parse('mutation Role($input: CreateRoleInput!) { createRole(input: $input) { id } }'),
      { input: { code: `find-${randomUUID()}`, description: 'Terminal find test', permissions, channelIds: [channelId] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse('mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }'),
      { input: { firstName: 'Till', lastName: 'Seller', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const login = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") { ... on CurrentUser { id } } }` }) });
    expect((await login.json()).data.login).toMatchObject({ id: expect.any(String) });
    expect(login.headers.get('vendure-auth-token')).toBeTruthy();
    return { Authorization: `Bearer ${login.headers.get('vendure-auth-token')}`, ...headers };
  }
  async function post(path: string, body: unknown, headers = seller) {
    const response = await fetch(`${base}/tally/v1/terminal/${path}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const leg = () => ({ methodId, readerId: reader.id, amountMinor: 1250, currency: cur, clientOrderId: randomUUID(), clientPaymentId: randomUUID() });
  const find = ({ clientPaymentId }: ReturnType<typeof leg>, headers = seller) => post('find', { clientPaymentId }, headers);
  const rows = (clientPaymentId: string, channelId = channel.id) => connection.rawConnection.query(
    `SELECT state, "paymentIntentId" FROM tally_terminal_leg WHERE "channelId" = $1 AND "clientPaymentId" = $2`, [decode(channelId), clientPaymentId]);
  const noStripe = () => { for (const mock of Object.values(fake)) expect(mock).not.toHaveBeenCalled(); };
  const unknown = { status: 404, body: { code: 'unknown_payment' } }, closed = { status: 409, body: { code: 'payment_cancelled' } };
  const lost = new StripeRequestError('lost', undefined, undefined, true);

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`),
      { input: { code: methodId, enabled: true, checker: { code: 'tally-pos', arguments: [] }, handler: { code: 'tally-stripe-terminal',
        arguments: [{ name: 'secretKey', value: 'sk_test_routes' }, { name: 'locationId', value: reader.location }] },
        translations: [{ languageCode: 'en', name: 'Reader', description: '' }] } });
    channel = (await adminClient.query(parse('query { activeChannel { id defaultCurrencyCode } }'))).activeChannel;
    cur = channel.defaultCurrencyCode;
    seller = await tokenWith(['TallyPosSell']);
    connection = server.app.get(TransactionalConnection);
    server.app.get(TallyTerminalService).clientFor = () => fake as unknown as StripeTerminalClient;
  });
  afterAll(() => server.destroy());
  beforeEach(() => {
    intentId = 'pi_leg1';
    for (const mock of Object.values(fake)) mock.mockReset();
    fake.cancelPaymentIntent.mockImplementation(async () => ({ ...intent, status: 'canceled' }));
    fake.retrieveReader.mockResolvedValue(reader);
    fake.processPaymentIntent.mockResolvedValue(reader);
    fake.createPaymentIntent.mockImplementation(async ({ amount, currency, metadata }) => {
      intent = { object: 'payment_intent', id: intentId, status: 'requires_payment_method', amount, currency: currency.toLowerCase(),
        capture_method: 'manual', amount_capturable: 0, amount_received: 0, metadata };
      return intent;
    });
    fake.retrievePaymentIntent.mockImplementation(async () => intent);
  });

  it('F1: closes an uncertain create and refuses a later collect before Stripe', async () => {
    const input = leg();
    fake.createPaymentIntent.mockRejectedValueOnce(lost);
    expect(await post('collect', input)).toMatchObject({ status: 503, body: { code: 'stripe_uncertain' } });
    expect(await rows(input.clientPaymentId)).toEqual([{ state: 'creating', paymentIntentId: null }]);
    expect(await find(input)).toMatchObject(unknown);
    vi.clearAllMocks();
    expect(await post('collect', input)).toMatchObject(closed);
    noStripe();
  });

  it('F2: closes the leg during create; the late PaymentIntent is cancelled, never sent', async () => {
    const input = leg();
    let release!: (pi: StripePaymentIntent) => void;
    const held = new Promise<StripePaymentIntent>(resolve => { release = resolve; });
    fake.createPaymentIntent.mockReturnValueOnce(held);
    const collect = post('collect', input);
    try {
      await vi.waitFor(async () => {
        expect(await rows(input.clientPaymentId)).toEqual([{ state: 'creating', paymentIntentId: null }]);
        expect(fake.createPaymentIntent).toHaveBeenCalledTimes(1);
      });
      expect(await find(input)).toMatchObject(unknown);
    } finally {
      release({ object: 'payment_intent', id: 'pi_late', status: 'requires_payment_method', amount: input.amountMinor, currency: cur.toLowerCase(),
        amount_capturable: 0, amount_received: 0, metadata: { tally_client_payment_id: input.clientPaymentId } });
      await collect;
    }
    expect(await collect).toMatchObject({ status: 409, body: { code: 'payment_cancelled', paymentIntentId: 'pi_late' } });
    expect(fake.cancelPaymentIntent.mock.calls).toEqual([['pi_late', expect.stringMatching(/^tally-cancel-pi_late-/)]]);
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('F2b: a concurrent retry refused by Stripe does not cancel the first collect', async () => {
    const input = leg();
    let release!: (pi: StripePaymentIntent) => void;
    const held = new Promise<StripePaymentIntent>(resolve => { release = resolve; });
    fake.createPaymentIntent.mockReturnValueOnce(held);
    const collect = post('collect', input);
    try {
      await vi.waitFor(async () => {
        expect(await rows(input.clientPaymentId)).toEqual([{ state: 'creating', paymentIntentId: null }]);
        expect(fake.createPaymentIntent).toHaveBeenCalledTimes(1);
      });
      fake.createPaymentIntent.mockRejectedValueOnce(new StripeRequestError('in use', 409, 'idempotency_key_in_use', false));
      expect((await post('collect', input)).status).not.toBe(200);
      expect(await rows(input.clientPaymentId)).toEqual([{ state: 'refused', paymentIntentId: null }]);
    } finally {
      intent = { object: 'payment_intent', id: 'pi_first', status: 'requires_payment_method', amount: input.amountMinor, currency: cur.toLowerCase(),
        amount_capturable: 0, amount_received: 0, metadata: { tally_client_payment_id: input.clientPaymentId } };
      release(intent);
      await collect;
    }
    expect(await collect).toEqual({ status: 200, body: { paymentIntentId: 'pi_first', state: 'pending' } });
    expect(await rows(input.clientPaymentId)).toEqual([{ state: 'created', paymentIntentId: 'pi_first' }]);
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent.mock.calls).toEqual([[reader.id, 'pi_first', expect.any(String)]]);
  });

  it('F3: reports the same live authorization, amount and card as status', async () => {
    const input = { ...leg(), amountMinor: 1500 };
    expect(await post('collect', input)).toMatchObject({ status: 200, body: { state: 'pending' } });
    intent = { ...intent, status: 'requires_capture', amount_capturable: 1250,
      latest_charge: { payment_method_details: { card_present: { brand: 'visa', last4: '4242' } } } };
    const answer = await find(input);
    expect(answer).toEqual({ status: 200, body: { paymentIntentId: intent.id, state: 'authorized', amountMinor: 1250, currency: cur, brand: 'visa', last4: '4242' } });
    expect(await post('status', { methodId, readerId: reader.id, paymentIntentId: intent.id, clientPaymentId: input.clientPaymentId })).toEqual(answer);
  });

  it('F4: reads Stripe again even after a captured PaymentIntent answered authorized (#1143)', async () => {
    const input = { ...leg(), amountMinor: 1500 };
    expect((await post('collect', input)).status).toBe(200);
    intent = { ...intent, status: 'succeeded', amount_received: 1250 };
    expect(await find(input)).toMatchObject({ status: 200, body: { state: 'authorized', amountMinor: 1250 } });
    intent.status = 'canceled';
    expect(await find(input)).toMatchObject({ status: 200, body: { state: 'cancelled' } });
  });

  it('F5: a find tombstone wins against the first collect', async () => {
    const input = leg();
    expect(await find(input)).toMatchObject(unknown);
    expect(await post('collect', input)).toMatchObject(closed);
    noStripe();
  });

  it('F6: a refused create can retry unless find has closed it', async () => {
    const bad = new StripeRequestError('bad', 400, 'parameter_invalid_integer', false);
    for (const close of [false, true]) {
      const input = leg();
      fake.createPaymentIntent.mockRejectedValueOnce(bad);
      expect(await post('collect', input)).toMatchObject({ status: 502, body: { code: 'stripe_refused' } });
      expect(await rows(input.clientPaymentId)).toEqual([{ state: 'refused', paymentIntentId: null }]);
      vi.clearAllMocks();
      if (close) {
        expect(await find(input)).toMatchObject(unknown);
        expect(await post('collect', input)).toMatchObject(closed);
        noStripe();
      } else {
        expect((await post('collect', input)).status).toBe(200);
        expect(fake.createPaymentIntent).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('F7: finds each leg of a split order independently', async () => {
    const first = leg(), second = { ...leg(), clientOrderId: first.clientOrderId };
    expect((await post('collect', first)).status).toBe(200);
    fake.createPaymentIntent.mockRejectedValueOnce(lost);
    expect((await post('collect', second)).status).toBe(503);
    expect(await find(second)).toMatchObject(unknown);
    expect(await find(first)).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_leg1', state: 'pending' } });
  });

  it('F8: a tombstone in another channel does not see or close the original leg', async () => {
    const input = leg();
    expect((await post('collect', input)).status).toBe(200);
    const { zones } = await adminClient.query(parse('query { zones { items { id } } }'));
    const { createChannel: second } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { id token } } }`), { input: {
      code: 'terminal-find', token: 'terminal-find', defaultLanguageCode: 'en', pricesIncludeTax: false, defaultCurrencyCode: cur,
      availableCurrencyCodes: [cur], defaultTaxZoneId: zones.items[0].id, defaultShippingZoneId: zones.items[0].id } });
    const other = await tokenWith(['TallyPosSell'], second.id, { 'vendure-token': second.token });
    expect(await find(input, other)).toMatchObject(unknown);
    expect(await find(input)).toMatchObject({ status: 200, body: { paymentIntentId: intent.id, state: 'pending' } });
    expect(await rows(input.clientPaymentId, second.id)).toEqual([{ state: 'closed', paymentIntentId: null }]);
    expect(await rows(input.clientPaymentId)).toEqual([{ state: 'created', paymentIntentId: intent.id }]);
  });

  it('F9: a caller without sell or create-order permission cannot write a tombstone', async () => {
    const input = leg();
    expect((await find(input, await tokenWith(['ReadCatalog']))).status).toBe(403);
    expect(await rows(input.clientPaymentId)).toEqual([]);
    noStripe();
  });

  it('F10: advertises terminalFind version 1', async () => {
    const response = await fetch(`${base}/tally/v1/info`, { headers: seller });
    expect(response.status).toBe(200);
    expect((await response.json()).terminalFind).toEqual({ v: 1 });
  });

  it('F11: collect without a body id retrieves the recorded intent instead of creating', async () => {
    const input = leg();
    expect((await post('collect', input)).status).toBe(200);
    vi.clearAllMocks();
    expect(await post('collect', input)).toMatchObject({ status: 200, body: { paymentIntentId: intent.id } });
    expect(fake.createPaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrievePaymentIntent.mock.calls).toEqual([[intent.id]]);
  });

  it('R1: a retry naming the recorded PaymentIntent under another clientOrderId is not refused as reuse', async () => {
    intentId = 'pi_x';
    const input = leg();
    const collected = { status: 200, body: { paymentIntentId: 'pi_x' } };
    expect(await post('collect', input)).toMatchObject(collected);
    expect(await post('collect', { ...input, paymentIntentId: 'pi_x', clientOrderId: randomUUID() })).toMatchObject(collected);
    expect(fake.createPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('R2: a reuse refusal after the PaymentIntent is recorded names it', async () => {
    intentId = 'pi_x';
    const input = leg();
    expect(await post('collect', input)).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_x' } });
    vi.clearAllMocks();
    expect(await post('collect', { ...input, amountMinor: input.amountMinor + 1 })).toMatchObject({
      status: 409, body: { code: 'client_payment_id_reused', paymentIntentId: 'pi_x' },
    });
    expect(fake.createPaymentIntent).not.toHaveBeenCalled();
    expect(fake.retrievePaymentIntent).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'N1a: a collect that loses to another recorded PaymentIntent answers from it (first-started loses)', firstLoses: true },
    { name: 'N1b: the same, second-started loses', firstLoses: false },
  ])('$name', async ({ firstLoses }) => {
    const input = leg();
    const piA: StripePaymentIntent = { object: 'payment_intent', id: 'pi_a', status: 'requires_payment_method', amount: input.amountMinor,
      currency: cur.toLowerCase(), amount_capturable: 0, amount_received: 0, metadata: { tally_client_payment_id: input.clientPaymentId } };
    const piB = { ...piA, id: 'pi_b' };
    fake.retrievePaymentIntent.mockImplementation(async id => ({ ...piA, id }));
    let releaseA!: (pi: StripePaymentIntent) => void, releaseB!: (pi: StripePaymentIntent) => void;
    fake.createPaymentIntent.mockReturnValueOnce(new Promise(resolve => { releaseA = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { releaseB = resolve; }));
    const collectA = post('collect', input);
    let collectB: ReturnType<typeof post> | undefined;
    const winner = firstLoses ? piB : piA, loser = firstLoses ? piA : piB;
    const answer = { status: 200, body: { paymentIntentId: winner.id } };
    try {
      await vi.waitFor(() => expect(fake.createPaymentIntent).toHaveBeenCalledTimes(1));
      collectB = post('collect', input);
      await vi.waitFor(() => expect(fake.createPaymentIntent).toHaveBeenCalledTimes(2));
      (firstLoses ? releaseB : releaseA)(winner);
      expect(await (firstLoses ? collectB : collectA)).toMatchObject(answer);
      (firstLoses ? releaseA : releaseB)(loser);
      expect(await (firstLoses ? collectA : collectB)).toMatchObject(answer);
    } finally {
      releaseA(piA);
      releaseB(piB);
      await Promise.all([collectA, collectB]);
    }
    expect(fake.cancelPaymentIntent.mock.calls).toEqual([[loser.id, expect.stringMatching(new RegExp(`^tally-cancel-${loser.id}-`))]]);
    expect(fake.processPaymentIntent.mock.calls.map(([, id]) => id)).not.toContain(loser.id);
    expect(await rows(input.clientPaymentId)).toEqual([{ state: 'created', paymentIntentId: winner.id }]);
  });

  it('N2: a body-supplied PaymentIntent is never cancelled when find closed the leg', async () => {
    const input = leg();
    let release!: (pi: StripePaymentIntent) => void;
    fake.retrievePaymentIntent.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const collect = post('collect', { ...input, paymentIntentId: 'pi_old' });
    try {
      await vi.waitFor(() => expect(fake.retrievePaymentIntent).toHaveBeenCalledWith('pi_old'));
      expect(await find(input)).toMatchObject(unknown);
    } finally {
      release({ object: 'payment_intent', id: 'pi_old', status: 'requires_payment_method', amount: input.amountMinor, currency: cur.toLowerCase(),
        amount_capturable: 0, amount_received: 0, metadata: { tally_client_payment_id: input.clientPaymentId } });
      await collect;
    }
    expect(await collect).toMatchObject({ status: 409, body: { code: 'payment_cancelled', paymentIntentId: 'pi_old' } });
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(fake.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('N3: two concurrent collects given the same PaymentIntent both carry on', async () => {
    const input = leg();
    intent = { object: 'payment_intent', id: 'pi_same', status: 'requires_payment_method', amount: input.amountMinor, currency: cur.toLowerCase(),
      amount_capturable: 0, amount_received: 0, metadata: { tally_client_payment_id: input.clientPaymentId } };
    let releaseA!: (pi: StripePaymentIntent) => void, releaseB!: (pi: StripePaymentIntent) => void;
    fake.createPaymentIntent.mockReturnValueOnce(new Promise(resolve => { releaseA = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { releaseB = resolve; }));
    const collects = Promise.all([post('collect', input), post('collect', input)]);
    try {
      await vi.waitFor(() => expect(fake.createPaymentIntent).toHaveBeenCalledTimes(2));
    } finally {
      releaseA(intent);
      releaseB(intent);
      await collects;
    }
    for (const result of await collects) expect(result).toMatchObject({ status: 200, body: { paymentIntentId: 'pi_same' } });
    expect(fake.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(await rows(input.clientPaymentId)).toEqual([{ state: 'created', paymentIntentId: 'pi_same' }]);
  });

  it('never reports a missing or mismatched recorded PaymentIntent as an absent leg', async () => {
    const input = leg();
    expect((await post('collect', input)).status).toBe(200);
    fake.retrievePaymentIntent.mockRejectedValueOnce(new StripeRequestError('missing', 404, 'resource_missing', false));
    const refused = { status: 409, body: { code: 'store_configuration', paymentIntentId: intent.id } };
    expect(await find(input)).toMatchObject(refused);
    intent.metadata = {};
    expect(await find(input)).toMatchObject(refused);
  });
});
