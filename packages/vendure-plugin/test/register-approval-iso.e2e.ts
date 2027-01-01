import { randomUUID } from 'node:crypto';
import { DefaultMoneyStrategy } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TallyPosPlugin } from '../src';
import { isoRoundMinor } from '../src/service/bridge-bound';
import { ORDER_CREATE_VERSIONS, ORDER_REFUND_VERSIONS, REGISTER_VERSIONS } from '../src/service/constants';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { displayAtIso, orderCommand } from './payloads';

class ThreeDecimalMoneyStrategy extends DefaultMoneyStrategy { readonly precision = 3; }
const now = () => new Date().toISOString();
const envelope = <Payload>(type: string, payload: Payload, version = Math.max(...REGISTER_VERSIONS)) => ({
  id: randomUUID(), type, payload, version, createdAt: now(), deviceId: 'iso-till', attempt: 1,
});
type Session = { sessionId: string; registerId: string; openedAt: string };

it('U1 rounds absolute variance half away from zero and leaves factor one unchanged', () => {
  for (const [minor, factor, expected] of [
    [0, 100, 0], [49, 100, 0], [50, 100, 100], [149, 100, 100], [150, 100, 200], [4, 10, 0], [5, 10, 10], [7, 1, 7],
  ]) expect(isoRoundMinor(minor, factor)).toBe(expected);
});

describe.each(['JPY', 'EUR'])('%s precision-2 approval gate', currency => {
  const { init, server, variantIds, adminClient } = createPluginTestEnvironment({}, [TallyPosPlugin.init({ registerApproval: { thresholdMinor: 0 } })]);
  let base: string, headers: Record<string, string>;
  beforeAll(async () => {
    await init();
    base = `${await server.app.getUrl()}/tally/v1`;
    headers = { Authorization: `Bearer ${adminClient.getAuthToken()}`, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' };
    if (currency === 'JPY') {
      const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }'));
      const { updateChannel } = await adminClient.query(parse(`mutation($id: ID!) { updateChannel(input: {
        id: $id, availableCurrencyCodes: [EUR, JPY], defaultCurrencyCode: JPY, pricesIncludeTax: true
      }) { ... on Channel { defaultCurrencyCode } } }`), { id: activeChannel.id });
      expect(updateChannel.defaultCurrencyCode).toBe('JPY');
      await adminClient.query(parse(`mutation($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }`),
        { input: [10000, 10500].map((price, index) => ({ id: variantIds.beans[index], prices: [{ currencyCode: 'JPY', price }] })) });
      await adminClient.query(parse(`mutation($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
        code: 'card', enabled: true, handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
        translations: [{ languageCode: 'en', name: 'Card', description: '' }],
      } });
    }
  });
  afterAll(() => server.destroy());

  async function send(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${base}/commands`, { method: 'POST', headers, body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function applied(command: unknown) {
    const result = await send(command);
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    return result;
  }
  async function open(registerId: string = randomUUID()): Promise<Session> {
    const session = { registerId, sessionId: randomUUID(), openedAt: now() };
    await applied(envelope('register.session.open', { ...session, countedFloatMinor: 10000 }));
    return session;
  }
  async function expectedCash({ registerId }: Session): Promise<number> {
    const response = await fetch(`${base}/registers/${registerId}`, { headers });
    expect(response.status).toBe(200);
    return (await response.json()).session.expected.cash;
  }
  function closure(session: Session, cash: number, orderIds: string[], extra: Record<string, unknown> = {}) {
    return envelope('register.closure.submit', { ...session, closureId: randomUUID(), number: 1, closedAt: now(),
      tillExpected: { cash }, counted: { cash }, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0,
      perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
      softwareVersion: '6.11.0', orderIds, movementIds: [], ...extra });
  }
  async function sale({ registerId, sessionId }: Session, split = false) {
    const card = { method: 'external', methodId: 'card', amountMinor: 500 } as const;
    const command = orderCommand([{ variantId: variantIds.beans[split ? 1 : 0], quantity: 1, unitPriceMinor: split ? 10500 : 10000 }],
      [...(split ? [card] : []), { method: 'cash', amountMinor: 10000 }], undefined, { pricesIncludeTax: true, sessionId });
    command.createdAt = now();
    Object.assign(command.payload, { createdAt: command.createdAt, registerId, currency });
    Object.assign(command.payload.display!, { currency, exponent: 0 });
    displayAtIso(command.payload, 2);
    const result = await applied({ ...command, version: Math.max(...ORDER_CREATE_VERSIONS) });
    expect(result.serverRefs!.totalMinor).toBe(command.payload.totalMinor);
    return { orderId: result.serverRefs!.orderId, clientOrderId: command.payload.clientOrderId };
  }
  async function refund({ registerId, sessionId }: Session, orderId: string, adjustmentMinor: number, destination: OrderRefundPayload['destination'],
    seenRefundIds: string[] = []) {
    const payload = { registerId, sessionId, orderId, clientRefundId: randomUUID(), createdAt: now(),
      lines: [], shippingMinor: 0, adjustmentMinor, totalMinor: adjustmentMinor, destination, reason: 'Till refund',
    } satisfies OrderRefundPayload;
    return (await applied(envelope('order.refund', { ...payload, seenRefundIds }, Math.max(...ORDER_REFUND_VERSIONS)))).refund!;
  }

  if (currency === 'JPY') {
    it('A1 an exact count applies; one yen over needs approval', async () => {
      const first = await open(), exact = await sale(first);
      expect(await expectedCash(first)).toBe(20000);
      expect((await applied(closure(first, 20000, [exact.clientOrderId]))).register!.closure).toMatchObject({ approvalVerified: false });
      const second = await open(), over = await sale(second);
      expect(await expectedCash(second)).toBe(20000);
      expect(await send(closure(second, 20100, [over.clientOrderId]))).toMatchObject({ status: 'rejected',
        error: { code: 'register_approval_required', data: { variance: { cash: 100 } } } });
    });

    it('A2 a split refund leaves exact raw figures but needs no approval for two raw units', async () => {
      const session = await open(), order = await sale(session, true);
      expect(await expectedCash(session)).toBe(20000);
      const result = await refund(session, order.orderId, 502, 'original_method');
      expect(result.byMethod).toEqual({ external: 500, cash: 2 });
      expect(result.refunds).toMatchObject([{ totalMinor: 500, state: 'Settled' }, { totalMinor: 2, state: 'Settled' }]);
      expect(await expectedCash(session)).toBe(19998);
      expect((await applied(closure(session, 20000, [order.clientOrderId]))).register!.closure).toMatchObject({
        expected: { cash: 19998 }, variance: { cash: 2 }, approvalVerified: false,
      });
    });

    it('A3 three refunds at a half-yen tie require approval against the exact variance', async () => {
      const session = await open(), order = await sale(session);
      const seen: string[] = [];
      for (const amount of [17, 17, 16]) {
        const result = await refund(session, order.orderId, amount, 'cash', seen);
        seen.push(...result.refunds.map(r => r.id));
        expect(result.byMethod).toEqual({ cash: amount });
      }
      expect(await expectedCash(session)).toBe(19950);
      const command = closure(session, 20000, [order.clientOrderId]);
      // The till's own gate would not have asked; the store errs towards asking at the tie.
      expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required', data: { variance: { cash: 50 } } } });
      const response = await fetch(`${base}/register-approvals`, { method: 'POST', headers, body: JSON.stringify({
        sessionId: session.sessionId, closureId: command.payload.closureId, username: 'superadmin', password: 'superadmin',
      }) });
      expect(response.status).toBe(200);
      const { approval } = await response.json();
      const result = await applied({ ...command, id: randomUUID(), payload: { ...command.payload, approval } });
      expect(result.register!.closure).toMatchObject({ approvalVerified: true, variance: { cash: 50 } });
    });

    it('A4 both perpetual counters remain verbatim on success and a later numbering refusal', async () => {
      const session = await open(), counters = { perpetualRefundsTotalMinor: 10049, perpetualSalesTotalMinor: 123449 };
      expect((await applied(closure(session, await expectedCash(session), [], counters))).register!.counters).toMatchObject(counters);
      const next = await open(session.registerId);
      expect(await send(closure(next, await expectedCash(next), [], { number: 3 }))).toMatchObject({ status: 'rejected',
        error: { code: 'register_closure_number_invalid', data: { counters } } });
    });

    it('A5 a count short by 49 raw applies; one yen short requires approval', async () => {
      const first = await open(), firstOrder = await sale(first);
      expect(await expectedCash(first)).toBe(20000);
      expect((await applied(closure(first, 19951, [firstOrder.clientOrderId]))).register!.closure).toMatchObject({ variance: { cash: -49 } });
      const second = await open(), secondOrder = await sale(second);
      expect(await expectedCash(second)).toBe(20000);
      expect(await send(closure(second, 19900, [secondOrder.clientOrderId]))).toMatchObject({ status: 'rejected',
        error: { code: 'register_approval_required', data: { variance: { cash: -100 } } } });
    });
  } else {
    it('C1 one minor unit over expected cash still requires approval', async () => {
      const session = await open();
      // F = 1: the comparison is unchanged.
      expect(await send(closure(session, await expectedCash(session) + 1, []))).toMatchObject({ status: 'rejected',
        error: { code: 'register_approval_required', data: { variance: { cash: 1 } } } });
    });
  }
});

describe('EUR precision-3 approval gate', () => {
  const { init, server, adminClient } = createPluginTestEnvironment({ entityOptions: { moneyStrategy: new ThreeDecimalMoneyStrategy() } },
    [TallyPosPlugin.init({ registerApproval: { thresholdMinor: 0 } })]);
  let base: string, headers: Record<string, string>;
  beforeAll(async () => {
    await init();
    base = `${await server.app.getUrl()}/tally/v1`;
    headers = { Authorization: `Bearer ${adminClient.getAuthToken()}`, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' };
  });
  afterAll(() => server.destroy());

  async function send(command: unknown): Promise<CommandResult> {
    const response = await fetch(`${base}/commands`, { method: 'POST', headers, body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function applied(command: unknown) {
    const result = await send(command);
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    return result;
  }
  async function open(): Promise<Session> {
    const session = { registerId: randomUUID(), sessionId: randomUUID(), openedAt: now() };
    await applied(envelope('register.session.open', { ...session, countedFloatMinor: 10000 }));
    return session;
  }
  async function expectedCash({ registerId }: Session): Promise<number> {
    const response = await fetch(`${base}/registers/${registerId}`, { headers });
    expect(response.status).toBe(200);
    return (await response.json()).session.expected.cash;
  }
  function closure(session: Session, cash: number) {
    return envelope('register.closure.submit', { ...session, closureId: randomUUID(), number: 1, closedAt: now(),
      tillExpected: { cash }, counted: { cash }, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0,
      perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
      softwareVersion: '6.11.0', orderIds: [], movementIds: [] });
  }

  it('P3a four raw over applies; a half-cent over requires approval', async () => {
    const first = await open();
    expect((await applied(closure(first, await expectedCash(first) + 4))).register!.closure).toMatchObject({
      variance: { cash: 4 }, approvalVerified: false,
    });
    const second = await open();
    expect(await send(closure(second, await expectedCash(second) + 5))).toMatchObject({ status: 'rejected',
      error: { code: 'register_approval_required', data: { variance: { cash: 5 } } } });
  });

  it('P3b four raw short applies; a half-cent short requires approval', async () => {
    const first = await open();
    expect((await applied(closure(first, await expectedCash(first) - 4))).register!.closure).toMatchObject({ variance: { cash: -4 } });
    const second = await open();
    expect(await send(closure(second, await expectedCash(second) - 5))).toMatchObject({ status: 'rejected',
      error: { code: 'register_approval_required', data: { variance: { cash: -5 } } } });
  });
});
