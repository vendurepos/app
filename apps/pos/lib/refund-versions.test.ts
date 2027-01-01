import type { VendureOrder } from '@tallyui/connector-vendure';
import { vendureRefundResultToIso } from '@tallyui/connector-vendure';
import type { CommandResult, OrderRefundEnvelope, OrderRefundWire } from '@tallyui/core';
import { commandFingerprint, refundPayloadErrors } from '@tallyui/core/server';
import { addPosRefundCollection, deriveDrawerTerms, mintUuid, type CommandTransport, type PosRefundCollection, type TransportOutcome } from '@tallyui/pos';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRxDatabase, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { recoveringRefundTransport, refundAtVersion, refundFromOrder, type FoundRefundsPayload, type RefundVersion } from './refund-versions';
import { buildRefundEnvelope, pendingRefund, refundAnswer, refundMessage, sendTillRefund, TALLY_CASH_ROUNDING_SKU, type RefundTill } from './till-refund';

const NOW = '2026-12-23T09:00:00.000Z';
const ids = { id: 'command-1', clientRefundId: 'refund-1', now: NOW };
const till: RefundTill = { sessionId: 's1', registerId: 'r1', deviceId: 'd1', cashierRef: 'sam', cashierCheckId: 'check-1' };
type Refund = NonNullable<VendureOrder['payments']>[number]['refunds'][number];
type Money = { currency: string; precision: number };
const EUR: Money = { currency: 'EUR', precision: 2 };
const UNKNOWN = "The store hasn't answered yet. Don't hand back cash until it confirms. Send the refund again: it is never refunded twice.";
const UNSUPPORTED = 'The store refused this refund (unsupported_version). Nothing was refunded.';

/** One line of 10.00 paid in cash, with -0.02 cash rounding: refunding it all is 9.98. `scale` turns it into store units. */
function sale(scale = 1, currencyCode = 'EUR'): VendureOrder {
  const amount = 1000 * scale;
  return {
    id: 'order-1', code: 'ABC123', state: 'PaymentSettled', orderPlacedAt: NOW, updatedAt: NOW, currencyCode, active: false,
    totalQuantity: 1, total: 998 * scale, totalWithTax: 998 * scale, customer: null, subTotal: amount, subTotalWithTax: amount,
    lines: [{ id: 'L1', quantity: 1, orderPlacedQuantity: 1, taxRate: 0, productVariant: { id: 'v1', name: 'Mug', sku: 'MUG' }, discounts: [],
      proratedUnitPrice: amount, proratedUnitPriceWithTax: amount, proratedLinePrice: amount, proratedLinePriceWithTax: amount, unitPrice: amount, unitPriceWithTax: amount,
      linePrice: amount, linePriceWithTax: amount, discountedLinePrice: amount, discountedLinePriceWithTax: amount }],
    surcharges: [{ id: 'sc-1', description: 'Cash rounding', sku: TALLY_CASH_ROUNDING_SKU, price: -2 * scale, priceWithTax: -2 * scale }],
    payments: [{ id: 'p1', method: 'cash', amount: 998 * scale, state: 'Settled', transactionId: '', createdAt: NOW, metadata: {}, refunds: [] }],
    shippingLines: [], shipping: 0, shippingWithTax: 0, taxSummary: [], discounts: [], couponCodes: [],
    customFields: { tallyClientOrderId: 'client-1' } as VendureOrder['customFields'],
  };
}
const build = (version: RefundVersion, order = sale(), precision = 2) =>
  buildRefundEnvelope(order, { quantities: { L1: 1 }, reason: 'Damaged', restock: true }, till, precision, ids, version);

/** The plugin as #1297 states it: version first, then the ledger, then the refund itself. */
class FakeStore {
  max = 2;
  found = 0;
  // Copies refund.service.ts: if (version >= 4 && unconfirmed) the plugin reads Stripe first.
  stripe: 'readable' | 'unreadable' | 'gone' = 'readable';
  recorded?: number;
  /** The refusal's own data; without it the till reads the capabilities. */
  namesVersion = true;
  versionReads = true;
  orderReads = true;
  reachable = true;
  losesAnswers = false;
  /** The store gives a refused refund up for good (tallyui#3250). */
  releases = true;
  forbidden = false;
  needsAdmin = false;
  sent: OrderRefundEnvelope[] = [];
  private ledger = new Map<string, { fingerprint: string; result: CommandResult | null }>();
  constructor(readonly order: VendureOrder = sale(), readonly money: Money = EUR) {}

  get made(): Refund[] { return this.order.payments!.flatMap((payment) => payment.refunds); }

  private handle(command: OrderRefundEnvelope): TransportOutcome {
    const { id, version, payload } = command;
    const results = (result: Omit<CommandResult, 'id'>): TransportOutcome => ({ kind: 'results', results: [{ id, ...result }] });
    const refuse = (code: string, data?: Record<string, unknown>) => results({ status: 'rejected', error: { code, message: code, ...(data ? { data } : {}) },
      ...(code === 'found_refunds_unconfirmed' && this.releases ? { released: true } : {}) });
    const waits: TransportOutcome = { kind: 'retry', reason: 'needs_admin:session_closed', needsAdmin: { id, reason: 'session_closed', message: 'Ask' } };
    if (!this.max) return refuse('invalid_payload');
    if (version > this.max) return refuse('unsupported_version', this.namesVersion ? { orderRefund: this.max } : undefined);
    const { foundRefundsMinor, seenRefundIds, ...rest } = payload as FoundRefundsPayload;
    if (version >= 5 ? !Array.isArray(seenRefundIds) : 'seenRefundIds' in payload) return refuse('invalid_payload');
    if (refundPayloadErrors(version >= 4 ? rest : payload, version).length) return refuse('invalid_payload');
    if (version >= 4 && foundRefundsMinor !== undefined && (!Number.isSafeInteger(foundRefundsMinor) || foundRefundsMinor <= 0)) return refuse('invalid_payload');
    const fingerprint = commandFingerprint(command);
    const held = this.ledger.get(id);
    if (held && held.fingerprint !== fingerprint) return refuse('idempotency_mismatch');
    if (held) return held.result ? { kind: 'results', results: [{ ...held.result, status: 'duplicate' }] } : waits;
    if (this.recorded !== undefined) return refuse('refund_recorded', { refundedMinor: this.recorded });
    if (version >= 4 && this.found !== (foundRefundsMinor ?? 0)) {
      if (this.stripe === 'unreadable') return { kind: 'retry', reason: 'status_503' };
      if (this.stripe === 'gone') return refuse('payment_method_unavailable', { paymentId: 'p2', method: 'stripe-terminal', stripeCheck: 'payment_unknown' });
      return refuse('found_refunds_unconfirmed', { foundRefundsMinor: this.found, requestedFoundRefundsMinor: foundRefundsMinor ?? 0 });
    }
    if (this.forbidden) return refuse('forbidden');
    if (this.needsAdmin) { this.ledger.set(id, { fingerprint, result: null }); return waits; }
    const refund = { id: `rf-${this.made.length + 1}`, total: payload.totalMinor, state: 'Settled',
      metadata: { tallyClientRefundId: payload.clientRefundId, tallyMethod: 'cash' }, lines: [] } as unknown as Refund;
    this.order.payments![0].refunds.push(refund);
    const result: CommandResult = { id, status: 'applied', refund: { totalMinor: refund.total, byMethod: { cash: refund.total },
      refunds: [{ id: refund.id, paymentId: 'p1', totalMinor: refund.total, state: refund.state }] } };
    this.ledger.set(id, { fingerprint, result });
    return { kind: 'results', results: [result] };
  }

  transport: CommandTransport<OrderRefundEnvelope> = { send: async ([command]) => {
    this.sent.push(structuredClone(command));
    if (!this.reachable) return { kind: 'retry', reason: 'network' };
    const outcome = this.handle(command);
    const refused = outcome.kind === 'results' && outcome.results[0].status === 'rejected';
    if (this.losesAnswers && !refused) return { kind: 'retry', reason: 'network' };
    // As storeRefundTransport.
    return outcome.kind === 'results' ? { ...outcome, results: outcome.results.map((result) => vendureRefundResultToIso(result, this.money)) } : outcome;
  } };

  // As refund-sheet.tsx reads them.
  readers = {
    readVersion: vi.fn(async () => { if (!this.versionReads) throw new Error('offline'); return this.max || undefined; }),
    readRefund: vi.fn(async (payload: OrderRefundEnvelope['payload']) => {
      if (!this.orderReads) throw new Error('offline');
      const refund = refundFromOrder(this.order, payload);
      return refund && vendureRefundResultToIso({ id: 'read', status: 'duplicate', refund }, this.money).refund!;
    }),
  };
}

let database: RxDatabase;
let refunds: PosRefundCollection;
beforeEach(async () => {
  database = await createRxDatabase({ name: `refund-versions-${mintUuid()}`, multiInstance: false,
    storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  refunds = await addPosRefundCollection(database);
});
afterEach(async () => { await database.close(); });

/** One press: what the store was sent, how it ended, what the cashier reads and what the till keeps. */
async function press(store: FakeStore, envelope: OrderRefundEnvelope, wire?: OrderRefundWire) {
  store.sent = [];
  const attempt = await sendTillRefund(refunds, store.transport, envelope, wire, store.readers);
  if (attempt.kind !== 'answered') throw new Error(attempt.kind);
  const { text, sendAgain } = refundMessage(attempt, store.money.currency, englishT);
  const record = (await refunds.findOne(ids.clientRefundId).exec())!.toMutableJSON();
  // The record keeps its first envelope and its ids whatever version was sent.
  expect(record).toMatchObject({ commandId: ids.id, envelope: { id: ids.id, version: envelope.version, payload: envelope.payload } });
  expect(store.sent.every(({ id, payload }) => id === ids.id && payload.clientRefundId === ids.clientRefundId)).toBe(true);
  return { outcome: attempt.outcome, text, sendAgain, status: record.status, versions: store.sent.map(({ version }) => version) };
}
const APPLIED = { outcome: { kind: 'applied', refund: { totalMinor: 998, byMethod: { cash: 998 } } }, text: 'Refunded €9.98 to the original payment.', sendAgain: false, status: 'applied' };
const STILL_UNKNOWN = { outcome: { kind: 'unknown' }, text: UNKNOWN, sendAgain: true, status: 'pending' };
const totals = (store: FakeStore) => store.made.map(({ total }) => total);
/** The first press of rows 6 to 17: the answer is lost, so the till does not know. */
async function lost(store: FakeStore, envelope: OrderRefundEnvelope, how: Partial<FakeStore> = { losesAnswers: true }, wire?: OrderRefundWire) {
  Object.assign(store, how);
  expect(await press(store, envelope, wire)).toMatchObject(STILL_UNKNOWN);
  Object.assign(store, { losesAnswers: false, reachable: true, needsAdmin: false });
}
function storeAt(max: number, more: Partial<FakeStore> = {}) { return Object.assign(new FakeStore(), { max, ...more }); }

describe('order.refund v4 and refunds found in Stripe', () => {
  async function ask(store: FakeStore, envelope = build(4), amount = '€9.98') {
    const before = totals(store);
    const attempt = await sendTillRefund(refunds, store.transport, envelope, undefined, store.readers);
    expect(attempt).toMatchObject({ kind: 'answered', outcome: { kind: 'rejected', error: {
      code: 'found_refunds_unconfirmed', data: { foundRefundsMinor: 1000, requestedFoundRefundsMinor: 0 },
    } } });
    const { message, correction } = refundAnswer(envelope, attempt, 'EUR', englishT);
    expect(message).toEqual({ text: `€10.00 of this sale was already refunded in Stripe. Refund another ${amount}?`,
      sendAgain: false, signInAgain: false, done: false });
    expect(totals(store)).toEqual(before);
    expect(correction!.envelope.id).not.toBe(ids.id);
    expect(correction!.envelope.payload.clientRefundId).not.toBe(ids.clientRefundId);
    return correction!.envelope;
  }

  async function pressYes(store: FakeStore, envelope: OrderRefundEnvelope) {
    const attempt = await sendTillRefund(refunds, store.transport, envelope, undefined, store.readers);
    if (attempt.kind !== 'answered') throw new Error(attempt.kind);
    expect(store.sent.at(-1)).toEqual(envelope);
    expect(attempt.record).toMatchObject({ commandId: envelope.id, id: envelope.payload.clientRefundId, envelope });
    return { outcome: attempt.outcome, ...refundMessage(attempt, 'EUR', englishT), status: attempt.record.status };
  }

  it.each([false, true])('#1495 T5: rollback to 4 drops only the list and keeps the first envelope (resent %s)', async resent => {
    const store = storeAt(5);
    const envelope = build(5);
    expect(envelope.payload).toHaveProperty('seenRefundIds', []);
    expect(refundAtVersion(envelope, 5)).toStrictEqual(envelope);
    if (resent) await lost(store, envelope, { reachable: false });
    store.max = 4;
    const send = resent ? (await pendingRefund(refunds, 'order-1'))!.envelope : envelope;
    expect(await press(store, send)).toMatchObject({ ...APPLIED, versions: [5, 4] });
    expect(store.sent).toStrictEqual([build(5), build(4)]);
    expect((await refunds.findOne(ids.clientRefundId).exec())!.toJSON().envelope).toStrictEqual(build(5));
  });

  it.each([3, 2, 1] as const)('#1495 T6: rollback from 5 to %s sends only that version’s keys', async lower => {
    const store = storeAt(lower);
    expect(await press(store, build(5))).toMatchObject({ ...APPLIED, versions: [5, lower] });
    expect(store.sent).toStrictEqual([build(5), build(lower)]);
  });

  it('#1495 T6b: rollback to 4 keeps the Stripe confirmation and both ids', async () => {
    const store = storeAt(5, { found: 1000 });
    const yes = await ask(store, build(5));
    store.max = 4;
    store.sent = [];
    const attempt = await sendTillRefund(refunds, store.transport, yes, undefined, store.readers);
    expect(attempt).toMatchObject({ kind: 'answered', outcome: APPLIED.outcome, record: { envelope: yes } });
    const { seenRefundIds, ...payload } = yes.payload as FoundRefundsPayload;
    expect(seenRefundIds).toEqual([]);
    expect(payload.foundRefundsMinor).toBe(1000);
    expect(store.sent).toStrictEqual([yes, { ...yes, version: 4, payload }]);
  });

  it.each([3, 2, 1])('#1495 T6c: a confirmation at 5 cannot go down to %s', async lower => {
    const store = storeAt(5, { found: 1000 });
    const yes = await ask(store, build(5));
    store.max = lower;
    for (const resent of [false, true]) {
      store.sent = [];
      const answer = await recoveringRefundTransport(store.transport, { ...store.readers, resent }).send([yes]);
      expect(answer).toMatchObject(resent ? { kind: 'retry', reason: 'unsupported_version' }
        : { kind: 'results', results: [{ status: 'rejected', error: { code: 'unsupported_version' } }] });
      expect(store.sent).toStrictEqual([yes]);
    }
  });

  it('g1: an ordinary refund at 4 is applied in one command', async () => {
    const store = storeAt(4);
    expect(await press(store, build(4))).toMatchObject({ ...APPLIED, versions: [4] });
    expect(store.sent).toStrictEqual([build(4)]);
    expect(totals(store)).toEqual([998]);
  });

  it('g2: only yes makes a refund', async () => {
    const store = storeAt(4, { found: 1000 });
    const yes = await ask(store);
    expect(store.sent).toEqual([build(4)]);
    expect(yes).toMatchObject({ version: 4, payload: { foundRefundsMinor: 1000 } });
    expect(await pressYes(store, yes)).toMatchObject(APPLIED);
    expect(store.sent).toEqual([build(4), yes]);
    expect(totals(store)).toEqual([998]);
  });

  it('g3: a lost answer to yes resends the same ids and amount, paid only once', async () => {
    const store = storeAt(4, { found: 1000 });
    const yes = await ask(store);
    store.losesAnswers = true;
    expect(await pressYes(store, yes)).toMatchObject(STILL_UNKNOWN);
    expect(totals(store)).toEqual([998]);
    store.losesAnswers = false;
    const pending = (await pendingRefund(refunds, 'order-1'))!;
    expect(pending.envelope.payload).toHaveProperty('foundRefundsMinor', 1000);
    expect(await pressYes(store, pending.envelope)).toMatchObject({ ...APPLIED, outcome: { kind: 'applied', duplicate: true } });
    expect(store.sent).toEqual([build(4), yes, yes]);
    expect(totals(store)).toEqual([998]);
  });

  it('g4: a resend refused as unconfirmed reads the order before asking', async () => {
    const store = storeAt(4, { found: 1000 });
    await lost(store, build(4), { reachable: false });
    expect(store.readers.readRefund).not.toHaveBeenCalled();
    await ask(store);
    expect(store.readers.readRefund).toHaveBeenCalledExactlyOnceWith(build(4).payload);
    expect(store.sent).toEqual([build(4), build(4)]);
    expect(totals(store)).toEqual([]);
  });

  it('g4b: an unconfirmed resend stays parked until the store releases it, then the till asks', async () => {
    const store = storeAt(4, { found: 1000 });
    await lost(store, build(4), { reachable: false });
    expect(totals(store)).toEqual([]);
    store.releases = false;
    expect(await press(store, build(4))).toMatchObject({
      outcome: { kind: 'needs_admin', reason: 'resend_rejected' }, status: 'pending', sendAgain: true,
    });
    expect((await pendingRefund(refunds, 'order-1'))?.commandId).toBe(ids.id);
    expect(totals(store)).toEqual([]);
    store.releases = true;
    await ask(store);
    expect(totals(store)).toEqual([]);
  });

  function recordedRow(total: number): Refund {
    return { id: 'rf-1', total, state: 'Settled', lines: [], metadata: {
      stripeRefundId: 're_1', stripeRefundStatus: 'succeeded', stripeCreatedAt: NOW, tallyFoundAtStripe: '2026-12-24T10:00:00.000Z',
      tallyClientRefundId: ids.clientRefundId, tallyMethod: 'external',
    } } as unknown as Refund;
  }

  it.each([true, false])('g5: the whole refund recorded after 24 hours counts once in the open session (resent %s)', async (resent) => {
    const store = storeAt(4);
    if (resent) await lost(store, build(4), { reachable: false });
    store.recorded = 998;
    store.order.payments![0].refunds.push(recordedRow(998));
    const attempt = await sendTillRefund(refunds, store.transport, build(4), undefined, store.readers, () => 's2');
    expect(store.readers.readRefund).toHaveBeenCalledExactlyOnceWith(build(4).payload);
    expect(attempt).toMatchObject({ kind: 'answered', outcome: { kind: 'applied', duplicate: true, refund: { byMethod: { external: 998 } } },
      record: { status: 'applied', sessionId: 's1', appliedSessionId: 's2' } });
    expect(refundMessage(attempt, 'EUR', englishT)).toEqual({ text: APPLIED.text, sendAgain: false, signInAgain: false, done: true });
    const records = (await refunds.find().exec()).map(doc => doc.toMutableJSON());
    expect(deriveDrawerTerms({ session: { id: 's2', countedFloatMinor: 0 }, movements: [], ledgerRowsBySession: [], refunds: records }).expected)
      .toMatchObject({ external: -998 });
    expect(totals(store)).toEqual([998]);
  });

  for (const resent of [true, false]) {
    it.each(['part', 'unreadable', 'absent'])('g6: refund_recorded survives an order read (%s), resent ' + resent, async (row) => {
      const store = storeAt(4);
      if (resent) await lost(store, build(4), { reachable: false });
      store.recorded = 300;
      if (row === 'part') store.order.payments![0].refunds.push(recordedRow(300));
      store.orderReads = row !== 'unreadable';
      expect(await press(store, build(4))).toMatchObject({
        outcome: { kind: 'rejected', error: { code: 'refund_recorded', data: { refundedMinor: 300 } } },
        text: 'Stripe already paid back €3.00 of this €9.98 refund. Nothing more was refunded now. Check whether the customer got the other €6.98 before you refund it.',
        sendAgain: false, status: 'rejected', versions: [4],
      });
      expect(store.readers.readRefund).toHaveBeenCalledExactlyOnceWith(build(4).payload);
      expect(totals(store)).toEqual(row === 'part' ? [300] : []);
    });
  }

  it.each([3, 2, 1] as const)('g7: a first send at 4 falls to %s with exactly that envelope', async (lower) => {
    const store = storeAt(lower);
    expect(await press(store, build(4))).toMatchObject({ ...APPLIED, versions: [4, lower] });
    expect(store.sent).toStrictEqual([build(4), build(lower)]);
    expect(totals(store)).toEqual([998]);
  });

  it.each([3, 2, 1] as const)('g8: a yes never falls to %s, fresh or resent', async (lower) => {
    const store = storeAt(4, { found: 1000 });
    const yes = await ask(store);
    expect(refundAtVersion(yes, 4)).toStrictEqual(yes);
    expect(refundAtVersion(yes, lower)).toStrictEqual(refundAtVersion({ ...yes, payload: {
      ...build(4).payload, clientRefundId: yes.payload.clientRefundId, createdAt: yes.createdAt,
    } }, lower));
    store.max = lower;
    for (const resent of [false, true]) {
      store.sent = [];
      const outcome = await recoveringRefundTransport(store.transport, { ...store.readers, resent }).send([yes]);
      if (resent) expect(outcome).toEqual({ kind: 'retry', reason: 'unsupported_version' });
      else expect(outcome).toMatchObject({ kind: 'results', results: [{ id: yes.id, status: 'rejected', error: { code: 'unsupported_version' } }] });
      expect(store.sent).toStrictEqual([yes]);
      expect(store.readers.readVersion).not.toHaveBeenCalled();
      expect(store.readers.readRefund).toHaveBeenCalledTimes(resent ? 1 : 0);
      expect(totals(store)).toEqual([]);
    }
  });

  const foundRefund: Refund = { id: 'rf-1', total: 1000, items: 0, shipping: 0, adjustment: 1000, state: 'Settled',
    reason: 'Refunded in Stripe', metadata: { tallyFoundAtStripe: NOW }, lines: [] };
  function splitSale(): VendureOrder {
    const order = sale();
    const cash = { ...order.payments![0], amount: 1000 };
    return { ...order, surcharges: [], totalQuantity: 2, total: 2000, totalWithTax: 2000, subTotal: 2000, subTotalWithTax: 2000,
      lines: [order.lines[0], { ...order.lines[0], id: 'L2' }],
      payments: [cash, { ...cash, id: 'p2', method: 'stripe-terminal', refunds: [structuredClone(foundRefund)] }] };
  }

  it('g9: the cash part of a split sale asks first and yes pays only cash', async () => {
    const order = splitSale();
    const store = storeAt(4, { order, found: 1000 });
    const envelope = build(4, order);
    const yes = await ask(store, envelope, '€10.00');
    expect(order.payments![0].refunds).toEqual([]);
    expect(order.payments![1].refunds).toEqual([foundRefund]);
    const { outcome } = await pressYes(store, yes);
    expect(outcome).toMatchObject({ kind: 'applied', refund: { totalMinor: 1000 } });
    if (outcome.kind === 'applied') expect(outcome.refund.byMethod).toEqual({ cash: 1000 });
    expect(order.payments![0].refunds.map(row => row.total)).toEqual([1000]);
    expect(order.payments![1].refunds).toEqual([foundRefund]);
    expect(store.sent).toEqual([envelope, yes]);
  });

  it('g10: the cash part waits for Stripe to be readable before asking', async () => {
    const order = splitSale();
    const store = storeAt(4, { order, found: 1000, stripe: 'unreadable' });
    const envelope = build(4, order);
    for (let i = 0; i < 2; i++) {
      expect(await press(store, envelope)).toMatchObject(STILL_UNKNOWN);
      expect(order.payments![0].refunds).toEqual([]);
      expect(order.payments![1].refunds).toEqual([foundRefund]);
      expect((await pendingRefund(refunds, 'order-1'))?.commandId).toBe(envelope.id);
    }
    store.stripe = 'readable';
    const yes = await ask(store, envelope, '€10.00');
    expect(order.payments![0].refunds).toEqual([]);
    expect(order.payments![1].refunds).toEqual([foundRefund]);
    expect(await pressYes(store, yes)).toMatchObject({ outcome: { kind: 'applied', refund: { byMethod: { cash: 1000 } } } });
    expect(order.payments![0].refunds.map(row => row.total)).toEqual([1000]);
    expect(order.payments![1].refunds).toEqual([foundRefund]);
  });

  it('g11: the cash part is refused every time when Stripe does not have the payment', async () => {
    const order = splitSale();
    const store = storeAt(4, { order, found: 1000, stripe: 'gone' });
    const second = buildRefundEnvelope(order, { quantities: { L1: 1 }, reason: 'Damaged', restock: true }, till, 2,
      { id: 'command-2', clientRefundId: 'refund-2', now: NOW }, 4);
    for (const envelope of [build(4, order), second]) {
      expect(await pressYes(store, envelope)).toMatchObject({
        outcome: { kind: 'rejected' }, sendAgain: false, status: 'rejected',
        text: "Stripe no longer has this payment under the store's account. The till could not check whether an earlier try of this refund was paid. Look in the old Stripe account before you refund another way.",
      });
      expect(await pendingRefund(refunds, 'order-1')).toBeNull();
      expect(order.payments![0].refunds).toEqual([]);
      expect(order.payments![1].refunds).toEqual([foundRefund]);
    }
  });

  it('g12: a yes that never reached the store waits through a rollback and is paid once at 4', async () => {
    const store = storeAt(4, { found: 1000 });
    const yes = await ask(store);
    store.reachable = false;
    expect(await pressYes(store, yes)).toMatchObject(STILL_UNKNOWN);
    expect(totals(store)).toEqual([]);
    store.reachable = true;
    store.max = 3;
    for (let i = 0; i < 2; i++) {
      const pending = (await pendingRefund(refunds, 'order-1'))!;
      expect(pending.envelope).toStrictEqual(yes);
      expect(await pressYes(store, pending.envelope)).toMatchObject(STILL_UNKNOWN);
      expect(totals(store)).toEqual([]);
    }
    expect(yes.version).toBe(4);
    expect(store.sent).toStrictEqual([build(4), yes, yes, yes]);
    store.max = 4;
    const pending = (await pendingRefund(refunds, 'order-1'))!;
    expect(await pressYes(store, pending.envelope)).toMatchObject(APPLIED);
    expect(totals(store)).toEqual([998]);
    expect(await pressYes(store, pending.envelope)).toMatchObject({ outcome: { kind: 'applied', duplicate: true } });
    expect(totals(store)).toEqual([998]);
    expect(store.sent).toStrictEqual([build(4), yes, yes, yes, yes]);
  });
});

describe('a fresh refund at a version the store no longer takes', () => {
  it('row 1: goes again at 2 with the same ids, without the check id, and keeps the cash rounding', async () => {
    const store = storeAt(2);
    expect(await press(store, build(3))).toMatchObject({ ...APPLIED, versions: [3, 2] });
    expect(store.sent[0].payload).toMatchObject({ cashierCheckId: 'check-1', cashRoundingMinor: -2 });
    expect(store.sent[1]).toEqual(build(2));
    expect(store.sent[1].payload.cashRoundingMinor).toBe(-2);
    expect(totals(store)).toEqual([998]);
  });

  it.each([{ row: 2, from: 2 }, { row: 3, from: 3 }] as const)('row $row: from $from to 1 in one step it is the envelope the till builds at 1', async ({ from }) => {
    const store = storeAt(1);
    expect(await press(store, build(from))).toMatchObject({ ...APPLIED, versions: [from, 1] });
    expect(store.sent[1]).toEqual(build(1));
    for (const key of ['cashRoundingMinor', 'cashierCheckId']) expect(store.sent[1].payload).not.toHaveProperty(key);
    expect(totals(store)).toEqual([998]);
  });

  it('row 4: a refusal that names no version is settled by the capabilities', async () => {
    const store = storeAt(2, { namesVersion: false });
    expect(await press(store, build(3))).toMatchObject({ ...APPLIED, versions: [3, 2] });
    expect(store.sent[1]).toEqual(build(2));
    expect(totals(store)).toEqual([998]);
  });

  it('row 5: with no version to go to, nothing was refunded', async () => {
    const store = storeAt(2, { namesVersion: false, versionReads: false });
    expect(await press(store, build(3))).toMatchObject({ outcome: { kind: 'rejected' }, text: UNSUPPORTED, sendAgain: false, status: 'rejected', versions: [3] });
    expect(totals(store)).toEqual([]);
    expect(store.readers.readRefund).not.toHaveBeenCalled();
  });
});

describe('Send again after the store went back a version', () => {
  it.each([{ row: 6, from: 3, to: 2 }, { row: 7, from: 2, to: 1 }] as const)('row $row: applied at $from, now at $to: found on the order, refunded once', async ({ from, to }) => {
    const store = storeAt(from);
    await lost(store, build(from));
    store.max = to;
    expect(await press(store, build(from))).toMatchObject({ ...APPLIED, versions: [from, to] });
    expect(totals(store)).toEqual([998]);
  });

  it('row 8: a refund that never arrived is applied at 2', async () => {
    const store = storeAt(3);
    await lost(store, build(3), { reachable: false });
    expect(totals(store)).toEqual([]);
    store.max = 2;
    expect(await press(store, build(3))).toMatchObject({ ...APPLIED, versions: [3, 2] });
    expect(totals(store)).toEqual([998]);
  });

  it('row 9: applied at 2 in the first press, the store repeats its answer', async () => {
    const store = storeAt(2);
    await lost(store, build(3));
    expect(await press(store, build(3))).toMatchObject({ ...APPLIED, outcome: { duplicate: true }, versions: [3, 2] });
    expect(store.readers.readRefund).not.toHaveBeenCalled();
    expect(totals(store)).toEqual([998]);
  });

  it('row 10: applied at 2, and the store is at 3 again', async () => {
    const store = storeAt(2);
    await lost(store, build(3));
    store.max = 3;
    expect(await press(store, build(3))).toMatchObject({ ...APPLIED, versions: [3] });
    expect(store.readers.readRefund).toHaveBeenCalledOnce();
    expect(totals(store)).toEqual([998]);
  });

  it('row 11: a refund waiting for an admin stays unknown and pending', async () => {
    const store = storeAt(3);
    await lost(store, build(3), { needsAdmin: true, losesAnswers: true });
    store.max = 2;
    expect(await press(store, build(3))).toMatchObject({ ...STILL_UNKNOWN, outcome: { kind: 'unknown', reason: 'idempotency_mismatch' }, versions: [3, 2] });
    expect(totals(store)).toEqual([]);
  });

  it('row 12: an order that cannot be read leaves it unknown until it can', async () => {
    const store = storeAt(3);
    await lost(store, build(3));
    Object.assign(store, { max: 2, orderReads: false });
    expect(await press(store, build(3))).toMatchObject({ ...STILL_UNKNOWN, outcome: { kind: 'unknown', reason: 'refund_read_failed' } });
    store.orderReads = true;
    expect(await press(store, build(3))).toMatchObject(APPLIED);
    expect(totals(store)).toEqual([998]);
  });

  it('row 13: a plugin without refunds, and the refund is on the order', async () => {
    const store = storeAt(3);
    await lost(store, build(3));
    store.max = 0;
    expect(await press(store, build(3))).toMatchObject({ ...APPLIED, versions: [3] });
    expect(totals(store)).toEqual([998]);
  });

  it.each([true, false])('row 14: a plugin without refunds, and the refund is not on the order (capabilities read: %s)', async (versionReads) => {
    const store = storeAt(3);
    await lost(store, build(3), { reachable: false });
    Object.assign(store, { max: 0, versionReads });
    expect(await press(store, build(3))).toMatchObject({ ...STILL_UNKNOWN, outcome: { kind: 'unknown', reason: 'refund_version_unknown' } });
    expect(totals(store)).toEqual([]);
  });

  it('row 15: a forbidden resend parks the refund', async () => {
    const store = storeAt(3);
    await lost(store, build(3), { reachable: false });
    Object.assign(store, { max: 2, forbidden: true });
    expect(await press(store, build(3))).toMatchObject({ outcome: { kind: 'needs_admin', reason: 'resend_rejected' }, status: 'pending', sendAgain: true,
      text: 'Not finished. A manager must check this refund in the store admin before any money is handed over.' });
    expect(store.readers.readRefund).toHaveBeenCalledOnce();
    expect(totals(store)).toEqual([]);
  });

  it.each([{ from: 3, to: 2 }, { from: 2, to: 1 }] as const)('row 16: after a reload, from the stored record alone ($from against $to)', async ({ from, to }) => {
    const store = storeAt(from);
    await lost(store, build(from));
    store.max = to;
    // Only the stored collection is left of the first press.
    const record = (await pendingRefund(refunds, 'order-1'))!;
    expect(record).toMatchObject({ id: ids.clientRefundId, commandId: ids.id, status: 'pending' });
    expect(await press(store, record.envelope)).toMatchObject({ ...APPLIED, versions: [from, to] });
    expect(await pendingRefund(refunds, 'order-1')).toBeNull();
    expect(totals(store)).toEqual([998]);
  });

  it('row 17: a stored store-unit wire goes out without the id, and the answer is read in ISO units', async () => {
    const money = { currency: 'JPY', precision: 2 };
    const store = Object.assign(new FakeStore(sale(100, 'JPY'), money), { max: 3 });
    const envelope = build(3, sale(100, 'JPY'));
    expect(envelope.payload).toMatchObject({ totalMinor: 998, cashRoundingMinor: -2 });
    const wire = { ...envelope.payload, totalMinor: 99800, cashRoundingMinor: -200 };
    await lost(store, envelope, { losesAnswers: true }, wire as unknown as OrderRefundWire);
    store.max = 2;
    expect(await press(store, envelope)).toMatchObject({ ...APPLIED, text: 'Refunded ¥998 to the original payment.', versions: [3, 2] });
    const { cashierCheckId, ...rest } = wire;
    expect(cashierCheckId).toBe('check-1');
    expect(store.sent[1].payload).toEqual(rest);
    expect(totals(store)).toEqual([99800]);
  });

  it('without the readers a resend is never answered "Nothing was refunded"', async () => {
    const store = storeAt(3);
    await lost(store, build(3), { reachable: false });
    // Only the missing order read keeps this refusal from being passed on.
    Object.assign(store, { max: 2, forbidden: true });
    const attempt = await sendTillRefund(refunds, store.transport, build(3));
    expect(refundMessage(attempt, 'EUR', englishT)).toMatchObject({ text: UNKNOWN, sendAgain: true });
    expect(await pendingRefund(refunds, 'order-1')).toMatchObject({ commandId: ids.id, status: 'pending' });
  });
});

describe('refundFromOrder', () => {
  const leg = (id: string, total: number, tallyMethod: unknown = 'cash', state = 'Settled', tallyClientRefundId = 'refund-1') =>
    ({ id, total, state, metadata: { tallyClientRefundId, tallyMethod } }) as unknown as Refund;
  const paid = (...perPayment: Refund[][]): VendureOrder => ({ ...sale(), payments: perPayment.map((list, index) => ({ ...sale().payments![0], id: `p${index + 1}`, refunds: list })) });
  const { payload } = build(3);

  it('row 18: adds up a cash and a card leg, and a Pending card leg keeps its state', () => {
    expect(refundFromOrder(paid([leg('rf-1', 600)], [leg('rf-2', 398, 'card', 'Pending')]), payload)).toEqual({
      totalMinor: 998, byMethod: { cash: 600, card: 398 },
      refunds: [{ id: 'rf-1', paymentId: 'p1', totalMinor: 600, state: 'Settled' }, { id: 'rf-2', paymentId: 'p2', totalMinor: 398, state: 'Pending' }],
    });
  });

  it("row 19: another refund's id, null metadata and metadata that is no object are not this refund", () => {
    const other = (metadata: unknown) => ({ ...leg('rf-1', 998), metadata }) as Refund;
    expect(refundFromOrder(paid([leg('rf-1', 998, 'cash', 'Settled', 'refund-2'), other(null), other('refund-1')]), payload)).toBeNull();
    expect(refundFromOrder({ ...sale(), payments: undefined }, payload)).toBeNull();
  });

  it('a1: accepts a lost till refund that the store recorded from Stripe (ADR 0015 decision 4)', () => {
    const metadata = { stripeRefundId: 're_1', stripeRefundStatus: 'succeeded', stripeCreatedAt: '2026-12-23T09:00:00.000Z', tallyFoundAtStripe: '2026-12-24T10:00:00.000Z',
      tallyClientRefundId: payload.clientRefundId, tallyMethod: 'external' };
    expect(refundFromOrder(paid([{ ...leg('rf-1', 998), metadata }]), payload)).toEqual({
      totalMinor: 998, byMethod: { external: 998 }, refunds: [{ id: 'rf-1', paymentId: 'p1', totalMinor: 998, state: 'Settled' }],
    });
  });

  it.each([
    ['a Failed leg', [leg('rf-1', 998, 'cash', 'Failed')]], ['a Failed leg beside a good one', [leg('rf-1', 998), leg('rf-2', 998, 'cash', 'Failed')]],
    ['a total that is short', [leg('rf-1', 997)]], ['a total that is over', [leg('rf-1', 998), leg('rf-2', 1)]],
    ['no till method', [leg('rf-1', 998, null)]], ['an empty till method', [leg('rf-1', 998, '')]],
  ])('row 20: throws for %s', (_name, list) => {
    expect(() => refundFromOrder(paid(list), payload)).toThrow();
  });
});

describe('recoveringRefundTransport', () => {
  const rejected = (code: string, data?: Record<string, unknown>): TransportOutcome =>
    ({ kind: 'results', results: [{ id: ids.id, status: 'rejected', error: { code, message: code, ...(data ? { data } : {}) } }] });
  function through(answers: TransportOutcome[], resent: boolean, found = false, version: number | null = 2) {
    const send = vi.fn<CommandTransport<OrderRefundEnvelope>['send']>();
    for (const answer of answers) send.mockResolvedValueOnce(answer);
    const refund = { totalMinor: 998, byMethod: { cash: 998 }, refunds: [{ id: 'rf-1', paymentId: 'p1', totalMinor: 998, state: 'Settled' }] };
    const readers = { readVersion: vi.fn(async () => version ?? undefined), readRefund: vi.fn(async () => found ? refund : null) };
    return { send, readers, duplicate: { kind: 'results', results: [{ id: ids.id, status: 'duplicate', refund }] },
      run: () => recoveringRefundTransport({ send }, { resent, ...readers }).send([build(3)]) };
  }

  it.each([0, 3, 4, 1.5, '2', null])('does not take %s from the refusal as a lower version', async (orderRefund) => {
    const refusal = rejected('unsupported_version', { orderRefund });
    const { send, readers, run } = through([refusal, rejected('forbidden')], false);
    expect(await run()).toEqual(rejected('forbidden'));
    expect(send.mock.calls.map(([[{ version }]]) => version)).toEqual([3, 2]);
    expect(readers.readVersion).toHaveBeenCalledOnce();
  });

  it.each([3, 0, null])('never goes up or repeats when the capabilities say %s', async (version) => {
    const { send, run } = through([rejected('unsupported_version')], false, false, version);
    expect(await run()).toEqual(rejected('unsupported_version'));
    expect(send).toHaveBeenCalledOnce();
    const again = through([rejected('unsupported_version')], true, false, version);
    expect(await again.run()).toEqual({ kind: 'retry', reason: 'unsupported_version' });
  });

  it('reads the order before any refusal of a resend, and for a mismatch of a fresh command', async () => {
    const resend = through([rejected('quantity_exceeds')], true, true);
    expect(await resend.run()).toEqual(resend.duplicate);
    const fresh = through([rejected('quantity_exceeds')], false, true);
    expect(await fresh.run()).toEqual(rejected('quantity_exceeds'));
    const mismatch = through([rejected('idempotency_mismatch')], false, true);
    expect(await mismatch.run()).toEqual(mismatch.duplicate);
  });

  it.each(['unreadable', 'absent', 'found'])('k1: refund_recorded releases a resend unless the order confirms the refund (%s)', async (row) => {
    const result: CommandResult = { id: ids.id, status: 'rejected', error: { code: 'refund_recorded', message: 'Already paid', data: { refundedMinor: 998 } } };
    const refusal: TransportOutcome = { kind: 'results', results: [result] };
    const before = structuredClone(refusal);
    const { readers, run, duplicate } = through([refusal], true, row === 'found');
    if (row === 'unreadable') readers.readRefund.mockRejectedValueOnce(new Error('offline'));
    expect(await run()).toStrictEqual(row === 'found' ? duplicate : { kind: 'results', results: [{ ...result, released: true }] });
    expect(result).not.toHaveProperty('released');
    expect(refusal).toStrictEqual(before);
  });

  it.each(['forbidden', 'quantity_exceeds', 'refunds_changed', 'payment_method_unavailable', 'found_refunds_unconfirmed'])('k2: passes a resend refusal of %s through unchanged', async (code) => {
    expect(await through([rejected(code)], true).run()).toStrictEqual(rejected(code));
  });

  it("k2: keeps the store's release on a refused resend", async () => {
    const refusal: TransportOutcome = { kind: 'results', results: [{ id: ids.id, status: 'rejected', released: true, error: { code: 'forbidden', message: 'No' } }] };
    const before = structuredClone(refusal);
    expect(await through([refusal], true).run()).toStrictEqual(before);
  });

  it('passes invalid_payload on when the store does take refunds', async () => {
    expect(await through([rejected('invalid_payload')], true).run()).toEqual(rejected('invalid_payload'));
  });

  it.each<TransportOutcome>([{ kind: 'unauthorized' }, { kind: 'refused', status: 503, reason: 'status_503' }, { kind: 'retry', reason: 'network' },
    { kind: 'results', results: [] }, { kind: 'results', results: [{ id: 'other', status: 'rejected', error: { code: 'forbidden', message: 'x' } }] }])('returns %j unchanged', async (answer) => {
    const { readers, run } = through([answer], true, true);
    expect(await run()).toBe(answer);
    expect(readers.readRefund).not.toHaveBeenCalled();
  });
});

it('refundAtVersion leaves its input alone', () => {
  const envelope = build(3);
  const before = structuredClone(envelope);
  expect(refundAtVersion(envelope, 2)).toEqual(build(2));
  expect(refundAtVersion(envelope, 1)).toEqual(build(1));
  expect(envelope).toEqual(before);
});

it('the sheet passes both readers', () => {
  const sheet = readFileSync(resolve(__dirname, 'refund-sheet.tsx'), 'utf8');
  expect(sheet).toMatch(/const store = storeRefundTransport\(session, units\);[\s\S]*?const transport: typeof store = \{ send: \(batch\) => \{[^}]*return store\.send\(batch\);/);
  expect(sheet).toMatch(/sendTillRefund\(refunds!, transport, envelope, wire, \{\s*readVersion:/);
  expect(sheet).toContain('(await readCapabilities(session, vendureConnector))?.orderRefund');
  expect(sheet).toContain('getVendureOrder({ ...sessionContext(session), signal }, payload.orderId)');
  expect(sheet).toContain('refundFromOrder(');
  expect(sheet).toMatch(/vendureRefundResultToIso\(.*, units\)/);
});
