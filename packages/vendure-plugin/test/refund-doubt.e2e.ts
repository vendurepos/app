import { randomUUID } from 'node:crypto';
import { Payment, Refund, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECONCILE_TASK_MAX_PAYMENTS } from '../src/config/pending-refund-task';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { TallyRegisterApproval } from '../src/entities/register.entities';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { ledgerTablePath } from '../src/service/command-ledger';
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
  async function sell(count = 1, cashUnits = 0) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: count + cashUnits, unitPriceMinor: 800 }]);
    const createdAt = new Date().toISOString();
    const terminal = Array.from({ length: count }, () => {
      const clientPaymentId = randomUUID();
      const pi = 'pi_' + randomUUID().replaceAll('-', '');
      intents.set(pi, { object: 'payment_intent', id: pi, status: 'succeeded', amount: 1000, amount_capturable: 0, amount_received: 1000,
        currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId } });
      return { clientPaymentId, method: 'external', methodId: 'stripe-terminal', amountMinor: 1000, reference: pi };
    });
    const payments = cashUnits ? [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: cashUnits * 1000 }, ...terminal] : terminal;
    const result = await post({ ...command, version: 10, createdAt, payload: { ...command.payload, createdAt, payments } });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const id = result.serverRefs!.orderId;
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { payments { id transactionId } } }'), { id });
    const cards: Array<{ id: string; transactionId: string }> = order.payments;
    cards.sort((a, b) => Number(decode(a.id)) - Number(decode(b.id)));
    fake.listRefunds.mockClear();
    return { id, cards: cards.filter(card => intents.has(card.transactionId)) };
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
      note: `Refund ${clientRefundId} of 10.00 EUR was released while the card payment could not be checked in Stripe. The customer may already have part or all of it by card: look in the Stripe account that took the payment. Cashier: found-cashier. Approved by: Till Refund.` } }]);
    expect(await rows(sale)).toHaveLength(0);
    expect(fake.createRefund).not.toHaveBeenCalled();
  }

  async function afterRelease(cashUnits = 2, count = 1) {
    const sale = await sell(count, cashUnits), a = await tillRefund(sale), b = await tillRefund(sale);
    fake.listRefunds.mockRejectedValue(outage);
    const released = await release(a);
    expect(released).toEqual(releaseOf(a, 'not_readable'));
    fake.listRefunds.mockClear();
    return { sale, a, b, releasedAt: released.body.release.releasedAt };
  }
  const approvalRows = () => connection.rawConnection.getRepository(TallyRegisterApproval);
  const forSale = (sale: Sale) => ({ kind: 'refund_in_doubt' as const, droppedKey: decode(sale.id) });
  async function requestApproval(refundInDoubt: { orderId: string; totalMinor: number; givenUpMinor: number }) {
    const response = await fetch(`${base}/tally/v1/register-approvals`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}` },
      body: JSON.stringify({ refundInDoubt, refundedBy: 'cashier-b', username: manager.username, password: 'till-password' }) });
    return { status: response.status, body: await response.json() };
  }
  async function approve(sale: Sale, totalMinor = 1000, givenUpMinor = 1000) {
    const refundInDoubt = { orderId: sale.id, totalMinor, givenUpMinor };
    const response = await requestApproval(refundInDoubt);
    const { body } = response;
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body).toEqual({ refundApproval: { ...refundInDoubt, approvedBy: manager.userId, approvedByName: 'Till Refund', expiresAt: expect.any(String) } });
    expect(Date.parse(body.refundApproval.expiresAt)).toBeGreaterThan(Date.now());
  }
  const required = (b: Command, givenUpMinor = 1000) => ({ id: b.id, status: 'rejected', released: true, error: {
    code: 'refund_approval_required', data: { orderId: b.payload.orderId, givenUpMinor } } });
  const appliedCash = { status: 'applied', refund: { totalMinor: 1000, byMethod: { cash: 1000 } } };

  it('(r1) The cash plan checks Stripe again and goes ahead when nothing was paid', async () => {
    const { sale, b } = await afterRelease();
    fake.listRefunds.mockImplementation(list);
    expect(await post(b)).toMatchObject(appliedCash);
    expect(fake.listRefunds).toHaveBeenCalledTimes(2); // reconciliation, then under the order lock
    expect(fake.listRefunds).toHaveBeenCalledWith(sale.cards[0].transactionId);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await notes(sale)).toHaveLength(1);
  });

  it('(r1c) A card plan goes ahead when nothing was paid', async () => {
    const { sale, b } = await afterRelease(0);
    fake.listRefunds.mockImplementation(list);
    expect(await post(b)).toMatchObject({ status: 'applied' });
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
    expect(await rows(sale)).toMatchObject([{ transactionId: stripe[0].id }]);
  });

  it.each([['(r2)', 2], ['(r2c)', 0]] as const)('%s A is recorded before B asks to confirm the found refund', async (_, cash) => {
    const { sale, a, b } = await afterRelease(cash);
    const refund = landed(sale, a);
    fake.listRefunds.mockImplementation(list);
    expect(await post(b)).toMatchObject({ status: 'rejected', error: { code: 'found_refunds_unconfirmed', data: { foundRefundsMinor: 1000 } } });
    expect(await rows(sale)).toMatchObject([{ transactionId: refund.id, metadata: { tallyClientRefundId: a.payload.clientRefundId, tallyFoundAtStripe: expect.any(String) } }]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3])('(r3) Version %i names the found Stripe refund before paying cash', async version => {
    const { sale, a, b } = await afterRelease();
    const refund = landed(sale, a);
    fake.listRefunds.mockImplementation(list);
    expect(await post({ ...b, version })).toMatchObject({ status: 'rejected', error: { code: 'payment_method_unavailable',
      message: expect.stringContaining(`refund_mismatch: Stripe refund ${refund.id} for 1000`) } });
    expect(await rows(sale)).toMatchObject([{ transactionId: refund.id }]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r4) A Stripe refund above the card payment cannot be recorded and blocks cash', async () => {
    const { sale, a, b } = await afterRelease();
    const refund = landed(sale, a);
    refund.amount = 1001;
    fake.listRefunds.mockImplementation(list);
    expect(await post(b)).toMatchObject({ status: 'rejected', error: { code: 'payment_method_unavailable',
      message: `Vendure did not settle the refund under payment method stripe-terminal (refund_mismatch: Stripe refund ${refund.id} for 1001 is not recorded in Vendure; reconcile in Stripe before refunding); nothing was refunded` } });
    expect(await rows(sale)).toHaveLength(0);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r5) An unreadable card leaves a final refusal naming the release and no payment', async () => {
    const { sale, a, b, releasedAt } = await afterRelease();
    const result = { id: b.id, status: 'rejected', error: { code: 'refund_approval_required',
      message: 'The card payment cannot be checked in Stripe, and 10.00 EUR of refunds on this sale was released without knowing whether Stripe paid any of it. The customer may already have part or all of it by card. Look in the Stripe account that took the payment before you hand over cash. A manager must approve this refund.',
      data: { orderId: sale.id, givenUpMinor: 1000, refunds: [{ clientRefundId: a.payload.clientRefundId, amountMinor: 1000, approvedByName: 'Till Refund', releasedAt }] } } };
    expect(await post(b)).toEqual({ ...result, released: true });
    expect((await ledger(b.id))?.result).toEqual(result);
    fake.listRefunds.mockImplementation(list);
    expect(await post(b)).toEqual({ ...result, released: true });
    expect(await rows(sale)).toHaveLength(0);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r5c) Stripe still cannot be read on a card plan', async () => {
    const { sale, b } = await afterRelease(0);
    expect(await raw(b)).toMatchObject({ status: 503, body: { code: 'transient' } });
    expect(await rows(sale)).toHaveLength(0);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r6) Approval pays cash once and adds one private note', async () => {
    const { sale, b } = await afterRelease();
    await approve(sale);
    expect(await post(b)).toMatchObject(appliedCash);
    expect(await post(b)).toMatchObject({ status: 'duplicate' });
    expect(await rows(sale)).toMatchObject([{ total: 1000, metadata: { tallyClientRefundId: b.payload.clientRefundId } }]);
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedAt: expect.any(Date), usedByCommandId: b.id, takenBy: 'cashier-b',
      variance: null, approvedBy: manager.userId, droppedCommands: { totalMinor: 1000, givenUpMinor: 1000 } }]);
    const history = await notes(sale);
    expect(history).toHaveLength(2);
    expect(history).toContainEqual({ type: 'ORDER_NOTE', isPublic: false, data: {
      note: `Refund ${b.payload.clientRefundId} was paid while the card payment could not be checked in Stripe; 10.00 EUR of refunds on this sale had been released before. Cashier: cashier-b. Approved by: Till Refund.` } });
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r7) A 503 at the ledger write rolls back approval use and the note until retry', async () => {
    const { sale, b } = await afterRelease();
    await approve(sale);
    const repo = connection.rawConnection.getRepository(TallyCommand);
    const table = ledgerTablePath(repo);
    await repo.query(`ALTER TABLE ${table} ADD CONSTRAINT no_applied CHECK ("status" <> 'applied') NOT VALID`);
    try {
      expect((await raw(b)).status).toBe(503);
      expect(await ledger(b.id)).toBeNull();
      expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedAt: null, usedByCommandId: null }]);
      expect(await rows(sale)).toHaveLength(0);
      expect(await notes(sale)).toHaveLength(1);
    } finally { await repo.query(`ALTER TABLE ${table} DROP CONSTRAINT no_applied`); }
    expect(await post(b)).toMatchObject(appliedCash);
    expect(await rows(sale)).toHaveLength(1);
    expect(await notes(sale)).toHaveLength(2);
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedByCommandId: b.id }]);
  });

  it('(r8a) An approval for another sale cannot pay this refund', async () => {
    const { sale, b } = await afterRelease();
    fake.listRefunds.mockImplementation(list);
    const other = await afterRelease();
    await approve(other.sale);
    expect(await post(b)).toMatchObject(required(b));
    expect(await rows(sale)).toHaveLength(0);
    expect(await approvalRows().findBy(forSale(other.sale))).toMatchObject([{ usedAt: null }]);
  });

  it.each([['(r8b)', 999, 1000], ['(r8c)', 1000, 999]] as const)(
    '%s The refund total and the sum in doubt must both match', async (_, total, sum) => {
      const { sale, b } = await afterRelease();
      await approve(sale, total, sum);
      expect(await post(b)).toMatchObject(required(b));
      expect(await rows(sale)).toHaveLength(0);
      expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedAt: null }]);
    });

  it('(r8d) An expired approval cannot pay', async () => {
    const { sale, b } = await afterRelease();
    await approve(sale);
    await approvalRows().update(forSale(sale), { expiresAt: new Date(Date.now() - 1000) });
    expect(await post(b)).toMatchObject(required(b));
    expect(await rows(sale)).toHaveLength(0);
  });

  it('(r8e) A used approval cannot pay another refund of the same amount', async () => {
    const { sale, b } = await afterRelease();
    await approve(sale);
    expect(await post(b)).toMatchObject(appliedCash);
    const next = await tillRefund(sale);
    expect(await post(next)).toMatchObject(required(next));
    expect(await rows(sale)).toHaveLength(1);
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedByCommandId: b.id }]);
  });

  it('(r8f) Two tills refunding at the same time can use one approval only once', async () => {
    const { sale, b } = await afterRelease();
    const other = await tillRefund(sale);
    other.deviceId = 'second-till';
    await approve(sale);
    const [first, second] = await Promise.all([post(b), post(other)]);
    const [paid, refused] = first.status === 'applied' ? [b, other] : [other, b];
    expect(first.status === 'applied' ? first : second).toMatchObject({ id: paid.id, ...appliedCash });
    expect(first.status === 'applied' ? second : first).toMatchObject(required(refused));
    expect(await rows(sale)).toMatchObject([{ total: 1000, metadata: { tallyClientRefundId: paid.payload.clientRefundId } }]);
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedByCommandId: paid.id }]);
  });

  it('(r9) Another till sees the refusal and can send a new refund with approval', async () => {
    const { sale, a, b } = await afterRelease();
    b.deviceId = 'second-till';
    expect(b.payload.registerId).not.toBe(a.payload.registerId);
    expect(await post(b)).toMatchObject(required(b));
    await approve(sale);
    expect(await post(b)).toMatchObject(required(b));
    const next = { ...b, id: randomUUID(), payload: { ...b.payload, clientRefundId: randomUUID() } };
    expect(await post(next)).toMatchObject(appliedCash);
    expect(await rows(sale)).toMatchObject([{ metadata: { tallyRegisterId: b.payload.registerId, tallyClientRefundId: next.payload.clientRefundId } }]);
  });

  it('(r10) Two releases count once each even when both name two unread cards', async () => {
    const { sale, a, b } = await afterRelease(2, 2);
    await approve(sale);
    const second = await tillRefund(sale);
    expect(await release(second)).toEqual(releaseOf(second, 'not_readable'));
    const refusal = await post(b);
    expect(refusal).toMatchObject(required(b, 2000));
    expect(refusal.error?.message).toContain('20.00 EUR of refunds on this sale');
    expect(refusal.error?.data).toMatchObject({ refunds: expect.arrayContaining([a, second].map(command =>
      expect.objectContaining({ clientRefundId: command.payload.clientRefundId, amountMinor: 1000 }))) });
    expect(await rows(sale)).toHaveLength(0);
    await approve(sale, 1000, 2000);
    expect(await post(await tillRefund(sale))).toMatchObject(appliedCash);
    expect(await rows(sale)).toHaveLength(1);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it.each([1000, 2500])('(r11) A newly unreadable second card stops a refund of %i even with approval', async amount => {
    const sale = await sell(2, 2), a = await tillRefund(sale), b = await tillRefund(sale);
    fake.listRefunds.mockImplementation(async pi => { if (pi === sale.cards[0].transactionId) throw outage; return list(pi); });
    await expectDoubt(sale, a, [sale.cards[0].transactionId]);
    fake.listRefunds.mockRejectedValue(outage);
    b.payload.totalMinor = b.payload.adjustmentMinor = amount;
    await approve(sale, amount);
    expect(await raw(b)).toMatchObject({ status: 503, body: { code: 'transient' } });
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedAt: null }]);
    expect(await rows(sale)).toHaveLength(0);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r12) Approval cannot refund a card to destination cash', async () => {
    const { sale, b } = await afterRelease(0);
    b.payload.destination = 'cash';
    const refused = { status: 'rejected', error: { code: 'invalid_payload',
      message: `destination: cash cannot refund Stripe Terminal payment ${sale.cards[0].id}; refund it to original_method` } };
    expect(await post(b)).toMatchObject(refused);
    await approve(sale);
    expect(await post(b)).toMatchObject(refused);
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedAt: null }]);
    expect(await rows(sale)).toHaveLength(0);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r13) An approval cannot pay cash while a refund on the unread card is still pending', async () => {
    const { sale, b } = await afterRelease();
    const pending = await connection.rawConnection.getRepository(Refund).save(new Refund({
      items: 0, total: 100, shipping: 0, adjustment: 100, reason: 'test', method: 'stripe-terminal', state: 'Pending',
      transactionId: 're_' + randomUUID().replaceAll('-', ''), metadata: {}, paymentId: decode(sale.cards[0].id) }));
    await approve(sale);
    expect(await raw(b)).toMatchObject({ status: 503, body: { code: 'transient' } });
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedAt: null }]);
    expect(await rows(sale)).toMatchObject([{ id: pending.id, state: 'Pending' }]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r13b) An approval cannot pay cash while a refund is pending on a payment Stripe no longer knows', async () => {
    const { sale, b } = await afterRelease();
    const pending = await connection.rawConnection.getRepository(Refund).save(new Refund({
      items: 0, total: 100, shipping: 0, adjustment: 100, reason: 'test', method: 'stripe-terminal', state: 'Pending',
      transactionId: 're_' + randomUUID().replaceAll('-', ''), metadata: {}, paymentId: decode(sale.cards[0].id) }));
    await approve(sale);
    const pi = sale.cards[0].transactionId;
    fake.listRefunds.mockRejectedValue(new StripeRequestError(`No such payment_intent: '${pi}'`, 404, 'resource_missing', false));
    expect(await post(b)).toMatchObject({ status: 'rejected', error: { code: 'payment_method_unavailable',
      data: { stripeCheck: 'payment_unknown' } } });
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedAt: null }]);
    expect(await rows(sale)).toMatchObject([{ id: pending.id, state: 'Pending' }]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r14a) The store refuses approval for an unknown order or an invalid order id', async () => {
    const before = await approvalRows().countBy({ kind: 'refund_in_doubt' });
    for (const orderId of [environment.encode(999999), 'not-an-id']) {
      expect(await requestApproval({ orderId, totalMinor: 1000, givenUpMinor: 1000 })).toMatchObject({
        status: 404, body: { code: 'approval_order_unknown' } });
      expect(await approvalRows().countBy({ kind: 'refund_in_doubt' })).toBe(before);
    }
  });

  it('(r14b) The store refuses approval for a sale without a release in doubt', async () => {
    const sale = await sell();
    expect(await requestApproval({ orderId: sale.id, totalMinor: 1000, givenUpMinor: 1000 })).toEqual({
      status: 409, body: { code: 'refund_approval_not_needed', message: 'This refund needs no approval. Send it again.' } });
    expect(await approvalRows().findBy(forSale(sale))).toHaveLength(0);
  });

  it('(r15a) Destination cash needs approval while Stripe is unreadable and pays once with it', async () => {
    const { sale, b } = await afterRelease();
    b.payload.destination = 'cash';
    expect(await post(b)).toMatchObject(required(b));
    expect(await ledger(b.id)).toMatchObject({ status: 'rejected', result: { error: { code: 'refund_approval_required' } } });
    expect(await rows(sale)).toHaveLength(0);
    expect(fake.listRefunds).toHaveBeenCalledWith(sale.cards[0].transactionId);
    await approve(sale);
    const next = await tillRefund(sale);
    next.payload.destination = 'cash';
    expect(await post(next)).toMatchObject(appliedCash);
    expect(await post(next)).toMatchObject({ status: 'duplicate' });
    expect(await rows(sale)).toMatchObject([{ total: 1000, metadata: { tallyClientRefundId: next.payload.clientRefundId } }]);
    expect(await approvalRows().findBy(forSale(sale))).toMatchObject([{ usedByCommandId: next.id }]);
    expect(await notes(sale)).toHaveLength(2);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r15b) Destination cash on version 3 names the found Stripe refund before paying cash', async () => {
    const { sale, a, b } = await afterRelease();
    b.payload.destination = 'cash';
    const refund = landed(sale, a);
    fake.listRefunds.mockImplementation(list);
    expect(await post({ ...b, version: 3 })).toMatchObject({ status: 'rejected', error: { code: 'payment_method_unavailable',
      message: expect.stringContaining(`refund_mismatch: Stripe refund ${refund.id} for 1000`) } });
    expect(await rows(sale)).toMatchObject([{ transactionId: refund.id }]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r15c) Destination cash checks Stripe again and goes ahead when nothing was paid', async () => {
    const { sale, b } = await afterRelease();
    b.payload.destination = 'cash';
    fake.listRefunds.mockImplementation(list);
    expect(await post(b)).toMatchObject(appliedCash);
    expect(fake.listRefunds).toHaveBeenCalledTimes(2);
    expect(fake.listRefunds).toHaveBeenCalledWith(sale.cards[0].transactionId);
    expect(fake.createRefund).not.toHaveBeenCalled();
    expect(await notes(sale)).toHaveLength(1);
  });

  it('(r16) Cash needs approval when Stripe no longer knows the payment', async () => {
    const sale = await sell(1, 2), a = await tillRefund(sale), b = await tillRefund(sale);
    const pi = sale.cards[0].transactionId;
    fake.listRefunds.mockRejectedValue(new StripeRequestError(`No such payment_intent: '${pi}'`, 404, 'resource_missing', false));
    await expectDoubt(sale, a);
    expect(await post(b)).toMatchObject(required(b));
    expect(await rows(sale)).toHaveLength(0);
    await approve(sale);
    const next = await tillRefund(sale);
    expect(await post(next)).toMatchObject(appliedCash);
    expect(await post(next)).toMatchObject({ status: 'duplicate' });
    expect(await rows(sale)).toMatchObject([{ total: 1000, metadata: { tallyClientRefundId: next.payload.clientRefundId } }]);
    expect(fake.createRefund).not.toHaveBeenCalled();
  });

  it('(r17) Cash needs approval when the card payment has no matching method', async () => {
    const sale = await sell(1, 2), a = await tillRefund(sale), b = await tillRefund(sale);
    const payments = connection.rawConnection.getRepository(Payment);
    const payment = await payments.findOneByOrFail({ id: decode(sale.cards[0].id) });
    const { createPaymentMethod: spare } = await adminClient.query(parse('mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }'), { input: {
      code: 'stripe-spare-r17', enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Spare', description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_refund' }, { name: 'locationId', value: 'tml_test' }] } } });
    try {
      await payments.update(payment.id, { method: 'stripe-gone' });
      await expectDoubt(sale, a);
      expect(await post(b)).toMatchObject(required(b));
      expect(await rows(sale)).toHaveLength(0);
      await approve(sale);
      const next = await tillRefund(sale);
      expect(await post(next)).toMatchObject(appliedCash);
      expect(await post(next)).toMatchObject({ status: 'duplicate' });
      expect(await rows(sale)).toMatchObject([{ total: 1000, metadata: { tallyClientRefundId: next.payload.clientRefundId } }]);
      expect(fake.createRefund).not.toHaveBeenCalled();
    } finally {
      await payments.update(payment.id, { method: payment.method });
      await adminClient.query(parse('mutation Delete($id: ID!) { deletePaymentMethod(id: $id) { result } }'), { id: spare.id });
    }
  });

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
