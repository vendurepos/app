import { randomUUID } from 'node:crypto';
import { Order, Payment, PaymentMethod, Refund, RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { RECONCILE_TASK_MAX_PAYMENTS } from '../src/config/pending-refund-task';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { TallyRegisterApproval } from '../src/entities/register.entities';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { ledgerTablePath, Unstored } from '../src/service/command-ledger';
import { CommandNeedsAdminError } from '../src/service/errors';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { RefundRefusals } from '../src/service/refund-refusals';
import { RegisterService } from '../src/service/register.service';
import { StripeRequestError, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult, OrderRefundEnvelope } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const STORED = [
  'refunds_changed', 'quantity_exceeds', 'amount_mismatch', 'nothing_to_refund', 'discount_unlinked', 'rounding_exceeds_rest',
  'not_till_order', 'no_open_session', 'found_refunds_unconfirmed', 'platform_error',
];
const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { opened, open }; };

// The numbers are those of the table in the PR.
describe('refused and held till refunds keep a row (tallyui#3250)', () => {
  const stripe: StripeRefund[] = [];
  const intents = new Map<string, StripePaymentIntent>();
  const seconds = () => Math.floor(Date.now() / 1000);
  function atStripe(pi: string, amount: number, { key }: { key: string }) {
    const refund: StripeRefund = { object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount, status: 'succeeded', currency: 'eur',
      created: seconds() - 5 * 60, payment_intent: pi, metadata: { tally_refund_key: key } };
    stripe.push(refund);
    return refund;
  }
  const list = async (pi: string) => ({ object: 'list' as const, has_more: false, data: stripe.filter(entry => entry.payment_intent === pi).reverse() });
  const fake = {
    retrievePaymentIntent: vi.fn(async (pi: string) => intents.get(pi)!),
    listRefunds: vi.fn(list),
    listDisputes: vi.fn(async () => ({ object: 'list' as const, has_more: false, data: [] })),
    createRefund: vi.fn(async (pi: string, amount: number, key: string) => atStripe(pi, amount, { key })),
    listRefundsSince: vi.fn(async (createdGte: number) => ({ object: 'list' as const, has_more: false,
      data: stripe.filter(entry => entry.created! >= createdGte).reverse() })),
  };
  const clientFor = () => fake as unknown as StripeTerminalClient;
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const { server, adminClient, variantIds, decode, encode } = environment;
  let connection: TransactionalConnection;
  let reconciler: PendingRefundReconciler;
  let openSessionFor: MockInstance<RegisterService['openSessionFor']>;
  let waiting = 0;
  let base: string;
  let manager: { username: string; userId: string };

  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse('mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }'), { input: {
      code: 'stripe-terminal', enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Terminal', description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_refund' }, { name: 'locationId', value: 'tml_test' }] } } });
    await adminClient.query(parse('mutation Stock($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }'),
      { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    reconciler = server.app.get(PendingRefundReconciler);
    reconciler.clientFor = clientFor;
    server.app.get(OrderCreateService).clientFor = clientFor;
    openSessionFor = vi.spyOn(server.app.get(RegisterService), 'openSessionFor');
    base = await server.app.getUrl();
    manager = await administrator(['ApproveTallyPosVariance']);
  });
  afterAll(() => server.destroy());
  beforeEach(() => { stripe.length = 0; vi.clearAllMocks(); });
  afterEach(() => { expect(waiting).toBe(0); });

  async function administrator(permissions: Array<'TallyPosSell' | 'ApproveTallyPosVariance'>) {
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query(parse('mutation Role($input: CreateRoleInput!) { createRole(input: $input) { id } }'),
      { input: { code: `refund-${randomUUID()}`, description: 'Till refund test', permissions, channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    const { createAdministrator } = await adminClient.query(parse('mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { user { id } } }'),
      { input: { firstName: 'Till', lastName: 'Refund', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    return { username: emailAddress, userId: decode(createAdministrator.user.id) };
  }
  async function tokenWith(permissions: Array<'TallyPosSell'>) {
    const { username: emailAddress } = await administrator(permissions);
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") {
        ... on CurrentUser { id } ... on ErrorResult { errorCode } } }` }) });
    expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    return { Authorization: `Bearer ${token}` };
  }
  async function batch(commands: unknown[], auth = { Authorization: `Bearer ${adminClient.getAuthToken()}` }) {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...auth }, body: JSON.stringify({ commands }) });
    return { status: response.status, body: await response.json() };
  }
  const raw = (command: unknown, auth?: { Authorization: string }) => batch([command], auth);
  async function post(command: unknown, auth?: { Authorization: string }): Promise<CommandResult> {
    const response = await raw(command, auth);
    expect(response.status).toBe(200);
    return response.body.results[0];
  }
  const envelope = <Payload>(type: string, version: number, payload: Payload) => ({
    id: randomUUID(), type, version, createdAt: new Date().toISOString(), deviceId: 'refund-till', attempt: 1, payload });
  async function openSession() {
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post(envelope('register.session.open', 1, { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 5000 }))).toMatchObject({ status: 'applied' });
    return session;
  }
  async function close({ registerId, sessionId }: Command['payload']) {
    const at = new Date().toISOString();
    expect(await post(envelope('register.closure.submit', 1, { registerId, sessionId, closureId: randomUUID(), number: 1, openedAt: at, closedAt: at,
      tillExpected: { cash: 0 }, counted: { cash: 0 }, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0,
      perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.0.0-next.1', orderIds: [], movementIds: [] }))).toMatchObject({ status: 'applied' });
  }
  async function sell(tenders: Array<'card' | 'cash'> = ['card'], session?: Awaited<ReturnType<typeof openSession>>) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: tenders.length, unitPriceMinor: 800 }]);
    const createdAt = new Date().toISOString();
    const payments = tenders.map(method => {
      const clientPaymentId = randomUUID();
      if (method === 'cash') return { clientPaymentId, method, amountMinor: 1000 };
      const pi = 'pi_' + randomUUID().replaceAll('-', '');
      intents.set(pi, { object: 'payment_intent', id: pi, status: 'succeeded', amount: 1000, amount_capturable: 0, amount_received: 1000,
        currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId } });
      return { clientPaymentId, method: 'external', methodId: 'stripe-terminal', amountMinor: 1000, reference: pi };
    });
    const result = await post({ ...command, version: 10, createdAt, payload: { ...command.payload, ...session, createdAt, payments } });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const id = result.serverRefs!.orderId;
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { payments { id transactionId } } }'), { id });
    const cards: Array<{ id: string; transactionId: string }> = order.payments;
    cards.sort((a, b) => Number(decode(a.id)) - Number(decode(b.id)));
    fake.listRefunds.mockClear();
    return { id, cards: cards.filter(card => intents.has(card.transactionId)) };
  }
  type Sale = Awaited<ReturnType<typeof sell>>;
  async function tillRefund(sale: Sale, version = 4, destination = 'original_method', session?: Awaited<ReturnType<typeof openSession>>) {
    return envelope('order.refund', version, { clientRefundId: randomUUID(), orderId: sale.id, ...(session ?? await openSession()), cashierRef: 'found-cashier',
      ...(version === 5 ? { seenRefundIds: [] } : {}),
      createdAt: new Date().toISOString(), lines: [], shippingMinor: 0, adjustmentMinor: 1000, destination, reason: 'Returned at till', totalMinor: 1000 });
  }
  type Command = Awaited<ReturnType<typeof tillRefund>>;
  async function release(command: Command, overrides: Record<string, unknown> = {}) {
    const response = await fetch(`${base}/tally/v1/register-approvals`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}` },
      body: JSON.stringify({ refundRelease: command, releasedBy: 'found-cashier', username: manager.username, password: 'till-password', ...overrides }) });
    return { status: response.status, body: await response.json() };
  }
  const approvals = (command?: Command) => connection.rawConnection.getRepository(TallyRegisterApproval).find({
    where: { kind: 'refund_release', ...(command && { usedByCommandId: command.id }) }, order: { createdAt: 'ASC' },
  });
  const releaseOf = (command: Command, stripe: 'nothing_paid' | 'no_card') => ({ status: 200, body: { release: { stripe, commandId: command.id, clientRefundId: command.payload.clientRefundId,
    releasedBy: 'found-cashier', approvedBy: manager.userId, approvedByName: 'Till Refund', releasedAt: expect.any(String) } } });
  const released = ({ id }: Command) => ({ id, status: 'rejected', error: { code: 'released_by_manager',
    message: 'A manager released this refund; nothing was refunded' } });
  const paid = (refund: StripeRefund) => ({ status: 409, body: { code: 'refund_paid',
    message: `Stripe already has 10.00 EUR of this refund: ${refund.id} for 10.00 EUR. It was not released.` } });
  const recorded = { status: 409, body: { code: 'refund_recorded', message: 'This refund is already recorded in the store. It was not released.' } };
  const task = () => reconciler.reconcileDue(RECONCILE_TASK_MAX_PAYMENTS);
  const rows = (sale: Sale) => connection.rawConnection.getRepository(Refund).find({ where: { payment: { order: { id: decode(sale.id) } } } });
  const ledger = (id: string) => connection.rawConnection.getRepository(TallyCommand).findOneBy({ id });
  async function age(id: string, minutes: number) {
    const repo = connection.rawConnection.getRepository(TallyCommand);
    await repo.query(`UPDATE ${ledgerTablePath(repo)} SET "createdAt" = now() - interval '${minutes} minutes' WHERE id = $1`, [id]);
  }
  function refuseNext({ id }: Command, code: string) {
    const answer = { id, status: 'rejected' as const, error: { code, message: 'Refused by the test' } };
    waiting++;
    openSessionFor.mockImplementationOnce(async () => { waiting--; throw new Unstored(answer); });
    return answer;
  }
  async function whileUnreadable(pi: string, error: Error, during: () => Promise<void>) {
    fake.listRefunds.mockImplementation(async asked => { if (asked === pi) throw error; return list(asked); });
    try { await during(); } finally { fake.listRefunds.mockImplementation(list); }
  }
  async function whileRecorded(sale: Sale, command: Command, during: () => Promise<void>) {
    const result = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { ... on Refund { total state } ... on ErrorResult { errorCode message } } }`),
    { input: { paymentId: sale.cards[0].id, amount: 100, lines: [], shipping: 0, adjustment: 0, reason: 'Dashboard' } });
    expect(result).toEqual({ refundOrder: { total: 100, state: 'Settled' } });
    fake.createRefund.mockClear();
    const [row] = await rows(sale);
    const repo = connection.rawConnection.getRepository(Refund);
    await repo.update(row.id, { metadata: { ...row.metadata, tallyClientRefundId: command.payload.clientRefundId } as Refund['metadata'] });
    try { await during(); } finally { await repo.update(row.id, { metadata: row.metadata }); }
  }
  async function lose(command: Command, { lands = true } = {}) {
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => {
      if (lands) atStripe(pi, amount, { key });
      throw new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
    });
    expect((await raw(command)).status).toBe(503);
    const [pi, , key] = fake.createRefund.mock.calls[0];
    fake.createRefund.mockClear();
    return { pi, key };
  }
  const holdOf = ({ id }: Command, refund: StripeRefund) => ({ status: 409, body: { code: 'needs_admin', id, reason: 'held_at_stripe',
    message: `Stripe already has 10.00 EUR of this refund: ${refund.id} for 10.00 EUR. It is not recorded in Vendure.` } });
  async function hold(sale: Sale, version = 4) {
    const command = await tillRefund(sale, version);
    await lose(command);
    const [refund] = stripe;
    refuseNext(command, 'amount_mismatch');
    expect(await raw(command)).toEqual(holdOf(command, refund));
    expect((await ledger(command.id))?.status).toBe('needs_admin');
    return { command, refund };
  }

  it('(z1) Held, resent by a cashier without the refund right', async () => {
    const { command, refund } = await hold(await sell());
    expect(await raw(command, await tokenWith(['TallyPosSell']))).toEqual(holdOf(command, refund));
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(z1b) Held, failed at Stripe, resent by a cashier without the refund right', async () => {
    const { command, refund } = await hold(await sell());
    const before = await ledger(command.id);
    const expected = holdOf(command, refund);
    refund.status = 'failed';
    expect(await raw(command, await tokenWith(['TallyPosSell']))).toEqual(expected);
    expect(await ledger(command.id)).toEqual(before);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(z2) Held, resent and still refused', async () => {
    const { command, refund } = await hold(await sell());
    refuseNext(command, 'quantity_exceeds');
    expect(await raw(command)).toEqual(holdOf(command, refund));
    expect((await ledger(command.id))?.status).toBe('needs_admin');
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(z3) Held, then possible again', async () => {
    const sale = await sell();
    const { command, refund } = await hold(sale);
    expect(await post(command)).toMatchObject({ status: 'applied' });
    expect((await ledger(command.id))?.status).toBe('applied');
    expect(await post(command)).toMatchObject({ status: 'duplicate' });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect((await rows(sale)).map(row => row.transactionId)).toEqual([refund.id]);
  });

  it('(z4) Held, then its session closes', async () => {
    const { command, refund } = await hold(await sell());
    await close(command.payload);
    refuseNext(command, 'no_open_session');
    expect(await raw(command)).toEqual(holdOf(command, refund));
    expect(await post(command)).toMatchObject({ status: 'applied' });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(z5) Held (row over an hour old), then Stripe fails the refund, still refused', async () => {
    const { command, refund } = await hold(await sell());
    await age(command.id, 61);
    refund.status = 'failed';
    const refusal = refuseNext(command, 'amount_mismatch');
    expect(await post(command)).toEqual(refusal);
    expect((await ledger(command.id))?.status).toBe('rejected');
    expect(await post(command)).toEqual(refusal);
    await age(command.id, 61);
    expect(await post(command)).toEqual({ ...refusal, released: true });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it.each([3, 4])('(z6) Held, then recorded by the hourly task, v%i', async version => {
    const sale = await sell();
    const { command, refund } = await hold(sale, version);
    refund.created = seconds() - 24 * 3600 - 60;
    await task();
    const found = await rows(sale);
    expect(found).toHaveLength(1);
    if (version === 4) {
      expect(await post(command)).toEqual({ id: command.id, status: 'rejected', error: { code: 'refund_recorded',
        message: `clientRefundId: ${command.payload.clientRefundId} was already refunded in Stripe and is refund ${encode(found[0].id)}; nothing more was refunded`,
        data: { refundedMinor: 1000 } } });
    } else expect(await raw(command)).toEqual(holdOf(command, refund));
    expect((await ledger(command.id))?.status).toBe('needs_admin');
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await rows(sale)).toHaveLength(1);
  });

  it.each(STORED)('(z7) Each stored refusal, card order, %s', async code => {
    const sale = await sell();
    const command = await tillRefund(sale);
    const refusal = refuseNext(command, code);
    expect(await post(command)).toEqual(refusal);
    expect((await ledger(command.id))?.status).toBe('rejected');
    await age(command.id, 59);
    expect(await post(command)).toEqual(refusal);
    await age(command.id, 61);
    expect(await post(command)).toEqual({ ...refusal, released: true });
    expect((await ledger(command.id))?.result).not.toHaveProperty('released');
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await rows(sale)).toHaveLength(0);
  });

  it.each(STORED)('(z8) The same in cash, and without a card, %s', async code => {
    for (const method of ['card', 'cash'] as const) {
      const command = await tillRefund(await sell([method]), 4, method === 'card' ? 'cash' : 'original_method');
      const refusal = refuseNext(command, code);
      for (let send = 0; send < 2; send++) {
        fake.listRefunds.mockClear();
        expect(await post(command)).toEqual({ ...refusal, released: true });
        expect((await ledger(command.id))?.status).toBe('rejected');
        expect(fake.listRefunds.mock.calls.length).toBeLessThanOrEqual(method === 'card' ? 1 : 0);
      }
    }
  });

  it.each(['order_state', 'payment_method_unavailable', 'payment_method_disabled', 'cashier_check_refused', 'invalid_payload'])(
    '(z9) Each refusal that can be tried again, %s', async code => {
      const command = await tillRefund(await sell());
      const refusal = refuseNext(command, code);
      const answer = await post(command);
      expect(answer).toEqual(refusal);
      expect(answer).not.toHaveProperty('retry');
      expect(answer).not.toHaveProperty('released');
      expect(await ledger(command.id)).toMatchObject({ status: 'rejected', result: { ...refusal, retry: expect.any(String) } });
      expect(await post(command)).toMatchObject({ status: 'applied' });
      expect(fake.createRefund).toHaveBeenCalledTimes(1);
    });

  it("(z10) Refusal stored, then the first request's refund lands", async () => {
    const command = await tillRefund(await sell());
    const { pi, key } = await lose(command, { lands: false });
    const refusal = refuseNext(command, 'amount_mismatch');
    expect(await post(command)).toEqual(refusal);
    const refund = atStripe(pi, 1000, { key });
    await age(command.id, 61);
    refuseNext(command, 'amount_mismatch');
    expect(await raw(command)).toEqual(holdOf(command, refund));
    expect((await ledger(command.id))?.status).toBe('needs_admin');
    expect(await post(command)).toMatchObject({ status: 'applied' });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it.each(['A card cannot be read', 'Stripe lacks the payment', 'Vendure has a refund of this id'])('(z11) %s', async cause => {
    const sale = await sell(['card', 'card']);
    const command = await tillRefund(sale);
    const refusal = refuseNext(command, 'amount_mismatch');
    expect(await post(command)).toEqual(refusal);
    await age(command.id, 61);
    if (cause === 'Vendure has a refund of this id') {
      await whileRecorded(sale, command, async () => { expect(await post(command)).toEqual(refusal); });
    } else {
      const pi = sale.cards[1].transactionId;
      const error = cause === 'A card cannot be read' ? new StripeRequestError('Expired API Key provided: sk_test_refund', 401, undefined, false)
        : new StripeRequestError(`No such payment_intent: '${pi}'`, 404, 'resource_missing', false);
      await whileUnreadable(pi, error, async () => { expect(await post(command)).toEqual(refusal); });
    }
    expect(await post(command)).toEqual({ ...refusal, released: true });
  });

  it('(z12) Late copy of the first send', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    const reached = gate(), resume = gate();
    const original = reconciler.reconcileOrder.bind(reconciler);
    const spy = vi.spyOn(reconciler, 'reconcileOrder').mockImplementationOnce(async (...args) => {
      reached.open();
      await resume.opened;
      return original(...args);
    });
    const first = post(command);
    await reached.opened;
    const refusal = refuseNext(command, 'no_open_session');
    try {
      expect(await post(command)).toEqual(refusal);
      expect((await ledger(command.id))?.status).toBe('rejected');
    } finally { resume.open(); spy.mockRestore(); }
    expect(await first).toEqual(refusal);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await rows(sale)).toHaveLength(0);
    expect(await connection.rawConnection.getRepository(TallyCommand).findBy({ id: command.id })).toMatchObject([{ status: 'rejected' }]);
  });

  it('(z13) Late copy pays between the refusal and its storing', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    const refusals = server.app.get(RefundRefusals);
    const original = refusals.refused.bind(refusals);
    let applied!: CommandResult;
    const spy = vi.spyOn(refusals, 'refused').mockImplementationOnce(async (...args) => {
      applied = await post(command);
      expect(applied).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
      return original(...args);
    });
    refuseNext(command, 'no_open_session');
    try {
      const answer = await post(command);
      expect(answer).toMatchObject({ status: 'duplicate', refund: applied.refund });
    } finally { spy.mockRestore(); }
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
    expect(await rows(sale)).toHaveLength(1);
    expect((await ledger(command.id))?.status).toBe('applied');
  });

  it.each([
    ['(y1)', 'cash', 'forbidden'],
    ['(y1)', 'card', 'forbidden'],
    ['(y2)', 'cash', 'no_open_session'],
    ['(y2)', 'card', 'no_open_session'],
  ] as const)('%s A late copy on a %s sale keeps the %s refusal after a new refund pays', async (_case, method, code) => {
    const sale = await sell([method]);
    const command = await tillRefund(sale);
    command.payload.adjustmentMinor = command.payload.totalMinor = 400;
    const seller = code === 'forbidden' ? await tokenWith(['TallyPosSell']) : undefined;
    const refusal = { id: command.id, status: 'rejected', error: { code } };
    const reached = gate(), resume = gate();
    const original = reconciler.reconcileOrder.bind(reconciler);
    const spy = vi.spyOn(reconciler, 'reconcileOrder').mockImplementationOnce(async (...args) => {
      reached.open();
      await resume.opened;
      return original(...args);
    });
    const first = post(command);
    try {
      await reached.opened;
      if (code === 'no_open_session') await close(command.payload);
      expect(await post(command, seller)).toMatchObject(refusal);
      expect(await ledger(command.id)).toMatchObject({ status: 'rejected', result: { error: { code } } });
      const next = await tillRefund(sale);
      next.payload.adjustmentMinor = next.payload.totalMinor = 400;
      expect(await post(next)).toMatchObject({ status: 'applied', refund: { totalMinor: 400 } });
    } finally { resume.open(); spy.mockRestore(); }
    expect(await first).toMatchObject(refusal);
    expect(await post(command)).toMatchObject(refusal);
    expect(await rows(sale)).toMatchObject([{ total: 400 }]);
    expect(fake.createRefund).toHaveBeenCalledTimes(method === 'card' ? 1 : 0);
  });

  it('(y3) A cash refund paid before the forbidden refusal is stored answers duplicate', async () => {
    const sale = await sell(['cash']);
    const command = await tillRefund(sale);
    const seller = await tokenWith(['TallyPosSell']);
    const refusals = server.app.get(RefundRefusals);
    const original = refusals.refused.bind(refusals);
    let applied!: CommandResult;
    const spy = vi.spyOn(refusals, 'refused').mockImplementationOnce(async (...args) => {
      applied = await post(command);
      expect(applied).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
      return original(...args);
    });
    try {
      const answer = await post(command, seller);
      expect(answer).toMatchObject({ status: 'duplicate', refund: applied.refund });
    } finally { spy.mockRestore(); }
    expect(await rows(sale)).toMatchObject([{ total: 1000 }]);
    expect((await ledger(command.id))?.status).toBe('applied');
  });

  it('(z14) The refusal cannot be stored', async () => {
    const command = await tillRefund(await sell());
    const repo = connection.rawConnection.getRepository(TallyCommand);
    const table = ledgerTablePath(repo);
    await repo.query(`ALTER TABLE ${table} ADD CONSTRAINT no_rejected CHECK ("status" <> 'rejected') NOT VALID`);
    try {
      refuseNext(command, 'no_open_session');
      expect((await raw(command)).status).toBe(503);
      expect(await ledger(command.id)).toBeNull();
    } finally { await repo.query(`ALTER TABLE ${table} DROP CONSTRAINT no_rejected`); }
    expect(await post(command)).toMatchObject({ status: 'applied' });
  });

  it.each([
    ['(m1)', 'cash', 'payment_method_disabled', 'B'],
    ['(m2)', 'card', 'payment_method_disabled', 'B'],
    ['(m3)', 'card', 'payment_method_unavailable', 'B'],
    ['(m4)', 'cash', 'order_state', 'B'],
    ['(m5)', 'card', 'payment_method_disabled', 'A3'],
    ['(m6)', 'card', undefined, 'A1'],
    ['(m7)', 'card', 'payment_method_disabled', 'B'],
  ] as const)('%s Delayed %s refund, later refusal %s, only %s pays', async (scenario, method, code, winner) => {
    const sale = await sell([method]);
    const command = await tillRefund(sale, 4, method === 'cash' ? 'cash' : 'original_method');
    command.payload.adjustmentMinor = command.payload.totalMinor = 400;
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const orders = connection.rawConnection.getRepository(Order);
    const order = await orders.findOneByOrFail({ id: decode(sale.id) });
    const payment = await connection.rawConnection.getRepository(Payment).findOneByOrFail({ order: { id: order.id } });
    const original = reconciler.reconcileOrder.bind(reconciler);
    const spy = vi.spyOn(reconciler, 'reconcileOrder');
    const resume = gate();
    const copies: Promise<CommandResult>[] = [];
    let refusal: CommandResult | undefined;
    let mark: unknown;
    let paid = command;
    let applied: CommandResult | undefined;
    try {
      for (let round = 0; round < (scenario === '(m7)' ? 2 : 1); round++) {
        const reached = gate();
        spy.mockImplementationOnce(async (...args) => {
          reached.open();
          await resume.opened;
          return original(...args);
        });
        const copy = post(command);
        copies.push(copy);
        expect(await Promise.race([reached.opened, copy])).toBeUndefined();
        if (!code) break;
        if (code === 'payment_method_disabled') await methods.update({ code: payment.method }, { enabled: false });
        if (code === 'order_state') await orders.update(order.id, { state: 'Cancelled' });
        if (code === 'payment_method_unavailable') {
          fake.createRefund.mockRejectedValueOnce(new StripeRequestError('Refund amount is too large', 400, undefined, false, 'invalid_request_error'));
        }
        try {
          refusal = await post(command);
          expect(refusal).toMatchObject({ id: command.id, status: 'rejected', error: { code } });
          expect(refusal).not.toHaveProperty('retry');
          expect(refusal).not.toHaveProperty('released');
          const row = await ledger(command.id);
          expect(row).toMatchObject({ status: 'rejected', result: { ...refusal, retry: expect.any(String) } });
          expect(row!.result!.retry).not.toBe(mark);
          mark = row!.result!.retry;
        } finally {
          if (code === 'payment_method_disabled') await methods.update({ code: payment.method }, { enabled: true });
          if (code === 'order_state') await orders.update(order.id, { state: order.state });
        }
      }
      if (winner === 'B') {
        paid = await tillRefund(sale, 4, command.payload.destination);
        paid.payload.adjustmentMinor = paid.payload.totalMinor = 400;
      }
      if (winner !== 'A1') {
        applied = await post(paid);
        expect(applied).toMatchObject({ status: 'applied', refund: { totalMinor: 400 } });
      }
    } finally { resume.open(); spy.mockRestore(); }
    for (const answer of await Promise.all(copies)) {
      if (winner === 'A1') expect(answer).toMatchObject({ status: 'applied', refund: { totalMinor: 400 } });
      else if (winner === 'A3') expect(answer).toEqual({ ...applied, status: 'duplicate' });
      else expect(answer).toEqual(refusal);
    }
    expect(await rows(sale)).toMatchObject([{ state: 'Settled', total: 400, metadata: { tallyClientRefundId: paid.payload.clientRefundId } }]);
    expect(stripe).toHaveLength(method === 'card' ? 1 : 0);
    expect(fake.createRefund).toHaveBeenCalledTimes(scenario === '(m3)' ? 2 : stripe.length);
  });

  it('(m8) A copy waits for the claim and answers duplicate even with the card method disabled', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    command.payload.adjustmentMinor = command.payload.totalMinor = 400;
    const reached = gate(), resume = gate();
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => {
      reached.open();
      await resume.opened;
      return atStripe(pi, amount, { key });
    });
    const first = post(command);
    await reached.opened;
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    await methods.update({ code: 'stripe-terminal' }, { enabled: false });
    try {
      const second = post(command);
      try {
        await vi.waitFor(async () => {
          const waiting = await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND state = 'active' AND wait_event_type = 'Lock' AND query ILIKE '%INSERT INTO%tally_command%'`);
          expect(waiting.length).toBeGreaterThan(0);
        }, { interval: 50, timeout: 5000 });
      } finally { resume.open(); }
      const applied = await first;
      expect(applied).toMatchObject({ status: 'applied', refund: { totalMinor: 400 } });
      expect(await second).toEqual({ ...applied, status: 'duplicate' });
    } finally { await methods.update({ code: 'stripe-terminal' }, { enabled: true }); }
    expect(await rows(sale)).toMatchObject([{ state: 'Settled', total: 400, metadata: { tallyClientRefundId: command.payload.clientRefundId } }]);
    expect(stripe).toHaveLength(1);
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
  });

  it.each(['cash', 'card'] as const)('(m10) A single %s refusal can be retried after enabling the method', async method => {
    const sale = await sell([method]);
    const command = await tillRefund(sale, 4, method === 'cash' ? 'cash' : 'original_method');
    command.payload.adjustmentMinor = command.payload.totalMinor = 400;
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const payment = await connection.rawConnection.getRepository(Payment).findOneByOrFail({ order: { id: decode(sale.id) } });
    await methods.update({ code: payment.method }, { enabled: false });
    try {
      expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'payment_method_disabled' } });
      expect(await rows(sale)).toHaveLength(0);
      expect(fake.createRefund).not.toHaveBeenCalled();
    } finally { await methods.update({ code: payment.method }, { enabled: true }); }
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 400 } });
    expect(await rows(sale)).toMatchObject([{ state: 'Settled', total: 400, metadata: { tallyClientRefundId: command.payload.clientRefundId } }]);
    expect(fake.createRefund).toHaveBeenCalledTimes(method === 'card' ? 1 : 0);
  });

  it.each(['cash', 'card'] as const)('(m11) A %s refund waiting behind C answers the later refusal and only B pays', async method => {
    const session = await openSession();
    const destination = method === 'cash' ? 'cash' : 'original_method';
    const c = await tillRefund(await sell([method], session), 4, destination, session);
    const sale = await sell([method], session);
    const a = await tillRefund(sale, 4, destination, session);
    const b = await tillRefund(sale, 4, destination, session);
    a.payload.adjustmentMinor = a.payload.totalMinor = 400;
    b.payload.adjustmentMinor = b.payload.totalMinor = 400;
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const payment = await connection.rawConnection.getRepository(Payment).findOneByOrFail({ order: { id: decode(sale.id) } });
    const reached = gate(), resume = gate();
    const original = reconciler.reconcileOrder.bind(reconciler);
    const spy = vi.spyOn(reconciler, 'reconcileOrder').mockImplementationOnce(async (...args) => {
      reached.open();
      await resume.opened;
      return original(...args);
    });
    const first = batch([c, a]);
    let refusal: CommandResult;
    try {
      expect(await Promise.race([reached.opened, first])).toBeUndefined();
      await methods.update({ code: payment.method }, { enabled: false });
      try {
        refusal = await post(a);
        expect(refusal).toMatchObject({ id: a.id, status: 'rejected', error: { code: 'payment_method_disabled' } });
        expect(refusal).not.toHaveProperty('retry');
      } finally { await methods.update({ code: payment.method }, { enabled: true }); }
      expect(await post(b)).toMatchObject({ status: 'applied', refund: { totalMinor: 400 } });
    } finally { resume.open(); spy.mockRestore(); }
    const response = await first;
    expect(response.status).toBe(200);
    expect(response.body.results).toEqual([expect.objectContaining({ id: c.id, status: 'applied' }), refusal]);
    expect(await rows(sale)).toMatchObject([{ state: 'Settled', total: 400, metadata: { tallyClientRefundId: b.payload.clientRefundId } }]);
    if (method === 'card') expect(stripe.filter(entry => entry.payment_intent === payment.transactionId)).toHaveLength(1);
  });

  it.each(['cash', 'card'] as const)('(m12) A %s refusal before the batch can be retried after C', async method => {
    const session = await openSession();
    const destination = method === 'cash' ? 'cash' : 'original_method';
    const other = await sell([method], session);
    const sale = await sell([method], session);
    const c = await tillRefund(other, 4, destination, session);
    const a = await tillRefund(sale, 4, destination, session);
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const payment = await connection.rawConnection.getRepository(Payment).findOneByOrFail({ order: { id: decode(sale.id) } });
    await methods.update({ code: payment.method }, { enabled: false });
    try {
      expect(await post(a)).toMatchObject({ status: 'rejected', error: { code: 'payment_method_disabled' } });
    } finally { await methods.update({ code: payment.method }, { enabled: true }); }
    expect(await batch([c, a])).toMatchObject({ status: 200, body: { results: [{ id: c.id, status: 'applied' }, { id: a.id, status: 'applied' }] } });
    expect(await rows(other)).toMatchObject([{ state: 'Settled', metadata: { tallyClientRefundId: c.payload.clientRefundId } }]);
    expect(await rows(sale)).toMatchObject([{ state: 'Settled', metadata: { tallyClientRefundId: a.payload.clientRefundId } }]);
  });

  it('(m13) Two copies in one batch give the same refusal and a later request can retry', async () => {
    const sale = await sell();
    const a = await tillRefund(sale);
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    await methods.update({ code: 'stripe-terminal' }, { enabled: false });
    try {
      const response = await batch([a, a]);
      expect(response.status).toBe(200);
      const [refusal] = response.body.results;
      expect(refusal).toMatchObject({ id: a.id, status: 'rejected', error: { code: 'payment_method_disabled' } });
      expect(refusal).not.toHaveProperty('retry');
      expect(response.body.results).toEqual([refusal, refusal]);
      expect(await rows(sale)).toHaveLength(0);
      expect(stripe).toHaveLength(0);
    } finally { await methods.update({ code: 'stripe-terminal' }, { enabled: true }); }
    expect(await post(a)).toMatchObject({ status: 'applied' });
    expect(await rows(sale)).toMatchObject([{ state: 'Settled', metadata: { tallyClientRefundId: a.payload.clientRefundId } }]);
    expect(stripe).toHaveLength(1);
  });

  it('(m14) A failed retry mark read stops the batch before the first command', async () => {
    const session = await openSession();
    const other = await sell(['card'], session);
    const sale = await sell(['card'], session);
    const c = await tillRefund(other, 4, 'original_method', session);
    const a = await tillRefund(sale, 4, 'original_method', session);
    const spy = vi.spyOn(server.app.get(RefundRefusals), 'retryMarks').mockRejectedValueOnce(new Error('read failed'));
    try {
      expect(await batch([c, a])).toMatchObject({ status: 503, body: { code: 'transient', id: c.id } });
      expect(await rows(other)).toHaveLength(0);
      expect(await rows(sale)).toHaveLength(0);
      expect(stripe).toHaveLength(0);
      expect(await ledger(c.id)).toBeNull();
      expect(await ledger(a.id)).toBeNull();
      expect(await batch([c, a])).toMatchObject({ status: 200, body: { results: [{ id: c.id, status: 'applied' }, { id: a.id, status: 'applied' }] } });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally { spy.mockRestore(); }
  });

  it('A corrected payload can claim a retryable refusal in the same channel', async () => {
    const sale = await sell();
    const command = await tillRefund(sale, 4, 'cash');
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } });
    const row = (await ledger(command.id))!;
    expect(row.result?.retry).toEqual(expect.any(String));
    const repo = connection.rawConnection.getRepository(TallyCommand);
    await repo.update(command.id, { channelId: 'other-channel' });
    try {
      expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'idempotency_mismatch', data: { reason: 'command_in_other_channel' } } });
    } finally { await repo.update(command.id, { channelId: row.channelId }); }
    command.payload.destination = 'original_method';
    const applied = await post(command);
    expect(applied).toMatchObject({ status: 'applied' });
    expect(await post(command)).toEqual({ ...applied, status: 'duplicate' });
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
  });

  it('A permanent refusal replaces a retryable refusal', async () => {
    const command = await tillRefund(await sell());
    const retryable = refuseNext(command, 'order_state');
    expect(await post(command)).toEqual(retryable);
    const refusal = refuseNext(command, 'no_open_session');
    expect(await post(command)).toEqual(refusal);
    expect((await ledger(command.id))?.result).toEqual(refusal);
    expect(await post(command)).toEqual(refusal);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('A manager can release a refund with a retryable refusal', async () => {
    const command = await tillRefund(await sell());
    const refusal = refuseNext(command, 'payment_method_disabled');
    expect(await post(command)).toEqual(refusal);
    expect(await release(command)).toEqual(releaseOf(command, 'nothing_paid'));
    expect((await ledger(command.id))?.result).toEqual(released(command));
    expect(await post(command)).toEqual({ ...released(command), released: true });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('A hold replaces a retryable refusal when Stripe has paid and the order is cancelled', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    const refusal = refuseNext(command, 'payment_method_disabled');
    expect(await post(command)).toEqual(refusal);
    await lose(command);
    expect(await ledger(command.id)).toMatchObject({ status: 'rejected', result: { ...refusal, retry: expect.any(String) } });
    await connection.rawConnection.getRepository(Order).update(decode(sale.id), { state: 'Cancelled' });
    const hold = holdOf(command, stripe[0]);
    expect(await raw(command)).toEqual(hold);
    const row = await ledger(command.id);
    expect(row?.status).toBe('needs_admin');
    expect(row?.result).toEqual({ needsAdmin: { reason: hold.body.reason, message: hold.body.message } });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('A failed write of a retryable refusal asks the till to try again', async () => {
    const command = await tillRefund(await sell());
    const repo = connection.rawConnection.getRepository(TallyCommand);
    const table = ledgerTablePath(repo);
    await repo.query(`ALTER TABLE ${table} ADD CONSTRAINT no_rejected CHECK ("status" <> 'rejected') NOT VALID`);
    try {
      refuseNext(command, 'payment_method_disabled');
      expect((await raw(command)).status).toBe(503);
      expect(await ledger(command.id)).toBeNull();
      expect(fake.createRefund).not.toHaveBeenCalled();
    } finally { await repo.query(`ALTER TABLE ${table} DROP CONSTRAINT no_rejected`); }
    expect(await post(command)).toMatchObject({ status: 'applied' });
  });

  it("(z15) Held refund in the admin's list of sales", async () => {
    const { command: { id } } = await hold(await sell());
    const before = await ledger(id);
    const { tallyNeedsAdminCommands } = await adminClient.query(parse('query { tallyNeedsAdminCommands { id } }'));
    expect(tallyNeedsAdminCommands).not.toContainEqual({ id });
    await expect(adminClient.query(parse(`mutation Resolve($commandId: String!, $resolution: TallyNeedsAdminResolution!, $note: String!) {
      tallyResolveNeedsAdmin(commandId: $commandId, resolution: $resolution, note: $note) { id status }
    }`), { commandId: id, resolution: 'rejected', note: 'x' })).rejects.toThrow('does not need an admin');
    expect(await ledger(id)).toEqual(before);
  });

  it.each([1, 2, 3, 4, 5])('(z17) Command versions 1 to 5, v%i', async version => {
    const command = await tillRefund(await sell(), version);
    const refusal = refuseNext(command, 'no_open_session');
    expect(await post(command)).toEqual(refusal);
    await age(command.id, 61);
    expect(await post(command)).toEqual({ ...refusal, released: true });
  });

  it.each(['a card cannot be read', 'Vendure has a refund of this id'])('(z18) Held, refused again while %s', async cause => {
    const sale = await sell();
    const { command, refund } = await hold(sale);
    refund.status = 'failed';
    const stillHeld = async () => {
      refuseNext(command, 'amount_mismatch');
      expect(await raw(command)).toEqual(holdOf(command, refund));
      expect((await ledger(command.id))?.status).toBe('needs_admin');
    };
    if (cause === 'a card cannot be read') {
      const error = new StripeRequestError('Expired API Key provided: sk_test_refund', 401, undefined, false);
      await whileUnreadable(sale.cards[0].transactionId, error, stillHeld);
    } else await whileRecorded(sale, command, stillHeld);
    const refusal = refuseNext(command, 'amount_mismatch');
    expect(await post(command)).toEqual(refusal);
    expect((await ledger(command.id))?.status).toBe('rejected');
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(z19) A second command for a recorded cash refund has an unknown session', async () => {
    const first = await tillRefund(await sell(['cash']));
    expect(await post(first)).toMatchObject({ status: 'applied' });
    const late = { ...first, id: randomUUID(), payload: { ...first.payload, sessionId: randomUUID() } };
    for (let send = 0; send < 2; send++) {
      const answer = await post(late);
      expect(answer).toMatchObject({ id: late.id, status: 'rejected', error: { code: 'no_open_session' } });
      expect(answer).not.toHaveProperty('released');
    }
    const before = await ledger(late.id);
    expect(before).toMatchObject({ status: 'rejected', result: { error: { code: 'no_open_session' } } });
    const count = (await approvals()).length;
    const unseen = { ...first, id: randomUUID() };
    expect(await release(unseen)).toEqual(recorded);
    expect(await ledger(unseen.id)).toBeNull();
    expect(await approvals()).toHaveLength(count);
    expect(await release(late)).toEqual(recorded);
    expect(await ledger(late.id)).toEqual(before);
    expect(await approvals()).toHaveLength(count);
  });

  it('(z20) A late hold returns the stored answer for an applied refund', async () => {
    const command = await tillRefund(await sell(), 1) as OrderRefundEnvelope<Command['payload']>;
    const applied = await post(command);
    expect(applied).toMatchObject({ status: 'applied' });
    const before = await ledger(command.id);
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const error = new CommandNeedsAdminError(command.id, 'held_at_stripe', 'Late hold');
    expect(await server.app.get(RefundRefusals).hold(ctx, command, error)).toEqual({ ...applied, status: 'duplicate' });
    expect(await ledger(command.id)).toEqual(before);
  });

  it('(y1) Stored refusal, nothing at Stripe, row a minute old', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    const refusal = refuseNext(command, 'amount_mismatch');
    expect(await post(command)).toEqual(refusal);
    await age(command.id, 1);
    const answer = await release(command);
    expect(answer).toEqual(releaseOf(command, 'nothing_paid'));
    const records = await approvals(command);
    expect(records).toMatchObject([{ sessionId: null, variance: null, takenBy: 'found-cashier', approvedBy: manager.userId, approvedByName: 'Till Refund' }]);
    expect(answer.body.release.releasedAt).toBe(records[0].usedAt!.toISOString());
    expect(await ledger(command.id)).toMatchObject({ status: 'rejected', result: released(command) });
    expect(await post(command)).toEqual({ ...released(command), released: true });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await rows(sale)).toHaveLength(0);
  });

  it('(y2) No row, the first answer was lost and nothing landed', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    await lose(command, { lands: false });
    expect(await ledger(command.id)).toBeNull();
    expect(await release(command)).toEqual(releaseOf(command, 'nothing_paid'));
    expect(await ledger(command.id)).toMatchObject({ status: 'rejected', result: released(command) });
    expect(await post(command)).toEqual({ ...released(command), released: true });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await rows(sale)).toHaveLength(0);
  });

  it('(y3) Held refund, Stripe has its money, then fails it', async () => {
    const { command, refund } = await hold(await sell());
    const before = await ledger(command.id);
    const count = (await approvals()).length;
    expect(await release(command)).toEqual(paid(refund));
    expect(await ledger(command.id)).toEqual(before);
    expect(await approvals()).toHaveLength(count);
    refund.status = 'failed';
    expect(await release(command)).toEqual(releaseOf(command, 'nothing_paid'));
    expect(await post(command)).toEqual({ ...released(command), released: true });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(y4) No row, Stripe has the money', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    await lose(command);
    const count = (await approvals()).length;
    expect(await release(command)).toEqual(paid(stripe[0]));
    expect(await ledger(command.id)).toBeNull();
    expect(await approvals()).toHaveLength(count);
    expect(await post(command)).toMatchObject({ status: 'applied' });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect((await rows(sale)).map(row => row.transactionId)).toEqual([stripe[0].id]);
  });

  it.each(['A card cannot be read', 'Stripe lacks the payment'])('(y5) %s', async cause => {
    const sale = await sell(['card', 'card']);
    const command = await tillRefund(sale);
    const pi = sale.cards[1].transactionId;
    const error = cause === 'A card cannot be read' ? new StripeRequestError('Expired API Key provided: sk_test_refund', 401, undefined, false)
      : new StripeRequestError(`No such payment_intent: '${pi}'`, 404, 'resource_missing', false);
    const count = (await approvals()).length;
    await whileUnreadable(pi, error, async () => {
      expect(await release(command)).toEqual({ status: 409, body: { code: 'refund_unreadable',
        message: "The store can't read every card payment of this sale, so it can't tell whether this refund was paid. It was not released." } });
    });
    expect(await ledger(command.id)).toBeNull();
    expect(await approvals()).toHaveLength(count);
  });

  it.each(['applied', 'recorded by the hourly task'])('(y6) The refund is %s', async state => {
    const sale = await sell();
    let command: Command;
    if (state === 'applied') {
      command = await tillRefund(sale);
      expect(await post(command)).toMatchObject({ status: 'applied' });
    } else {
      const held = await hold(sale);
      command = held.command;
      held.refund.created = seconds() - 24 * 3600 - 60;
      await task();
    }
    expect(await rows(sale)).toHaveLength(1);
    const before = await ledger(command.id);
    const count = (await approvals()).length;
    expect(await release(command)).toEqual(recorded);
    expect(await ledger(command.id)).toEqual(before);
    expect(await approvals()).toHaveLength(count);
  });

  it('(y7) Wrong password and a user without the right stay failed attempts', async () => {
    const command = await tillRefund(await sell());
    const clerk = await administrator(['TallyPosSell']);
    const count = (await approvals()).length;
    expect(await release(command, { password: 'wrong-password' })).toEqual({ status: 401,
      body: { code: 'approval_invalid_credentials', message: 'The username or password is wrong.' } });
    expect(await release(command, { username: clerk.username })).toEqual({ status: 403,
      body: { code: 'approval_forbidden', message: "This user can't approve releasing a refund." } });
    expect((await approvals()).slice(count)).toMatchObject([{ approvedBy: null, usedAt: null }, { approvedBy: null, usedAt: null }]);
    expect(await ledger(command.id)).toBeNull();
    expect(await post(command)).toMatchObject({ status: 'applied' });
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
  });

  it('(y8) The id stands with another payload or in another channel', async () => {
    const command = await tillRefund(await sell());
    const refusal = refuseNext(command, 'amount_mismatch');
    expect(await post(command)).toEqual(refusal);
    const row = (await ledger(command.id))!;
    const count = (await approvals()).length;
    const mismatch = { status: 409, body: { code: 'refund_mismatch',
      message: "The store has a different request under this refund's id. It was not released." } };
    expect(await release({ ...command, payload: { ...command.payload, reason: 'Different reason' } })).toEqual(mismatch);
    expect(await ledger(command.id)).toEqual(row);
    const repo = connection.rawConnection.getRepository(TallyCommand);
    await repo.update(command.id, { channelId: 'other-channel' });
    try {
      expect(await release(command)).toEqual(mismatch);
      expect(await ledger(command.id)).toEqual({ ...row, channelId: 'other-channel' });
    } finally { await repo.update(command.id, { channelId: row.channelId }); }
    expect(await approvals()).toHaveLength(count);
  });

  it('(y9) The same release sent again requires sign-in and returns the first record', async () => {
    const command = await tillRefund(await sell());
    const before = (await approvals()).length;
    const first = await release(command);
    expect(first).toEqual(releaseOf(command, 'nothing_paid'));
    expect(await release(command)).toEqual(first);
    expect(await approvals()).toHaveLength(before + 1);
    expect(await release(command, { password: 'wrong-password' })).toEqual({ status: 401,
      body: { code: 'approval_invalid_credentials', message: 'The username or password is wrong.' } });
    const count = (await approvals()).length;
    expect(await release(command, { releasedBy: 'another-cashier' })).toEqual(first);
    expect(await approvals(command)).toHaveLength(1);
    expect(await approvals()).toHaveLength(count);
  });

  it('(y10) A copy waits before its claim during the release', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    const reached = gate(), resume = gate();
    const original = reconciler.reconcileOrder.bind(reconciler);
    const spy = vi.spyOn(reconciler, 'reconcileOrder').mockImplementationOnce(async (...args) => {
      reached.open();
      await resume.opened;
      return original(...args);
    });
    const copy = post(command);
    await reached.opened;
    try {
      expect(await release(command)).toEqual(releaseOf(command, 'nothing_paid'));
    } finally { resume.open(); spy.mockRestore(); }
    expect(await copy).toEqual({ ...released(command), released: true });
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await rows(sale)).toHaveLength(0);
  });

  it.each([
    ['(y11) A copy holds its claim and pays during the release', false],
    ['(y12) A copy holds its claim past the lock timeout', true],
  ] as const)('%s', async (_title, timeout) => {
    const sale = await sell();
    const command = await tillRefund(sale);
    const count = (await approvals()).length;
    const reached = gate(), resume = gate();
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => {
      reached.open();
      await resume.opened;
      return atStripe(pi, amount, { key });
    });
    const copy = post(command);
    await reached.opened;
    const answer = release(command);
    try {
      if (timeout) {
        expect(await answer).toEqual({ status: 503, body: { code: 'refund_busy',
          message: 'The store is working on this refund. Try again in a minute.' } });
        expect(await ledger(command.id)).toBeNull();
      } else {
        await vi.waitFor(async () => {
          const waiting = await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND state = 'active' AND wait_event_type = 'Lock' AND query ILIKE '%INSERT INTO%tally_command%'`);
          expect(waiting.length).toBeGreaterThan(0);
        }, { interval: 50, timeout: 5000 });
      }
    } finally { resume.open(); }
    expect(await copy).toMatchObject({ status: 'applied' });
    if (!timeout) expect(await answer).toEqual(recorded);
    expect(await approvals()).toHaveLength(count);
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
    expect(await rows(sale)).toHaveLength(1);
    expect((await ledger(command.id))?.status).toBe('applied');
  });

  it("(y13) Stripe's refund appears after the release", async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    const { pi, key } = await lose(command, { lands: false });
    expect(await release(command)).toEqual(releaseOf(command, 'nothing_paid'));
    const before = await ledger(command.id);
    expect(before).toMatchObject({ status: 'rejected', result: released(command) });
    const refund = atStripe(pi, 1000, { key });
    expect(await post(command)).toEqual(released(command));
    expect(await ledger(command.id)).toEqual(before);
    const count = (await approvals()).length;
    expect(await release(command)).toEqual(paid(refund));
    expect(await approvals()).toHaveLength(count);
    expect(await ledger(command.id)).toEqual(before);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await rows(sale)).toHaveLength(0);
  });

  it('(y14) Malformed bodies leave no approval row', async () => {
    const command = await tillRefund(await sell());
    const count = (await approvals()).length;
    const invalid = (message: string) => ({ status: 400, body: { code: 'invalid_payload', message } });
    expect(await release(command, { refundRelease: undefined })).toEqual(invalid('releasedBy: allowed only with refundRelease'));
    for (const key of ['sessionId', 'variance', 'closureId', 'counted', 'parkedSale', 'takenBy', 'parkedDiscard', 'discardedBy', 'droppedCommands', 'droppedBy']) {
      expect(await release(command, { [key]: null })).toEqual(invalid('refundRelease: not allowed with the fields of another approval'));
    }
    const badCommand = invalid("refundRelease: expected the refund's command as it was sent");
    for (const refundRelease of [null, [], 'refund', { ...command, type: 'order.create' }, { ...command, version: 6 },
      { ...command, version: '4' }, { ...command, id: 'customer-lock:1' }, { ...command, payload: [] }, { ...command, payload: null }]) {
      expect(await release(command, { refundRelease })).toEqual(badCommand);
    }
    for (const value of [undefined, 1, '', 'bad\u0000text', 'x'.repeat(65)]) {
      expect(await release(command, { refundRelease: { ...command, id: value } })).toEqual(badCommand);
      for (const key of ['orderId', 'clientRefundId', 'destination']) {
        expect(await release(command, { refundRelease: { ...command, payload: { ...command.payload, [key]: value } } })).toEqual(badCommand);
      }
    }
    for (const releasedBy of [undefined, 1, '', 'bad\u0000text', 'x'.repeat(256)]) {
      expect(await release(command, { releasedBy })).toEqual(invalid('releasedBy: expected a non-empty string of at most 255 characters'));
    }
    expect(await approvals()).toHaveLength(count);
    expect(await ledger(command.id)).toBeNull();
  });

  it('(y15) Cash refund on a card sale and a sale without a card never ask Stripe', async () => {
    for (const method of ['card', 'cash'] as const) {
      const command = await tillRefund(await sell([method]), 4, method === 'card' ? 'cash' : 'original_method');
      vi.clearAllMocks();
      expect(await release(command)).toEqual(releaseOf(command, 'no_card'));
      expect(await post(command)).toEqual({ ...released(command), released: true });
      for (const request of Object.values(fake)) expect(request).not.toHaveBeenCalled();
    }
  });

  it('(y16) Release of a refund applied in cash', async () => {
    const sale = await sell(['cash']);
    const command = await tillRefund(sale);
    expect(await post(command)).toMatchObject({ status: 'applied' });
    const before = await ledger(command.id);
    expect(before?.status).toBe('applied');
    const count = (await approvals()).length;
    expect(await release(command)).toEqual(recorded);
    expect(await ledger(command.id)).toEqual(before);
    expect(await approvals()).toHaveLength(count);
    expect(await rows(sale)).toHaveLength(1);
    expect(await post(command)).toMatchObject({ status: 'duplicate' });
  });

  it('(y17) A held retry keeps its row locked past the release timeout', async () => {
    const { command, refund } = await hold(await sell());
    refund.status = 'failed';
    const count = (await approvals()).length;
    const reached = gate(), resume = gate();
    const registers = server.app.get(RegisterService);
    openSessionFor.mockImplementationOnce(async (...args) => {
      reached.open();
      await resume.opened;
      return RegisterService.prototype.openSessionFor.call(registers, ...args);
    });
    const retry = post(command);
    await reached.opened;
    try {
      expect(await release(command)).toEqual({ status: 503, body: { code: 'refund_busy',
        message: 'The store is working on this refund. Try again in a minute.' } });
    } finally { resume.open(); }
    expect(await retry).toMatchObject({ status: 'applied' });
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
    expect((await ledger(command.id))?.status).toBe('applied');
    expect(await approvals()).toHaveLength(count);
  });

  it('(y18) A paid refund cannot be released when its card method is unknown', async () => {
    const sale = await sell();
    const command = await tillRefund(sale);
    await lose(command);
    const payments = connection.rawConnection.getRepository(Payment);
    const payment = await payments.findOneByOrFail({ id: decode(sale.cards[0].id) });
    const { createPaymentMethod: spare } = await adminClient.query(parse('mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }'), { input: {
      code: 'stripe-spare', enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Spare', description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_refund' }, { name: 'locationId', value: 'tml_test' }] } } });
    try {
      await payments.update(payment.id, { method: 'stripe-gone' });
      const refusal = refuseNext(command, 'amount_mismatch');
      expect(await post(command)).toEqual(refusal);
      const before = await ledger(command.id);
      expect(before?.status).toBe('rejected');
      const records = await approvals();
      expect(await release(command)).toMatchObject({ status: 409, body: { code: 'refund_unreadable' } });
      expect(await ledger(command.id)).toEqual(before);
      expect(await approvals()).toEqual(records);
      await age(command.id, 61);
      expect(await post(command)).toEqual(refusal);
    } finally {
      await payments.update(payment.id, { method: payment.method });
      await adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id) { result } }'), { id: spare.id });
    }
  });

  it.each([
    ['plain error', new Error('Release failed')],
    ['deadlock', Object.assign(new Error('Release failed'), { driverError: { code: '40P01' } })],
  ] as const)('(y19) A release failure does not count as a failed sign-in: %s', async (_title, error) => {
    const command = await tillRefund(await sell());
    const count = (await approvals()).length;
    const spy = vi.spyOn(server.app.get(RefundRefusals), 'release').mockRejectedValueOnce(error);
    try {
      expect((await release(command)).status).toBe(500);
    } finally { spy.mockRestore(); }
    expect(await approvals()).toHaveLength(count);
    expect(await release(command)).toEqual(releaseOf(command, 'nothing_paid'));
  });
});
