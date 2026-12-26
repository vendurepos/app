import { randomUUID } from 'node:crypto';
import { DefaultMoneyStrategy, Logger, OrderService, RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TallyCommand, TallyPosPlugin, TallyRegisterClosure, TallyRegisterSession } from '../src';
import { loggerCtx } from '../src/service/errors';
import { createPluginTestEnvironment } from './env';

const at = new Date().toISOString();
const v5RefusalMessage = "register version 5 is not supported on this channel: it carries money in the store's units (moneyUnits 'store'); update the till to TallyUI 6.33.0 or later";
const envelope = <Payload>(type: string, version: number, payload: Payload) =>
  ({ id: randomUUID(), type, version, createdAt: at, deviceId: 'units-till', attempt: 1, payload });
const open = (version: number, countedFloatMinor = 1000000) => envelope('register.session.open', version,
  { sessionId: randomUUID(), registerId: randomUUID(), openedAt: at, countedFloatMinor });
const close = (version: number, { sessionId, registerId, countedFloatMinor }: ReturnType<typeof open>['payload'], extra = {}) =>
  envelope('register.closure.submit', version, { closureId: randomUUID(), sessionId, registerId, number: 1, openedAt: at, closedAt: at,
    tillExpected: { cash: countedFloatMinor }, counted: { cash: countedFloatMinor }, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0,
    perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '6.33.0',
    orderIds: [], movementIds: [], ...extra });

for (const precision of [2, 3, 0]) describe(`register money units at precision ${precision}`, () => {
  class Money extends DefaultMoneyStrategy { readonly precision = precision; }
  const { init, server, adminClient, decode } = createPluginTestEnvironment({ entityOptions: { moneyStrategy: new Money() } });
  let base: string, connection: TransactionalConnection;
  let yen: { id: string; token: string }, otherYen: { id: string; token: string };
  const sessions = () => connection.rawConnection.getRepository(TallyRegisterSession);
  const closures = () => connection.rawConnection.getRepository(TallyRegisterClosure);
  const commands = () => connection.rawConnection.getRepository(TallyCommand);
  beforeAll(async () => {
    await init();
    base = `${await server.app.getUrl()}/tally/v1`;
    connection = server.app.get(TransactionalConnection);
    if (precision !== 2) return;
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { defaultTaxZone { id } } }'));
    async function yenChannel(code: string) {
      const { createChannel } = await adminClient.query(parse(`mutation($input: CreateChannelInput!) {
        createChannel(input: $input) { ... on Channel { id token } }
      }`), { input: { code, token: `${code}-token`, defaultLanguageCode: 'en', pricesIncludeTax: false,
        defaultCurrencyCode: 'JPY', availableCurrencyCodes: ['JPY'], defaultTaxZoneId: activeChannel.defaultTaxZone.id,
        defaultShippingZoneId: activeChannel.defaultTaxZone.id } });
      return { id: decode(createChannel.id), token: createChannel.token };
    }
    yen = await yenChannel('units-jpy-a');
    otherYen = await yenChannel('units-jpy-b');
  });
  afterAll(() => server.destroy());

  async function request(route: string, token?: string, command?: unknown) {
    const response = await fetch(`${base}/${route}`, { method: command ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}`, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1',
        ...(token ? { 'vendure-token': token } : {}) }, body: command ? JSON.stringify({ commands: [command] }) : undefined });
    expect(response.status).toBe(200);
    return response.json();
  }
  async function info(advertises: boolean, token?: string) {
    const body = await request('info', token);
    expect(body.contracts.register).toEqual(advertises ? [1, 2, 3, 4, 5, 6, 7, 8] : [1, 2, 3, 4, 5, 7, 8]);
    if (advertises) expect(body.moneyUnits).toBe('store');
    else expect(body).not.toHaveProperty('moneyUnits');
  }
  const send = async (command: unknown, token?: string) => (await request('commands', token, command)).results[0];
  async function applied(command: unknown, token?: string) {
    const result = await send(command, token);
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    return result;
  }
  async function refused(version: 5 | 6, token?: string) {
    const command = open(version);
    const message = version === 5
      ? v5RefusalMessage
      : "register version 6 is not supported on this channel: it does not carry money in the store's units; this server supports 1, 2, 3, 4, 5, 7, 8";
    expect(await send(command, token)).toEqual({ id: command.id, status: 'rejected', error: { code: 'unsupported_version', message,
      data: { register: version === 5 ? 6 : 8 } } });
    expect(await sessions().countBy({ id: command.payload.sessionId })).toBe(0);
    expect(await commands().countBy({ id: command.id })).toBe(0);
  }
  async function replay(command: ReturnType<typeof open>, result: unknown, token?: string) {
    const stored = (await commands().findOneByOrFail({ id: command.id })).result;
    expect(stored).toEqual(result);
    expect(await send(command, token)).toEqual({ ...stored, status: 'duplicate' });
  }

  async function bootstrapErrors() {
    const errors = vi.spyOn(Logger, 'error');
    try {
      await server.app.get(TallyPosPlugin).onApplicationBootstrap();
      return errors.mock.calls.filter(([, context]) => context === loggerCtx);
    } finally { errors.mockRestore(); }
  }

  if (precision === 3) {
    it('P3a: EUR advertises and requires v6', async () => {
      await info(true);
      await refused(5);
      await applied(open(6));
    });
    return;
  }
  if (precision === 0) {
    it('P0a: EUR omits store units and accepts v5, not v6', async () => {
      await info(false);
      await refused(6);
      await applied(open(5));
    });
    it('P0b: bootstrap is silent for a legacy session at k < 0', async () => {
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
      await sessions().insert({ channelId: String(ctx.channelId), id: randomUUID(), registerId: randomUUID(), openedAt: at,
        countedFloatMinor: 500, commandId: randomUUID(), openVersion: 5 });
      expect(await bootstrapErrors()).toEqual([]);
    });
    return;
  }

  it('K0a: EUR advertises store units and v6', () => info(true));
  it('K0b: v4 open and v5 movement give identical v5 and v6 closure figures', async () => {
    async function figures(version: number) {
      const start = open(4, 1000);
      await applied(start);
      const movementId = randomUUID();
      await applied(envelope('register.movement.record', 5, { movementId, sessionId: start.payload.sessionId,
        type: 'paid_in', amountMinor: 20, reason: 'float', createdAt: at }));
      const command = close(version, start.payload, { countNote: 'Recounted', counted: { cash: 1021 }, movementIds: [movementId] });
      const { register } = await applied(command);
      const { serverClosureId, ...returned } = register.closure;
      expect(serverClosureId).toBe(command.payload.closureId);
      const stored = await closures().findOneOrFail({ where: { id: serverClosureId }, select: { expected: true, variance: true,
        counted: true, tillExpected: true, countNote: true, periodSalesTotalMinor: true, periodRefundsTotalMinor: true,
        perpetualSalesTotalMinor: true, perpetualRefundsTotalMinor: true, unsyncedTotalMinor: true } });
      expect(stored).toMatchObject({ counted: { cash: 1021 }, expected: { cash: 1020 }, variance: { cash: 1 }, countNote: 'Recounted' });
      expect(returned).toMatchObject({ expected: stored.expected, variance: stored.variance });
      return { stored, returned, counters: register.counters };
    }
    expect(await figures(6)).toEqual(await figures(5));
  });
  it('K0c: a v4 open replays its stored result', async () => {
    const command = open(4);
    await replay(command, await applied(command));
  });
  it('S1: both v5 and v6 reject an unknown closure field', async () => {
    for (const version of [5, 6]) {
      const command = close(version, open(version).payload, { unexpected: 1 });
      expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
        message: `unexpected: unknown field in register.closure.submit version ${version}` } });
    }
  });

  describe('JPY channels', () => {
    beforeEach(async () => {
      await closures().delete({ channelId: yen.id });
      await sessions().delete({ channelId: yen.id });
    });
    async function seed(openVersion: number | null) {
      await sessions().insert({ channelId: yen.id, id: randomUUID(), registerId: randomUUID(), openedAt: at,
        countedFloatMinor: 500, commandId: randomUUID(), openVersion });
    }
    it('J1: JPY with no sessions advertises', () => info(true, yen.token));
    it('J2: a refused v5 open leaves a fresh channel advertising', async () => {
      await refused(5, yen.token);
      await info(true, yen.token);
    });
    it('J3: v6 keeps the raw yen float and closure count', async () => {
      const start = open(6);
      await applied(start, yen.token);
      expect(await sessions().findOneByOrFail({ id: start.payload.sessionId })).toMatchObject({ openVersion: 6, countedFloatMinor: 1000000 });
      const command = close(6, start.payload);
      const figures = { expected: { cash: 1000000 }, variance: { cash: 0 } };
      expect((await applied(command, yen.token)).register.closure).toMatchObject(figures);
      expect(await closures().findOneByOrFail({ id: command.payload.closureId })).toMatchObject({ counted: { cash: 1000000 }, ...figures });
      await info(true, yen.token);
    });
    it('J4: a v5 session suppresses store units', async () => { await seed(5); await info(false, yen.token); });
    it('J5: a legacy channel refuses v6 without storing it', async () => { await seed(5); await refused(6, yen.token); });
    it('J6: a legacy channel accepts a new v5 open', async () => { await seed(5); await applied(open(5), yen.token); });
    it('J7: a null openVersion counts as legacy', async () => { await seed(null); await info(false, yen.token); });
    it('J8: a recorded v5 open replays after the channel starts advertising', async () => {
      await seed(5);
      const command = open(5);
      const result = await applied(command, yen.token);
      await sessions().delete({ channelId: yen.id });
      await info(true, yen.token);
      await replay(command, result, yen.token);
    });
    it('J9: an advertising channel refuses v5 movements and closures of a v6 session', async () => {
      const start = open(6);
      await applied(start, yen.token);
      const movement = envelope('register.movement.record', 5, { movementId: randomUUID(), sessionId: start.payload.sessionId,
        type: 'paid_in', amountMinor: 20, reason: 'float', createdAt: at });
      for (const command of [movement, close(5, start.payload)]) {
        expect(await send(command, yen.token)).toEqual({ id: command.id, status: 'rejected', error: {
          code: 'unsupported_version', message: v5RefusalMessage, data: { register: 6 } } });
        expect(await commands().countBy({ id: command.id })).toBe(0);
      }
    });
    it('u1: a channel without store units accepts a v7 open, movement and closure', async () => {
      await seed(5);
      await info(false, yen.token);
      const start = open(7);
      await applied(start, yen.token);
      const movementId = randomUUID();
      await applied(envelope('register.movement.record', 7, { movementId, sessionId: start.payload.sessionId,
        type: 'paid_in', amountMinor: 20, reason: 'float', createdAt: at }), yen.token);
      await applied(close(7, start.payload, { movementIds: [movementId], counted: { cash: 1000020 }, refundIds: [] }), yen.token);
    });
    it('u2: a channel with store units refuses v5 and keeps raw amounts on a v7 closure', async () => {
      await info(true, yen.token);
      const start = open(7);
      await applied(start, yen.token);
      const old = close(5, start.payload);
      expect(await send(old, yen.token)).toEqual({ id: old.id, status: 'rejected', error: {
        code: 'unsupported_version', message: v5RefusalMessage, data: { register: 6 } } });
      expect(await commands().countBy({ id: old.id })).toBe(0);
      const command = close(7, start.payload, { refundIds: [] });
      const figures = { expected: { cash: 1000000 }, variance: { cash: 0 } };
      expect((await applied(command, yen.token)).register.closure).toMatchObject(figures);
      expect(await closures().findOneByOrFail({ id: command.payload.closureId })).toMatchObject({ counted: { cash: 1000000 }, ...figures });
    });
    it.each([
      { name: 'u5: a channel with store units counts held cash as sent', store: true },
      { name: 'u6: a channel without store units counts held cash as sent', store: false },
    ])('$name', async ({ store }) => {
      if (!store) await seed(5);
      await info(store, yen.token);
      const start = open(7);
      await applied(start, yen.token);
      const heldPayments = [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 600 }];
      const result = await applied(close(7, start.payload, { heldPayments, counted: { cash: 1000600 } }), yen.token);
      expect(result.register.closure.expected).toEqual({ cash: 1000600 });
    });
    it('u3: a v7 open without store units keeps the channel on legacy units after the older session is deleted', async () => {
      await seed(5);
      const legacy = await sessions().findOneByOrFail({ channelId: yen.id });
      await info(false, yen.token);
      const start = open(7);
      await applied(start, yen.token);
      expect(await sessions().findOneByOrFail({ id: start.payload.sessionId })).toMatchObject({ openVersion: 5 });
      await sessions().delete({ channelId: yen.id, id: legacy.id });
      await info(false, yen.token);
    });
    it('u4: a v7 open with store units stores openVersion 7', async () => {
      await info(true, yen.token);
      const start = open(7);
      await applied(start, yen.token);
      expect(await sessions().findOneByOrFail({ id: start.payload.sessionId })).toMatchObject({ openVersion: 7 });
    });
    it('u5 (contract 8): a v8 open without store units keeps the channel on legacy units after the older session is deleted', async () => {
      await seed(5);
      const legacy = await sessions().findOneByOrFail({ channelId: yen.id });
      const start = open(8);
      await applied(start, yen.token);
      expect(await sessions().findOneByOrFail({ id: start.payload.sessionId })).toMatchObject({ openVersion: 5 });
      await sessions().delete({ channelId: yen.id, id: legacy.id });
      await info(false, yen.token);
    });
    it('u6 (contract 8): a v8 open with store units stores openVersion 8', async () => {
      await info(true, yen.token);
      const start = open(8);
      await applied(start, yen.token);
      expect(await sessions().findOneByOrFail({ id: start.payload.sessionId })).toMatchObject({ openVersion: 8 });
    });
    it.each([true, false])('u7: a v8 closure keeps leftOut and latePayments as sent, store units %s', async store => {
      if (!store) await seed(5);
      await info(store, yen.token);
      const start = open(8);
      await applied(start, yen.token);
      const kept = { leftOut: { orderIds: ['late-order'], paymentIds: ['late-payment'] }, latePayments: [{ clientOrderId: 'o', clientPaymentId: 'p',
        sessionId: 's', state: 'captured', amountMinor: 1234567, saleCount: 1, taxRates: [{ ratePpm: 100000, netMinor: 1122334, taxMinor: 112233 }] }] };
      const command = close(8, start.payload, kept);
      expect((await applied(command, yen.token)).register.closure.expected).toEqual({ cash: 1000000 });
      const { leftOut, latePayments } = await closures().findOneByOrFail({ id: command.payload.closureId });
      expect({ leftOut, latePayments }).toEqual(kept);
    });
    it('C1: the channel token isolates legacy sessions', async () => {
      await seed(5);
      await info(false, yen.token);
      await info(true, otherYen.token);
    });
    it('B1: bootstrap logs the legacy channel and its three counts once', async () => {
      await seed(5);
      await seed(6);
      const start = open(5);
      await applied(start, yen.token);
      await applied(close(5, start.payload), yen.token);
      const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin', channelOrToken: yen.token });
      const orders = server.app.get(OrderService);
      await orders.create(ctx);
      for (const id of [randomUUID(), randomUUID()]) await orders.updateCustomFields(ctx, (await orders.create(ctx)).id, { tallyClientOrderId: id });
      expect(await bootstrapErrors()).toEqual([['Channel units-jpy-a (JPY, precision 2): register sessions: 3, register closures: 1, POS orders: 2. '
        + 'It keeps register contracts 1-5, 7 and 8 without moneyUnits until that data is migrated. See "Money units per channel" in the @vendurepos/plugin README.', loggerCtx]]);
    });
    it('B2: bootstrap is silent for EUR and for JPY without legacy sessions', async () => {
      await applied(open(4));
      await applied(open(6), yen.token);
      expect(await bootstrapErrors()).toEqual([]);
    });
  });
});
