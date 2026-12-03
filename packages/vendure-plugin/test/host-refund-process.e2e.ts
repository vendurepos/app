import { randomUUID } from 'node:crypto';
import { ConfigService, defaultConfig, defaultRefundProcess, ID, Injector, mergeConfig, OrderService, Payment, Refund, RequestContext, RequestContextService, TransactionalConnection } from '@vendure/core';
import { getConfigurationFunction } from '@vendure/core/dist/plugin/plugin-metadata';
import type { RefundProcess } from '@vendure/core/dist/config/refund/refund-process';
import { RefundStateMachine } from '@vendure/core/dist/service/helpers/refund-state-machine/refund-state-machine';
import { parse } from 'graphql';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { tallyPaymentHandler, tallyPendingRefundProcess } from '../src/config/strategies';
import { TallyPosPlugin } from '../src/plugin';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

// A host's own refund process with an extra state, listed after Vendure's default: tallyPendingRefundProcess must leave its states, order and veto working.
const vetoes = new Map<string, false | string>();
const probe: Array<{ from: string; to: string; active: boolean | undefined }> = [];
let hostConnection: TransactionalConnection;
const hostProcess = {
  transitions: { Pending: { to: ['Authorized'] }, Authorized: { to: ['Settled', 'Failed'] } },
  init(injector: Injector) { hostConnection = injector.get(TransactionalConnection); },
  // It sees the same ctx as the plugin's re-read, so it records whether that re-read would run inside a transaction.
  onTransitionStart(fromState: string, toState: string, { ctx, refund }: { ctx: RequestContext; refund: Refund }) {
    probe.push({ from: fromState, to: toState, active: hostConnection.getRepository(ctx, Refund).manager.queryRunner?.isTransactionActive });
    const veto = refund.id === undefined ? undefined : vetoes.get(String(refund.id));
    return veto === undefined ? true : veto;
  },
} as unknown as RefundProcess<'Authorized'>;

const settleMutation = parse(`mutation Settle($id: ID!, $transactionId: String!) {
  settleRefund(input: { id: $id, transactionId: $transactionId }) {
    ... on Refund { id state transactionId } ... on ErrorResult { errorCode message }
  }
}`);
const refundMutation = parse(`mutation Refund($input: RefundOrderInput!) {
  refundOrder(input: $input) { ... on Refund { id state transactionId } ... on ErrorResult { errorCode message } }
}`);

async function bounded<T>(work: Promise<T>, ms = 5000) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms); });
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer!); }
}
const settlesWithin = (work: Promise<unknown>, ms: number) =>
  Promise.race([work.then(() => true, () => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]);

describe('a host refund process with its own states', () => {
  const environment = createPluginTestEnvironment({ paymentOptions: { refundProcess: [defaultRefundProcess, hostProcess] } });
  const { server, adminClient, variantIds, encode, decode } = environment;
  let connection: TransactionalConnection;
  let orders: OrderService;
  let ctx: RequestContext;
  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }`),
      { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    orders = server.app.get(OrderService);
    ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
  });
  afterAll(() => server.destroy());
  let plugin: MockInstance;
  beforeEach(() => {
    probe.length = 0;
    vetoes.clear();
    plugin = vi.spyOn(tallyPendingRefundProcess, 'onTransitionStart');
  });
  afterEach(() => plugin.mockRestore());

  const stored = (id: ID) => connection.rawConnection.getRepository(Refund).findOneByOrFail({ id });
  /** What the plugin's re-read answered on each call (true lets the transition through). */
  const pluginAnswers = () => Promise.all(plugin.mock.results.map(result => result.value));

  async function refundIn(state: string) {
    const sale = await environment.run(orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]));
    expect(sale.status).toBe('applied');
    const orderId = decode(sale.serverRefs!.orderId);
    const payment = await connection.rawConnection.getRepository(Payment).save(new Payment({ method: 'host-card', state: 'Settled', amount: 2000,
      transactionId: `pi_${randomUUID()}`, metadata: {}, order: { id: orderId } }));
    const refund = await connection.rawConnection.getRepository(Refund).save(new Refund({ items: 500, total: 500, shipping: 0, adjustment: 0,
      reason: 'host', method: 'host-card', state: state as Refund['state'], transactionId: `re_${randomUUID()}`, metadata: {}, paymentId: payment.id }));
    return { orderId, refundId: refund.id };
  }

  /** Another transaction that has moved the refund to `state` and holds the row until released. */
  async function moveHeld(id: ID, state: string) {
    const runner = connection.rawConnection.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query('UPDATE refund SET state = $1 WHERE id = $2', [state, id]);
    return {
      commit: async () => { await runner.commitTransaction(); await runner.release(); },
      rollback: async () => { await runner.rollbackTransaction(); await runner.release(); },
    };
  }

  it('(h0) keeps the host array and its order, and adds the plugin process once at the end', () => {
    const processes = server.app.get(ConfigService).paymentOptions.refundProcess ?? [];
    // mergeConfig deep-clones the host's plain process objects, so they are matched by their hooks, not by identity.
    expect(processes).toHaveLength(3);
    expect(processes[0]).toEqual(defaultRefundProcess);
    expect(processes[0].onTransitionEnd).toBe(defaultRefundProcess.onTransitionEnd);
    expect(processes[1]).toEqual(hostProcess);
    expect(processes[1].onTransitionStart).toBe(hostProcess.onTransitionStart);
    expect(processes[2]).toBe(tallyPendingRefundProcess);
  });

  it('(h0b) does not add Vendure\'s default to a host array that omits it; the default fills only a missing array', async () => {
    const configure = getConfigurationFunction(TallyPosPlugin)!;
    const config = mergeConfig(defaultConfig, {});
    config.paymentOptions.refundProcess = [hostProcess];
    await configure(config);
    await configure(config);
    expect(config.paymentOptions.refundProcess).toEqual([hostProcess, tallyPendingRefundProcess]);
    const bare = mergeConfig(defaultConfig, {});
    bare.paymentOptions.refundProcess = undefined;
    await configure(bare);
    expect(bare.paymentOptions.refundProcess).toEqual([defaultRefundProcess, tallyPendingRefundProcess]);
  });

  it('(h1) Pending → Authorized → Settled goes through transitionRefundToState and the settleRefund mutation', async () => {
    const { refundId } = await refundIn('Pending');
    const authorized = await orders.transitionRefundToState(ctx, refundId, 'Authorized' as Refund['state']);
    expect(authorized).toMatchObject({ state: 'Authorized' });
    expect((await stored(refundId)).state).toBe('Authorized');
    const result = await adminClient.query(settleMutation, { id: encode(refundId), transactionId: 'host-settled' });
    expect(result).toEqual({ settleRefund: { id: encode(refundId), state: 'Settled', transactionId: 'host-settled' } });
    expect(await stored(refundId)).toMatchObject({ state: 'Settled', transactionId: 'host-settled' });
    expect(plugin).toHaveBeenCalledTimes(2);
    expect(await pluginAnswers()).toEqual([true, true]);
    expect(probe).toEqual([{ from: 'Pending', to: 'Authorized', active: true }, { from: 'Authorized', to: 'Settled', active: true }]);
  });

  it('(h2) Pending → Authorized → Failed goes through transitionRefundToState', async () => {
    const { refundId } = await refundIn('Pending');
    await orders.transitionRefundToState(ctx, refundId, 'Authorized' as Refund['state']);
    expect(await orders.transitionRefundToState(ctx, refundId, 'Failed')).toMatchObject({ state: 'Failed' });
    expect((await stored(refundId)).state).toBe('Failed');
    expect(await pluginAnswers()).toEqual([true, true]);
    expect(probe.every(entry => entry.active === true)).toBe(true);
  });

  it('(h3) a handler that answers Authorized at refundOrder lands the refund in Authorized', async () => {
    const { orderId } = await refundIn('Pending');
    const [cash] = (await connection.rawConnection.getRepository(Payment).find({ where: { order: { id: orderId } }, order: { id: 'ASC' } }))
      .filter(payment => payment.method !== 'host-card');
    const spy = vi.spyOn(tallyPaymentHandler, 'createRefund').mockImplementationOnce(async () => ({ state: 'Authorized' as Refund['state'], transactionId: 're_host_auth' }));
    try {
      const { refundOrder } = await adminClient.query<{ refundOrder: { id: string; state: string } }>(refundMutation,
        { input: { paymentId: encode(cash.id), amount: 100, lines: [], shipping: 0, adjustment: 0, reason: 'host' } });
      expect(refundOrder).toMatchObject({ state: 'Authorized', transactionId: 're_host_auth' });
      expect((await stored(decode(refundOrder.id))).state).toBe('Authorized');
    } finally {
      spy.mockRestore();
    }
    expect(await pluginAnswers()).toEqual([true]);
    expect(probe).toEqual([{ from: 'Pending', to: 'Authorized', active: true }]);
  });

  it('(h4) Pending → Pending still passes when the row has not moved', async () => {
    const { refundId } = await refundIn('Pending');
    expect(await orders.transitionRefundToState(ctx, refundId, 'Pending')).toMatchObject({ state: 'Pending' });
    expect(await pluginAnswers()).toEqual([true]);
  });

  it('(h5) Pending → Pending waits on a transaction that moved the row to Authorized, then refuses', async () => {
    const { refundId } = await refundIn('Pending');
    const held = await moveHeld(refundId, 'Authorized');
    const recheck = orders.transitionRefundToState(ctx, refundId, 'Pending').then(result => ({ result }), error => ({ error }));
    try {
      expect(await settlesWithin(recheck, 500)).toBe(false);
    } finally {
      await held.commit();
    }
    expect(await bounded(recheck)).toMatchObject({ error: { message: expect.stringContaining(`Refund ${refundId} is Authorized now, not Pending`) } });
    expect((await stored(refundId)).state).toBe('Authorized');
  });

  it('(h6) settling an Authorized refund that another transaction failed is refused with the host state named', async () => {
    const { refundId } = await refundIn('Authorized');
    const held = await moveHeld(refundId, 'Failed');
    const settle = adminClient.query(settleMutation, { id: encode(refundId), transactionId: 'host-settled' }).then(result => ({ result }), error => ({ error }));
    try {
      expect(await settlesWithin(settle, 500)).toBe(false);
    } finally {
      await held.commit();
    }
    expect(await bounded(settle)).toMatchObject({ error: { message: expect.stringContaining(`is Failed now, not Authorized`) } });
    expect(await stored(refundId)).toMatchObject({ state: 'Failed' });
    expect((await stored(refundId)).transactionId).not.toBe('host-settled');
  });

  it('(h7) a host onTransitionStart that returns a string refuses before the plugin is asked', async () => {
    const { refundId } = await refundIn('Pending');
    vetoes.set(String(refundId), 'Host refuses this refund');
    await expect(orders.transitionRefundToState(ctx, refundId, 'Authorized' as Refund['state'])).rejects.toThrow('Host refuses this refund');
    expect((await stored(refundId)).state).toBe('Pending');
    await expect(orders.transitionRefundToState(ctx, refundId, 'Pending')).rejects.toThrow('Host refuses this refund');
    expect(plugin).not.toHaveBeenCalled();
  });

  it('(h8) a host onTransitionStart that returns false ends the hook chain before the plugin; Vendure then does what it does without the plugin', async () => {
    const { refundId, orderId } = await refundIn('Pending');
    vetoes.set(String(refundId), false);
    const result = await orders.transitionRefundToState(ctx, refundId, 'Authorized' as Refund['state']);
    expect(plugin).not.toHaveBeenCalled();
    // Vendure 3.7.3 RefundStateMachine.transition assigns refund.state after the FSM returns, even when a hook returned false
    // (refund-state-machine.js:36-37); the save then stores it, without onTransitionEnd. Recorded here, not the plugin's doing.
    expect(result).toMatchObject({ state: 'Authorized' });
    expect((await stored(refundId)).state).toBe('Authorized');
    const { order } = await adminClient.query<{ order: { history: { items: Array<{ type: string }> } } }>(parse(`query Order($id: ID!) {
      order(id: $id) { history { items { type } } } }`), { id: encode(orderId) });
    expect(order.history.items.filter(item => item.type === 'ORDER_REFUND_TRANSITION')).toEqual([]);
  });

  it('(q1) with no transaction on ctx (Vendure 3.6.x callers), the re-read is unlocked, never waits, and still refuses a moved row', async () => {
    const machine = server.app.get(RefundStateMachine);
    const bare = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    expect(connection.getRepository(bare, Refund).manager.queryRunner?.isTransactionActive).not.toBe(true);
    const load = (id: ID) => connection.rawConnection.getRepository(Refund).findOneOrFail({ where: { id }, relations: ['payment', 'payment.order'] });

    // Another transaction holds the row without moving it: the unlocked re-read reads the committed state and lets the move through.
    const { refundId } = await refundIn('Pending');
    const runner = connection.rawConnection.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query('SELECT id FROM refund WHERE id = $1 FOR UPDATE', [refundId]);
    try {
      const refund = await load(refundId);
      await bounded(machine.transition(bare, refund.payment.order, refund, 'Authorized' as Refund['state']), 2000);
      expect(refund.state).toBe('Authorized');
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }

    // The row moved on after the caller read it: the re-read sees the committed state and refuses.
    const moved = await refundIn('Pending');
    const stale = await load(moved.refundId);
    await connection.rawConnection.getRepository(Refund).update(moved.refundId, { state: 'Authorized' as Refund['state'] });
    await expect(machine.transition(bare, stale.payment.order, stale, 'Authorized' as Refund['state']))
      .rejects.toThrow(`Refund ${moved.refundId} is Authorized now, not Pending`);
    expect(await pluginAnswers()).toEqual([true, `Refund ${moved.refundId} is Authorized now, not Pending; reload the order before changing it`]);
    expect(probe.map(entry => entry.active)).toEqual([undefined, undefined]);
  });
});
