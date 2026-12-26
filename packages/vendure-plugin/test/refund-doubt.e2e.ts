import { randomUUID } from 'node:crypto';
import { Payment, Refund, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECONCILE_TASK_MAX_PAYMENTS } from '../src/config/pending-refund-task';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { TallyRegisterApproval } from '../src/entities/register.entities';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { MAX_APPROVAL_FAILURES_PER_ACTOR } from '../src/service/constants';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler, tillRefundKey } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { opened, open }; };

describe('a manager releases a refund with unread cards (#1323)', () => {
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
  const { server, adminClient, variantIds, decode } = environment;
  let connection: TransactionalConnection;
  let reconciler: PendingRefundReconciler;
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
    base = await server.app.getUrl();
    manager = await administrator(['ApproveTallyPosVariance']);
  });
  afterAll(() => server.destroy());
  beforeEach(() => { stripe.length = 0; vi.clearAllMocks(); fake.listRefunds.mockImplementation(list); });

  async function administrator(permissions: Array<'TallyPosSell' | 'ApproveTallyPosVariance'>) {
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query(parse('mutation Role($input: CreateRoleInput!) { createRole(input: $input) { id } }'),
      { input: { code: `refund-${randomUUID()}`, description: 'Till refund test', permissions, channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    const { createAdministrator } = await adminClient.query(parse('mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { user { id } } }'),
      { input: { firstName: 'Till', lastName: 'Refund', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    return { username: emailAddress, userId: decode(createAdministrator.user.id) };
  }

  async function raw(command: unknown) {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` },
      body: JSON.stringify({ commands: [command] }) });
    return { status: response.status, body: await response.json() };
  }
  async function post(command: unknown): Promise<CommandResult> {
    const response = await raw(command);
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
  async function sell(count = 1) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: count, unitPriceMinor: 800 }]);
    const createdAt = new Date().toISOString();
    const payments = Array.from({ length: count }, () => {
      const clientPaymentId = randomUUID();
      const pi = 'pi_' + randomUUID().replaceAll('-', '');
      intents.set(pi, { object: 'payment_intent', id: pi, status: 'succeeded', amount: 1000, amount_capturable: 0, amount_received: 1000,
        currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId } });
      return { clientPaymentId, method: 'external', methodId: 'stripe-terminal', amountMinor: 1000, reference: pi };
    });
    const result = await post({ ...command, version: 10, createdAt, payload: { ...command.payload, createdAt, payments } });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const id = result.serverRefs!.orderId;
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { payments { id transactionId } } }'), { id });
    const cards: Array<{ id: string; transactionId: string }> = order.payments;
    cards.sort((a, b) => Number(decode(a.id)) - Number(decode(b.id)));
    fake.listRefunds.mockClear();
    return { id, cards };
  }
  type Sale = Awaited<ReturnType<typeof sell>>;
  async function tillRefund(sale: Sale) {
    return envelope('order.refund', 4, { clientRefundId: randomUUID(), orderId: sale.id, ...await openSession(), cashierRef: 'found-cashier',
      createdAt: new Date().toISOString(), lines: [], shippingMinor: 0, adjustmentMinor: 1000, destination: 'original_method', reason: 'Returned at till', totalMinor: 1000 });
  }
  type Command = Awaited<ReturnType<typeof tillRefund>>;
  async function release(command: Command, overrides: Record<string, unknown> = {}) {
    const response = await fetch(`${base}/tally/v1/register-approvals`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}` },
      body: JSON.stringify({ refundRelease: command, unreadConfirmed: true, releasedBy: 'found-cashier', username: manager.username, password: 'till-password', ...overrides }) });
    return { status: response.status, body: await response.json() };
  }
  const approvals = (command?: Command) => connection.rawConnection.getRepository(TallyRegisterApproval).find({
    where: { kind: 'refund_release', ...(command && { usedByCommandId: command.id }) }, order: { createdAt: 'ASC' },
  });
  const releaseOf = (command: Command, stripe: 'nothing_paid' | 'not_readable') => ({ status: 200, body: { release: { stripe, commandId: command.id, clientRefundId: command.payload.clientRefundId,
    releasedBy: 'found-cashier', approvedBy: manager.userId, approvedByName: 'Till Refund', releasedAt: expect.any(String) } } });
  const released = ({ id }: Command) => ({ id, status: 'rejected', error: { code: 'released_by_manager',
    message: 'A manager released this refund; nothing was refunded' } });
  const paid = (refund: StripeRefund) => ({ status: 409, body: { code: 'refund_paid',
    message: `Stripe already has 10.00 EUR of this refund: ${refund.id} for 10.00 EUR. It was not released.` } });
  const recorded = { status: 409, body: { code: 'refund_recorded', message: 'This refund is already recorded in the store. It was not released.' } };
  const task = () => reconciler.reconcileDue(RECONCILE_TASK_MAX_PAYMENTS);
  const rows = (sale: Sale) => connection.rawConnection.getRepository(Refund).find({ where: { payment: { order: { id: decode(sale.id) } } } });
  const ledger = (id: string) => connection.rawConnection.getRepository(TallyCommand).findOneBy({ id });
  async function notes({ id }: Sale) {
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { history { items { type data isPublic } } } }'), { id });
    return order.history.items.filter((entry: { type: string }) => entry.type === 'ORDER_NOTE');
  }
  const outage = new StripeRequestError('Expired API Key provided: sk_test_refund', 401, undefined, false);
  function landed(sale: Sale, command: Command) {
    const { id, transactionId } = sale.cards[0];
    return atStripe(transactionId, 1000, { key: tillRefundKey(command.payload.clientRefundId, { id: decode(id), transactionId }) });
  }
  async function expectDoubt(sale: Sale, command: Command, unread = sale.cards.map(card => card.transactionId).sort()) {
    const { clientRefundId } = command.payload;
    expect(await release(command)).toEqual(releaseOf(command, 'not_readable'));
    expect(await ledger(command.id)).toMatchObject({ status: 'rejected', result: released(command) });
    expect(await approvals(command)).toMatchObject([{ approvedBy: manager.userId, takenBy: 'found-cashier', droppedKey: decode(sale.id),
      droppedCommands: { clientRefundId, amountMinor: 1000, unread } }]);
    expect(await notes(sale)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
      note: `Refund ${clientRefundId} of 10.00 EUR was released while Stripe could not be read. The customer may already have this money by card: look in Stripe. Cashier: found-cashier. Approved by: Till Refund.` } }]);
    expect(await rows(sale)).toHaveLength(0);
    expect(fake.createRefund).not.toHaveBeenCalled();
  }

  it('(u1) An unreadable card without confirmation leaves nothing stored', async () => {
    const sale = await sell(), command = await tillRefund(sale);
    const before = await approvals();
    fake.listRefunds.mockRejectedValueOnce(outage);
    expect(await release(command, { unreadConfirmed: undefined })).toMatchObject({ status: 409, body: { code: 'refund_unreadable' } });
    expect(await ledger(command.id)).toBeNull();
    expect(await approvals()).toEqual(before);
    expect(await notes(sale)).toEqual([]);
  });

  it('(u2a) No matching card method', async () => {
    const sale = await sell(), command = await tillRefund(sale);
    const payments = connection.rawConnection.getRepository(Payment);
    const payment = await payments.findOneByOrFail({ id: decode(sale.cards[0].id) });
    const { createPaymentMethod: spare } = await adminClient.query(parse('mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }'), { input: {
      code: 'stripe-spare', enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Spare', description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_refund' }, { name: 'locationId', value: 'tml_test' }] } } });
    try {
      await payments.update(payment.id, { method: 'stripe-gone' });
      await expectDoubt(sale, command);
    } finally {
      await payments.update(payment.id, { method: payment.method });
      await adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id) { result } }'), { id: spare.id });
    }
  });

  it('(u2b) Stripe does not know one payment', async () => {
    const sale = await sell(2), command = await tillRefund(sale);
    const pi = sale.cards[1].transactionId;
    fake.listRefunds.mockImplementation(async asked => {
      if (asked === pi) throw new StripeRequestError(`No such payment_intent: '${pi}'`, 404, 'resource_missing', false);
      return list(asked);
    });
    await expectDoubt(sale, command, [pi]);
  });

  it('(u2c) Stripe fails on both cards of a held refund', async () => {
    const sale = await sell(2), command = await tillRefund(sale);
    command.payload.sessionId = randomUUID();
    landed(sale, command);
    expect(await raw(command)).toMatchObject({ status: 409, body: { code: 'needs_admin', reason: 'held_at_stripe' } });
    expect((await ledger(command.id))?.status).toBe('needs_admin');
    fake.listRefunds.mockRejectedValue(outage);
    await expectDoubt(sale, command);
  });

  it('(u3) Nothing paid on readable cards leaves no doubt', async () => {
    const sale = await sell(2), command = await tillRefund(sale);
    const answer = await release(command);
    expect(answer).toEqual(releaseOf(command, 'nothing_paid'));
    expect(await release(command)).toEqual(answer);
    expect(await approvals(command)).toMatchObject([{ droppedKey: null, droppedCommands: null }]);
    expect(await notes(sale)).toEqual([]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(u4) A paid card takes precedence over an unreadable one', async () => {
    const sale = await sell(2), command = await tillRefund(sale);
    const refund = landed(sale, command), before = await approvals();
    fake.listRefunds.mockImplementation(async pi => { if (pi === sale.cards[1].transactionId) throw outage; return list(pi); });
    expect(await release(command)).toEqual(paid(refund));
    expect(await ledger(command.id)).toBeNull();
    expect(await approvals()).toEqual(before);
    expect(await notes(sale)).toEqual([]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(u5) Vendure has recorded the refund even though Stripe cannot be read now', async () => {
    const sale = await sell(), command = await tillRefund(sale);
    landed(sale, command).created = seconds() - 24 * 3600 - 60;
    await task();
    expect(await rows(sale)).toHaveLength(1);
    fake.listRefunds.mockRejectedValue(outage);
    expect(await release(command)).toEqual(recorded);
    expect(await ledger(command.id)).toBeNull();
    expect(await approvals(command)).toHaveLength(0);
  });

  it('(u6) Release times out behind a running send and the send pays', async () => {
    const sale = await sell(), command = await tillRefund(sale);
    const reached = gate(), resume = gate();
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => {
      reached.open();
      await resume.opened;
      return atStripe(pi, amount, { key });
    });
    const copy = post(command);
    await reached.opened;
    try {
      expect(await release(command)).toMatchObject({ status: 503, body: { code: 'refund_busy' } });
    } finally { resume.open(); }
    expect(await copy).toMatchObject({ status: 'applied' });
    expect(await approvals(command)).toHaveLength(0);
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
    expect(await rows(sale)).toHaveLength(1);
  });

  it('(u7) A late copy stays released before and after the task finds the young refund on this order', async () => {
    const sale = await sell(), other = await sell(), command = await tillRefund(sale);
    fake.listRefunds.mockRejectedValue(outage);
    await expectDoubt(sale, command);
    const replay = { ...released(command), released: true };
    expect(await post(command)).toEqual(replay);
    fake.listRefunds.mockImplementation(list);
    const refund = landed(sale, command);
    landed(other, command);
    expect(await post(command)).toEqual(replay);
    await task();
    expect(await rows(sale)).toMatchObject([{ transactionId: refund.id, metadata: { tallyClientRefundId: command.payload.clientRefundId } }]);
    expect(await rows(other)).toHaveLength(0);
    expect(await post(command)).toEqual(replay);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(u8) Concurrent releases and a repeat after Stripe recovers share one approval and note', async () => {
    const sale = await sell(), command = await tillRefund(sale);
    const before = await approvals();
    fake.listRefunds.mockRejectedValue(outage);
    const [first, second] = await Promise.all([release(command), release(command)]);
    expect(first).toEqual(releaseOf(command, 'not_readable'));
    expect(second).toEqual(first);
    fake.listRefunds.mockImplementation(list);
    expect(await release(command)).toEqual(first);
    expect(await approvals()).toHaveLength(before.length + 1);
    expect(await notes(sale)).toHaveLength(1);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('Only true with a refund and positive safe total is admitted', async () => {
    const command = await tillRefund(await sell()), before = await approvals();
    for (const unreadConfirmed of [false, null, 1, 'true']) expect((await release(command, { unreadConfirmed })).status).toBe(400);
    expect((await release(command, { refundRelease: undefined, releasedBy: undefined, sessionId: command.payload.sessionId, variance: { cash: 1 } })).status).toBe(400);
    for (const totalMinor of [undefined, '1000', 0, -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await release(command, { refundRelease: { ...command, payload: { ...command.payload, totalMinor } } })).status).toBe(400);
    }
    expect(await approvals()).toEqual(before);
    expect(await ledger(command.id)).toBeNull();
    expect(fake.listRefunds).not.toHaveBeenCalled();
  });

  it('(u9) Wrong password, missing permission and rate limit leave the ledger untouched', async () => {
    const command = await tillRefund(await sell()), clerk = await administrator(['TallyPosSell']);
    expect((await release(command, { username: clerk.username })).status).toBe(403);
    for (let i = 1; i < MAX_APPROVAL_FAILURES_PER_ACTOR; i++) expect((await release(command, { password: 'wrong-password' })).status).toBe(401);
    expect((await release(command)).status).toBe(429);
    expect(await ledger(command.id)).toBeNull();
    expect(fake.listRefunds).not.toHaveBeenCalled();
    expect(fake.createRefund).not.toHaveBeenCalled();
  });
});
