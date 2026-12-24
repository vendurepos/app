import { randomUUID } from 'node:crypto';
import { ModuleRef } from '@nestjs/core';
import { defaultConfig, EventBus, HistoryService, ID, Injector, Logger, mergeConfig, Order, OrderService, Payment, PaymentMethod, Refund, RefundStateTransitionEvent, RequestContext, RequestContextService, TransactionalConnection } from '@vendure/core';
import { getConfigurationFunction } from '@vendure/core/dist/plugin/plugin-metadata';
import { parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TallyAdminRefundResolver } from '../src/api/admin-api';
import { tallyReconcilePendingRefundsTask } from '../src/config/pending-refund-task';
import { TALLY_PAYMENT_METHOD_CODE } from '../src/config/strategies';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { TallyPosPlugin } from '../src/plugin';
import { STRIPE_INTENT_LOCK_NAMESPACE } from '../src/service/constants';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const NOW = new Date('2026-12-01T10:00:00Z');
const mutation = `mutation Reconcile($orderId: ID!) { tallyReconcilePendingRefunds(orderId: $orderId) { id state checked needsAttention } }`;
const statesQuery = parse('query Order($id: ID!) { order(id: $id) { payments { refunds { id state } } } }');
const refundMutation = parse(`mutation Refund($input: RefundOrderInput!) {
  refundOrder(input: $input) { ... on Refund { id state } ... on ErrorResult { errorCode message } }
}`);
const settleMutation = parse(`mutation Settle($id: ID!, $transactionId: String!) {
  settleRefund(input: { id: $id, transactionId: $transactionId }) {
    ... on Refund { id state transactionId } ... on ErrorResult { errorCode message }
  }
}`);
type RefundStates = { order: { payments: Array<{ refunds: Array<{ id: string; state: string }> }> } };
type Seed = Pick<Refund, 'transactionId'> & Partial<Pick<Refund, 'total' | 'state' | 'metadata' | 'createdAt'>>;
type Entry = { type: string; data: { note?: string; from?: string; to?: string }; isPublic: boolean };

function hold() {
  let release!: () => void;
  const entered = new Promise<void>(resolve => { release = resolve; });
  return { entered, release };
}

async function bounded<T>(work: Promise<T>, ms = 5000) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms); });
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer!); }
}

describe('pending Stripe Terminal refund reconciliation', () => {
  const stripe: StripeRefund[] = [];
  const fake = { listRefunds: vi.fn(async (pi: string) => ({ object: 'list', has_more: false, data: stripe.filter(entry => entry.payment_intent === pi) })), listRefundsSince: async () => ({ object: 'list', has_more: false, data: [] }) };
  const handlerFake = { listRefunds: fake.listRefunds, createRefund: vi.fn<StripeTerminalClient['createRefund']>() };
  const handler = createStripeTerminalHandler({ clientFor: () => handlerFake as unknown as StripeTerminalClient });
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [handler] } });
  const { server, adminClient, variantIds, encode, decode } = environment;
  let connection: TransactionalConnection;
  let reconciler: PendingRefundReconciler;
  let ctx: RequestContext;
  let base: string;
  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'stripe-terminal', enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Terminal', description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_reconcile' }, { name: 'locationId', value: 'tml_test' }] },
    } });
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }`),
      { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    reconciler = server.app.get(PendingRefundReconciler);
    reconciler.clientFor = () => fake as unknown as StripeTerminalClient;
    reconciler.now = () => NOW;
    base = await server.app.getUrl();
  });
  afterAll(() => server.destroy());
  beforeEach(() => { stripe.length = 0; fake.listRefunds.mockClear(); });

  async function tokenWith(permissions: Array<'ReadOrder'>) {
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `refund-${randomUUID()}`, description: 'Refund test', permissions, channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
      { input: { firstName: 'Till', lastName: 'Refund', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const response = await fetch(`${base}/admin-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") {
        ... on CurrentUser { id } ... on ErrorResult { errorCode } } }` }),
    });
    expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    return { Authorization: `Bearer ${token}` };
  }

  const stored = (id: ID) => connection.rawConnection.getRepository(Refund).findOneByOrFail({ id });
  async function history(orderId: ID) {
    const { order } = await adminClient.query<{ order: { history: { items: Entry[] } } }>(parse(`query Order($id: ID!) {
      order(id: $id) { history { items { type data isPublic } } }
    }`), { id: encode(orderId) });
    return order.history.items;
  }
  const notes = async (orderId: ID) => (await history(orderId)).filter(entry => entry.type === 'ORDER_NOTE');

  async function cardPayment(refunds: Seed[], { method = 'stripe-terminal', marked = false }: { method?: string; marked?: boolean } = {}) {
    const sale = await environment.run(orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]));
    expect(sale.status).toBe('applied');
    const orderId = decode(sale.serverRefs!.orderId);
    const payments = connection.rawConnection.getRepository(Payment);
    const cash = await payments.findOneByOrFail({ order: { id: orderId } });
    const pi = `pi_${randomUUID().replaceAll('-', '')}`;
    const metadata: Payment['metadata'] = marked ? { stripe: { paymentIntentId: pi }, tender: { reference: pi } } : {};
    const payment = await payments.save(new Payment({ method, state: 'Settled', amount: 2000,
      transactionId: pi, metadata, order: { id: orderId } }));
    const ids: ID[] = [];
    const repository = connection.rawConnection.getRepository(Refund);
    for (const { total = 500, state = 'Pending', transactionId, metadata = {}, createdAt = NOW } of refunds) {
      const refund = await repository.save(new Refund({ items: total, total, shipping: 0, adjustment: 0, reason: 'test',
        method, state, transactionId, metadata, paymentId: payment.id }));
      await repository.update(refund.id, { createdAt });
      ids.push(refund.id);
    }
    return { orderId, cashId: cash.id, paymentId: payment.id, ids, pi };
  }
  function answer(pi: string, id: string, status: string, failure_reason?: string) {
    stripe.push({ object: 'refund', id, status, failure_reason, payment_intent: pi, amount: 500 });
  }
  function answerKey(pi: string, id: string, status: string, key: string, amount = 500) {
    stripe.push({ object: 'refund', id, status, payment_intent: pi, amount, metadata: { tally_refund_key: key } });
  }
  function neverReached(key: string, total = 500, createdAt = new Date(NOW.getTime() - 2 * 3_600_000)): Seed {
    return { transactionId: '', total, state: 'Failed', createdAt, metadata: { tallyRefundKey: key, stripeRefundStatus: 'uncertain',
      stripeRefundError: `never_reached: Stripe lists no refund with key ${key}`, tallyFailedObservedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString() } };
  }

  it('(r1) settles only the Pending refund and records its transition', async () => {
    const { pi, ids, paymentId, orderId } = await cardPayment([{ transactionId: 're_ok' },
      { transactionId: 're_done', state: 'Settled' }, { transactionId: 're_bad', state: 'Failed' }]);
    const siblings = await Promise.all(ids.slice(1).map(stored));
    answer(pi, 're_ok', 'succeeded');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Settled', checked: true, needsAttention: false }]);
    expect(await stored(ids[0])).toMatchObject({ state: 'Settled', transactionId: 're_ok', metadata: { stripeRefundStatus: 'succeeded' } });
    expect(await Promise.all(ids.slice(1).map(stored))).toEqual(siblings);
    expect(await history(orderId)).toContainEqual(expect.objectContaining({ type: 'ORDER_REFUND_TRANSITION', data: expect.objectContaining({ from: 'Pending', to: 'Settled' }) }));
  });

  it('(r2) dates the observed failure and records its reason privately', async () => {
    const { pi, ids, paymentId, orderId } = await cardPayment([{ transactionId: 're_fail' }]);
    answer(pi, 're_fail', 'failed', 'insufficient_funds');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Failed', checked: true, needsAttention: false }]);
    expect(await stored(ids[0])).toMatchObject({ state: 'Failed', metadata: { stripeRefundStatus: 'failed',
      tallyFailedObservedAt: NOW.toISOString(), stripeRefundError: 'failed: insufficient_funds' } });
    expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
      note: `Card refund re_fail of 5.00 EUR was observed failed at Stripe on ${NOW.toISOString()} (failed: insufficient_funds). Its units stay refunded; retry the refund or pay the customer another way.`,
    } }]);
  });

  it('(r3) fails a canceled refund without inventing a reason', async () => {
    const { pi, ids, paymentId, orderId } = await cardPayment([{ transactionId: 're_cancel' }]);
    answer(pi, 're_cancel', 'canceled');
    await reconciler.reconcilePayment(ctx, paymentId);
    expect(await stored(ids[0])).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: 'canceled' } });
    expect(await notes(orderId)).toEqual([expect.objectContaining({ isPublic: false, data: { note: expect.stringContaining('(canceled)') } })]);
  });

  it('(r4) stamps a young pending or requires_action refund without a note', async () => {
    const { pi, ids, paymentId, orderId } = await cardPayment([{ transactionId: 're_wait' }, { transactionId: 're_action' }]);
    answer(pi, 're_wait', 'pending');
    answer(pi, 're_action', 'requires_action');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual(ids.map(id => ({ id, state: 'Pending', checked: true, needsAttention: false })));
    for (const [index, status] of ['pending', 'requires_action'].entries()) {
      expect(await stored(ids[index])).toMatchObject({ state: 'Pending', metadata: { stripeRefundStatus: status, tallyCheckedAt: NOW.toISOString() } });
    }
    expect(await notes(orderId)).toEqual([]);
  });

  it('(r5) flags an overdue Pending refund twice but writes one attention note', async () => {
    const { pi, ids, paymentId, orderId } = await cardPayment([{ transactionId: 're_old', createdAt: new Date(+NOW - 46 * 86_400_000) }]);
    answer(pi, 're_old', 'pending');
    for (let pass = 0; pass < 2; pass++) {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: true, needsAttention: true }]);
      expect((await stored(ids[0])).metadata.tallyAttentionAt).toBe(NOW.toISOString());
      expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: { note: expect.stringContaining('pending at Stripe for more than 45 days') } }]);
    }
  });

  it('(r6) matches the metadata Stripe id and restores it on settlement', async () => {
    const { pi, ids, paymentId } = await cardPayment([{ transactionId: 'typed-by-admin', metadata: { stripeRefundId: 're_meta' } }]);
    answer(pi, 're_meta', 'succeeded');
    await reconciler.reconcilePayment(ctx, paymentId);
    expect(await stored(ids[0])).toMatchObject({ state: 'Settled', transactionId: 're_meta', metadata: { stripeRefundId: 're_meta' } });
  });

  it('(r7) leaves refunds unchecked and unchanged after a Stripe error', async () => {
    const { ids, paymentId } = await cardPayment([{ transactionId: 're_err' }]);
    const before = await stored(ids[0]);
    fake.listRefunds.mockRejectedValueOnce(new StripeRequestError('Stripe unavailable', 503, undefined, true));
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: false }]);
    expect(await stored(ids[0])).toEqual(before);
  });

  it('(r8) releases the transaction when Stripe misses the deadline', async () => {
    const { ids, paymentId } = await cardPayment([{ transactionId: 're_slow' }]);
    const before = await stored(ids[0]);
    const deadline = reconciler.deadlineMs;
    try {
      reconciler.deadlineMs = 200;
      fake.listRefunds.mockImplementationOnce(() => new Promise(() => {}));
      expect(await bounded(reconciler.reconcilePayment(ctx, paymentId), 2200)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: false }]);
      expect(await stored(ids[0])).toEqual(before);
    } finally { reconciler.deadlineMs = deadline; }
  });

  it('(r9) warns and leaves a missing Stripe refund unchecked', async () => {
    const { ids, paymentId } = await cardPayment([{ transactionId: 're_gone' }]);
    const warn = vi.spyOn(Logger, 'warn');
    try {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: false }]);
      const refund = await stored(ids[0]);
      expect(refund.state).toBe('Pending');
      expect(refund.metadata).toEqual({ tallyCheckedAt: NOW.toISOString() });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('re_gone'), expect.any(String));
    } finally { warn.mockRestore(); }
  });

  it('(r10) never calls Stripe for the cash payment', async () => {
    const { ids, cashId } = await cardPayment([{ transactionId: 'cash-refund' }]);
    await connection.rawConnection.getRepository(Refund).update(ids[0], { paymentId: cashId });
    expect(await reconciler.reconcilePayment(ctx, cashId)).toEqual([]);
    expect(fake.listRefunds).not.toHaveBeenCalled();
  });

  it('(r10b) the hourly task makes no Refund query and no Stripe call when no channel has a Stripe Terminal method', async () => {
    await cardPayment([{ transactionId: 'cash-refund-no-terminal' }], { method: TALLY_PAYMENT_METHOD_CODE });
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const terminal = await methods.findOneByOrFail({ code: 'stripe-terminal' });
    await methods.update(terminal.id, { handler: { code: TALLY_PAYMENT_METHOD_CODE, args: [] } });
    const find = vi.spyOn(connection.rawConnection.getRepository(Refund), 'find');
    try {
      expect(await reconciler.reconcileDue(1)).toEqual({ payments: 0 });
      expect(fake.listRefunds).not.toHaveBeenCalled();
      expect(find).not.toHaveBeenCalled();
    } finally {
      find.mockRestore();
      await methods.update(terminal.id, { handler: terminal.handler });
    }
  });

  it("(r10c) the hourly task's query loads only Pending refunds on Stripe Terminal payments", async () => {
    const { ids, cashId, paymentId } = await cardPayment([{ transactionId: 're_task_card' }, { transactionId: 'cash-refund-query' }]);
    const refunds = connection.rawConnection.getRepository(Refund);
    await refunds.update(ids[1], { paymentId: cashId, method: TALLY_PAYMENT_METHOD_CODE });
    const payments = connection.rawConnection.getRepository(Payment);
    await payments.update(cashId, { transactionId: 'pix_cash' });
    await payments.update(paymentId, { transactionId: 'terminal-by-method' });
    const before = await stored(ids[1]);
    const find = vi.spyOn(refunds, 'find');
    try {
      await reconciler.reconcileDue(1);
      expect(find).toHaveBeenCalledTimes(1);
      const rows: Refund[] = await find.mock.results[0].value;
      const loaded = rows.map(refund => refund.id);
      expect(loaded).toContain(ids[0]);
      expect(loaded).not.toContain(ids[1]);
      expect(before.state).toBe('Pending');
      expect(await stored(ids[1])).toEqual(before);
    } finally { find.mockRestore(); }
  });

  it('(r10d) an Admin read of a non-Stripe Pending refund never reconciles its order', async () => {
    const { ids, cashId, orderId } = await cardPayment([{ transactionId: 'cash-refund-admin' }]);
    await connection.rawConnection.getRepository(Refund).update(ids[0], { paymentId: cashId, method: TALLY_PAYMENT_METHOD_CODE });
    const reconcile = vi.spyOn(reconciler, 'reconcileOrder');
    try {
      const { order } = await adminClient.query<RefundStates>(statesQuery, { id: encode(orderId) });
      expect(order.payments.flatMap(payment => payment.refunds)).toContainEqual({ id: encode(ids[0]), state: 'Pending' });
      expect(reconcile).not.toHaveBeenCalled();
      expect(fake.listRefunds).not.toHaveBeenCalled();
    } finally { reconcile.mockRestore(); }
  });

  it('(r10e) an Admin read of a Pending refund on a renamed-code Stripe payment still reconciles', async () => {
    const { pi, ids, orderId } = await cardPayment([{ transactionId: 're_admin_retired' }], { method: 'stripe-terminal-retired', marked: true });
    answer(pi, 're_admin_retired', 'succeeded');
    const reconcile = vi.spyOn(reconciler, 'reconcileOrder');
    try {
      const { order } = await adminClient.query<RefundStates>(statesQuery, { id: encode(orderId) });
      expect(reconcile).toHaveBeenCalled();
      expect(order.payments.flatMap(payment => payment.refunds)).toContainEqual({ id: encode(ids[0]), state: 'Settled' });
    } finally { reconcile.mockRestore(); }
  });

  async function skipsWhile(lock: 'order' | 'intent') {
    const { ids, paymentId, orderId, pi } = await cardPayment([{ transactionId: 're_lock' }]);
    answer(pi, 're_lock', 'succeeded');
    const entered = hold();
    const gate = hold();
    const holder = connection.withTransaction(ctx, async tx => {
      const repository = connection.getRepository(tx, Order);
      if (lock === 'order') await repository.createQueryBuilder('order').setLock('pessimistic_write').where('order.id = :id', { id: orderId }).getOne();
      else {
        await repository.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, pi]);
      }
      entered.release();
      await bounded(gate.entered);
    });
    try {
      await bounded(Promise.race([entered.entered, holder]));
      expect(await bounded(reconciler.reconcilePayment(ctx, paymentId), 1000)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: false }]);
      expect(fake.listRefunds).not.toHaveBeenCalled();
      expect((await stored(ids[0])).state).toBe('Pending');
    } finally { gate.release(); await bounded(holder); }
    expect(await bounded(reconciler.reconcilePayment(ctx, paymentId))).toEqual([{ id: ids[0], state: 'Settled', checked: true, needsAttention: false }]);
  }
  it('(r11) skips at once while the Order row is held, without calling Stripe', () => skipsWhile('order'));
  it('(r12) skips at once while the PaymentIntent lock is held, without calling Stripe', () => skipsWhile('intent'));

  it('(r13) refuses to run in a caller transaction', async () => {
    const { paymentId } = await cardPayment([{ transactionId: 're_nested' }]);
    await expect(connection.withTransaction(ctx, tx => reconciler.reconcilePayment(tx, paymentId))).rejects.toThrow('reconcile_inside_transaction');
  });

  it('(r14) returns reconciled rows from the admin mutation', async () => {
    const { ids, pi, orderId } = await cardPayment([{ transactionId: 're_ok2' }]);
    answer(pi, 're_ok2', 'succeeded');
    expect(await adminClient.query(parse(mutation), { orderId: encode(orderId) })).toEqual({
      tallyReconcilePendingRefunds: [{ id: encode(ids[0]), state: 'Settled', checked: true, needsAttention: false }],
    });
  });

  it('(r15) forbids ReadOrder alone and leaves the refund Pending', async () => {
    const { ids, pi, orderId } = await cardPayment([{ transactionId: 're_forbidden' }]);
    answer(pi, 're_forbidden', 'succeeded');
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...await tokenWith(['ReadOrder']) },
      body: JSON.stringify({ query: mutation, variables: { orderId: encode(orderId) } }) });
    expect((await response.json()).errors[0].extensions.code).toBe('FORBIDDEN');
    expect((await stored(ids[0])).state).toBe('Pending');
  });

  it('(r16) converges both Pending siblings before issuing an admin refund', async () => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_sib_fail' }, { transactionId: 're_sib_ok' }]);
    answer(pi, 're_sib_fail', 'failed', 'insufficient_funds');
    answer(pi, 're_sib_ok', 'succeeded');
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_new', payment_intent: pi, amount: 300, status: 'succeeded' });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method));
    expect(result).toMatchObject({ state: 'Settled', transactionId: 're_new', metadata: { stripeRefundId: 're_new' } });
    expect(await stored(ids[0])).toMatchObject({ state: 'Failed', metadata: { tallyFailedObservedAt: NOW.toISOString() } });
    expect(await stored(ids[1])).toMatchObject({ state: 'Settled' });
    expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: { note: expect.stringContaining('was observed failed') } }]);
  });

  it('(r17) redacts the Stripe key in reconciliation warnings', async () => {
    const { paymentId } = await cardPayment([{ transactionId: 're_bad_key' }]);
    fake.listRefunds.mockRejectedValueOnce(new StripeRequestError('bad key sk_test_reconcile', 401, undefined, false));
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await reconciler.reconcilePayment(ctx, paymentId);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[redacted]'), expect.any(String));
      expect(warn.mock.calls.flat().join(' ')).not.toContain('sk_test_reconcile');
    } finally { warn.mockRestore(); }
  });

  it.each([['r18', 'partial write'], ['r19', 'SQL error']])('(%s) preserves the new refund after a convergence %s', async (_label, failure) => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_sib_poison' }]);
    answer(pi, 're_sib_poison', 'pending');
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_new', payment_intent: pi, amount: 300, status: 'succeeded' });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const apply = vi.spyOn(reconciler, 'applyStripeList').mockImplementationOnce(async tx => {
      const refunds = connection.getRepository(tx, Refund);
      if (failure === 'SQL error') return await refunds.query('SELECT 1/0');
      await refunds.update(ids[0], { metadata: { poisoned: true } as Refund['metadata'] });
      throw new Error('half done');
    });
    try {
      const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method));
      expect(apply).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ state: 'Settled', transactionId: 're_new' });
      const sibling = await stored(ids[0]);
      expect(sibling.metadata).not.toHaveProperty('poisoned');
      expect(sibling.state).toBe('Pending');
    } finally { apply.mockRestore(); }
  });

  it('(r27) refuses the refund when a later sibling fails after an earlier one moved', async () => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_conv_ok' }, { transactionId: 're_conv_bad' }]);
    answer(pi, 're_conv_ok', 'succeeded');
    answer(pi, 're_conv_bad', 'failed');
    handlerFake.createRefund.mockClear();
    const orderService = server.app.get(OrderService);
    const order = await orderService.findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const seen: ID[] = [];
    const subscription = server.app.get(EventBus).ofType(RefundStateTransitionEvent).subscribe(event => seen.push(event.refund.id));
    const transition = orderService.transitionRefundToState.bind(orderService);
    const spy = vi.spyOn(orderService, 'transitionRefundToState').mockImplementationOnce((...args) => transition(...args))
      .mockImplementationOnce(async () => { throw new Error('boom'); });
    try {
      await expect(connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method)))
        .rejects.toThrow(/^convergence_incomplete: .*boom.*; payment .* was not refunded, retry the refund$/);
      await new Promise(resolve => setTimeout(resolve, 300));
      for (const id of ids) {
        expect((await stored(id)).state).toBe('Pending');
        expect(seen.map(String)).not.toContain(String(id));
      }
      expect((await stored(ids[0])).metadata).not.toHaveProperty('stripeRefundStatus');
      expect(handlerFake.createRefund).not.toHaveBeenCalled();
      expect(await notes(orderId)).toEqual([]);
    } finally { subscription.unsubscribe(); spy.mockRestore(); }
  });

  it("(r27b) refuses the refund when a sibling fails after an overdue sibling's note", async () => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_conv_late', createdAt: new Date(NOW.getTime() - 46 * 86_400_000) }]);
    answer(pi, 're_conv_late', 'pending');
    handlerFake.createRefund.mockClear();
    const orderService = server.app.get(OrderService);
    const order = await orderService.findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const historyService = server.app.get(HistoryService);
    const write = historyService.createHistoryEntryForOrder.bind(historyService);
    const spy = vi.spyOn(historyService, 'createHistoryEntryForOrder').mockImplementationOnce(async (...args) => {
      await write(...args);
      throw new Error('boom');
    });
    const transitions = vi.spyOn(server.app.get(OrderService), 'transitionRefundToState');
    try {
      await expect(connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method)))
        .rejects.toThrow(/^convergence_incomplete: .*boom.*; payment .* was not refunded, retry the refund$/);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(transitions).not.toHaveBeenCalled();
      expect((await stored(ids[0])).state).toBe('Pending');
      expect((await stored(ids[0])).metadata).not.toHaveProperty('tallyAttentionAt');
      expect(await notes(orderId)).toEqual([]);
      expect(handlerFake.createRefund).not.toHaveBeenCalled();
    } finally { transitions.mockRestore(); spy.mockRestore(); }
  });

  it("(r27e) refuses the refund when a sibling's real transition publishes and then fails", async () => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_conv_pub' }]);
    answer(pi, 're_conv_pub', 'succeeded');
    handlerFake.createRefund.mockClear();
    const orderService = server.app.get(OrderService);
    const order = await orderService.findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const seen: ID[] = [];
    const subscription = server.app.get(EventBus).ofType(RefundStateTransitionEvent).subscribe(event => seen.push(event.refund.id));
    const transition = orderService.transitionRefundToState.bind(orderService);
    const spy = vi.spyOn(orderService, 'transitionRefundToState').mockImplementationOnce(async (...args) => {
      await transition(...args);
      throw new Error('boom');
    });
    try {
      await expect(connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method)))
        .rejects.toThrow(/^convergence_incomplete: .*boom.*; payment .* was not refunded, retry the refund$/);
      await new Promise(resolve => setTimeout(resolve, 300));
      const sibling = await stored(ids[0]);
      expect(sibling.state).toBe('Pending');
      expect(sibling.metadata).not.toHaveProperty('stripeRefundStatus');
      expect(seen.map(String)).not.toContain(String(sibling.id));
      expect(handlerFake.createRefund).not.toHaveBeenCalled();
      expect(await notes(orderId)).toEqual([]);
    } finally { subscription.unsubscribe(); spy.mockRestore(); }
  });

  it('(r27f) carries the refund on when convergence fails before any transition or note', async () => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_conv_odd' }]);
    answer(pi, 're_conv_odd', 'odd');
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_new_f', payment_intent: pi, amount: 300, status: 'succeeded' });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const originalWarn = Logger.warn.bind(Logger);
    const warn = vi.spyOn(Logger, 'warn').mockImplementation((message, ...args) => {
      if (message.includes('Unknown Stripe status')) throw new Error('boom');
      return originalWarn(message, ...args);
    });
    try {
      const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method));
      expect(result).toMatchObject({ state: 'Settled', transactionId: 're_new_f' });
      const sibling = await stored(ids[0]);
      expect(sibling.state).toBe('Pending');
      expect(sibling.metadata).not.toHaveProperty('tallyCheckedAt');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not converge Pending refunds.*boom/), expect.any(String));
    } finally { warn.mockRestore(); }
  });

  it.each([['r27c', 'rolled back', /^convergence_incomplete: could not roll back/], ['r27d', 'released', /^convergence_incomplete: could not release/]] as const)(
    '(%s) refuses the refund when the savepoint cannot be %s', async (_label, operation, rejection) => {
      const { pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_conv_rb' }]);
      answer(pi, 're_conv_rb', 'pending');
      handlerFake.createRefund.mockClear();
      const order = await server.app.get(OrderService).findOne(ctx, orderId);
      const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
      const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
      const spy = vi.spyOn(reconciler, 'applyStripeList').mockImplementationOnce(async tx => {
        await connection.getRepository(tx, Refund).query('RELEASE SAVEPOINT tally_converge');
        if (operation === 'rolled back') throw new Error('half done');
        return [];
      });
      try {
        await expect(connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method)))
          .rejects.toThrow(rejection);
        expect(handlerFake.createRefund).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); }
    });

  it('(r20) holds the Order row without blocking a row that references it', async () => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_share' }]);
    answer(pi, 're_share', 'succeeded');
    const entered = hold();
    const gate = hold();
    fake.listRefunds.mockImplementationOnce(async () => {
      entered.release();
      await gate.entered;
      return { object: 'list', has_more: false, data: stripe };
    });
    const work = reconciler.reconcilePayment(ctx, paymentId);
    try {
      await bounded(entered.entered);
      expect(await bounded(connection.rawConnection.query('SELECT id FROM "order" WHERE id = $1 FOR KEY SHARE', [orderId]), 1000)).toHaveLength(1);
    } finally { gate.release(); await bounded(work); }
    expect(await work).toEqual([{ id: ids[0], state: 'Settled', checked: true, needsAttention: false }]);
  });

  it('(r21) gives up on a held refund row after the lock timeout', async () => {
    const { ids, pi, paymentId } = await cardPayment([{ transactionId: 're_row' }]);
    answer(pi, 're_row', 'succeeded');
    const entered = hold();
    const gate = hold();
    const holder = connection.withTransaction(ctx, async tx => {
      await connection.getRepository(tx, Refund).query('SELECT id FROM refund WHERE id = $1 FOR UPDATE', [ids[0]]);
      entered.release();
      await bounded(gate.entered, 10_000);
    });
    try {
      await bounded(Promise.race([entered.entered, holder]));
      const start = Date.now();
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: false }]);
      expect(Date.now() - start).toBeLessThan(8000);
    } finally { gate.release(); await bounded(holder); }
    expect((await stored(ids[0])).state).toBe('Pending');
  }, 15_000);

  it('(r21b) waits for a briefly held refund row and then converges it', async () => {
    const { ids, pi, paymentId } = await cardPayment([{ transactionId: 're_brief' }]);
    answer(pi, 're_brief', 'succeeded');
    const entered = hold();
    const holder = connection.withTransaction(ctx, async tx => {
      await connection.getRepository(tx, Refund).query('SELECT id FROM refund WHERE id = $1 FOR UPDATE', [ids[0]]);
      entered.release();
      await new Promise(resolve => setTimeout(resolve, 300));
    });
    await bounded(Promise.race([entered.entered, holder]));
    const start = Date.now();
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Settled', checked: true, needsAttention: false }]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(200);
    await bounded(holder);
    expect((await stored(ids[0])).state).toBe('Settled');
  }, 15_000);

  it("(r22) dates the correction at the observation, not at the refund's creation", async () => {
    const createdAt = new Date(NOW.getTime() - 3 * 86_400_000);
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_late', createdAt }]);
    answer(pi, 're_late', 'failed', 'expired_or_canceled_card');
    await reconciler.reconcilePayment(ctx, paymentId);
    expect((await stored(ids[0])).metadata.tallyFailedObservedAt).toBe(NOW.toISOString());
    const entries = await notes(orderId);
    expect(entries).toHaveLength(1);
    expect(entries[0].data.note).toContain(NOW.toISOString());
    expect(entries[0].data.note).not.toContain(createdAt.toISOString());
  });

  it('(r23) builds the admin key from the states convergence produced', async () => {
    const { pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_s1_sib', total: 500 }]);
    answer(pi, 're_s1_sib', 'failed');
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_s1_new', payment_intent: pi, amount: 300, status: 'succeeded' });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method));
    expect(handlerFake.createRefund).toHaveBeenCalledWith(pi, 300, `tally-refund-${pi}-${paymentId}-0-300-failed1`);
  });

  it('(r24) writes one attention note for an overdue refund missing at Stripe', async () => {
    const { ids, orderId, paymentId } = await cardPayment([{ transactionId: 're_missing_old', createdAt: new Date(NOW.getTime() - 46 * 86_400_000) }]);
    for (let pass = 0; pass < 2; pass++) {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: true }]);
    }
    expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: { note: expect.stringContaining("not in Stripe's refund list") } }]);
    expect((await stored(ids[0])).metadata).toMatchObject({ tallyAttentionAt: NOW.toISOString(), tallyCheckedAt: NOW.toISOString() });
  });

  it('(r24b) names the unknown Stripe status in the attention note of an overdue refund', async () => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_odd_old', createdAt: new Date(NOW.getTime() - 46 * 86_400_000) }]);
    answer(pi, 're_odd_old', 'mystery');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: true }]);
    const [entry] = await notes(orderId);
    expect(entry.data.note).toContain('re_odd_old');
    expect(entry.data.note).toContain('Stripe shows it as mystery, which the POS does not handle');
    expect(entry.data.note).not.toContain("not in Stripe's refund list");
    expect(await notes(orderId)).toHaveLength(1);
    expect((await stored(ids[0])).metadata).toMatchObject({ tallyAttentionAt: NOW.toISOString() });
  });

  it("(r25) leaves refunds unchecked when Stripe's list has more pages", async () => {
    const { ids, pi, paymentId } = await cardPayment([{ transactionId: 're_page' }]);
    const before = await stored(ids[0]);
    answer(pi, 're_page', 'succeeded');
    fake.listRefunds.mockResolvedValueOnce({ object: 'list', has_more: true, data: stripe });
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: false }]);
    expect(await stored(ids[0])).toEqual(before);
  });

  it('(r26) holds a refund it is moving against a concurrent settleRefund, and the settle is refused', async () => {
    const { ids, pi, paymentId } = await cardPayment([{ transactionId: 're_race_a' }, { transactionId: 're_race_b' }]);
    answer(pi, 're_race_a', 'succeeded');
    answer(pi, 're_race_b', 'failed');
    const orderService = server.app.get(OrderService);
    const transition = orderService.transitionRefundToState.bind(orderService);
    let settle!: Promise<unknown>;
    let settledEarly: boolean | undefined;
    const spy = vi.spyOn(orderService, 'transitionRefundToState').mockImplementationOnce(async (...args) => {
      settle = adminClient.query(settleMutation, { id: encode(ids[1]), transactionId: 'hand-settled' })
        .then(result => ({ result }), error => ({ error }));
      settledEarly = await Promise.race([settle.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500))]);
      return transition(...args);
    });
    try {
      await reconciler.reconcilePayment(ctx, paymentId);
      expect(settledEarly).toBe(false);
    } finally {
      spy.mockRestore();
      await bounded(settle, 10_000);
    }
    expect((await stored(ids[0])).state).toBe('Settled');
    const outcome = await bounded(settle, 10_000);
    expect(outcome).toMatchObject({ error: { message: expect.stringContaining('is Failed now, not Pending') } });
    const raced = await stored(ids[1]);
    expect(raced.state).toBe('Failed');
    expect(raced.transactionId).not.toBe('hand-settled');
  });

  it('(r26b) settles an uncontested Pending card refund by hand', async () => {
    const { ids } = await cardPayment([{ transactionId: 're_hand' }]);
    const result = await adminClient.query(settleMutation, { id: encode(ids[0]), transactionId: 'hand-settled' });
    expect(result).toEqual({ settleRefund: { id: encode(ids[0]), state: 'Settled', transactionId: 'hand-settled' } });
    expect((await stored(ids[0])).state).toBe('Settled');
  });

  it('(r26c) the refund handler holds a sibling it is moving against a concurrent settleRefund, and the settle is refused', async () => {
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_hrace_a' }, { transactionId: 're_hrace_b' }]);
    answer(pi, 're_hrace_a', 'succeeded');
    answer(pi, 're_hrace_b', 'failed');
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_hrace_new', payment_intent: pi, amount: 300, status: 'succeeded' });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const orderService = server.app.get(OrderService);
    const transition = orderService.transitionRefundToState.bind(orderService);
    let settle!: Promise<unknown>;
    let settledEarly: boolean | undefined;
    const spy = vi.spyOn(orderService, 'transitionRefundToState').mockImplementationOnce(async (...args) => {
      settle = adminClient.query(settleMutation, { id: encode(ids[1]), transactionId: 'hand-settled' })
        .then(result => ({ result }), error => ({ error }));
      settledEarly = await Promise.race([settle.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500))]);
      return transition(...args);
    });
    try {
      const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 300, order!, payment, method.handler.args, method));
      expect(settledEarly).toBe(false);
      expect(result).toMatchObject({ state: 'Settled', transactionId: 're_hrace_new' });
    } finally {
      spy.mockRestore();
      await bounded(settle, 10_000);
    }
    expect((await stored(ids[0])).state).toBe('Settled');
    const outcome = await bounded(settle, 10_000);
    expect(outcome).toMatchObject({ error: { message: expect.stringContaining('is Failed now, not Pending') } });
    const raced = await stored(ids[1]);
    expect(raced.state).toBe('Failed');
    expect(raced.transactionId).not.toBe('hand-settled');
  });

  it.each([
    ['r26d', 'pending', true, 'pending at Stripe for more than 45 days'],
    ['r26e', 'missing', false, "is not in Stripe's refund list"],
  ] as const)('(%s) a queued hand settle keeps reconcile metadata when the Stripe refund is %s', async (_label, stripe, checked, note) => {
    const stripeId = `re_${stripe}`;
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: stripeId, createdAt: new Date(+NOW - 46 * 86_400_000) }]);
    if (checked) answer(pi, stripeId, 'pending');
    const historyService = server.app.get(HistoryService);
    const write = historyService.createHistoryEntryForOrder.bind(historyService);
    let settle!: Promise<unknown>;
    let settledEarly: boolean | undefined;
    const spy = vi.spyOn(historyService, 'createHistoryEntryForOrder').mockImplementationOnce(async (...args) => {
      settle = adminClient.query(settleMutation, { id: encode(ids[0]), transactionId: 'hand-settled' })
        .then(result => ({ result }), error => ({ error }));
      settledEarly = await Promise.race([settle.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500))]);
      return write(...args);
    });
    try {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked, needsAttention: true }]);
      expect(settledEarly).toBe(false);
    } finally { spy.mockRestore(); }
    expect(await bounded(settle, 10_000)).toMatchObject({ result: { settleRefund: { state: 'Settled', transactionId: 'hand-settled' } } });
    const refund = await stored(ids[0]);
    expect(refund).toMatchObject({ state: 'Settled', transactionId: 'hand-settled' });
    expect(refund.metadata).toMatchObject({ ...(checked ? { stripeRefundStatus: 'pending' } : {}),
      tallyCheckedAt: NOW.toISOString(), tallyAttentionAt: NOW.toISOString() });
    expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: { note: expect.stringContaining(note) } }]);
  });

  it('(r26f) a hand settle keeps existing metadata without a reconcile', async () => {
    const metadata = { stripeRefundId: 're_keep', tallyCheckedAt: '2026-11-30T00:00:00.000Z' };
    const { ids } = await cardPayment([{ transactionId: 're_keep', metadata }]);
    const result = await adminClient.query(settleMutation, { id: encode(ids[0]), transactionId: 'hand-settled' });
    expect(result).toMatchObject({ settleRefund: { state: 'Settled', transactionId: 'hand-settled' } });
    const refund = await stored(ids[0]);
    expect(refund).toMatchObject({ state: 'Settled', transactionId: 'hand-settled' });
    expect(refund.metadata).toMatchObject(metadata);
  });

  it('(f1) returns both fresh states with one Stripe read for the payment', async () => {
    const { ids, pi, orderId } = await cardPayment([{ transactionId: 're_read_fail' }, { transactionId: 're_read_wait' }]);
    answer(pi, 're_read_fail', 'failed');
    answer(pi, 're_read_wait', 'pending');
    fake.listRefunds.mockClear();
    const { order } = await adminClient.query<RefundStates>(statesQuery, { id: encode(orderId) });
    expect(order.payments.flatMap(payment => payment.refunds)).toEqual(expect.arrayContaining([
      { id: encode(ids[0]), state: 'Failed' }, { id: encode(ids[1]), state: 'Pending' },
    ]));
    expect((await stored(ids[0])).state).toBe('Failed');
    expect((await stored(ids[1])).state).toBe('Pending');
    expect(fake.listRefunds).toHaveBeenCalledTimes(1);
  });

  it('(f2) reads a Settled refund without calling Stripe', async () => {
    const { ids, orderId } = await cardPayment([{ transactionId: 're_read_done', state: 'Settled' }]);
    const reconcile = vi.spyOn(reconciler, 'reconcilePayment');
    try {
      const { order } = await adminClient.query<RefundStates>(statesQuery, { id: encode(orderId) });
      expect(order.payments.flatMap(payment => payment.refunds)).toEqual([{ id: encode(ids[0]), state: 'Settled' }]);
      expect(reconcile).not.toHaveBeenCalled();
      expect(fake.listRefunds).not.toHaveBeenCalled();
    } finally { reconcile.mockRestore(); }
  });

  it('(f3) returns Pending without a query error when Stripe is down', async () => {
    const { ids, orderId } = await cardPayment([{ transactionId: 're_read_down' }]);
    fake.listRefunds.mockRejectedValueOnce(new StripeRequestError('down', 503, undefined, true));
    const { order } = await adminClient.query<RefundStates>(statesQuery, { id: encode(orderId) });
    expect(order.payments.flatMap(payment => payment.refunds)).toEqual([{ id: encode(ids[0]), state: 'Pending' }]);
    expect((await stored(ids[0])).state).toBe('Pending');
    expect(fake.listRefunds).toHaveBeenCalledTimes(1);
  });

  it('(f4) returns the stored state without reconciling inside a transaction', async () => {
    const { ids } = await cardPayment([{ transactionId: 're_read_tx' }]);
    const refund = await stored(ids[0]);
    const reconcile = vi.spyOn(reconciler, 'reconcilePayment');
    try {
      expect(await connection.withTransaction(ctx, tx => server.app.get(TallyAdminRefundResolver).state(tx, refund))).toBe('Pending');
      expect(reconcile).not.toHaveBeenCalled();
      expect(fake.listRefunds).not.toHaveBeenCalled();
    } finally { reconcile.mockRestore(); }
  });

  it('(f5) returns Pending without a query error when the reconcile throws', async () => {
    const { ids, orderId } = await cardPayment([{ transactionId: 're_read_throw' }]);
    const reconcile = vi.spyOn(reconciler, 'reconcilePayment').mockRejectedValueOnce(new Error('reconcile_deadline: test'));
    const warn = vi.spyOn(Logger, 'warn');
    try {
      const { order } = await adminClient.query<RefundStates>(statesQuery, { id: encode(orderId) });
      expect(order.payments.flatMap(payment => payment.refunds)).toEqual([{ id: encode(ids[0]), state: 'Pending' }]);
      expect(warn.mock.calls.some(([message]) => message.includes('reconcile_deadline: test'))).toBe(true);
      expect((await stored(ids[0])).state).toBe('Pending');
    } finally {
      warn.mockRestore();
      reconcile.mockRestore();
    }
  });

  it('(f6) converges every Stripe payment of the order in one read', async () => {
    const first = await cardPayment([{ transactionId: 're_split_a' }]);
    const pi2 = `pi_${randomUUID()}`;
    const payment = await connection.rawConnection.getRepository(Payment).save(new Payment({ method: 'stripe-terminal', state: 'Settled', amount: 2000,
      transactionId: pi2, metadata: {}, order: { id: first.orderId } }));
    const refunds = connection.rawConnection.getRepository(Refund);
    const second = await refunds.save(new Refund({ items: 500, total: 500, shipping: 0, adjustment: 0, reason: 'test',
      method: 'stripe-terminal', state: 'Pending', transactionId: 're_split_b', metadata: {}, paymentId: payment.id }));
    await refunds.update(second.id, { createdAt: NOW });
    answer(first.pi, 're_split_a', 'succeeded');
    answer(pi2, 're_split_b', 'failed');
    const original = fake.listRefunds.getMockImplementation()!;
    fake.listRefunds.mockImplementation(async pi => { await new Promise(resolve => setTimeout(resolve, 300)); return original(pi); });
    try {
      fake.listRefunds.mockClear();
      const { order } = await adminClient.query<RefundStates>(statesQuery, { id: encode(first.orderId) });
      expect(order.payments.flatMap(payment => payment.refunds)).toEqual(expect.arrayContaining([
        { id: encode(first.ids[0]), state: 'Settled' }, { id: encode(second.id), state: 'Failed' },
      ]));
      expect((await stored(first.ids[0])).state).toBe('Settled');
      expect((await stored(second.id)).state).toBe('Failed');
      expect(fake.listRefunds).toHaveBeenCalledTimes(2);
    } finally { fake.listRefunds.mockImplementation(original); }
  });

  async function twoCardOrder() {
    const first = await cardPayment([{ transactionId: 're_deadline_a' }]);
    const payment = await connection.rawConnection.getRepository(Payment).save(new Payment({ method: 'stripe-terminal', state: 'Settled', amount: 2000,
      transactionId: `pi_${randomUUID()}`, metadata: {}, order: { id: first.orderId } }));
    const refunds = connection.rawConnection.getRepository(Refund);
    const second = await refunds.save(new Refund({ items: 500, total: 500, shipping: 0, adjustment: 0, reason: 'test',
      method: 'stripe-terminal', state: 'Pending', transactionId: 're_deadline_b', metadata: {}, paymentId: payment.id }));
    await refunds.update(second.id, { createdAt: NOW });
    answer(first.pi, 're_deadline_a', 'succeeded');
    answer(payment.transactionId, 're_deadline_b', 'succeeded');
    return { orderId: first.orderId, ids: [first.ids[0], second.id] };
  }

  it('(f7) an order read shares one deadline: a payment not reached is unchecked without a Stripe call', async () => {
    const { orderId, ids } = await twoCardOrder();
    const before = await Promise.all(ids.map(stored));
    const deadline = reconciler.deadlineMs;
    const original = fake.listRefunds.getMockImplementation()!;
    try {
      reconciler.deadlineMs = 1000;
      fake.listRefunds.mockImplementation(() => new Promise(() => {}));
      const rows = await bounded(reconciler.reconcileOrder(ctx, orderId), 1700);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining(ids.map(id => ({ id, state: 'Pending', checked: false, needsAttention: false }))));
      expect(fake.listRefunds).toHaveBeenCalledTimes(1);
      expect(await Promise.all(ids.map(stored))).toEqual(before);
    } finally { reconciler.deadlineMs = deadline; fake.listRefunds.mockImplementation(original); }
  });

  it('(f8) the second payment gets only what the first left', async () => {
    const { orderId } = await twoCardOrder();
    const deadline = reconciler.deadlineMs;
    const original = fake.listRefunds.getMockImplementation()!;
    try {
      reconciler.deadlineMs = 4000;
      fake.listRefunds.mockImplementationOnce(async pi => { await new Promise(resolve => setTimeout(resolve, 2000)); return original(pi); })
        .mockImplementationOnce(() => new Promise(() => {}));
      const rows = await bounded(reconciler.reconcileOrder(ctx, orderId), 5000);
      expect(rows).toHaveLength(2);
      expect(rows.filter(row => row.state === 'Settled' && row.checked === true)).toHaveLength(1);
      expect(rows.filter(row => row.state === 'Pending' && row.checked === false)).toHaveLength(1);
      expect(fake.listRefunds).toHaveBeenCalledTimes(2);
    } finally { reconciler.deadlineMs = deadline; fake.listRefunds.mockReset().mockImplementation(original); }
  });

  it("(f9) one request reading two orders reconciles each order's own refunds", async () => {
    const first = await cardPayment([{ transactionId: 're_two_a' }]);
    const second = await cardPayment([{ transactionId: 're_two_b' }]);
    answer(first.pi, 're_two_a', 'succeeded');
    answer(second.pi, 're_two_b', 'failed');
    const query = parse('query Two($a: ID!, $b: ID!) { a: order(id: $a) { payments { refunds { id state } } } b: order(id: $b) { payments { refunds { id state } } } }');
    const { a, b } = await adminClient.query<{ a: RefundStates['order']; b: RefundStates['order'] }>(query, { a: encode(first.orderId), b: encode(second.orderId) });
    expect(a.payments.flatMap(payment => payment.refunds)).toContainEqual({ id: encode(first.ids[0]), state: 'Settled' });
    expect(b.payments.flatMap(payment => payment.refunds)).toContainEqual({ id: encode(second.ids[0]), state: 'Failed' });
    expect((await stored(second.ids[0])).state).toBe('Failed');
  });

  it('(n1) settles a marked payment’s refund after its method code is retired', async () => {
    const { pi, ids, orderId } = await cardPayment([{ transactionId: 're_retired' }], { method: 'stripe-terminal-retired', marked: true });
    answer(pi, 're_retired', 'succeeded');
    expect(await reconciler.reconcileOrder(ctx, orderId)).toEqual([{ id: ids[0], state: 'Settled', checked: true, needsAttention: false }]);
    expect(fake.listRefunds.mock.calls).toEqual([[pi]]);
    expect((await stored(ids[0])).state).toBe('Settled');
  });

  it('(n2) skips retired codes without both matching marker fields', async () => {
    const payments = connection.rawConnection.getRepository(Payment);
    for (const mismatch of ['empty', 'stripe', 'tender', 'prefix']) {
      const { pi, ids, orderId, paymentId } = await cardPayment([{ transactionId: `re_${mismatch}` }], { method: 'stripe-terminal-retired' });
      if (mismatch === 'prefix') {
        const transactionId = `ch_${mismatch}${randomUUID().replaceAll('-', '')}`;
        const metadata: Payment['metadata'] = { stripe: { paymentIntentId: transactionId }, tender: { reference: transactionId } };
        await payments.update(paymentId, { transactionId, metadata });
      } else if (mismatch !== 'empty') {
        const metadata: Payment['metadata'] = {
          stripe: { paymentIntentId: mismatch === 'stripe' ? 'pi_other' : pi }, tender: { reference: mismatch === 'tender' ? 'pi_other' : pi },
        };
        await payments.update(paymentId, { metadata });
      }
      expect(await reconciler.reconcileOrder(ctx, orderId)).toEqual([]);
      expect((await stored(ids[0])).state).toBe('Pending');
    }
    expect(fake.listRefunds).not.toHaveBeenCalled();
  });

  it('(n3) warns and skips a marked payment when another handler owns its method code', async () => {
    const code = 'reused-terminal-code';
    const { createPaymentMethod } = await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code, enabled: true, translations: [{ languageCode: 'en', name: 'Reused code', description: '' }],
      handler: { code: TALLY_PAYMENT_METHOD_CODE, arguments: [] },
    } });
    const warn = vi.spyOn(Logger, 'warn');
    try {
      const { ids, orderId, paymentId } = await cardPayment([{ transactionId: 're_reused' }], { method: code, marked: true });
      warn.mockClear();
      expect(await reconciler.reconcileOrder(ctx, orderId)).toEqual([]);
      expect(fake.listRefunds).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(String(paymentId));
      expect(warn.mock.calls[0][0]).toContain(code);
      expect((await stored(ids[0])).state).toBe('Pending');
    } finally { warn.mockRestore(); await connection.rawConnection.getRepository(PaymentMethod).delete(decode(createPaymentMethod.id)); }
  });

  it('(n4) warns rather than guessing between terminal methods for a retired code', async () => {
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const original = await methods.findOneByOrFail({ code: 'stripe-terminal' });
    const { createPaymentMethod } = await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'stripe-terminal-second', enabled: true, translations: [{ languageCode: 'en', name: 'Second terminal', description: '' }],
      handler: { code: original.handler.code, arguments: original.handler.args },
    } });
    const warn = vi.spyOn(Logger, 'warn');
    try {
      const method = 'stripe-terminal-retired';
      const { ids, orderId, paymentId } = await cardPayment([{ transactionId: 're_retired_ambiguous' }], { method, marked: true });
      warn.mockClear();
      expect(await reconciler.reconcileOrder(ctx, orderId)).toEqual([]);
      expect(fake.listRefunds).not.toHaveBeenCalled();
      expect((await stored(ids[0])).state).toBe('Pending');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(String(paymentId));
      expect(warn.mock.calls[0][0]).toContain(method);
    } finally { warn.mockRestore(); await methods.delete(decode(createPaymentMethod.id)); }
  });

  it("(n5) warns rather than taking the enabled one of two terminal methods with the payment's code", async () => {
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const original = await methods.findOneByOrFail({ code: 'stripe-terminal' });
    const { createPaymentMethod } = await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'stripe-terminal', enabled: false, translations: [{ languageCode: 'en', name: 'Disabled terminal', description: '' }],
      handler: { code: original.handler.code, arguments: original.handler.args },
    } });
    const warn = vi.spyOn(Logger, 'warn');
    try {
      const { pi, ids, paymentId } = await cardPayment([{ transactionId: 're_one_enabled' }]);
      answer(pi, 're_one_enabled', 'succeeded');
      warn.mockClear();
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
      expect(fake.listRefunds).not.toHaveBeenCalled();
      expect((await stored(ids[0])).state).toBe('Pending');
      expect(warn.mock.calls.map(([message]) => message)).toEqual([`Multiple Stripe Terminal methods match payment ${paymentId}; not reconciling its refunds`]);
    } finally { warn.mockRestore(); await methods.delete(decode(createPaymentMethod.id)); }
  });

  async function quiesce() {
    const refunds = connection.rawConnection.getRepository(Refund);
    for (const refund of await refunds.findBy({ state: 'Pending' })) {
      refund.metadata = { ...refund.metadata, tallyCheckedAt: NOW.toISOString() };
      await refunds.save(refund);
    }
  }

  it('(s1) runs the task for Pending Stripe Terminal refunds but not POS refunds', async () => {
    await quiesce();
    const ok = await cardPayment([{ transactionId: 're_task_ok' }]);
    const fail = await cardPayment([{ transactionId: 're_task_fail' }]);
    const pos = await cardPayment([{ transactionId: 're_task_pos' }]);
    await connection.rawConnection.getRepository(Payment).update(pos.paymentId, { method: TALLY_PAYMENT_METHOD_CODE });
    await connection.rawConnection.getRepository(Refund).update(pos.ids[0], { method: TALLY_PAYMENT_METHOD_CODE });
    const before = await stored(pos.ids[0]);
    answer(ok.pi, 're_task_ok', 'succeeded');
    answer(fail.pi, 're_task_fail', 'failed');
    const reconcile = vi.spyOn(reconciler, 'reconcilePayment');
    try {
      await tallyReconcilePendingRefundsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext: ctx, params: { maxPayments: 5 } });
      expect((await stored(ok.ids[0])).state).toBe('Settled');
      expect((await stored(fail.ids[0])).state).toBe('Failed');
      expect(await stored(pos.ids[0])).toEqual(before);
      expect(reconcile).not.toHaveBeenCalledWith(expect.anything(), pos.paymentId);
      expect(fake.listRefunds).not.toHaveBeenCalledWith(pos.pi);
    } finally { reconcile.mockRestore(); }
  });

  it('(s2) selects the oldest unchecked refund, then the least recently checked', async () => {
    await quiesce();
    const later = await cardPayment([{ transactionId: 're_task_b', createdAt: new Date(NOW.getTime() - 86_400_000) }]);
    const older = await cardPayment([{ transactionId: 're_task_a', createdAt: new Date(NOW.getTime() - 2 * 86_400_000) }]);
    const checked = await cardPayment([{ transactionId: 're_task_checked', createdAt: new Date(NOW.getTime() - 3 * 86_400_000),
      metadata: { tallyCheckedAt: new Date(NOW.getTime() - 5 * 3_600_000).toISOString() } }]);
    answer(older.pi, 're_task_a', 'succeeded');
    answer(later.pi, 're_task_b', 'succeeded');
    answer(checked.pi, 're_task_checked', 'succeeded');
    expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
    expect(fake.listRefunds.mock.calls).toEqual([[older.pi]]);
    expect((await stored(older.ids[0])).state).toBe('Settled');
    expect((await stored(later.ids[0])).state).toBe('Pending');
    expect((await stored(checked.ids[0])).state).toBe('Pending');

    await quiesce();
    fake.listRefunds.mockClear();
    const recent = await cardPayment([{ transactionId: 're_task_b2', metadata: { tallyCheckedAt: new Date(NOW.getTime() - 3_600_000).toISOString() } }]);
    const stale = await cardPayment([{ transactionId: 're_task_a2', metadata: { tallyCheckedAt: new Date(NOW.getTime() - 3 * 3_600_000).toISOString() } }]);
    answer(stale.pi, 're_task_a2', 'succeeded');
    answer(recent.pi, 're_task_b2', 'succeeded');
    expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
    expect(fake.listRefunds.mock.calls).toEqual([[stale.pi]]);
    expect((await stored(stale.ids[0])).state).toBe('Settled');
    expect((await stored(recent.ids[0])).state).toBe('Pending');
  });

  it('(s2b) reconciles both Pending refunds on the first payment within a cap of one', async () => {
    await quiesce();
    const createdAt = new Date(NOW.getTime() - 86_400_000);
    const first = await cardPayment([{ transactionId: 're_task_pair_1', createdAt }, { transactionId: 're_task_pair_2', createdAt }]);
    const second = await cardPayment([{ transactionId: 're_task_single' }]);
    answer(first.pi, 're_task_pair_1', 'succeeded');
    answer(first.pi, 're_task_pair_2', 'succeeded');
    answer(second.pi, 're_task_single', 'succeeded');
    expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
    expect(fake.listRefunds.mock.calls).toEqual([[first.pi]]);
    expect((await stored(first.ids[0])).state).toBe('Settled');
    expect((await stored(first.ids[1])).state).toBe('Settled');
    expect((await stored(second.ids[0])).state).toBe('Pending');
  });

  it('(s3) reconciles in the channel shared by the order and its payment method', async () => {
    await quiesce();
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { defaultTaxZone { id } defaultShippingZone { id } } }'));
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { token } ... on ErrorResult { message } }
    }`), { input: { code: 'task-second', token: 'task-second-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: activeChannel.defaultTaxZone.id,
      defaultShippingZoneId: activeChannel.defaultShippingZone.id } });
    expect(createChannel.token).toBe('task-second-token');
    const code = 'stripe-terminal-ch2';
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const original = await methods.findOneByOrFail({ code: 'stripe-terminal' });
    adminClient.setChannelToken(createChannel.token);
    try {
      await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
        code, enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Terminal 2', description: '' }],
        handler: { code: original.handler.code, arguments: original.handler.args },
      } });
    } finally { adminClient.setChannelToken(ctx.channel.token); }
    const method = await methods.findOneOrFail({ where: { code }, relations: ['channels'] });
    method.channels = method.channels.filter(channel => channel.token === createChannel.token);
    expect(method.channels).toHaveLength(1);
    await methods.save(method);
    const { ids, pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_task_ch2' }]);
    await connection.rawConnection.getRepository(Payment).update(paymentId, { method: code });
    await connection.rawConnection.getRepository(Refund).update(ids[0], { method: code });
    await connection.rawConnection.createQueryBuilder().relation(Order, 'channels').of(orderId).add(method.channels[0].id);
    answer(pi, 're_task_ch2', 'succeeded');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
    await reconciler.reconcileDue(5);
    expect((await stored(ids[0])).state).toBe('Settled');
  });

  it('(s4) keeps the default tasks and registers the refund task only once', async () => {
    await quiesce();
    const configure = getConfigurationFunction(TallyPosPlugin)!;
    const config = mergeConfig(defaultConfig, {});
    await configure(config);
    await configure(config);
    const ids = config.schedulerOptions.tasks.map(task => task.id);
    expect(ids.filter(id => id === 'tally-reconcile-pending-refunds')).toHaveLength(1);
    expect(ids).toEqual(expect.arrayContaining(['clean-sessions', 'clean-orphaned-settings-store']));
  });

  it("(s5) keeps going after one payment's reconcile throws", async () => {
    await quiesce();
    const first = await cardPayment([{ transactionId: 're_task_throw', createdAt: new Date(NOW.getTime() - 2 * 86_400_000) }]);
    const second = await cardPayment([{ transactionId: 're_task_after', createdAt: new Date(NOW.getTime() - 86_400_000) }]);
    answer(first.pi, 're_task_throw', 'succeeded');
    answer(second.pi, 're_task_after', 'succeeded');
    const reconcile = vi.spyOn(reconciler, 'reconcilePayment').mockRejectedValueOnce(new Error('reconcile boom'));
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await expect(reconciler.reconcileDue(2)).resolves.toEqual({ payments: 2 });
      expect((await stored(second.ids[0])).state).toBe('Settled');
      expect((await stored(first.ids[0])).state).toBe('Pending');
      expect(warn.mock.calls.some(([message]) => message.includes('reconcile boom'))).toBe(true);
    } finally {
      reconcile.mockRestore();
      warn.mockRestore();
    }
  });

  it('(s6) a payment with no shared channel takes no slot', async () => {
    await quiesce();
    const first = await cardPayment([{ transactionId: 're_unreachable', createdAt: new Date(NOW.getTime() - 86_400_000) }]);
    const second = await cardPayment([{ transactionId: 're_reachable' }]);
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { defaultTaxZone { id } defaultShippingZone { id } } }'));
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { token } ... on ErrorResult { message } }
    }`), { input: { code: 'task-unreachable', token: 'task-unreachable-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: activeChannel.defaultTaxZone.id,
      defaultShippingZoneId: activeChannel.defaultShippingZone.id } });
    expect(createChannel.token).toBe('task-unreachable-token');
    const code = 'stripe-terminal-unreachable';
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const original = await methods.findOneByOrFail({ code: 'stripe-terminal' });
    adminClient.setChannelToken(createChannel.token);
    try {
      await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
        code, enabled: true, translations: [{ languageCode: 'en', name: 'Unreachable terminal', description: '' }],
        handler: { code: original.handler.code, arguments: original.handler.args },
      } });
    } finally { adminClient.setChannelToken(ctx.channel.token); }
    const method = await methods.findOneOrFail({ where: { code }, relations: ['channels'] });
    method.channels = method.channels.filter(channel => channel.token === createChannel.token);
    expect(method.channels).toHaveLength(1);
    await methods.save(method);
    await connection.rawConnection.getRepository(Payment).update(first.paymentId, { method: code });
    await connection.rawConnection.getRepository(Refund).update(first.ids[0], { method: code });
    answer(second.pi, 're_reachable', 'succeeded');
    expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
    expect(fake.listRefunds.mock.calls).toEqual([[second.pi]]);
    expect((await stored(second.ids[0])).state).toBe('Settled');
    expect((await stored(first.ids[0])).state).toBe('Pending');
  });

  it('(s7) an unanswered attempt sorts last', async () => {
    await quiesce();
    const first = await cardPayment([{ transactionId: 're_unanswered', createdAt: new Date(NOW.getTime() - 86_400_000) }]);
    const second = await cardPayment([{ transactionId: 're_after_unanswered' }]);
    const original = fake.listRefunds.getMockImplementation()!;
    fake.listRefunds.mockImplementation(async pi => {
      if (pi === first.pi) throw new Error('Stripe read failed');
      return original(pi);
    });
    try {
      await reconciler.reconcileDue(1);
      expect(fake.listRefunds.mock.calls).toEqual([[first.pi]]);
      const refund = await stored(first.ids[0]);
      expect(refund.state).toBe('Pending');
      expect(refund.metadata.tallyAttemptedAt).toBe(NOW.toISOString());
      expect(refund.metadata).not.toHaveProperty('tallyCheckedAt');
      fake.listRefunds.mockClear();
      answer(second.pi, 're_after_unanswered', 'succeeded');
      await reconciler.reconcileDue(1);
      expect(fake.listRefunds.mock.calls).toEqual([[second.pi]]);
      expect((await stored(second.ids[0])).state).toBe('Settled');
    } finally { fake.listRefunds.mockImplementation(original); }
  });

  it('(s8) the latest of checked and attempted decides the order', async () => {
    await quiesce();
    await cardPayment([{ transactionId: 're_recent_attempt', metadata: {
      tallyCheckedAt: new Date(NOW.getTime() - 5 * 3_600_000).toISOString(), tallyAttemptedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
    } }]);
    const due = await cardPayment([{ transactionId: 're_older_check', metadata: { tallyCheckedAt: new Date(NOW.getTime() - 3 * 3_600_000).toISOString() } }]);
    await reconciler.reconcileDue(1);
    expect(fake.listRefunds.mock.calls).toEqual([[due.pi]]);
  });

  it('(s9) the stamp never overwrites a row that moved', async () => {
    await quiesce();
    const { ids: [id] } = await cardPayment([{ transactionId: 're_moved', metadata: { original: true } }]);
    const { metadata } = await stored(id);
    const reconcile = vi.spyOn(reconciler, 'reconcilePayment').mockImplementationOnce(async () => {
      await connection.rawConnection.getRepository(Refund).update(id, { state: 'Settled' });
      return [{ id, state: 'Pending', checked: false, needsAttention: false }];
    });
    try {
      await reconciler.reconcileDue(1);
      const refund = await stored(id);
      expect(refund.state).toBe('Settled');
      expect(refund.metadata).toEqual(metadata);
    } finally { reconcile.mockRestore(); }
  });

  it('(s10) the stamp never overwrites changed metadata', async () => {
    await quiesce();
    const { ids: [id] } = await cardPayment([{ transactionId: 're_changed', metadata: { original: true } }]);
    const metadata = { ...(await stored(id)).metadata, other: 'x' };
    const reconcile = vi.spyOn(reconciler, 'reconcilePayment').mockImplementationOnce(async () => {
      await connection.rawConnection.createQueryBuilder().update(Refund).set({ metadata: () => ':changed' })
        .where('id = :id', { id, changed: JSON.stringify(metadata) }).execute();
      return [{ id, state: 'Pending', checked: false, needsAttention: false }];
    });
    try {
      await reconciler.reconcileDue(1);
      const refund = await stored(id);
      expect(refund.state).toBe('Pending');
      expect(refund.metadata).toEqual(metadata);
    } finally { reconcile.mockRestore(); }
  });

  it('(s11) a throw stamps the attempt', async () => {
    await quiesce();
    const { ids: [id] } = await cardPayment([{ transactionId: 're_throw_stamp' }]);
    const reconcile = vi.spyOn(reconciler, 'reconcilePayment').mockRejectedValueOnce(new Error('reconcile boom'));
    try {
      await reconciler.reconcileDue(1);
      const refund = await stored(id);
      expect(refund.state).toBe('Pending');
      expect(refund.metadata.tallyAttemptedAt).toBe(NOW.toISOString());
    } finally { reconcile.mockRestore(); }
  });

  it('(s12) stamps both unanswered refunds of one payment', async () => {
    await quiesce();
    const first = await cardPayment([
      { transactionId: 're_unanswered_pair_1', createdAt: new Date(NOW.getTime() - 2 * 86_400_000) },
      { transactionId: 're_unanswered_pair_2', createdAt: new Date(NOW.getTime() - 86_400_000) },
    ]);
    const second = await cardPayment([{ transactionId: 're_after_pair' }]);
    const original = fake.listRefunds.getMockImplementation()!;
    fake.listRefunds.mockImplementation(async pi => {
      if (pi === first.pi) throw new Error('Stripe read failed');
      return original(pi);
    });
    try {
      await reconciler.reconcileDue(1);
      expect(fake.listRefunds.mock.calls).toEqual([[first.pi]]);
      for (const id of first.ids) {
        expect(await stored(id)).toMatchObject({ state: 'Pending', metadata: { tallyAttemptedAt: NOW.toISOString() } });
      }
      answer(second.pi, 're_after_pair', 'succeeded');
      fake.listRefunds.mockClear();
      await reconciler.reconcileDue(1);
      expect(fake.listRefunds.mock.calls).toEqual([[second.pi]]);
      expect((await stored(second.ids[0])).state).toBe('Settled');
    } finally { fake.listRefunds.mockImplementation(original); }
  });

  it('(s13) ignores a malformed key when ordering refunds', async () => {
    await quiesce();
    await cardPayment([{ transactionId: 're_malformed_key', createdAt: new Date(NOW.getTime() - 3 * 86_400_000),
      metadata: { tallyCheckedAt: 'not a date', tallyAttemptedAt: new Date(NOW.getTime() - 2 * 3_600_000).toISOString() } }]);
    const due = await cardPayment([{ transactionId: 're_before_malformed', createdAt: new Date(NOW.getTime() - 86_400_000),
      metadata: { tallyCheckedAt: new Date(NOW.getTime() - 3 * 3_600_000).toISOString() } }]);
    await reconciler.reconcileDue(1);
    expect(fake.listRefunds.mock.calls).toEqual([[due.pi]]);
  });

  it('(s15) a held refund times out the stamp and rolls back the payment’s stamps', async () => {
    await quiesce();
    const { pi, ids: [firstId, heldId] } = await cardPayment([
      { transactionId: 're_stamp_first', createdAt: new Date(NOW.getTime() - 10 * 86_400_000) },
      { transactionId: 're_stamp_held', createdAt: new Date(NOW.getTime() - 9 * 86_400_000) },
    ]);
    const runner = connection.rawConnection.createQueryRunner();
    await runner.startTransaction();
    const warn = vi.spyOn(Logger, 'warn');
    const original = fake.listRefunds.getMockImplementation()!;
    fake.listRefunds.mockImplementation(async intent => {
      if (intent === pi) throw new Error('Stripe read failed');
      return original(intent);
    });
    try {
      await runner.query('SELECT id FROM refund WHERE id = $1 FOR UPDATE', [heldId]);
      await expect(bounded(reconciler.reconcileDue(1), 6000)).resolves.toEqual({ payments: 1 });
      expect((await stored(firstId)).metadata).not.toHaveProperty('tallyAttemptedAt');
      expect(warn.mock.calls.some(([message]) => message.includes('Could not stamp the attempt for payment') && message.includes('lock timeout'))).toBe(true);
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
      warn.mockRestore();
      fake.listRefunds.mockImplementation(original);
    }
  });

  it('(s16) a checked refund that stays Pending is not stamped', async () => {
    await quiesce();
    const refunds = connection.rawConnection.getRepository(Refund);
    for (const prior of await refunds.findBy({ state: 'Pending' })) {
      prior.metadata = { ...prior.metadata, tallyCheckedAt: new Date(NOW.getTime() + 1).toISOString() };
      await refunds.save(prior);
    }
    const { pi, ids: [id] } = await cardPayment([{ transactionId: 're_checked_pending',
      metadata: { stripeRefundStatus: 'pending', tallyCheckedAt: NOW.toISOString() } }]);
    answer(pi, 're_checked_pending', 'pending');
    await reconciler.reconcileDue(1);
    expect(fake.listRefunds.mock.calls).toEqual([[pi]]);
    const refund = await stored(id);
    expect(refund.state).toBe('Pending');
    expect(refund.metadata).not.toHaveProperty('tallyAttemptedAt');
  });

  it('(s14) an ambiguous method still stamps and gives up its slot', async () => {
    await quiesce();
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { defaultTaxZone { id } defaultShippingZone { id } } }'));
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { token } ... on ErrorResult { message } }
    }`), { input: { code: 'task-dup', token: 'task-dup-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: activeChannel.defaultTaxZone.id,
      defaultShippingZoneId: activeChannel.defaultShippingZone.id } });
    expect(createChannel.token).toBe('task-dup-token');
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const code = 'stripe-terminal';
    const original = await methods.findOneByOrFail({ code });
    let duplicateId: ID;
    adminClient.setChannelToken('task-dup-token');
    try {
      const { createPaymentMethod } = await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
        code, enabled: true, translations: [{ languageCode: 'en', name: 'Duplicate terminal', description: '' }],
        handler: { code: original.handler.code, arguments: original.handler.args },
      } });
      duplicateId = decode(createPaymentMethod.id);
    } finally { adminClient.setChannelToken(ctx.channel.token); }
    let secondPi: string;
    try {
      const matching = await methods.find({ where: { code }, relations: ['channels'] });
      expect(matching.filter(method => method.channels.some(channel => channel.id === ctx.channelId))).toHaveLength(2);
      const first = await cardPayment([{ transactionId: 're_ambiguous', createdAt: new Date(NOW.getTime() - 86_400_000) }]);
      const second = await cardPayment([{ transactionId: 're_after_ambiguous' }]);
      secondPi = second.pi;
      expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
      expect(fake.listRefunds).not.toHaveBeenCalled();
      expect(await stored(first.ids[0])).toMatchObject({ state: 'Pending', metadata: { tallyAttemptedAt: NOW.toISOString() } });
    } finally { await methods.delete(duplicateId); }
    await reconciler.reconcileDue(1);
    expect(fake.listRefunds.mock.calls).toEqual([[secondPi]]);
  });

  it('(s17) schedules a marked payment whose method code is retired', async () => {
    await quiesce();
    const { pi, ids } = await cardPayment([{ transactionId: 're_due_retired' }], { method: 'stripe-terminal-retired', marked: true });
    answer(pi, 're_due_retired', 'succeeded');
    expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
    expect(fake.listRefunds.mock.calls).toEqual([[pi]]);
    expect((await stored(ids[0])).state).toBe('Settled');
  });

  it('(s18) the task gives no slot to a retired code it cannot reconcile', async () => {
    await quiesce();
    await cardPayment([{ transactionId: 're_unmarked_old', createdAt: new Date(NOW.getTime() - 86_400_000) }],
      { method: 'stripe-terminal-retired' });
    const normalA = await cardPayment([{ transactionId: 're_normal_a' }]);
    answer(normalA.pi, 're_normal_a', 'succeeded');
    fake.listRefunds.mockClear();
    expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
    expect(fake.listRefunds.mock.calls).toEqual([[normalA.pi]]);

    await quiesce();
    const code = 'reused-task-code';
    const { createPaymentMethod } = await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code, enabled: true, translations: [{ languageCode: 'en', name: 'Reused code', description: '' }],
      handler: { code: TALLY_PAYMENT_METHOD_CODE, arguments: [] },
    } });
    try {
      await cardPayment([{ transactionId: 're_reused_old', createdAt: new Date(NOW.getTime() - 86_400_000) }],
        { method: code, marked: true });
      const normalB = await cardPayment([{ transactionId: 're_normal_b' }]);
      answer(normalB.pi, 're_normal_b', 'succeeded');
      fake.listRefunds.mockClear();
      expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
      expect(fake.listRefunds.mock.calls).toEqual([[normalB.pi]]);
    } finally { await connection.rawConnection.getRepository(PaymentMethod).delete(decode(createPaymentMethod.id)); }
  });

  it('(s19) the task reconciles a retired code in the order channel with one Stripe Terminal method', async () => {
    await quiesce();
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { defaultTaxZone { id } defaultShippingZone { id } } }'));
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { id token } ... on ErrorResult { message } }
    }`), { input: { code: 'task-fallback', token: 'task-fallback-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: activeChannel.defaultTaxZone.id,
      defaultShippingZoneId: activeChannel.defaultShippingZone.id } });
    expect(createChannel.token).toBe('task-fallback-token');
    const channelId = decode(createChannel.id);
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const original = await methods.findOneByOrFail({ code: 'stripe-terminal' });
    const code = 'stripe-terminal-fallback';
    adminClient.setChannelToken('task-fallback-token');
    try {
      await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
        code, enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Terminal fallback', description: '' }],
        handler: { code: original.handler.code, arguments: original.handler.args },
      } });
    } finally { adminClient.setChannelToken(ctx.channel.token); }
    try {
      const matching = (await methods.find({ relations: ['channels'] })).filter(method => method.handler.code === original.handler.code);
      expect(matching.filter(method => method.channels.some(channel => channel.id === ctx.channelId))).toHaveLength(2);
      expect(matching.filter(method => method.channels.some(channel => String(channel.id) === channelId))).toHaveLength(1);
      const { pi, ids, orderId } = await cardPayment([{ transactionId: 're_fallback_channel' }], { method: 'stripe-terminal-retired', marked: true });
      await connection.rawConnection.createQueryBuilder().relation(Order, 'channels').of(orderId).add(channelId);
      answer(pi, 're_fallback_channel', 'succeeded');
      fake.listRefunds.mockClear();
      expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
      expect(fake.listRefunds.mock.calls).toEqual([[pi]]);
      expect((await stored(ids[0])).state).toBe('Settled');
    } finally { await methods.delete({ code }); }
  });

  it('(s20) a Pending refund settles in the shop channel when the default channel has two methods of the same code', async () => {
    await quiesce();
    const { pi, ids, orderId } = await cardPayment([{ transactionId: 're_shop_channel' }]);
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { defaultTaxZone { id } defaultShippingZone { id } } }'));
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { id token } ... on ErrorResult { message } }
    }`), { input: { code: 'task-shop', token: 'task-shop-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: activeChannel.defaultTaxZone.id,
      defaultShippingZoneId: activeChannel.defaultShippingZone.id } });
    expect(createChannel.token).toBe('task-shop-token');
    const methods = connection.rawConnection.getRepository(PaymentMethod);
    const code = 'stripe-terminal';
    const original = await methods.findOneByOrFail({ code });
    let duplicateId: ID;
    adminClient.setChannelToken(createChannel.token);
    try {
      const { createPaymentMethod } = await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
        code, enabled: true, translations: [{ languageCode: 'en', name: 'Shop terminal', description: '' }],
        handler: { code: original.handler.code, arguments: original.handler.args },
      } });
      duplicateId = decode(createPaymentMethod.id);
    } finally { adminClient.setChannelToken(ctx.channel.token); }
    try {
      await connection.rawConnection.createQueryBuilder().relation(Order, 'channels').of(orderId).add(decode(createChannel.id));
      answer(pi, 're_shop_channel', 'succeeded');
      expect(await reconciler.reconcileDue(1)).toEqual({ payments: 1 });
      expect(fake.listRefunds.mock.calls).toEqual([[pi]]);
      expect((await stored(ids[0])).state).toBe('Settled');
    } finally { await methods.delete(duplicateId); }
  });

  it('(u1) an admin refund whose POST is uncertain is recorded Pending with its key, and stays Pending within the grace', async () => {
    const { paymentId, pi, orderId } = await cardPayment([]);
    handlerFake.createRefund.mockRejectedValueOnce(new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true));
    const { refundOrder } = await adminClient.query(refundMutation, { input: { paymentId: encode(paymentId), amount: 300, shipping: 0, adjustment: 0, reason: 'u1' } });
    expect(refundOrder).toMatchObject({ state: 'Pending' });
    const row = await stored(decode(refundOrder.id));
    const key = handlerFake.createRefund.mock.lastCall![2];
    expect(key).toBe(`tally-refund-${pi}-${paymentId}-0-300`);
    expect(row).toMatchObject({ state: 'Pending', transactionId: '', metadata: { tallyRefundKey: key, stripeRefundStatus: 'uncertain' } });
    expect(row.metadata.tallyUncertainAt).toEqual(expect.any(String));
    expect(Number.isFinite(Date.parse(row.metadata.tallyUncertainAt))).toBe(true);
    const checkedAt = new Date(Date.parse(row.metadata.tallyUncertainAt) + 30 * 60_000);
    try {
      reconciler.now = () => checkedAt;
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: row.id, state: 'Pending', checked: true, needsAttention: false }]);
      expect(await stored(row.id)).toMatchObject({ state: 'Pending', metadata: { tallyCheckedAt: checkedAt.toISOString() } });
      expect(await notes(orderId)).toEqual([]);
    } finally { reconciler.now = () => NOW; }
  });

  it.each(['succeeded', 'pending', 'failed'])('(u2) adopts an uncertain refund by its key (%s)', async status => {
    const key = `k-u2-${status}`;
    const stripeId = `re_u2_${status}`;
    const { paymentId, pi, ids, orderId } = await cardPayment([{ transactionId: '', total: 500, metadata: { tallyRefundKey: key, stripeRefundStatus: 'uncertain' } }]);
    answerKey(pi, stripeId, status, key);
    const state = status === 'succeeded' ? 'Settled' : status === 'pending' ? 'Pending' : 'Failed';
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state, checked: true, needsAttention: false }]);
    const row = await stored(ids[0]);
    expect(row).toMatchObject({ state, transactionId: stripeId, metadata: { stripeRefundId: stripeId, stripeRefundStatus: status } });
    if (status === 'failed') {
      expect(row.metadata.tallyFailedObservedAt).toBe(NOW.toISOString());
      expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: { note: expect.stringMatching(/re_u2_failed .*was observed failed/) } }]);
    }
  });

  it('(u3) does not adopt a key match with a different amount', async () => {
    const { paymentId, pi, ids, orderId } = await cardPayment([{ transactionId: '', total: 500, metadata: { tallyRefundKey: 'k-u3', stripeRefundStatus: 'uncertain' } }]);
    answerKey(pi, 're_u3', 'succeeded', 'k-u3', 400);
    const warn = vi.spyOn(Logger, 'warn');
    try {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: false }]);
      const row = await stored(ids[0]);
      expect(row).toMatchObject({ state: 'Pending', transactionId: '', metadata: { tallyCheckedAt: NOW.toISOString() } });
      expect(row.metadata.tallyUnmatchedAt).toBe(NOW.toISOString());
      expect(row.metadata).not.toHaveProperty('stripeRefundId');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not adopting it'), expect.any(String));
      expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
        note: `Card refund of 5.00 EUR stays pending: Stripe's refund re_u3 under its key (k-u3) refunds 4.00 EUR, not 5.00 EUR, so the POS does not match it to this refund. This refund still counts as paid out. Check it in Stripe. Do not pay the customer again until you have.`,
      } }]);
      await reconciler.reconcilePayment(ctx, paymentId);
      expect(await notes(orderId)).toHaveLength(1);
      expect((await stored(ids[0])).state).toBe('Pending');
    } finally { warn.mockRestore(); }
  });

  it('(u4) keeps an uncertain refund Pending within the grace', async () => {
    const { paymentId, pi, ids, orderId } = await cardPayment([{ transactionId: '', metadata: { tallyRefundKey: 'k-u4', stripeRefundStatus: 'uncertain' },
      createdAt: new Date(NOW.getTime() - 59 * 60_000) }]);
    answer(pi, 're_other_u4', 'succeeded');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: true, needsAttention: false }]);
    expect(await stored(ids[0])).toMatchObject({ state: 'Pending', metadata: { tallyCheckedAt: NOW.toISOString() } });
    expect(await notes(orderId)).toEqual([]);
  });

  it('(u5) marks an uncertain refund never reached after the grace', async () => {
    const { paymentId, pi, ids, orderId } = await cardPayment([{ transactionId: '', metadata: { tallyRefundKey: 'k-u5', stripeRefundStatus: 'uncertain' },
      createdAt: new Date(NOW.getTime() - 61 * 60_000) }]);
    answerKey(pi, 're_other_u5', 'succeeded', 'k-other');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Failed', checked: true, needsAttention: false }]);
    expect(await stored(ids[0])).toMatchObject({ state: 'Failed', metadata: { tallyFailedObservedAt: NOW.toISOString(), stripeRefundError: 'never_reached: Stripe lists no refund with key k-u5' } });
    const { currencyCode } = await connection.getRepository(ctx, Order).findOneByOrFail({ id: orderId });
    const expected = [{ type: 'ORDER_NOTE', isPublic: false, data: {
      note: `Card refund of 5.00 ${currencyCode} did not reach Stripe: an hour after the request, Stripe's refund list showed no refund with its key (k-u5). Its units stay refunded; retry the refund or pay the customer another way.`,
    } }];
    expect(await notes(orderId)).toEqual(expected);
    await reconciler.reconcilePayment(ctx, paymentId);
    expect(await notes(orderId)).toEqual(expected);
  });

  it('(u6) never fails an uncertain refund on a failed or incomplete Stripe read', async () => {
    const { paymentId, ids } = await cardPayment([{ transactionId: '', metadata: { tallyRefundKey: 'k-u6', stripeRefundStatus: 'uncertain' },
      createdAt: new Date(NOW.getTime() - 2 * 3_600_000) }]);
    fake.listRefunds.mockRejectedValueOnce(new StripeRequestError('down', 503, undefined, true));
    fake.listRefunds.mockResolvedValueOnce({ object: 'list', has_more: true, data: [] });
    for (const _read of ['failed', 'incomplete']) {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id: ids[0], state: 'Pending', checked: false, needsAttention: false }]);
      const row = await stored(ids[0]);
      expect(row.state).toBe('Pending');
      expect(row.metadata).not.toHaveProperty('tallyFailedObservedAt');
    }
  });

  it('(u7) F1: a Pending uncertain refund counts against the payment, so a retry of another amount cannot exceed it', async () => {
    handlerFake.createRefund.mockClear();
    const { paymentId, pi } = await cardPayment([]);
    const refund = (amount: number) => adminClient.query(refundMutation, { input: { paymentId: encode(paymentId), amount, shipping: 0, adjustment: 0, reason: 'u7' } });
    handlerFake.createRefund.mockRejectedValueOnce(new StripeRequestError('connection lost', undefined, undefined, true));
    expect(await refund(1500)).toMatchObject({ refundOrder: { state: 'Pending' } });
    expect(await refund(1000)).toMatchObject({ refundOrder: { errorCode: 'REFUND_AMOUNT_ERROR' } });
    expect(handlerFake.createRefund).toHaveBeenCalledTimes(1);
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_u7', payment_intent: pi, amount: 500, status: 'succeeded' });
    expect(await refund(500)).toMatchObject({ refundOrder: { state: 'Settled' } });
    expect(handlerFake.createRefund).toHaveBeenLastCalledWith(pi, 500, `tally-refund-${pi}-${paymentId}-1500-500`);
    const rows = await connection.rawConnection.getRepository(Refund).findBy({ paymentId });
    expect(rows.filter(row => row.state !== 'Failed').reduce((total, row) => total + row.total, 0)).toBe(2000);
  });

  it('(u8) F2: a sibling that settled between attempts does not stop the uncertain refund being adopted by its key', async () => {
    const { paymentId, pi, ids, orderId } = await cardPayment([{ transactionId: 're_u8_sib', total: 500 },
      { transactionId: '', total: 500, metadata: { tallyRefundKey: 'k-u8', stripeRefundStatus: 'uncertain' } }]);
    answer(pi, 're_u8_sib', 'succeeded');
    answerKey(pi, 're_u8_k', 'succeeded', 'k-u8');
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_u8_new', payment_intent: pi, amount: 300, status: 'succeeded' });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'u8' }, 300, order!, payment, method.handler.args, method));
    expect(result).toMatchObject({ state: 'Settled', transactionId: 're_u8_new' });
    expect(await stored(ids[0])).toMatchObject({ state: 'Settled', transactionId: 're_u8_sib' });
    expect(await stored(ids[1])).toMatchObject({ state: 'Settled', transactionId: 're_u8_k' });
    expect(handlerFake.createRefund).toHaveBeenCalledWith(pi, 300, `tally-refund-${pi}-${paymentId}-1000-300`);
  });

  it("(u9) the handler refuses the refund when a never-reached sibling's real transition publishes and then fails", async () => {
    const { ids, orderId, paymentId } = await cardPayment([{ transactionId: '', total: 500, metadata: { tallyRefundKey: 'k-u9', stripeRefundStatus: 'uncertain' },
      createdAt: new Date(NOW.getTime() - 2 * 3_600_000) }]);
    handlerFake.createRefund.mockClear();
    const orderService = server.app.get(OrderService);
    const order = await orderService.findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const seen: ID[] = [];
    const subscription = server.app.get(EventBus).ofType(RefundStateTransitionEvent).subscribe(event => seen.push(event.refund.id));
    const transition = orderService.transitionRefundToState.bind(orderService);
    const spy = vi.spyOn(orderService, 'transitionRefundToState').mockImplementationOnce(async (...args) => {
      await transition(...args);
      throw new Error('boom');
    });
    try {
      await expect(connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'u9' }, 300, order!, payment, method.handler.args, method)))
        .rejects.toThrow(/^convergence_incomplete: .*boom.*; payment .* was not refunded, retry the refund$/);
      await new Promise(resolve => setTimeout(resolve, 300));
      const sibling = await stored(ids[0]);
      expect(sibling.state).toBe('Pending');
      expect(sibling.metadata).not.toHaveProperty('tallyFailedObservedAt');
      expect(seen.map(String)).not.toContain(String(sibling.id));
      expect(handlerFake.createRefund).not.toHaveBeenCalled();
      expect(await notes(orderId)).toEqual([]);
    } finally { subscription.unsubscribe(); spy.mockRestore(); }
  });

  it('(v1) adopts a never-reached refund that Stripe lists late as succeeded, once', async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-v1')]);
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
    expect(await stored(id)).toMatchObject({ state: 'Failed', metadata: { tallyCheckedAt: NOW.toISOString() } });
    expect(await notes(orderId)).toEqual([]);

    answerKey(pi, 're_v1', 'succeeded', 'k-v1');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id, state: 'Settled', checked: true, needsAttention: false }]);
    const refund = await stored(id);
    expect(refund).toMatchObject({ state: 'Settled', transactionId: 're_v1', metadata: {
      stripeRefundId: 're_v1', stripeRefundStatus: 'succeeded', tallyLateAdoptionAt: NOW.toISOString(),
    } });
    expect(refund.metadata).not.toHaveProperty('stripeRefundError');
    const lateNotes = await notes(orderId);
    expect(lateNotes).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
      note: 'Card refund re_v1 of 5.00 EUR reached Stripe after it was marked as not reached; it is recorded as Settled now. Do not pay the customer again.',
    } }]);
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
    expect(await stored(id)).toEqual(refund);
    expect(await notes(orderId)).toEqual(lateNotes);
  });

  it('(v2) adopts a late pending refund and settles it later', async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-v2')]);
    answerKey(pi, 're_v2', 'pending', 'k-v2');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id, state: 'Pending', checked: true, needsAttention: false }]);
    expect(await stored(id)).toMatchObject({ state: 'Pending', transactionId: 're_v2', metadata: { stripeRefundStatus: 'pending', stripeRefundId: 're_v2' } });
    const lateNotes = await notes(orderId);
    expect(lateNotes).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: { note: expect.stringContaining('it is recorded as Pending now') } }]);
    stripe.length = 0;
    answerKey(pi, 're_v2', 'succeeded', 'k-v2');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id, state: 'Settled', checked: true, needsAttention: false }]);
    expect(await stored(id)).toMatchObject({ state: 'Settled', metadata: { stripeRefundStatus: 'succeeded' } });
    expect(await notes(orderId)).toEqual(lateNotes);
  });

  it('(v3) records a late failed Stripe refund on the Failed row without a note', async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-v3')]);
    answerKey(pi, 're_v3', 'failed', 'k-v3');
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
    const refund = await stored(id);
    expect(refund).toMatchObject({ state: 'Failed', transactionId: 're_v3', metadata: {
      stripeRefundId: 're_v3', stripeRefundStatus: 'failed', stripeRefundError: 'failed',
    } });
    expect(await notes(orderId)).toEqual([]);
    fake.listRefunds.mockClear();
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
    expect(fake.listRefunds).not.toHaveBeenCalled();
    expect((await stored(id)).metadata).toEqual(refund.metadata);
  });

  it('(y1a) notes a late key match with a different amount once, without adopting it', async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-v4')]);
    answerKey(pi, 're_v4', 'succeeded', 'k-v4', 400);
    const warn = vi.spyOn(Logger, 'warn');
    try {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
      const refund = await stored(id);
      expect(refund).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: expect.stringMatching(/^never_reached:/), tallyCheckedAt: NOW.toISOString(), tallyUnmatchedAt: NOW.toISOString() } });
      expect(refund.metadata).not.toHaveProperty('stripeRefundId');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not adopting it'), expect.any(String));
      expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
        note: `Card refund of 5.00 EUR was marked as not reached, but Stripe's refund re_v4 under its key (k-v4) refunds 4.00 EUR, not 5.00 EUR, so the POS does not match it to this refund. Stripe may have paid the customer 4.00 EUR. Check it in Stripe before you retry the refund or pay the customer another way.`,
      } }]);

      const later = new Date(NOW.getTime() + 10 * 60_000);
      reconciler.now = () => later;
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
      expect(await notes(orderId)).toHaveLength(1);
      expect(await stored(id)).toMatchObject({ state: 'Failed', metadata: { tallyUnmatchedAt: NOW.toISOString(), tallyCheckedAt: later.toISOString() } });
    } finally {
      reconciler.now = () => NOW;
      warn.mockRestore();
    }
  });

  it("(y1b) formats the refund at the store's precision and Stripe's amount in hundredths", async () => {
    const originalPrecision = reconciler.moneyPrecision;
    reconciler.moneyPrecision = () => 3;
    try {
      const { pi, orderId, paymentId } = await cardPayment([neverReached('k-y1b', 500)]);
      answerKey(pi, 're_y1b', 'succeeded', 'k-y1b', 400);
      await reconciler.reconcilePayment(ctx, paymentId);
      expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
        note: `Card refund of 0.500 EUR was marked as not reached, but Stripe's refund re_y1b under its key (k-y1b) refunds 4.00 EUR, not 0.500 EUR, so the POS does not match it to this refund. Stripe may have paid the customer 4.00 EUR. Check it in Stripe before you retry the refund or pay the customer another way.`,
      } }]);
    } finally { reconciler.moneyPrecision = originalPrecision; }
  });

  it('(y1c) shows the Stripe amount in hundredths for a late HUF mismatch on a Failed refund', async () => {
    const { pi, orderId, paymentId } = await cardPayment([neverReached('k-y1c')]);
    await connection.rawConnection.getRepository(Order).update(orderId, { currencyCode: 'HUF' as never });
    answerKey(pi, 're_y1c', 'succeeded', 'k-y1c', 400);
    await reconciler.reconcilePayment(ctx, paymentId);
    expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
      note: `Card refund of 5.00 HUF was marked as not reached, but Stripe's refund re_y1c under its key (k-y1c) refunds 4.00 HUF, not 5.00 HUF, so the POS does not match it to this refund. Stripe may have paid the customer 4.00 HUF. Check it in Stripe before you retry the refund or pay the customer another way.`,
    } }]);
  });

  it('(y1d) shows the Stripe amount in hundredths for a HUF mismatch on a Pending refund', async () => {
    const { pi, orderId, paymentId } = await cardPayment([{ transactionId: '', total: 500, metadata: { tallyRefundKey: 'k-y1d', stripeRefundStatus: 'uncertain' } }]);
    await connection.rawConnection.getRepository(Order).update(orderId, { currencyCode: 'HUF' as never });
    answerKey(pi, 're_y1d', 'succeeded', 'k-y1d', 400);
    await reconciler.reconcilePayment(ctx, paymentId);
    expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
      note: `Card refund of 5.00 HUF stays pending: Stripe's refund re_y1d under its key (k-y1d) refunds 4.00 HUF, not 5.00 HUF, so the POS does not match it to this refund. This refund still counts as paid out. Check it in Stripe. Do not pay the customer again until you have.`,
    } }]);
  });

  it('(v5) refuses an admin settleRefund on a never-reached Failed refund', async () => {
    const { ids: [id] } = await cardPayment([neverReached('k-v5')]);
    await expect(adminClient.query(settleMutation, { id: encode(id), transactionId: 'hand' })).rejects.toThrow('can leave Failed');
    expect(await stored(id)).toMatchObject({ state: 'Failed', transactionId: '' });
  });

  it('(v9) the refund process lets a Failed refund leave only with the late stamp and a fitting Stripe status', async () => {
    const { ids } = await cardPayment([
      { state: 'Failed', transactionId: '', metadata: { tallyRefundKey: 'k-v9a', tallyLateAdoptionAt: NOW.toISOString(), stripeRefundStatus: 'pending' } },
      { state: 'Failed', transactionId: '', metadata: { tallyRefundKey: 'k-v9b', stripeRefundStatus: 'succeeded' } },
      { state: 'Failed', transactionId: '', metadata: { tallyRefundKey: 'k-v9c', tallyLateAdoptionAt: NOW.toISOString(), stripeRefundStatus: 'succeeded' } },
    ]);
    const settle = (id: ID) => connection.withTransaction(ctx, tx => server.app.get(OrderService).transitionRefundToState(tx, id, 'Settled'));
    for (const id of ids.slice(0, 2)) {
      await expect(settle(id)).rejects.toThrow('can leave Failed');
      expect((await stored(id)).state).toBe('Failed');
    }
    expect(await settle(ids[2])).toMatchObject({ state: 'Settled' });
    expect((await stored(ids[2])).state).toBe('Settled');
  });

  it('(v6a) the task adopts a late landing within 24 hours', async () => {
    const { ids: [id], pi } = await cardPayment([neverReached('k-v6a', 500, new Date(NOW.getTime() - 23 * 3_600_000))]);
    answerKey(pi, 're_v6a', 'succeeded', 'k-v6a');
    await tallyReconcilePendingRefundsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext: ctx, params: { maxPayments: 1000 } });
    expect(await stored(id)).toMatchObject({ state: 'Settled', transactionId: 're_v6a' });
  });

  it("(v6b) after 24 hours only a refund command's handler pass adopts a late landing", async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-v6b', 500, new Date(NOW.getTime() - 25 * 3_600_000))]);
    answerKey(pi, 're_v6b', 'succeeded', 'k-v6b');
    await tallyReconcilePendingRefundsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext: ctx, params: { maxPayments: 1000 } });
    expect((await stored(id)).state).toBe('Failed');
    expect(await adminClient.query(parse(mutation), { orderId: encode(orderId) })).toEqual({ tallyReconcilePendingRefunds: [] });
    expect((await stored(id)).state).toBe('Failed');
    expect(fake.listRefunds).not.toHaveBeenCalledWith(pi);

    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_v6b_new', payment_intent: pi, amount: 300, status: 'succeeded' });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'v6b' }, 300, order!, payment, method.handler.args, method));
    expect(result).toMatchObject({ state: 'Settled', transactionId: 're_v6b_new' });
    expect(await stored(id)).toMatchObject({ state: 'Settled', transactionId: 're_v6b' });
    expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
      note: 'Card refund re_v6b of 5.00 EUR reached Stripe after it was marked as not reached; it is recorded as Settled now. Do not pay the customer again.',
    } }]);
  });

  it('(v7) a never-reached Failed refund does not block a fresh refund of the whole payment', async () => {
    const { ids: [id], pi, paymentId } = await cardPayment([neverReached('k-v7', 1500)]);
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_v7', payment_intent: pi, amount: 2000, status: 'succeeded' });
    const { refundOrder } = await adminClient.query(refundMutation, { input: { paymentId: encode(paymentId), amount: 2000, shipping: 0, adjustment: 0, reason: 'v7' } });
    expect(refundOrder).toMatchObject({ state: 'Settled' });
    expect(handlerFake.createRefund.mock.lastCall![2]).toBe(`tally-refund-${pi}-${paymentId}-0-2000-failed1`);
    expect((await stored(id)).state).toBe('Failed');
  });

  it('(v8) a refund that a late adoption would push above the payment is refused, and the rest can still be refunded', async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-v8', 1500)]);
    answerKey(pi, 're_v8', 'succeeded', 'k-v8', 1500);
    handlerFake.createRefund.mockClear();
    const { refundOrder } = await adminClient.query(refundMutation, { input: { paymentId: encode(paymentId), amount: 1000, shipping: 0, adjustment: 0, reason: 'v8' } });
    expect(refundOrder).toMatchObject({ state: 'Failed' });
    expect((await stored(decode(refundOrder.id))).metadata.stripeRefundError).toBe(`refund_exceeds_payment: refund 1000 on ${pi} would take its refunds to 2500, above the payment's 2000; reload the order`);
    expect(handlerFake.createRefund).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({ state: 'Settled', transactionId: 're_v8', total: 1500 });
    expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
      note: expect.stringContaining('reached Stripe after it was marked as not reached'),
    } }]);

    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_v8_new', payment_intent: pi, amount: 500, status: 'succeeded' });
    const remainder = await adminClient.query(refundMutation, { input: { paymentId: encode(paymentId), amount: 500, shipping: 0, adjustment: 0, reason: 'v8' } });
    expect(remainder.refundOrder).toMatchObject({ state: 'Settled' });
    expect(handlerFake.createRefund.mock.lastCall![2]).toBe(`tally-refund-${pi}-${paymentId}-1500-500`);
  });

  it('(v8b) a row adopted late in the same pass is not counted as failed in the key', async () => {
    const { ids: [id], pi, paymentId } = await cardPayment([neverReached('k-v8b', 1500)]);
    answerKey(pi, 're_v8b', 'succeeded', 'k-v8b', 1500);
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_v8b_new', payment_intent: pi, amount: 300, status: 'succeeded' });
    const { refundOrder } = await adminClient.query(refundMutation, { input: { paymentId: encode(paymentId), amount: 300, shipping: 0, adjustment: 0, reason: 'v8b' } });
    expect(refundOrder).toMatchObject({ state: 'Settled' });
    expect(handlerFake.createRefund.mock.lastCall![2]).toBe(`tally-refund-${pi}-${paymentId}-1500-300`);
    expect(await stored(id)).toMatchObject({ state: 'Settled', transactionId: 're_v8b' });
  });

  it('(w2) leaves an overdue Pending row alone when its key matches an already recorded refund', async () => {
    const { ids: [settledId, pendingId], pi, orderId, paymentId } = await cardPayment([
      { transactionId: 're_w2', state: 'Settled', metadata: { stripeRefundId: 're_w2' } },
      { transactionId: '', metadata: { tallyRefundKey: 'k-w2', stripeRefundStatus: 'uncertain' }, createdAt: new Date(NOW.getTime() - 2 * 3_600_000) },
    ]);
    answerKey(pi, 're_w2', 'succeeded', 'k-w2');
    const warn = vi.spyOn(Logger, 'warn');
    try {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toMatchObject([{ id: pendingId, state: 'Pending', checked: false }]);
      const pending = await stored(pendingId);
      expect(pending).toMatchObject({ state: 'Pending', metadata: { tallyCheckedAt: NOW.toISOString() } });
      expect(pending.metadata).not.toHaveProperty('stripeRefundId');
      expect(pending.metadata).not.toHaveProperty('tallyFailedObservedAt');
      expect(await stored(settledId)).toMatchObject({ state: 'Settled', transactionId: 're_w2', metadata: { stripeRefundId: 're_w2' } });
      expect(pending.metadata.tallyUnmatchedAt).toBe(NOW.toISOString());
      expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
        note: `Card refund of 5.00 EUR stays pending: Stripe's refund re_w2 under its key (k-w2) is already recorded on another refund of this payment, so the POS does not record it twice. This refund still counts as paid out. Check the order's refunds in Stripe. Do not pay the customer again until you have.`,
      } }]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already recorded on another refund of this payment'), expect.any(String));
      await reconciler.reconcilePayment(ctx, paymentId);
      expect(await notes(orderId)).toHaveLength(1);
      expect((await stored(pendingId)).state).toBe('Pending');
    } finally { warn.mockRestore(); }
  });

  it('(z1) preserves an existing unmatched stamp without adding a note for an already recorded refund', async () => {
    const tallyUnmatchedAt = '2026-01-01T00:00:00.000Z';
    const { ids: [, pendingId], pi, orderId, paymentId } = await cardPayment([
      { transactionId: 're_z1', state: 'Settled', metadata: { stripeRefundId: 're_z1' } },
      { transactionId: '', metadata: { tallyRefundKey: 'k-z1', stripeRefundStatus: 'uncertain', tallyUnmatchedAt }, createdAt: new Date(NOW.getTime() - 2 * 3_600_000) },
    ]);
    answerKey(pi, 're_z1', 'succeeded', 'k-z1');
    await reconciler.reconcilePayment(ctx, paymentId);
    expect(await notes(orderId)).toEqual([]);
    expect(await stored(pendingId)).toMatchObject({ state: 'Pending', metadata: { tallyUnmatchedAt, tallyCheckedAt: NOW.toISOString() } });
  });

  it('(z2) the handler refuses the refund when a first-time unmatched note is followed by a sibling that fails', async () => {
    const createdAt = new Date(NOW.getTime() - 2 * 3_600_000);
    const { ids, pi, orderId, paymentId } = await cardPayment([
      { transactionId: '', total: 500, createdAt, metadata: { tallyRefundKey: 'k-z2a', stripeRefundStatus: 'uncertain' } },
      { transactionId: '', total: 500, createdAt, metadata: { tallyRefundKey: 'k-z2b', stripeRefundStatus: 'uncertain' } },
    ]);
    answerKey(pi, 're_z2a', 'succeeded', 'k-z2a', 400);
    answerKey(pi, 're_z2b', 'pending', 'k-z2b');
    handlerFake.createRefund.mockClear();
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    const spy = vi.spyOn(reconciler as unknown as { overdue(refund: Refund): boolean }, 'overdue').mockImplementation(refund => {
      if (String(refund.id) === String(ids[1])) throw new Error('boom');
      return false;
    });
    try {
      await expect(connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'z2' }, 300, order!, payment, method.handler.args, method)))
        .rejects.toThrow(/^convergence_incomplete: .*boom.*; payment .* was not refunded, retry the refund$/);
      expect(handlerFake.createRefund).not.toHaveBeenCalled();
      const first = await stored(ids[0]);
      expect(first.state).toBe('Pending');
      expect(first.metadata).not.toHaveProperty('tallyUnmatchedAt');
      const second = await stored(ids[1]);
      expect(second.state).toBe('Pending');
      expect(second.metadata).not.toHaveProperty('stripeRefundId');
      expect(await notes(orderId)).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it('(w3) does not adopt an already recorded refund onto a never-reached row', async () => {
    const { ids: [, failedId], pi, orderId, paymentId } = await cardPayment([
      { transactionId: 're_w3', state: 'Settled', metadata: { stripeRefundId: 're_w3' } }, neverReached('k-w3'),
    ]);
    answerKey(pi, 're_w3', 'succeeded', 'k-w3');
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await reconciler.reconcilePayment(ctx, paymentId);
      const failed = await stored(failedId);
      expect(failed).toMatchObject({ state: 'Failed', metadata: { tallyCheckedAt: NOW.toISOString() } });
      expect(failed.metadata).not.toHaveProperty('stripeRefundId');
      expect(failed.metadata).not.toHaveProperty('tallyLateAdoptionAt');
      expect((await notes(orderId)).some(entry => entry.data.note?.includes('reached Stripe after it was marked as not reached'))).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already recorded on another refund of this payment'), expect.any(String));
    } finally { warn.mockRestore(); }
  });

  it('(w4) adopts a Stripe refund only on the first of two Pending rows with the same key', async () => {
    const { ids: [firstId, secondId], pi, paymentId, orderId } = await cardPayment([
      { transactionId: '', metadata: { tallyRefundKey: 'k-w4', stripeRefundStatus: 'uncertain' } },
      { transactionId: '', metadata: { tallyRefundKey: 'k-w4', stripeRefundStatus: 'uncertain' } },
    ]);
    answerKey(pi, 're_w4', 'succeeded', 'k-w4');
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await reconciler.reconcilePayment(ctx, paymentId);
      expect(await stored(firstId)).toMatchObject({ state: 'Settled', transactionId: 're_w4' });
      expect((await stored(firstId)).metadata).not.toHaveProperty('tallyUnmatchedAt');
      const second = await stored(secondId);
      expect(second.state).toBe('Pending');
      expect(second.metadata).not.toHaveProperty('stripeRefundId');
      expect(second.metadata.tallyUnmatchedAt).toBe(NOW.toISOString());
      expect(await notes(orderId)).toEqual([{ type: 'ORDER_NOTE', isPublic: false, data: {
        note: expect.stringMatching(/re_w4.*already recorded on another refund of this payment/),
      } }]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already recorded on another refund of this payment'), expect.any(String));
    } finally { warn.mockRestore(); }
  });

  it('(w5) the grace runs from tallyUncertainAt, not createdAt', async () => {
    const { ids: [id], paymentId, orderId } = await cardPayment([{ transactionId: '', total: 500, createdAt: new Date(NOW.getTime() - 2 * 3_600_000),
      metadata: { tallyRefundKey: 'k-w5', stripeRefundStatus: 'uncertain', tallyUncertainAt: new Date(NOW.getTime() - 30 * 60_000).toISOString() } }]);
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([{ id, state: 'Pending', checked: true, needsAttention: false }]);
    const row = await stored(id);
    expect(row).toMatchObject({ state: 'Pending', metadata: { tallyCheckedAt: NOW.toISOString() } });
    expect(row.metadata.stripeRefundError).not.toEqual(expect.stringMatching(/^never_reached/));
    expect(await notes(orderId)).toEqual([]);
  });

  it('(w6) the task adopts a late landing within 24 hours of tallyUncertainAt even when createdAt is more than 24 hours old', async () => {
    const seed = neverReached('k-w6');
    const { ids: [id], pi } = await cardPayment([{ ...seed, metadata: { ...seed.metadata, tallyUncertainAt: new Date(NOW.getTime() - 23 * 3_600_000 - 30 * 60_000).toISOString() } }]);
    await connection.rawConnection.query(`UPDATE refund SET "createdAt" = CAST($2 AS timestamptz) AT TIME ZONE current_setting('TimeZone') WHERE id = $1`,
      [id, new Date(NOW.getTime() - 24 * 3_600_000 - 30 * 60_000).toISOString()]);
    answerKey(pi, 're_w6', 'succeeded', 'k-w6');
    await tallyReconcilePendingRefundsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext: ctx, params: { maxPayments: 1000 } });
    expect(await stored(id)).toMatchObject({ state: 'Settled', transactionId: 're_w6' });
  });

  it('(w7) the task leaves a never-reached row alone 25 hours after tallyUncertainAt even when createdAt reads 23 hours old', async () => {
    const seed = neverReached('k-w7', 500, new Date(NOW.getTime() - 23 * 3_600_000));
    const { ids: [id], pi } = await cardPayment([{ ...seed, metadata: { ...seed.metadata, tallyUncertainAt: new Date(NOW.getTime() - 25 * 3_600_000).toISOString() } }]);
    answerKey(pi, 're_w7', 'succeeded', 'k-w7');
    await tallyReconcilePendingRefundsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext: ctx, params: { maxPayments: 1000 } });
    expect((await stored(id)).state).toBe('Failed');
    expect(fake.listRefunds).not.toHaveBeenCalledWith(pi);
  });

  it('(x1) the recorded set falls back to transactionId for rows recorded before stripeRefundId existed', async () => {
    const { ids: [settledId, pendingId], pi, paymentId } = await cardPayment([
      { transactionId: 're_x1', state: 'Settled', metadata: {} },
      { transactionId: '', metadata: { tallyRefundKey: 'k-x1', stripeRefundStatus: 'uncertain' }, createdAt: new Date(NOW.getTime() - 2 * 3_600_000) },
    ]);
    answerKey(pi, 're_x1', 'succeeded', 'k-x1');
    const warn = vi.spyOn(Logger, 'warn');
    try {
      expect(await reconciler.reconcilePayment(ctx, paymentId)).toMatchObject([{ id: pendingId, state: 'Pending', checked: false }]);
      const pending = await stored(pendingId);
      expect(pending).toMatchObject({ state: 'Pending', metadata: { tallyCheckedAt: NOW.toISOString() } });
      expect(pending.metadata).not.toHaveProperty('stripeRefundId');
      expect(await stored(settledId)).toMatchObject({ state: 'Settled', transactionId: 're_x1' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already recorded on another refund of this payment'), expect.any(String));
    } finally { warn.mockRestore(); }
  });

  it('(x2) a Failed row adopting a key blocks a later Pending row with the same key in the same pass', async () => {
    const { ids: [failedId, pendingId], pi, paymentId } = await cardPayment([
      neverReached('k-x2'),
      { transactionId: '', metadata: { tallyRefundKey: 'k-x2', stripeRefundStatus: 'uncertain' }, createdAt: new Date(NOW.getTime() - 2 * 3_600_000) },
    ]);
    answerKey(pi, 're_x2', 'succeeded', 'k-x2');
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await reconciler.reconcilePayment(ctx, paymentId);
      expect(await stored(failedId)).toMatchObject({ state: 'Settled', transactionId: 're_x2', metadata: { tallyLateAdoptionAt: NOW.toISOString() } });
      const pending = await stored(pendingId);
      expect(pending).toMatchObject({ state: 'Pending', transactionId: '' });
      expect(pending.metadata).not.toHaveProperty('stripeRefundId');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already recorded on another refund of this payment'), expect.any(String));
    } finally { warn.mockRestore(); }
  });

  it('(x3) a Pending row adopting a key blocks a later never-reached row with the same key in the same pass', async () => {
    const { ids: [pendingId, failedId], pi, orderId, paymentId } = await cardPayment([
      { transactionId: '', metadata: { tallyRefundKey: 'k-x3', stripeRefundStatus: 'uncertain' }, createdAt: new Date(NOW.getTime() - 2 * 3_600_000) },
      neverReached('k-x3'),
    ]);
    answerKey(pi, 're_x3', 'succeeded', 'k-x3');
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await reconciler.reconcilePayment(ctx, paymentId);
      expect(await stored(pendingId)).toMatchObject({ state: 'Settled', transactionId: 're_x3' });
      const failed = await stored(failedId);
      expect(failed).toMatchObject({ state: 'Failed', metadata: { tallyCheckedAt: NOW.toISOString() } });
      expect(failed.metadata).not.toHaveProperty('stripeRefundId');
      expect(failed.metadata).not.toHaveProperty('tallyLateAdoptionAt');
      expect((await notes(orderId)).some(entry => entry.data.note?.includes('reached Stripe after it was marked as not reached'))).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already recorded on another refund of this payment'), expect.any(String));
    } finally { warn.mockRestore(); }
  });

  it('(x4) refund_pending spares a Pending row that already has its stripeRefundId', async () => {
    const metadata = { tallyRefundKey: 'k-x4', stripeRefundId: 're_x4', stripeRefundStatus: 'pending' };
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_x4', metadata }]);
    // The key is forced: this row counts itself in refundedSoFar, so no real sequence gives it this key; it pins the branch (a stale payment.refunds read is the real path).
    const key = `tally-refund-${pi}-${paymentId}-500-500`;
    await connection.rawConnection.getRepository(Refund).update(id, { metadata: { ...metadata, tallyRefundKey: key } as Refund['metadata'] });
    answerKey(pi, 're_x4', 'pending', key, 500);
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    handlerFake.createRefund.mockClear();
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 500, order!, payment, method.handler.args, method));
    expect(result).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: expect.stringMatching(/^refund_already_recorded: Stripe refund re_x4 /) } });
    expect(handlerFake.createRefund).not.toHaveBeenCalled();
    expect((await stored(id)).state).toBe('Pending');
  });

  it('(x5) the one-hour grace is inclusive at exactly 60 minutes', async () => {
    const within = await cardPayment([{ transactionId: '', metadata: { tallyRefundKey: 'k-x5a', stripeRefundStatus: 'uncertain',
      tallyUncertainAt: new Date(NOW.getTime() - 3_600_000).toISOString() } }]);
    expect(await reconciler.reconcilePayment(ctx, within.paymentId)).toEqual([{ id: within.ids[0], state: 'Pending', checked: true, needsAttention: false }]);
    const pending = await stored(within.ids[0]);
    expect(pending.state).toBe('Pending');
    expect(pending.metadata.stripeRefundError).toBeUndefined();

    const beyond = await cardPayment([{ transactionId: '', metadata: { tallyRefundKey: 'k-x5b', stripeRefundStatus: 'uncertain',
      tallyUncertainAt: new Date(NOW.getTime() - 3_600_001).toISOString() } }]);
    await reconciler.reconcilePayment(ctx, beyond.paymentId);
    expect(await stored(beyond.ids[0])).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: 'never_reached: Stripe lists no refund with key k-x5b' } });
  });

  it("(x6) an unknown Stripe status on a never-reached row's key match changes nothing but the check stamp", async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-x6')]);
    answerKey(pi, 're_x6', 'mystery', 'k-x6');
    const warn = vi.spyOn(Logger, 'warn');
    try {
      await reconciler.reconcilePayment(ctx, paymentId);
      const failed = await stored(id);
      expect(failed).toMatchObject({ state: 'Failed', transactionId: '', metadata: {
        tallyCheckedAt: NOW.toISOString(), stripeRefundError: expect.stringMatching(/^never_reached:/),
      } });
      expect(failed.metadata).not.toHaveProperty('stripeRefundId');
      expect(failed.metadata).not.toHaveProperty('tallyLateAdoptionAt');
      expect(await notes(orderId)).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Unknown Stripe status mystery for refund re_x6'), expect.any(String));
    } finally { warn.mockRestore(); }
  });

  it("(y1) a stale click is refused when a failed row's Stripe refund carries its key", async () => {
    const { pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_y1', state: 'Failed', metadata: {
      stripeRefundId: 're_y1', stripeRefundStatus: 'failed', tallyFailedObservedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString() } }]);
    const key = `tally-refund-${pi}-${paymentId}-0-500`;
    answerKey(pi, 're_y1', 'failed', key);
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    payment.refunds = [];
    handlerFake.createRefund.mockClear();
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 500, order!, payment, method.handler.args, method));
    expect(result).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: expect.stringMatching(/^refund_key_used: a Failed refund on pi_/) } });
    expect(handlerFake.createRefund).not.toHaveBeenCalled();
  });

  it('(y1b) a stale click is refused when a failed row written before 41636b98 carries the Stripe refund only as its transactionId', async () => {
    const { pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_y1b', state: 'Failed', metadata: {
      stripeRefundStatus: 'failed', tallyFailedObservedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString() } }]);
    const key = `tally-refund-${pi}-${paymentId}-0-500`;
    answerKey(pi, 're_y1b', 'failed', key);
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    payment.refunds = [];
    handlerFake.createRefund.mockClear();
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 500, order!, payment, method.handler.args, method));
    expect(result).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: expect.stringMatching(/^refund_key_used: a Failed refund on pi_/) } });
    expect(handlerFake.createRefund).not.toHaveBeenCalled();
  });

  it("(y1c) a fresh read after a failed row's Stripe refund carries the key moves the key on and reaches Stripe once", async () => {
    const { pi, orderId, paymentId } = await cardPayment([{ transactionId: 're_y1c', state: 'Failed', metadata: {
      stripeRefundId: 're_y1c', stripeRefundStatus: 'failed', tallyFailedObservedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString() } }]);
    const key = `tally-refund-${pi}-${paymentId}-0-500`;
    answerKey(pi, 're_y1c', 'failed', key);
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    handlerFake.createRefund.mockClear();
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_y1c2', payment_intent: pi, amount: 500, status: 'succeeded' });
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 500, order!, payment, method.handler.args, method));
    expect(handlerFake.createRefund).toHaveBeenCalledTimes(1);
    expect(handlerFake.createRefund).toHaveBeenCalledWith(pi, 500, `${key}-failed1`);
    expect(result).toMatchObject({ state: 'Settled', transactionId: 're_y1c2' });
  });

  it('(y2) a stale click is refused when a never-reached row carries its key', async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-y2')]);
    const key = `tally-refund-${pi}-${paymentId}-0-500`;
    await connection.rawConnection.getRepository(Refund).update(id, { metadata: neverReached(key).metadata as Refund['metadata'] });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    payment.refunds = [];
    handlerFake.createRefund.mockClear();
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 500, order!, payment, method.handler.args, method));
    expect(result).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: expect.stringMatching(/^refund_key_used: a Failed refund on pi_/) } });
    expect(handlerFake.createRefund).not.toHaveBeenCalled();
  });

  it('(y3) a fresh read after a never-reached row moves the key on and reaches Stripe', async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([neverReached('k-y3')]);
    const key = `tally-refund-${pi}-${paymentId}-0-500`;
    await connection.rawConnection.getRepository(Refund).update(id, { metadata: neverReached(key).metadata as Refund['metadata'] });
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    handlerFake.createRefund.mockClear();
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_y3', payment_intent: pi, amount: 500, status: 'succeeded' });
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 500, order!, payment, method.handler.args, method));
    expect(handlerFake.createRefund).toHaveBeenCalledWith(pi, 500, `${key}-failed1`);
    expect(result).toMatchObject({ state: 'Settled', transactionId: 're_y3' });
  });

  it('(y4) a retry after an at-once failure recorded before app#1088 (no Stripe id on its row) still posts under its key', async () => {
    const { pi, orderId, paymentId } = await cardPayment([{ transactionId: '', state: 'Failed', metadata: { stripeRefundError: 'failed' } }]);
    const key = `tally-refund-${pi}-${paymentId}-0-500`;
    answerKey(pi, 're_y4', 'failed', key);
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    handlerFake.createRefund.mockClear();
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_y4', payment_intent: pi, amount: 500, status: 'failed' });
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 500, order!, payment, method.handler.args, method));
    expect(handlerFake.createRefund).toHaveBeenCalledWith(pi, 500, key);
    expect(result).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: 'failed' } });
  });

  it.each(['failed', 'canceled'])('(y5) after Stripe %s an admin refund at once, the retry reaches Stripe once under a new key and settles', async status => {
    const { pi, paymentId, orderId } = await cardPayment([]);
    const key = `tally-refund-${pi}-${paymentId}-0-500`;
    const input = { paymentId: encode(paymentId), amount: 500, shipping: 0, adjustment: 0, reason: 'y5' };
    handlerFake.createRefund.mockClear();
    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_y5a', payment_intent: pi, amount: 500, status });
    const { refundOrder } = await adminClient.query(refundMutation, { input });
    expect(refundOrder).toMatchObject({ state: 'Failed' });
    answerKey(pi, 're_y5a', status, key);
    const row = await stored(decode(refundOrder.id));
    expect(row).toMatchObject({ state: 'Failed', metadata: { tallyRefundKey: key, stripeRefundId: 're_y5a', stripeRefundError: status } });
    expect(row.metadata).not.toHaveProperty('tallyFailedObservedAt');

    handlerFake.createRefund.mockResolvedValueOnce({ object: 'refund', id: 're_y5b', payment_intent: pi, amount: 500, status: 'succeeded' });
    expect(await adminClient.query(refundMutation, { input })).toMatchObject({ refundOrder: { state: 'Settled' } });
    answerKey(pi, 're_y5b', 'succeeded', `${key}-failed1`);
    expect(handlerFake.createRefund.mock.calls).toEqual([[pi, 500, key], [pi, 500, `${key}-failed1`]]);
    const rows = await connection.rawConnection.getRepository(Refund).findBy({ paymentId });
    expect(rows).toHaveLength(2);
    expect(rows.find(refund => refund.state === 'Failed')).toMatchObject({ metadata: { stripeRefundId: 're_y5a' } });
    expect(rows.filter(refund => refund.state !== 'Failed')).toMatchObject([{ state: 'Settled', transactionId: 're_y5b' }]);
    expect(await reconciler.reconcilePayment(ctx, paymentId)).toEqual([]);
    expect(await notes(orderId)).toEqual([]);
  });

  it('(y6) a stale click after an at-once failure is refused with refund_key_used and reaches no Stripe POST', async () => {
    const { ids: [id], pi, orderId, paymentId } = await cardPayment([{ transactionId: '', state: 'Failed', metadata: { stripeRefundError: 'failed' } }]);
    const key = `tally-refund-${pi}-${paymentId}-0-500`;
    await connection.rawConnection.getRepository(Refund).update(id, { metadata: { stripeRefundError: 'failed', tallyRefundKey: key, stripeRefundId: 're_y6' } as Refund['metadata'] });
    answerKey(pi, 're_y6', 'failed', key);
    const order = await server.app.get(OrderService).findOne(ctx, orderId);
    const payment = await connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    const method = await connection.getRepository(ctx, PaymentMethod).findOneByOrFail({ code: payment.method, channels: { id: ctx.channelId } });
    payment.refunds = [];
    handlerFake.createRefund.mockClear();
    const result = await connection.withTransaction(ctx, tx => handler.createRefund(tx, { paymentId, lines: [], reason: 'test' }, 500, order!, payment, method.handler.args, method));
    expect(handlerFake.createRefund).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'Failed', metadata: { stripeRefundError: expect.stringMatching(/^refund_key_used: /) } });
  });
});
