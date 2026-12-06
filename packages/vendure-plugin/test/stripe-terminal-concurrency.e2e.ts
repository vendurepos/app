import { Payment, PaymentMethod, Refund, RequestContextService, TransactionalConnection } from '@vendure/core';
import type { Injector, Order, RequestContext } from '@vendure/core';
import { afterAll, assert, beforeAll, describe, expect, it, vi } from 'vitest';
import { markTallyRoute } from '../src/config/strategies';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { StripeConfigurationError, StripeRequestError, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { createPluginTestEnvironment } from './env';

function hold() {
  let release!: () => void;
  const entered = new Promise<void>(resolve => { release = resolve; });
  return { entered, release };
}

async function bounded<T>(work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('PaymentIntent race timed out after 5 s')), 5000);
  });
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer!); }
}

describe('Stripe Terminal PaymentIntent transactions', () => {
  const environment = createPluginTestEnvironment();
  const { server } = environment;
  let connection: TransactionalConnection;
  let ctx: RequestContext;
  let order: Order;
  const amount = 1250;
  const clientPaymentId = 'till-123';
  const method = new PaymentMethod();
  const args = [{ name: 'secretKey', value: 'sk_test_terminal' }, { name: 'locationId', value: 'tml_demo' }];
  const refunds: StripeRefund[] = [];
  const fake = {
    retrievePaymentIntent: async (id: string): Promise<StripePaymentIntent> => ({
      object: 'payment_intent', id, amount, amount_capturable: amount, amount_received: 0, status: 'requires_capture',
      currency: order.currencyCode.toLowerCase(), metadata: { tally_client_payment_id: clientPaymentId },
    }),
    listRefunds: vi.fn(async (pi: string) => ({ object: 'list', has_more: false, data: refunds.filter(refund => refund.payment_intent === pi) })),
    createRefund: vi.fn(async (pi: string, amount: number, key: string) => {
      const refund: StripeRefund = { object: 'refund', id: 're_' + (refunds.length + 1), payment_intent: pi, amount,
        status: 'succeeded', metadata: { tally_refund_key: key } };
      refunds.push(refund);
      return refund;
    }),
  };
  const handler = createStripeTerminalHandler({ clientFor: () => fake as unknown as StripeTerminalClient });
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    await handler.init({ get: (token: unknown) => server.app.get(token as never) } as unknown as Injector);
    ctx = markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
    order = { currencyCode: ctx.channel.defaultCurrencyCode } as Order;
  });
  afterAll(() => server.destroy());

  function heldTransaction<T>(route: RequestContext, work: (tx: RequestContext) => Promise<T>) {
    const started = hold();
    const gate = hold();
    const first = connection.withTransaction(route, async tx => {
      const result = await work(tx);
      started.release();
      await bounded(gate.entered);
      return result;
    });
    return { first, entered: bounded(Promise.race([started.entered, first])), release: gate.release };
  }

  const create = (tx: RequestContext, reference: string) =>
    handler.createPayment(tx, order, amount, args, { tender: { reference, clientPaymentId } }, method);
  function heldCreate(id: string) {
    return heldTransaction(ctx, async tx => {
      const result = await create(tx, id);
      expect(result.state).toBe('Authorized');
      await connection.getRepository(tx, Payment).save({ transactionId: result.transactionId, state: 'Authorized',
        method: 'tally-stripe-terminal', amount, metadata: {} });
      return result;
    });
  }

  it('two creates for one PaymentIntent authorize exactly one', async () => {
    const id = 'pi_Shared';
    const held = heldCreate(id);
    await held.entered;
    let settled = false;
    const second = connection.withTransaction(ctx, tx => create(tx, id)).then(result => { settled = true; return result; });
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(settled).toBe(false);
    } finally { held.release(); }
    const results = await bounded(Promise.all([held.first, second]));
    expect(results.filter(result => result.state === 'Authorized')).toHaveLength(1);
    expect(results[1]).toMatchObject({ state: 'Declined', errorMessage: `payment_unverified: PaymentIntent ${id} is already recorded` });
  });

  it('creates for two PaymentIntents do not wait for each other', async () => {
    const held = heldCreate('pi_First');
    await held.entered;
    try {
      const second = await bounded(connection.withTransaction(ctx, tx => create(tx, 'pi_Second')));
      expect(second.state).toBe('Authorized');
    } finally { held.release(); }
    expect((await bounded(held.first)).state).toBe('Authorized');
  });

  it('two refunds of one PaymentIntent post once', async () => {
    const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const payment = { id: 37, transactionId: 'pi_Refund', amount, refunds: [] as Payment['refunds'] } as Payment;
    const refund = (tx: RequestContext, total: number) =>
      handler.createRefund(tx, { paymentId: payment.id }, total, order, payment, args, method);
    const held = heldTransaction(admin, tx => refund(tx, 450));
    await held.entered;
    let settled = false;
    const second = connection.withTransaction(admin, tx => refund(tx, 300)).then(result => { settled = true; return result; });
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(settled).toBe(false);
    } finally { held.release(); }
    const results = await bounded(Promise.all([held.first, second]));
    expect(results[0]).toMatchObject({ state: 'Settled', transactionId: 're_1' });
    expect(results[1]).toMatchObject({ state: 'Failed', metadata: {
      stripeRefundError: expect.stringMatching(/^refund_mismatch: Stripe refund re_1 for 450/),
    } });
    expect(fake.createRefund).toHaveBeenCalledTimes(1);
  });

  it('a refund outside a transaction is refused before Stripe is asked', async () => {
    const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const payment = { id: 38, transactionId: 'pi_Outside', amount, refunds: [] as Payment['refunds'] } as Payment;
    const callsBefore = fake.createRefund.mock.calls.length;
    await expect(handler.createRefund(admin, { paymentId: 38 }, 300, order, payment, args, method))
      .rejects.toThrow('stripe_lock_outside_transaction: PaymentIntent pi_Outside must be locked inside a transaction');
    expect(fake.createRefund).toHaveBeenCalledTimes(callsBefore);
    expect(refunds.some(refund => refund.payment_intent === 'pi_Outside')).toBe(false);
  });

  it('a refund under REPEATABLE READ is refused before Stripe is asked', async () => {
    const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const payment = { id: 39, transactionId: 'pi_Repeatable', amount, refunds: [] as Payment['refunds'] } as Payment;
    await expect(connection.withTransaction(admin, async tx => {
      await connection.getRepository(tx, Payment).query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      return handler.createRefund(tx, { paymentId: payment.id }, 450, order, payment, args, method);
    })).rejects.toThrow(new StripeConfigurationError('stripe_isolation_unsupported: PaymentIntent pi_Repeatable needs READ COMMITTED; this transaction is repeatable read'));
    expect(fake.listRefunds).not.toHaveBeenCalledWith('pi_Repeatable');
    expect(fake.createRefund.mock.calls.filter(([pi]) => pi === 'pi_Repeatable')).toHaveLength(0);
  });

  it('a payment under REPEATABLE READ is declined before it is recorded', async () => {
    expect(await connection.withTransaction(ctx, async tx => {
      await connection.getRepository(tx, Payment).query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      return create(tx, 'pi_RepeatablePay');
    })).toMatchObject({ state: 'Declined',
      errorMessage: 'store_configuration: stripe_isolation_unsupported: PaymentIntent pi_RepeatablePay needs READ COMMITTED; this transaction is repeatable read' });
  });

  it('two identical admin refunds record one Stripe refund', async () => {
    const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const saved = await connection.withTransaction(admin, tx => connection.getRepository(tx, Payment).save({
      transactionId: 'pi_Twice', state: 'Authorized', method: 'tally-stripe-terminal', amount, metadata: {},
    }));
    saved.refunds = [];
    const refund = (tx: RequestContext) => handler.createRefund(tx, { paymentId: saved.id }, 450, order, saved, args, method);
    const held = heldTransaction(admin, async tx => {
      const result = await refund(tx);
      assert(result);
      expect(result).toMatchObject({ state: 'Settled', transactionId: expect.stringMatching(/^re_\d+$/) });
      await connection.getRepository(tx, Refund).save({ payment: saved, total: 450, state: 'Settled', transactionId: result.transactionId,
        method: 'tally-stripe-terminal', metadata: {}, items: 0, shipping: 0, adjustment: 0, reason: '' });
      return result;
    });
    await held.entered;
    let settled = false;
    const second = connection.withTransaction(admin, refund).then(result => { settled = true; return result; });
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(settled).toBe(false);
    } finally { held.release(); }
    const [firstResult, secondResult] = await bounded(Promise.all([held.first, second]));
    expect(firstResult.state).toBe('Settled');
    expect(secondResult).toMatchObject({ state: 'Failed', metadata: {
      stripeRefundError: expect.stringMatching(new RegExp(`^refund_already_recorded: Stripe refund ${firstResult.transactionId} for 450`)),
    } });
    expect(fake.createRefund.mock.calls.filter(([pi]) => pi === 'pi_Twice')).toHaveLength(1);
  });

  it('(w1) two identical admin refunds while the first POST is uncertain record one Stripe refund', async () => {
    const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const saved = await connection.withTransaction(admin, tx => connection.getRepository(tx, Payment).save({
      transactionId: 'pi_TwiceUncertain', state: 'Authorized', method: 'tally-stripe-terminal', amount, metadata: {},
    }));
    saved.refunds = [];
    const refund = (tx: RequestContext) => handler.createRefund(tx, { paymentId: saved.id }, 450, order, saved, args, method);
    fake.createRefund.mockRejectedValueOnce(new StripeRequestError('connection lost', undefined, undefined, true));
    const held = heldTransaction(admin, async tx => {
      const result = await refund(tx);
      assert(result);
      expect(result).toMatchObject({ state: 'Pending', metadata: { tallyRefundKey: `tally-refund-pi_TwiceUncertain-${saved.id}-0-450` } });
      await connection.getRepository(tx, Refund).save({ payment: saved, total: 450, state: 'Pending', transactionId: '',
        method: 'tally-stripe-terminal', metadata: result.metadata, items: 0, shipping: 0, adjustment: 0, reason: '' });
    });
    await held.entered;
    let settled = false;
    const second = connection.withTransaction(admin, refund).then(result => { settled = true; return result; });
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(settled).toBe(false);
    } finally { held.release(); }
    const [, secondResult] = await bounded(Promise.all([held.first, second]));
    expect(secondResult).toMatchObject({ state: 'Failed', metadata: {
      stripeRefundError: 'refund_pending: a refund of 450 on pi_TwiceUncertain under this key is still waiting for Stripe; wait until it is recorded or marked as not reached, then reload the order',
    } });
    expect(fake.createRefund.mock.calls.filter(([pi]) => pi === 'pi_TwiceUncertain')).toHaveLength(1);
  });

  it('a recorded refund of another amount lets a concurrent refund post', async () => {
    const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const saved = await connection.withTransaction(admin, tx => connection.getRepository(tx, Payment).save({
      transactionId: 'pi_TwoAmounts', state: 'Authorized', method: 'tally-stripe-terminal', amount, metadata: {},
    }));
    saved.refunds = [];
    const refund = (tx: RequestContext, total: number) => handler.createRefund(tx, { paymentId: saved.id }, total, order, saved, args, method);
    const held = heldTransaction(admin, async tx => {
      const result = await refund(tx, 450);
      assert(result);
      expect(result).toMatchObject({ state: 'Settled', transactionId: expect.stringMatching(/^re_\d+$/) });
      await connection.getRepository(tx, Refund).save({ payment: saved, total: 450, state: 'Settled', transactionId: result.transactionId,
        method: 'tally-stripe-terminal', metadata: {}, items: 0, shipping: 0, adjustment: 0, reason: '' });
      return result;
    });
    await held.entered;
    let settled = false;
    const second = connection.withTransaction(admin, tx => refund(tx, 300)).then(result => { settled = true; return result; });
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(settled).toBe(false);
    } finally { held.release(); }
    const [firstResult, secondResult] = await bounded(Promise.all([held.first, second]));
    assert(secondResult);
    expect(secondResult).toMatchObject({ state: 'Settled', transactionId: expect.stringMatching(/^re_\d+$/) });
    expect(secondResult.transactionId).not.toBe(firstResult.transactionId);
    expect(fake.createRefund.mock.calls.filter(([pi]) => pi === 'pi_TwoAmounts')).toHaveLength(2);
  });

  it("a Stripe refund recorded on another payment does not count as this payment's", async () => {
    const admin = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const paymentB = await connection.withTransaction(admin, async tx => {
      const payments = connection.getRepository(tx, Payment);
      const paymentA = await payments.save({ transactionId: 'pi_OtherA', state: 'Authorized', method: 'tally-stripe-terminal', amount, metadata: {} });
      await connection.getRepository(tx, Refund).save({ payment: paymentA, total: 100, state: 'Settled', transactionId: 're_shared',
        method: 'tally-stripe-terminal', metadata: {}, items: 0, shipping: 0, adjustment: 0, reason: '' });
      return payments.save({ transactionId: 'pi_OtherB', state: 'Authorized', method: 'tally-stripe-terminal', amount, metadata: {} });
    });
    paymentB.refunds = [];
    refunds.push({ object: 'refund', id: 're_shared', payment_intent: 'pi_OtherB', amount: 100, status: 'succeeded', metadata: {} });
    const result = await connection.withTransaction(admin, tx => handler.createRefund(tx, { paymentId: paymentB.id }, 200, order, paymentB, args, method));
    expect(result).toMatchObject({ state: 'Failed', metadata: {
      stripeRefundError: expect.stringMatching(/^refund_mismatch: Stripe refund re_shared for 100/),
    } });
    expect(fake.createRefund.mock.calls.filter(([pi]) => pi === 'pi_OtherB')).toHaveLength(0);
  });
});
