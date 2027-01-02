import { randomUUID } from 'node:crypto';
import { Logger, Order, Payment, Refund, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { In } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStripeTerminalHandler } from '../src/config/stripe-terminal-handler';
import { TallyCashierCheck } from '../src/entities/cashier-check.entity';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { OrderCreateService } from '../src/service/order-create.service';
import { PendingRefundReconciler } from '../src/service/pending-refund-reconciler';
import { StripeRequestError, type StripePaymentIntent, type StripeRefund, type StripeTerminalClient } from '../src/service/stripe-terminal-client';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Paid = { id: string; pi: string; encoded: string };
type Sale = { id: string; cards: Paid[]; cash?: Paid };
type RefundOptions = { version?: number; confirm?: unknown; cash?: boolean; extra?: object };

// ADR 0015 decisions 4 to 6. One mug costs 1000 with tax. The row numbers are those of the combination table in the PR.
describe('till refunds on an order with refunds found at Stripe (#1294)', () => {
  const stripe: StripeRefund[] = [];
  const intents = new Map<string, StripePaymentIntent>();
  const list = async (pi: string) => ({ object: 'list' as const, has_more: false as const, data: stripe.filter(entry => entry.payment_intent === pi).reverse() });
  const pay = async (pi: string, amount: number, key: string) => atStripe(pi, amount, { key });
  const fake = {
    retrievePaymentIntent: vi.fn(async (pi: string) => intents.get(pi)!),
    listRefunds: vi.fn(list),
    listDisputes: vi.fn(async () => ({ object: 'list' as const, has_more: false, data: [] })),
    createRefund: vi.fn(pay),
  };
  const clientFor = () => fake as unknown as StripeTerminalClient;
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [createStripeTerminalHandler({ clientFor })] } });
  const { server, adminClient, variantIds, decode } = environment;
  let connection: TransactionalConnection;
  let base: string;

  function atStripe(pi: string, amount: number, { key, ...more }: Partial<StripeRefund> & { key?: string } = {}) {
    const refund: StripeRefund = { object: 'refund', id: 're_' + randomUUID().replaceAll('-', ''), amount, status: 'succeeded', currency: 'eur',
      created: Math.floor(Date.now() / 1000) - 300 + stripe.length, payment_intent: pi, metadata: key ? { tally_refund_key: key } : {}, ...more };
    stripe.push(refund);
    return refund;
  }
  const request = (path: string, body: object) => fetch(`${base}/tally/v1/${path}`, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${adminClient.getAuthToken()}` } });
  const send = (command: unknown) => request('commands', { commands: [command] });
  async function post(command: unknown): Promise<CommandResult> {
    const response = await send(command);
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  const envelope = <Payload>(type: string, version: number, payload: Payload) => ({
    id: randomUUID(), type, version, createdAt: new Date().toISOString(), deviceId: 'found-till', attempt: 1, payload });
  async function openSession() {
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    expect(await post(envelope('register.session.open', 1, { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 5000 }))).toMatchObject({ status: 'applied' });
    return session;
  }
  /** A sale paid with these tenders, in this order. */
  async function sell(...tenders: Array<['card' | 'cash', number]>): Promise<Sale> {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: tenders.reduce((sum, [, amount]) => sum + amount, 0) / 1000, unitPriceMinor: 800 }]);
    const payments = tenders.map(([method, amountMinor]) => {
      const clientPaymentId = randomUUID();
      if (method === 'cash') return { clientPaymentId, method, amountMinor };
      const pi = 'pi_' + randomUUID().replaceAll('-', '');
      intents.set(pi, { object: 'payment_intent', id: pi, status: 'succeeded', amount: amountMinor, amount_capturable: 0, amount_received: amountMinor,
        currency: 'eur', metadata: { tally_client_payment_id: clientPaymentId } });
      return { clientPaymentId, method: 'external', methodId: 'stripe-terminal', amountMinor, reference: pi };
    });
    const result = await post({ ...command, version: 10, payload: { ...command.payload, payments } });
    expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
    const { order } = await adminClient.query(parse('query Order($id: ID!) { order(id: $id) { id payments { id state transactionId } } }'), { id: result.serverRefs!.orderId });
    const paid: Paid[] = order.payments.map((row: { id: string; transactionId: string }) => ({ id: decode(row.id), encoded: row.id, pi: row.transactionId }))
      .sort((left: Paid, right: Paid) => Number(left.id) - Number(right.id));
    fake.listRefunds.mockClear();
    return { id: order.id, cards: paid.filter(({ pi }) => intents.has(pi)), cash: paid.find(({ pi }) => !intents.has(pi)) };
  }
  const cardSale = () => sell(['card', 2000]);
  const cashAndCard = () => sell(['cash', 1000], ['card', 1000]);
  const twoCards = () => sell(['card', 1000], ['card', 1000]);
  async function refund(sale: Sale, totalMinor: number, { version = 4, confirm, cash = false, extra = {} }: RefundOptions = {}) {
    return envelope('order.refund', version, { clientRefundId: randomUUID(), orderId: sale.id, ...await openSession(), cashierRef: 'superadmin', createdAt: new Date().toISOString(),
      lines: [], shippingMinor: 0, adjustmentMinor: totalMinor, destination: cash ? 'cash' : 'original_method', reason: 'Returned at till', totalMinor,
      ...(confirm === undefined ? {} : { foundRefundsMinor: confirm }), ...extra });
  }
  const run = (sale: Sale) => adminClient.query(parse('mutation Run($id: ID!) { tallyReconcilePendingRefunds(orderId: $id) { state } }'), { id: sale.id });
  const table = <Entity extends object>(entity: new () => Entity) => connection.rawConnection.getRepository(entity);
  const rows = async (sale: Sale) => (await table(Refund).find({ where: { payment: { order: { id: decode(sale.id) } } }, order: { id: 'ASC' } }))
    .map(row => [row.total, row.state, row.transactionId]);
  /** `lands`: Stripe makes the refund. Either way its answer is lost and the transaction rolls back. */
  async function lose(command: unknown, { before = 0, lands = true } = {}) {
    for (let sent = 0; sent < before; sent++) fake.createRefund.mockImplementationOnce(pay);
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => {
      if (lands) atStripe(pi, amount, { key });
      throw new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
    });
    expect((await send(command)).status).toBe(503);
  }
  async function transient(command: unknown): Promise<string> {
    const warn = vi.spyOn(Logger, 'warn');
    try { expect((await send(command)).status).toBe(503); return warn.mock.calls.map(([message]) => message).join('\n'); } finally { warn.mockRestore(); }
  }
  const posts = () => fake.createRefund.mock.calls.length;
  const refused = (command: { id: string }, code: string, message: string, data?: object) => ({ id: command.id, status: 'rejected', error: { code, message, ...(data && { data }) } });
  const unconfirmed = (command: { id: string }, found: number, requested = 0) => refused(command, 'found_refunds_unconfirmed',
    expect.stringMatching(new RegExp(`\\b${found}\\b.*nothing was refunded$`)) as string, { foundRefundsMinor: found, requestedFoundRefundsMinor: requested });
  /** What the source before part 1a answers (before-1b.json). */
  const mismatch = (command: { id: string }, card: Paid, { id, amount }: StripeRefund) => refused(command, 'payment_method_unavailable',
    `Vendure did not settle the refund under payment method stripe-terminal (refund_mismatch: Stripe refund ${id} for ${amount} is not recorded in Vendure; reconcile in Stripe before refunding); nothing was refunded`,
    { paymentId: card.encoded, method: 'stripe-terminal' });

  beforeAll(async () => {
    await environment.init();
    await adminClient.query(parse('mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }'), { input: {
      code: 'stripe-terminal', enabled: true, translations: [{ languageCode: 'en', name: 'Stripe Terminal', description: '' }],
      handler: { code: 'tally-stripe-terminal', arguments: [{ name: 'secretKey', value: 'sk_test_found' }, { name: 'locationId', value: 'tml_test' }] } } });
    await adminClient.query(parse('mutation Stock($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }'),
      { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    connection = server.app.get(TransactionalConnection);
    server.app.get(PendingRefundReconciler).clientFor = clientFor;
    server.app.get(OrderCreateService).clientFor = clientFor;
    base = await server.app.getUrl();
  });
  afterAll(() => server.destroy());
  beforeEach(() => { stripe.length = 0; vi.clearAllMocks(); });

  it.each([1, 2, 3])('(1) version %i is refused with the answer it has always had', async version => {
    const sale = await cardSale();
    const dashboard = atStripe(sale.cards[0].pi, 1000);
    const command = await refund(sale, 1000, { version });
    expect(await post(command)).toEqual(mismatch(command, sale.cards[0], dashboard));
    expect(posts()).toBe(0);
  });

  it('(2, 5) version 4 without the amount is refused every time, and each refusal is stored', async () => {
    const sale = await cardSale();
    atStripe(sale.cards[0].pi, 1000);
    const command = await refund(sale, 1000);
    const [again, elsewhere] = [{ ...command, id: randomUUID() }, await refund(sale, 1000)];
    for (const sent of [command, command, again, elsewhere]) expect(await post(sent)).toEqual(unconfirmed(sent, 1000));
    const ids = [command.id, again.id, elsewhere.id].sort();
    const stored = await table(TallyCommand).findBy({ id: In(ids) });
    expect(stored.map(row => [row.id, row.status]).sort()).toEqual(ids.map(id => [id, 'rejected']));
    expect(posts()).toBe(0);
  });

  it('(3, 4) version 4 with the amount is paid once, and a resend gets the stored answer', async () => {
    const sale = await cardSale();
    const dashboard = atStripe(sale.cards[0].pi, 1000);
    await run(sale);
    const [found] = await table(Refund).findBy({ transactionId: dashboard.id });
    const command = await refund(sale, 1000, { confirm: 1000 });
    const result = await post(command);
    expect(result).toMatchObject({ status: 'applied', refund: { totalMinor: 1000, refunds: [{ paymentId: sale.cards[0].encoded, totalMinor: 1000, state: 'Settled' }] } });
    expect(await post(command)).toEqual({ ...result, status: 'duplicate' });
    expect(posts()).toBe(1);
    expect(await table(Refund).findBy({ transactionId: dashboard.id })).toEqual([found]);
    expect(await rows(sale)).toEqual([[1000, 'Settled', dashboard.id], [1000, 'Settled', stripe[1].id]]);
  });

  it('#1495 row 12a: an unseen refund found at Stripe still needs its amount confirmed', async () => {
    const sale = await cardSale();
    const dashboard = atStripe(sale.cards[0].pi, 1000);
    const command = await refund(sale, 1000, { version: 5, extra: { seenRefundIds: [] } });
    expect(await post(command)).toEqual(unconfirmed(command, 1000));
    expect(posts()).toBe(0);
    expect(await rows(sale)).toEqual([[1000, 'Settled', dashboard.id]]);
  });

  it('#1495 row 12b: confirming the amount suffices for an unseen refund found at Stripe', async () => {
    const sale = await cardSale();
    const dashboard = atStripe(sale.cards[0].pi, 1000);
    const command = await refund(sale, 1000, { version: 5, confirm: 1000, extra: { seenRefundIds: [] } });
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(posts()).toBe(1);
    expect(await rows(sale)).toEqual([[1000, 'Settled', dashboard.id], [1000, 'Settled', stripe[1].id]]);
  });

  it('(6) a refund found hours ago still has to be confirmed', async () => {
    const sale = await cardSale();
    const dashboard = atStripe(sale.cards[0].pi, 1000);
    await run(sale);
    const [row] = await table(Refund).findBy({ transactionId: dashboard.id });
    const before = new Date(Date.now() - 9 * 3_600_000);
    await table(Refund).update(row.id, { createdAt: before, updatedAt: before, metadata: { ...row.metadata, tallyFoundAtStripe: before.toISOString() } as object });
    const [four, three] = [await refund(sale, 1000), await refund(sale, 1000, { version: 3 })];
    expect(await post(four)).toEqual(unconfirmed(four, 1000));
    expect(await post(three)).toEqual(mismatch(three, sale.cards[0], dashboard));
    expect(posts()).toBe(0);
  });

  it('(7) the amount is the total of every found refund', async () => {
    const sale = await cardSale();
    for (const amount of [400, 300]) atStripe(sale.cards[0].pi, amount);
    const command = await refund(sale, 1000, { confirm: 400 });
    expect(await post(command)).toEqual(unconfirmed(command, 700, 400));
    expect(posts()).toBe(0);
    expect(await post(await refund(sale, 1000, { confirm: 700 }))).toMatchObject({ status: 'applied' });
    expect(posts()).toBe(1);
  });

  it('(8) a second dashboard refund after the refusal makes the old amount wrong', async () => {
    const sale = await cardSale();
    atStripe(sale.cards[0].pi, 400);
    const first = await refund(sale, 1000);
    expect(await post(first)).toEqual(unconfirmed(first, 400));
    atStripe(sale.cards[0].pi, 300);
    const command = await refund(sale, 1000, { confirm: 400 });
    expect(await post(command)).toEqual(unconfirmed(command, 700, 400));
    expect(posts()).toBe(0);
  });

  it('(9) an amount with no found refund is refused', async () => {
    const sale = await cardSale();
    for (const cash of [false, true]) {
      const command = await refund(sale, 1000, { confirm: 1000, cash });
      const refusal = unconfirmed(command, 0, 1000);
      expect(await post(command)).toEqual(cash ? { ...refusal, released: true } : refusal);
    }
    expect(posts()).toBe(0);
  });

  it.each([3, 4])('(10, 25) with no found refund version %i pays, and reads the refunds at Stripe three times', async version => {
    const sale = await cardSale();
    expect(await post(await refund(sale, 1000, { version }))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(posts()).toBe(1);
    expect(fake.listRefunds).toHaveBeenCalledTimes(3);
  });

  it.each([3, 4])('(11, 12) a Pending found refund stops version %i, and once it fails only version 4 needs a new refund', async version => {
    const sale = await cardSale();
    const dashboard = atStripe(sale.cards[0].pi, 1000, { status: 'pending' });
    const command = await refund(sale, 1000, { version });
    expect(await post(command)).toEqual(version === 4 ? unconfirmed(command, 1000) : mismatch(command, sale.cards[0], dashboard));
    expect(posts()).toBe(0);
    expect(await rows(sale)).toEqual([[1000, 'Pending', dashboard.id]]);
    dashboard.status = 'failed';
    if (version === 4) {
      expect(await post(command)).toEqual(unconfirmed(command, 1000));
      expect(posts()).toBe(0);
      expect(await post(await refund(sale, 1000, { version }))).toMatchObject({ status: 'applied' });
    } else expect(await post(command)).toMatchObject({ status: 'applied' });
    expect(await rows(sale)).toEqual([[1000, 'Failed', dashboard.id], [1000, 'Settled', stripe[1].id]]);
  });

  it('(13, 14) cash is held back for version 4 until the amount is sent; version 3 pays it as today', async () => {
    const sale = await cashAndCard();
    atStripe(sale.cards[0].pi, 500);
    const command = await refund(sale, 500, { cash: true });
    expect(await post(command)).toEqual({ ...unconfirmed(command, 500), released: true });
    expect(await rows(sale)).toHaveLength(1);
    expect(await post(await refund(sale, 500, { cash: true, confirm: 500 }))).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 500 } } });
    expect(await post(await refund(sale, 500, { cash: true, version: 3 }))).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 500 } } });
    expect(posts()).toBe(0);
  });

  it('(14b) version 3 pays no more cash than is left', async () => {
    const sale = await cashAndCard();
    expect(await post(await refund(sale, 700, { cash: true, version: 3 }))).toMatchObject({ status: 'applied' });
    const dashboard = atStripe(sale.cards[0].pi, 500);
    const command = await refund(sale, 500, { cash: true, version: 3 });
    expect(await post(command)).toEqual(refused(command, 'invalid_payload',
      `destination: cash cannot refund Stripe Terminal payment ${sale.cards[0].encoded}; refund it to original_method`));
    expect((await rows(sale)).map(([total]) => total)).toEqual([700, 500]);
    expect(await post(await refund(sale, 300, { cash: true, version: 3 }))).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 300 } } });
    expect((await rows(sale)).map(([total]) => total)).toEqual([700, 500, 300]);
    expect((await rows(sale))[1]).toEqual([500, 'Settled', dashboard.id]);
    expect(posts()).toBe(0);
  });

  it.each(['cannot be read', 'does not have the payment'])(
    '(14c) the cash part of a split sale, version 4, when Stripe %s: nothing is paid, version 3 still pays cash', async state => {
      const sale = await cashAndCard();
      const [card] = sale.cards;
      const dashboard = atStripe(card.pi, 500);
      await run(sale);
      const found = [[500, 'Settled', dashboard.id]];
      expect(await rows(sale)).toEqual(found);
      const command = await refund(sale, 500);
      fake.listRefunds.mockImplementation(async pi => {
        if (state === 'cannot be read') throw new Error('no answer');
        throw new StripeRequestError(`No such payment_intent: '${pi}'`, 404, 'resource_missing', false);
      });
      try {
        for (let i = 0; i < 2; i++) {
          if (state === 'cannot be read') await transient(command);
          else expect(await post(command)).toEqual(refused(command, 'payment_method_unavailable', expect.any(String) as string,
            { paymentId: card.encoded, method: 'stripe-terminal', stripeCheck: 'payment_unknown' }));
          expect(await rows(sale)).toEqual(found);
        }
        expect(await post(await refund(sale, 500, { version: 3 }))).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 500 } } });
      } finally {
        fake.listRefunds.mockImplementation(list);
      }
      expect(await post(command)).toEqual(unconfirmed(command, 500));
      expect(await post(await refund(sale, 500, { confirm: 500 }))).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 500 } } });
      expect(posts()).toBe(0);
    });

  it.each([3, 4])('(15) version %i: a refund found on card B stops a refund planned on card A', async version => {
    const sale = await twoCards();
    const dashboard = atStripe(sale.cards[1].pi, 300);
    const command = await refund(sale, 500, { version });
    expect(await post(command)).toEqual(version === 4 ? unconfirmed(command, 300) : mismatch(command, sale.cards[0], dashboard));
    expect(posts()).toBe(0);
    expect(await rows(sale)).toEqual([[300, 'Settled', dashboard.id]]);
  });

  it.each([3, 4])("(16) version %i: another till refund's money on card B, not recorded, stops a refund planned on card A", async version => {
    const sale = await twoCards();
    const [, b] = sale.cards;
    const other = atStripe(b.pi, 300, { key: `tally-refund-${randomUUID()}-${b.pi}-${b.id}` });
    const command = await refund(sale, 500, { version });
    expect(await post(command)).toEqual(mismatch(command, b, other));
    expect(posts()).toBe(0);
    expect(await rows(sale)).toEqual([]);
  });

  it('(17) after a full dashboard refund version 3 gets the answer it has always had', async () => {
    const sale = await cardSale();
    const dashboard = atStripe(sale.cards[0].pi, 2000);
    const command = await refund(sale, 1000, { version: 3 });
    expect(await post(command)).toEqual(mismatch(command, sale.cards[0], dashboard));
    expect(posts()).toBe(0);
  });

  it("(18) version 3 keeps every other refusal's words and order", async () => {
    const sale = await cardSale();
    const [card] = sale.cards;
    atStripe(card.pi, 1000);
    const uneven = await refund(sale, 1000, { version: 3, extra: { totalMinor: 999 } });
    expect(await post(uneven)).toEqual(refused(uneven, 'amount_mismatch', "Refund total 999 does not match the server's 1000", { expectedMinor: 999, serverMinor: 1000 }));
    const large = await refund(sale, 2500, { version: 3 });
    expect(await post(large)).toEqual(refused(large, 'amount_mismatch', "Refund total 2500 does not match the server's 2000", { expectedMinor: 2500, serverMinor: 2000 }));
    await table(Payment).update(card.id, { method: 'stripe-gone' });
    const gone = await refund(sale, 1000, { version: 3 });
    expect(await post(gone)).toEqual(refused(gone, 'payment_method_unavailable', 'Payment method stripe-gone is not a Stripe Terminal payment method in this channel; this payment was taken by Stripe Terminal, so give a Stripe Terminal payment method the code stripe-gone, then refund again',
      { paymentId: card.encoded, method: 'stripe-gone' }));
    await table(Order).update(decode(sale.id), { state: 'Cancelled' });
    const closed = await refund(sale, 1000, { version: 3 });
    expect(await post(closed)).toEqual(refused(closed, 'order_state', `Order ${sale.id} is Cancelled and cannot be refunded`, { state: 'Cancelled' }));
    expect(posts()).toBe(0);
  });

  it.each([3, 4])("(19, 21) version %i: this refund's own money at Stripe is recorded, not paid again, once Stripe can be read", async version => {
    const sale = await cardSale();
    const command = await refund(sale, 1000, { version });
    await lose(command);
    const dashboard = atStripe(sale.cards[0].pi, 300);
    fake.listRefunds.mockImplementationOnce(list).mockImplementationOnce(async () => { throw new Error('no answer for sk_test_found'); });
    const logged = await transient(command);
    expect(logged).toContain(`refund_uncertain: could not read the refunds of ${sale.cards[0].pi}`);
    expect(logged).not.toContain('sk_test_found');
    expect(await rows(sale)).toEqual([[300, 'Settled', dashboard.id]]);
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } });
    expect(await rows(sale)).toEqual([[300, 'Settled', dashboard.id], [1000, 'Settled', stripe[0].id]]);
    expect(posts()).toBe(1);
  });

  it.each([3, 4])("(20) version %i: with only card A's share paid and a refund found on card B, the refund is held and names what was paid (#1327, row 26b)", async version => {
    const sale = await twoCards();
    const command = await refund(sale, 1500, { version });
    await lose(command, { before: 1, lands: false });
    const [landed, dashboard] = [stripe[0], atStripe(sale.cards[1].pi, 700)];
    fake.createRefund.mockClear();
    const response = await send(command);
    expect({ status: response.status, body: await response.json() }).toEqual({ status: 409, body: { code: 'needs_admin', id: command.id, reason: 'held_at_stripe',
      message: `Stripe already has 10.00 EUR of this refund: ${landed.id} for 10.00 EUR. It is not recorded in Vendure.` } });
    expect(await table(TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'needs_admin' });
    expect(posts()).toBe(0);
    expect(await rows(sale)).toEqual([[700, 'Settled', dashboard.id]]);
  });

  it("(20b) with card A's share paid, a refund on card B that cannot be recorded asks the till to try again", async () => {
    const sale = await twoCards();
    const command = await refund(sale, 1500, { version: 3 });
    await lose(command, { before: 1, lands: false });
    const [landed, odd] = [stripe[0], atStripe(sale.cards[1].pi, 300, { currency: undefined })];
    fake.createRefund.mockClear();
    const logged = await transient(command);
    expect(logged).toMatch(new RegExp(`refund_uncertain: .*Stripe refund ${odd.id} for 300 is not recorded.*already refunded at the card processor and not recorded in Vendure: ${landed.id} for 1000`));
    expect(posts()).toBe(0);
    expect(await rows(sale)).toEqual([]);
  });

  it.each([3, 4])("(20c) version %i: when this refund's money covers all of it, a refund found on card B does not stop it", async version => {
    const sale = await twoCards();
    const command = await refund(sale, 500, { version });
    await lose(command);
    const dashboard = atStripe(sale.cards[1].pi, 300);
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: sale.cards[0].encoded, totalMinor: 500 }] } });
    expect(await rows(sale)).toEqual([[300, 'Settled', dashboard.id], [500, 'Settled', stripe[0].id]]);
    expect(posts()).toBe(1);
  });

  it.each([0, -1, 1.5, '1000', null])('(22) version 4 refuses the amount %j', async confirm => {
    const command = await refund(await cardSale(), 1000, { confirm });
    expect(await post(command)).toEqual(refused(command, 'invalid_payload', 'foundRefundsMinor: expected a positive safe integer'));
    expect(posts()).toBe(0);
  });

  it('(23) version 3 does not know the amount', async () => {
    const command = await refund(await cardSale(), 1000, { version: 3, confirm: 1000 });
    expect(await post(command)).toEqual(refused(command, 'invalid_payload', 'foundRefundsMinor: unknown field for order.refund version 3'));
  });

  it.each([3, 4])('(24) version %i takes a cashier check', async version => {
    // Only a device-key till can ask for a check, so its row is written here.
    const { me, activeAdministrator } = await adminClient.query(parse('{ me { id } activeAdministrator { id } }'));
    const checkId = randomUUID();
    await table(TallyCashierCheck).insert({ id: checkId, channelId: '1', requestedBy: String(decode(me.id)), targetIdentifier: 'superadmin',
      administratorId: String(decode(activeAdministrator.id)), verifiedAt: new Date() });
    const sale = await cardSale();
    expect((await post(await refund(sale, 500, { version, extra: { cashierCheckId: checkId } })))).toMatchObject({ status: 'applied' });
    expect((await table(Refund).findOneByOrFail({ transactionId: stripe[0].id })).metadata).toMatchObject({ cashierCheckId: checkId });
    const unknown = randomUUID();
    expect(await post(await refund(sale, 500, { version, extra: { cashierCheckId: unknown } }))).toMatchObject({ status: 'applied',
      warnings: [{ code: 'cashier_check_refused', cashierCheckId: unknown, reason: 'unknown' }] });
    const empty = await refund(sale, 500, { version, extra: { cashierCheckId: '' } });
    expect(await post(empty)).toEqual(refused(empty, 'invalid_payload', 'cashierCheckId: expected a non-empty string of at most 255 characters'));
  });

  // The next three are rows 21 to 23 of the admin table (found-stripe-refund-admin.e2e.ts).
  it('(admin 21) version 3 names the newest refund found on the first planned card', async () => {
    const sale = await twoCards();
    const [a, b] = sale.cards;
    const [, newest] = [atStripe(a.pi, 200), atStripe(a.pi, 300), atStripe(b.pi, 100)];
    const command = await refund(sale, 400, { version: 3 });
    expect(await post(command)).toEqual(mismatch(command, a, newest));
    expect(posts()).toBe(0);
  });

  /** On card B an uncertain admin refund of 300, settled by hand as BANK-1: its row carries only the key of its Stripe refund. */
  async function settledByHand() {
    const sale = await twoCards();
    fake.createRefund.mockImplementationOnce(async (pi, amount, key) => {
      atStripe(pi, amount, { key, created: Math.floor(Date.now() / 1000) - 7200 });
      throw new StripeRequestError('Stripe did not answer within 15000 ms', undefined, undefined, true);
    });
    const { refundOrder } = await adminClient.query(parse('mutation Refund($input: RefundOrderInput!) { refundOrder(input: $input) { ... on Refund { id } } }'),
      { input: { paymentId: sale.cards[1].encoded, amount: 300, shipping: 0, adjustment: 0, reason: 'Back office' } });
    await adminClient.query(parse('mutation Settle($id: ID!) { settleRefund(input: { id: $id, transactionId: "BANK-1" }) { ... on Refund { id } } }'), { id: refundOrder.id });
    expect(await rows(sale)).toEqual([[300, 'Settled', 'BANK-1']]);
    fake.createRefund.mockClear();
    return sale;
  }

  it.each([3, 4])('(admin 22) version %i: a refund settled by hand on card B does not stop one planned on card A', async version => {
    const sale = await settledByHand();
    expect(await post(await refund(sale, 500, { version }))).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: sale.cards[0].encoded, totalMinor: 500 }] } });
    expect(posts()).toBe(1);
  });

  it('(admin 23) it stops a refund that needs both cards before card A is paid, and a refund with no row is named before it', async () => {
    const sale = await settledByHand();
    const [, b] = sale.cards;
    const command = await refund(sale, 1500);
    expect(await post(command)).toEqual(mismatch(command, b, stripe[0]));
    stripe.unshift(atStripe(b.pi, 100, { key: `tally-refund-${randomUUID()}-${b.pi}-${b.id}` })); // Older, so Stripe lists it last.
    stripe.pop();
    for (const total of [1500, 500]) {
      const again = await refund(sale, total);
      expect(await post(again)).toEqual(mismatch(again, b, stripe[0]));
    }
    expect(posts()).toBe(0);
  });

  it('a refund whose own money already left card B is paid on card A and recorded on card B, beside the one settled by hand', async () => {
    const sale = await settledByHand();
    const [a, b] = sale.cards;
    const command = await refund(sale, 1500);
    atStripe(b.pi, 500, { key: `tally-refund-${command.payload.clientRefundId}-${b.pi}-${b.id}` });
    expect(await post(command)).toMatchObject({ status: 'applied', refund: { refunds: [{ paymentId: a.encoded, totalMinor: 1000 }, { paymentId: b.encoded, totalMinor: 500 }] } });
    expect(posts()).toBe(1);
  });
});
