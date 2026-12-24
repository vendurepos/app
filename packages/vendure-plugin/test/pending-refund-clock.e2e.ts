import { randomUUID } from 'node:crypto';
import { ModuleRef } from '@nestjs/core';
import { ID, Injector, Payment, Refund, RequestContext, RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tallyReconcilePendingRefundsTask } from '../src/config/pending-refund-task';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import type { StripeRefund, StripeTerminalClient } from '../src/service/stripe-terminal-client';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const NOW = new Date('2026-12-01T10:00:00Z');

describe('pending refund late-adoption clock', () => {
  const stripe: StripeRefund[] = [];
  const fake = { listRefunds: vi.fn(async (pi: string) => ({ object: 'list', has_more: false, data: stripe.filter(entry => entry.payment_intent === pi) })), listRefundsSince: async () => ({ object: 'list', has_more: false, data: [] }) };
  const handler = createStripeTerminalHandler({ clientFor: () => fake as unknown as StripeTerminalClient });
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [handler] },
    dbConnectionOptions: { extra: { options: '-c TimeZone=Etc/GMT+12' } } });
  const { server, adminClient, variantIds, decode } = environment;
  let connection: TransactionalConnection;
  let ctx: RequestContext;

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
    const reconciler = server.app.get(PendingRefundReconciler);
    reconciler.clientFor = () => fake as unknown as StripeTerminalClient;
    reconciler.now = () => NOW;
  });
  afterAll(() => server.destroy());

  async function cardPayment(key: string, createdAt: string) {
    const sale = await environment.run(orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]));
    expect(sale.status).toBe('applied');
    const pi = `pi_${randomUUID().replaceAll('-', '')}`;
    const method = 'stripe-terminal';
    const payment = await connection.rawConnection.getRepository(Payment).save(new Payment({ method, state: 'Settled', amount: 2000,
      transactionId: pi, metadata: {}, order: { id: decode(sale.serverRefs!.orderId) } }));
    const metadata: Refund['metadata'] = { tallyRefundKey: key, stripeRefundStatus: 'uncertain',
      stripeRefundError: `never_reached: Stripe lists no refund with key ${key}`, tallyFailedObservedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
      tallyUncertainAt: new Date(NOW.getTime() - 24 * 3_600_000 + 60_000).toISOString() };
    const refund = await connection.rawConnection.getRepository(Refund).save(new Refund({ items: 500, total: 500, shipping: 0, adjustment: 0,
      reason: 'test', method, state: 'Failed', transactionId: '', paymentId: payment.id, metadata }));
    await connection.rawConnection.query(`UPDATE refund SET "createdAt" = CAST($2 AS timestamptz) AT TIME ZONE current_setting('TimeZone') WHERE id = $1`,
      [refund.id, createdAt]);
    return { pi, id: refund.id };
  }
  function answerKey(pi: string, id: string, status: string, key: string) {
    stripe.push({ object: 'refund', id, status, payment_intent: pi, amount: 500, metadata: { tally_refund_key: key } });
  }
  const stored = (id: ID) => connection.rawConnection.getRepository(Refund).findOneByOrFail({ id });

  // (z1)/(z2) pass under any Node time zone. As detectors of a return to a Node-local compare they depend on Node's zone: in UTC (CI) the old 14-hour widening fails (z2); at UTC+1 it happens to equal the exact cutoff.
  it('uses a UTC−12 database session', async () => {
    expect(await connection.rawConnection.query("SELECT current_setting('TimeZone') AS zone")).toEqual([{ zone: 'Etc/GMT+12' }]);
  });

  it('(z1) in a UTC−12 session the task adopts a late landing whose row was saved up to an hour before its uncertain stamp, near the end of the 24 hours', async () => {
    const { pi, id } = await cardPayment('k-z1', new Date(NOW.getTime() - 25 * 3_600_000 + 60_000).toISOString());
    answerKey(pi, 're_z1', 'succeeded', 'k-z1');
    await tallyReconcilePendingRefundsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext: ctx, params: { maxPayments: 1000 } });
    expect(await stored(id)).toMatchObject({ state: 'Settled', transactionId: 're_z1' });
  });

  it("(z2) in a UTC−12 session the task's database filter stops an hour before the 24 hours", async () => {
    const { pi, id } = await cardPayment('k-z2', new Date(NOW.getTime() - 25 * 3_600_000 - 60_000).toISOString());
    answerKey(pi, 're_z2', 'succeeded', 'k-z2');
    await tallyReconcilePendingRefundsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext: ctx, params: { maxPayments: 1000 } });
    expect((await stored(id)).state).toBe('Failed');
    expect(fake.listRefunds).not.toHaveBeenCalledWith(pi);
  });
});
