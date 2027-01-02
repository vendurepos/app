import { vendureLineRefundWithTax, vendureRefundable, type VendureOrder } from '@tallyui/connector-vendure';
import { ConnectorUnauthorizedError, formatMoney, type OrderRefundEnvelope, type OrderRefundResult, type ServerCapabilities, type SyncContext } from '@tallyui/core';
import { refundPayloadErrors } from '@tallyui/core/server';
import {
  addPosRefundCollection, deriveDrawerTerms, mintUuid, refundNeedsAdminLine, type CommandTransport, type OrderRefundOutcome, type PosRefund, type PosRefundCollection,
  type TransportOutcome,
} from '@tallyui/pos';
import { createRxDatabase, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { storeRefundTransport } from './store-wire';
import {
  buildRefundEnvelope, confirmedRefund, correctedRefund, fetchTillDiscounts, heldRefund, pendingRefund, refundAnswer, refundCorrectionButtonText, refundCorrectionText,
  draftTotalMinor, hasUnseenRefund, moneyElsewhereMinor, refundDoubt, refundDraftProblem, refundLimits, refundPayable,
  refundLineTotals, refundMessage, refundMoney, refundOrderMatches, refundTotalMinor, refundVersion, refundWire, roundingReturned, sendTillRefund,
  TALLY_CASH_ROUNDING_SKU, type RefundAttempt, type RefundDiscount, type RefundTill,
  type TillOrder,
} from './till-refund';

const REFUND_NOTHING_TEXT = 'Pick items or enter an amount to refund.';
const REFUND_QUANTITY_EXCEEDS_TEXT = 'Some of these items have already been refunded. Check the quantities and try again.';
const REFUND_AMOUNT_MISMATCH_TEXT = 'The store worked out a different refund amount, so nothing was refunded. Open the order again and retry.';
const REFUND_NOT_TILL_ORDER_TEXT = 'Only sales made on a till can be refunded here.';
const REFUND_FORBIDDEN_TEXT = "This account can't refund. Ask the store's admin to add the TallyPosRefund permission to its role.";
const REFUND_NO_SESSION_TEXT = 'The store has no open register session for this till. Open the register, then try again.';
const REFUND_UNKNOWN_TEXT = "The store hasn't answered yet. Don't hand back cash until it confirms. Send the refund again: it is never refunded twice.";
const REFUND_UNAUTHORIZED_TEXT = 'Your session has ended. Sign in again, then send the refund again.';
const REFUND_DISCOUNT_UNLINKED_TEXT = "This order's discounts were recorded before they were linked to its lines, so one line of it can't be refunded at the till. Refund everything left on the order, or refund it in Vendure.";
const REFUND_ROUNDING_EXCEEDS_TEXT = "These items can't be refunded, because this order's rounding is more than what is left to refund on it. Leave the items blank and enter what is left under Other amount.";
const REFUND_PENDING_TEXT = "The store hasn't answered the last refund for this order yet. Don't hand back cash until it confirms. Send it again before starting a new one.";

const till: RefundTill = { sessionId: 's1', registerId: 'r1', deviceId: 'd1', cashierRef: 'sam' };
const NOW = '2026-11-10T09:00:00.000Z';
const ids = { id: 'command-1', clientRefundId: 'refund-1', now: NOW };
// The plugin's order.refund v1 fields (packages/vendure-plugin/src/vendored/refund-payload-shape.ts).
const PAYLOAD_FIELDS = ['clientRefundId', 'orderId', 'registerId', 'sessionId', 'clientOrderId', 'cashierRef',
  'lines', 'shippingMinor', 'totalMinor', 'adjustmentMinor', 'destination', 'reason', 'createdAt'];

type Line = VendureOrder['lines'][number];
/** A line whose per-unit refund value is rounded per unit, so unitRefundWithTax × quantity drifts from the line share. */
function line(id: string, quantity: number, proratedLinePriceWithTax: number): Line {
  const unit = Math.round(proratedLinePriceWithTax / quantity);
  return {
    id, quantity, orderPlacedQuantity: quantity, proratedUnitPrice: unit, proratedUnitPriceWithTax: unit,
    proratedLinePrice: proratedLinePriceWithTax, proratedLinePriceWithTax,
    taxRate: 19, productVariant: { id: `v-${id}`, name: `Item ${id}`, sku: `SKU-${id}` },
    unitPrice: unit, unitPriceWithTax: unit, linePrice: proratedLinePriceWithTax, linePriceWithTax: proratedLinePriceWithTax,
    discountedLinePrice: proratedLinePriceWithTax, discountedLinePriceWithTax: proratedLinePriceWithTax, discounts: [],
  };
}

/** L1: 2 for 19.04; L2: 3 for 10.00; one settled payment of 29.04, with the given refunds against it. */
function order(refunds: NonNullable<VendureOrder['payments']>[number]['refunds'] = [],
  customFields: Partial<NonNullable<VendureOrder['customFields']>> = { tallyClientOrderId: 'client-1' }): VendureOrder {
  return {
    id: 'order-1', code: 'ABC123', state: 'PaymentSettled', orderPlacedAt: NOW, updatedAt: NOW, currencyCode: 'EUR',
    totalQuantity: 5, total: 2440, totalWithTax: 2904, customer: null, active: false,
    lines: [line('L1', 2, 1904), line('L2', 3, 1000)],
    shippingLines: [], surcharges: [], subTotal: 2440, subTotalWithTax: 2904, shipping: 0, shippingWithTax: 0,
    taxSummary: [], discounts: [], couponCodes: [],
    payments: [{
      id: 'p1', method: 'cash', amount: 2904, state: 'Settled', transactionId: '', createdAt: NOW, metadata: { tender: { method: 'cash' } }, refunds,
    }],
    customFields: {
      tallyClientOrderId: null, tallySaleAt: null, tallyRegisterId: null, tallySessionId: null, tallyCashierRef: null,
      tallyRejected: null, tallyRejectedClientOrderId: null, tallyPayments: null, tallySnapshot: null, tallyShipping: null,
      ...customFields,
    },
  };
}

const draft = { quantities: { L1: 1, L2: 0 }, reason: '  Damaged ', restock: true };

let database: RxDatabase;
let refunds: PosRefundCollection;
beforeEach(async () => {
  database = await createRxDatabase({
    name: `refunds-${mintUuid()}`, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
    multiInstance: false,
  });
  refunds = await addPosRefundCollection(database);
});
afterEach(async () => {
  await database.close();
});

function transport(...answers: TransportOutcome[]) {
  const send = vi.fn<CommandTransport<OrderRefundEnvelope>['send']>();
  for (const answer of answers) send.mockResolvedValueOnce(answer);
  return { send };
}
// The store's refund of 9.52, as the plugin answers it: parseCommandResult refuses an empty refunds list (bad_result).
const storeRefund = { totalMinor: 952, byMethod: { cash: 952 }, refunds: [{ id: 'rf-1', paymentId: 'p1', totalMinor: 952, state: 'Settled' }] };
const applied = (id: string): TransportOutcome => ({ kind: 'results', results: [{ id, status: 'applied', refund: storeRefund }] });

it('builds an order.refund v1 envelope the plugin accepts', () => {
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  expect(envelope).toEqual({
    id: 'command-1', type: 'order.refund', version: 1, createdAt: NOW, deviceId: 'd1', attempt: 1,
    payload: {
      clientRefundId: 'refund-1', orderId: 'order-1', clientOrderId: 'client-1',
      lines: [{ orderLineId: 'L1', quantity: 1, restock: true }],
      shippingMinor: 0, adjustmentMinor: 0, totalMinor: 952, destination: 'original_method', reason: 'Damaged',
      registerId: 'r1', sessionId: 's1', cashierRef: 'sam', createdAt: NOW,
    },
  });
  expect(Object.keys(envelope.payload).filter((key) => !PAYLOAD_FIELDS.includes(key))).toEqual([]);
  expect(refundPayloadErrors(envelope.payload)).toEqual([]);
});

it('leaves clientOrderId out for an order without one', () => {
  const { payload } = buildRefundEnvelope(order([], { tallyClientOrderId: null }), draft, till, 2, ids);
  expect(Object.keys(payload)).not.toContain('clientOrderId');
  expect(refundPayloadErrors(payload)).toEqual([]);
});

it("sums each line's share of its total, so partial refunds add up to the line", () => {
  expect(refundTotalMinor(order(), { L2: 1 }, 2)).toBe(333);
  const refund = (id: string, quantity: number) => ({
    id, total: 0, items: 0, shipping: 0, adjustment: 0, state: 'Settled', reason: 'Damaged', metadata: {},
    lines: [{ orderLineId: 'L2', quantity }],
  });
  expect(refundTotalMinor(order([refund('rf1', 1)]), { L2: 1 }, 2)).toBe(334);
  expect(refundTotalMinor(order([refund('rf1', 1), refund('rf2', 1)]), { L2: 1 }, 2)).toBe(333);
  expect(refundTotalMinor(order(), { L1: 1, L2: 3 }, 2)).toBe(1952);
});

it('throws for a quantity above what is left to refund', () => {
  expect(() => buildRefundEnvelope(order(), { ...draft, quantities: { L1: 3 } }, till, 2, ids)).toThrow(RangeError);
  const refunded = order([{
    id: 'rf1', total: 952, items: 952, shipping: 0, adjustment: 0, state: 'Settled', reason: 'Damaged', metadata: {},
    lines: [{ orderLineId: 'L1', quantity: 2 }],
  }]);
  expect(() => refundTotalMinor(refunded, { L1: 1 }, 2)).toThrow(RangeError);
});

describe('#614: a marked-failed refund keeps its units refunded and frees its money', () => {
  it.each([
    { name: 'marked failed', metadata: { tallyFailedObservedAt: NOW }, quantity: 0 },
    { name: 'Failed, not marked', metadata: {}, quantity: 2 },
    { name: 'Failed, empty marker (connector side; the plugin counts it marked, #1024)', metadata: { tallyFailedObservedAt: '' }, quantity: 2 },
  ])('$name', ({ metadata, quantity }) => {
    const o = order([{
      id: 'rf-failed', total: 1904, items: 1904, shipping: 0, adjustment: 0, state: 'Failed', reason: 'Damaged', metadata,
      lines: [{ orderLineId: 'L1', quantity: 2 }],
    }]);
    const refundable = vendureRefundable(o);
    expect(refundable.lines.find(l => l.orderLineId === 'L1')!.refundableQuantity).toBe(quantity);
    if (quantity === 0) expect(() => refundTotalMinor(o, { L1: 1 }, 2)).toThrow(RangeError);
    else expect(refundTotalMinor(o, { L1: 1 }, 2)).toBe(952);
    expect(refundable.moneyWithTax).toBe(2904);
  });
});

/** As order(), with these lines, the till's TALLY-DISCOUNT surcharges as fetchTillDiscounts reads them, and tallySnapshot. */
function discounted(lines: Line[], tallyDiscounts: RefundDiscount[], tallySnapshot: string | null,
  refunds: NonNullable<VendureOrder['payments']>[number]['refunds'] = []): TillOrder {
  return {
    ...order(refunds, { tallyClientOrderId: 'client-1', tallySnapshot }), lines, tallyDiscounts,
    surcharges: tallyDiscounts.map(({ priceWithTax }, index) => ({ id: `discount-${index}`, description: 'POS discount', sku: 'TALLY-DISCOUNT', price: priceWithTax, priceWithTax })),
  };
}
const refundOf = (orderLineId: string, quantity: number) => ({
  id: `rf-${orderLineId}`, total: 0, items: 0, shipping: 0, adjustment: 0, state: 'Settled', reason: 'Damaged', metadata: {},
  lines: [{ orderLineId, quantity }],
});
const S1 = [{ id: 'S1', priceWithTax: -250 }];
const LINKED = JSON.stringify({ lineDiscounts: { L1: 'S1' } });
// Sold before #460's links: the snapshot has no lineDiscounts key.
const LEGACY = JSON.stringify({ display: {} });

it('matches a refund order only when each till discount has its surcharge at the same price', () => {
  const base = order();
  expect(refundOrderMatches(base)).toBe(true);
  const sale = discounted(base.lines, [...S1, { id: 'S2', priceWithTax: -100 }], LINKED);
  expect(refundOrderMatches(sale)).toBe(true);
  const changed = { ...sale, surcharges: [sale.surcharges[0], { ...sale.surcharges[1], sku: 'OTHER' }] };
  expect(refundOrderMatches(changed)).toBe(false);
  expect(() => refundMoney(changed, 2)).toThrow('Discount S2 is not on the order');
});

it("prices a refund of a till-discounted line on the line after its linked discount, as the plugin does (BUG 3)", () => {
  // 2 × 10.00 with 2.50 off the line: 1750 for the line, 875 a unit.
  expect(refundTotalMinor(discounted([line('L1', 2, 2000)], S1, LINKED), { L1: 1 }, 2)).toBe(875);
  expect(refundTotalMinor(discounted([line('L1', 2, 2000)], S1, LINKED), { L1: 2 }, 2)).toBe(1750);
  // 1904 - 119 = 1785 for the line: round(892.5) = 893 for the first mug, 1785 - 893 = 892 for the second.
  expect(refundTotalMinor(discounted([line('L1', 2, 1904)], [{ id: 'S1', priceWithTax: -119 }], LINKED), { L1: 1 }, 2)).toBe(893);
  expect(refundTotalMinor(discounted([line('L1', 2, 1904)], [{ id: 'S1', priceWithTax: -119 }], LINKED, [refundOf('L1', 1)]), { L1: 1 }, 2)).toBe(892);
  // Only the linked line carries the discount.
  expect(refundTotalMinor(discounted([line('L1', 2, 2000), line('L2', 1, 500)], S1, LINKED), { L1: 1, L2: 1 }, 2)).toBe(1375);
  // A link to a surcharge the order does not have: undiscounted, and the plugin answers discount_unlinked.
  expect(refundTotalMinor(discounted([line('L1', 2, 2000)], S1, JSON.stringify({ lineDiscounts: { L1: 'S9' } })), { L1: 1 }, 2)).toBe(1000);
  // No discount surcharges read: the snapshot's links are not applied, so the figure is today's.
  expect(refundTotalMinor({ ...order([], { tallySnapshot: JSON.stringify({ lineDiscounts: { L2: 'S1' } }) }) }, { L2: 1 }, 2)).toBe(333);
});

it('a linked order with a discount no link names prices undiscounted, so the plugin refuses it', () => {
  const sale = discounted(order().lines, [{ id: 'S1', priceWithTax: -119 }, { id: 'S2', priceWithTax: -50 }], LINKED);
  expect(refundLineTotals(sale, { L1: 2, L2: 3 }, 2)).toEqual({ L1: 1904, L2: 1000 });
});

it('the refund that takes everything left on the lines takes the rounding bridge too, whatever its sign', () => {
  const surcharges = [{ id: 'surcharge-rounding', description: 'POS rounding', sku: 'TALLY-ROUNDING', price: -2, priceWithTax: -2 }];
  const sale = { ...order(), surcharges };
  expect(refundTotalMinor(sale, { L1: 2, L2: 3 }, 2)).toBe(2902);
  expect(refundTotalMinor(sale, { L1: 1, L2: 0 }, 2)).toBe(952);
  expect(refundTotalMinor({ ...order([refundOf('L1', 1)]), surcharges }, { L1: 1, L2: 3 }, 2)).toBe(1950);
  expect(refundTotalMinor({ ...sale, surcharges: [{ ...surcharges[0], priceWithTax: 3 }] }, { L1: 2, L2: 3 }, 2)).toBe(2907);
});

it.each([
  { name: 'a Settled refund found at Stripe is left out', state: 'Settled', metadata: { tallyFoundAtStripe: NOW }, seen: [], unseen: false },
  { name: 'the same refund in state Failed counts', state: 'Failed', metadata: { tallyFoundAtStripe: NOW }, seen: [], unseen: true },
  { name: 'an ordinary refund not in the list counts', state: 'Settled', metadata: {}, seen: ['rf-L2'], unseen: true },
  { name: 'an ordinary refund in the list does not', state: 'Settled', metadata: {}, seen: ['rf-L1'], unseen: false },
])('#1527 hasUnseenRefund: $name', ({ state, metadata, seen, unseen }) => {
  expect(hasUnseenRefund(order([{ ...refundOf('L1', 1), state, metadata }]), seen)).toBe(unseen);
});

describe("the cash rounding goes with the refund that takes everything left on the lines (the plugin's roundingForRefund)", () => {
  const cashRounding = { id: 'surcharge-cash-rounding', description: 'Cash rounding', sku: TALLY_CASH_ROUNDING_SKU, price: -2, priceWithTax: -2 };
  const bridge = { id: 'surcharge-rounding', description: 'POS rounding', sku: 'TALLY-ROUNDING', price: -1, priceWithTax: -1 };

  it('R1: the refund of all lines of a cash-rounded order is the line totals − 2', () => {
    expect(TALLY_CASH_ROUNDING_SKU).toBe('TALLY-CASH-ROUNDING');
    expect(refundTotalMinor({ ...order(), surcharges: [cashRounding] }, { L1: 2, L2: 3 }, 2)).toBe(2904 - 2);
  });

  it('R2: a partial refund of the same order is the line totals, without the −2', () => {
    expect(refundTotalMinor({ ...order(), surcharges: [cashRounding] }, { L1: 1, L2: 0 }, 2)).toBe(952);
  });

  it("R3: after R2's refund, the refund of everything left includes the −2", () => {
    expect(refundTotalMinor({ ...order([refundOf('L1', 1)]), surcharges: [cashRounding] }, { L1: 1, L2: 3 }, 2)).toBe(952 + 1000 - 2);
  });

  it('R4: an order with the bridge −1 and the cash rounding −2 refunds −3 with everything left', () => {
    expect(refundTotalMinor({ ...order(), surcharges: [bridge, cashRounding] }, { L1: 2, L2: 3 }, 2)).toBe(2904 - 3);
  });

  it('R5: an order with neither refunds the line totals, as before (also pinned by "sums each line\'s share …")', () => {
    expect(refundTotalMinor(order(), { L1: 2, L2: 3 }, 2)).toBe(2904);
  });
});

function refusal(envelope: OrderRefundEnvelope, code: string, data?: Record<string, unknown>) {
  const outcome: OrderRefundOutcome = { kind: 'rejected', error: { code, message: code, data } };
  const record: PosRefund = { envelope, id: envelope.payload.clientRefundId, commandId: envelope.id, orderId: envelope.payload.orderId,
    sessionId: till.sessionId, registerId: till.registerId, createdAt: NOW, updatedAt: NOW, status: 'rejected' };
  return { kind: 'answered' as const, outcome, record };
}

describe('order.refund v2 cash rounding and cashier-confirmed corrections', () => {
  const cash = { id: 'surcharge-cash-rounding', description: 'Cash rounding', sku: TALLY_CASH_ROUNDING_SKU, price: -2, priceWithTax: -2 };
  const bridge = { id: 'surcharge-rounding', description: 'POS rounding', sku: 'TALLY-ROUNDING', price: -1, priceWithTax: -1 };
  const sale = { ...order(), surcharges: [cash] };
  const whole = { ...draft, quantities: { L1: 2, L2: 3 } };
  const v2 = (source = sale, selection = whole) => {
    const envelope = buildRefundEnvelope(source, selection, till, 2, ids, refundVersion({ orderCreate: 1, orderRefund: 2 }));
    expect(envelope.version).toBe(2);
    expect(refundPayloadErrors(envelope.payload, 2)).toEqual([]);
    return envelope;
  };
  const mismatch = (expectedRoundingMinor: number, requestedRoundingMinor: number): OrderRefundOutcome => ({
    kind: 'rejected', error: { code: 'amount_mismatch', message: 'Different rounding', data: { expectedRoundingMinor, requestedRoundingMinor } },
  });

  it('V1: the emptying refund names the sale’s cash rounding and leaves adjustment at zero', () => {
    expect(v2().payload).toMatchObject({ cashRoundingMinor: -2, adjustmentMinor: 0, totalMinor: 2904 - 2 });
  });

  it('V2: the bridge affects the total but is not cash rounding', () => {
    expect(v2({ ...sale, surcharges: [bridge, cash] }).payload).toMatchObject({ cashRoundingMinor: -2, totalMinor: 2904 - 3 });
  });

  it('V3: a partial refund takes neither rounding', () => {
    const { payload } = v2({ ...sale, surcharges: [bridge, cash] }, draft);
    expect(payload).not.toHaveProperty('cashRoundingMinor');
    expect(payload.totalMinor).toBe(952);
  });

  it('V4: everything left after an earlier partial takes cash rounding', () => {
    const { payload } = v2({ ...order([refundOf('L1', 1)]), surcharges: [cash] }, { ...draft, quantities: { L1: 1, L2: 3 } });
    expect(payload).toMatchObject({ cashRoundingMinor: -2, totalMinor: 952 + 1000 - 2 });
  });

  it('V5: no cash surcharge means no cash rounding field, even with a bridge', () => {
    for (const surcharges of [[], [bridge]]) expect(v2({ ...sale, surcharges }).payload).not.toHaveProperty('cashRoundingMinor');
  });

  it('V6: positive cash rounding adds to the refund', () => {
    const positive = { ...cash, price: 1, priceWithTax: 1 };
    expect(v2({ ...sale, surcharges: [positive, { ...positive, id: 'surcharge-cash-rounding-2' }] }).payload).toMatchObject({ cashRoundingMinor: 2, totalMinor: 2904 + 2 });
  });

  it('V7: the default and older stores keep the exact v1 payload, stores at 2 and 3 get v2 without a check id, and 4 gets v4', () => {
    for (const version of [undefined, refundVersion(undefined), refundVersion({} as ServerCapabilities), refundVersion({ orderCreate: 1, orderRefund: 1 })]) {
      const envelope = buildRefundEnvelope(sale, whole, till, 2, ids, version);
      expect(envelope.version).toBe(1);
      expect(Object.keys(envelope.payload).sort()).toEqual([...PAYLOAD_FIELDS].sort());
    }
    for (const orderRefund of [2, 3, 4]) expect(refundVersion({ orderCreate: 1, orderRefund })).toBe(orderRefund === 4 ? 4 : 2);
  });

  it.each([undefined, 'check-1'])('#1495 T1: version 5 sends an empty list with cashier check %s', (cashierCheckId) => {
    const version = refundVersion({ orderCreate: 1, orderRefund: 5 }, cashierCheckId);
    expect(buildRefundEnvelope(sale, draft, { ...till, cashierCheckId }, 2, ids, version))
      .toMatchObject({ version: 5, payload: { seenRefundIds: [] } });
  });

  it('#1495 T2: version 5 includes every refund in payment order, even a failed one', () => {
    const source = order([{ ...refundOf('L2', 1), id: 'z' }, { ...refundOf('L2', 1), id: 'b', state: 'Failed' }]);
    source.payments!.push({ ...source.payments![0], id: 'p2', refunds: [{ ...refundOf('L1', 1), id: 'a' }] });
    const version = refundVersion({ orderCreate: 1, orderRefund: 5 });
    const envelope = buildRefundEnvelope(source, draft, till, 2, ids, version);
    expect(envelope).toMatchObject({ version: 5, payload: { seenRefundIds: ['z', 'b', 'a'] } });
  });

  it.each([[undefined, 1], [1, 1], [2, 2], [3, 3], [4, 4]] as const)(
    '#1495 T3: store at %s keeps its earlier payload even with a refund on the order', (orderRefund, version) => {
      const source = order([refundOf('L2', 1)]);
      const from = { ...till, cashierCheckId: 'check-1' };
      const negotiated = refundVersion(orderRefund === undefined ? undefined : { orderCreate: 1, orderRefund }, from.cashierCheckId);
      const envelope = buildRefundEnvelope(source, draft, from, 2, ids, negotiated);
      expect(envelope.version).toBe(version);
      expect(envelope.payload).not.toHaveProperty('seenRefundIds');
      expect(envelope.payload).toStrictEqual({ ...buildRefundEnvelope(order(), draft, till, 2, ids).payload,
        ...(version >= 3 ? { cashierCheckId: 'check-1' } : {}) });
    });

  it('#1495 T4: a store at 6 gets version 5', () => {
    expect(refundVersion({ orderCreate: 1, orderRefund: 6 })).toBe(5);
  });

  it.each(['T7', 'T8'])('#1495 %s: correcting rounding or confirming Stripe keeps the original list with new ids', row => {
    const sent = buildRefundEnvelope(order([refundOf('L2', 1)]), draft, till, 2, ids, 5);
    const { envelope } = row === 'T7' ? correctedRefund(sent, mismatch(-2, 0))!
      : confirmedRefund(sent, refusal(sent, 'found_refunds_unconfirmed', { foundRefundsMinor: 1000 }).outcome)!;
    expect(envelope.id).not.toBe(sent.id);
    expect(envelope.payload.clientRefundId).not.toBe(sent.payload.clientRefundId);
    expect(envelope).toMatchObject({ version: 5, payload: { seenRefundIds: ['rf-L2'] } });
  });

  it('C1: a refused partial gets a corrected amount, fresh ids and timestamps, but keeps the cashier’s choices', () => {
    const sent = { ...v2(sale, draft), attempt: 3 };
    const fresh = { id: 'command-2', clientRefundId: 'refund-2', now: '2026-11-30T09:01:00.000Z' };
    const correction = correctedRefund(sent, mismatch(-2, 0), fresh)!;
    expect(correction).toStrictEqual({ fromMinor: 952, toMinor: 950, envelope: {
      ...sent, id: fresh.id, createdAt: fresh.now, attempt: 1, payload: {
        ...sent.payload, clientRefundId: fresh.clientRefundId, createdAt: fresh.now, totalMinor: 950, cashRoundingMinor: -2,
      },
    } });
    expect(refundPayloadErrors(correction.envelope.payload, 2)).toEqual([]);
  });

  it('C2: expected zero removes the field and restores the two minor units', () => {
    const sent = v2();
    const { envelope, fromMinor, toMinor } = correctedRefund(sent, mismatch(0, -2))!;
    expect([fromMinor, toMinor, envelope.payload.totalMinor]).toEqual([2902, 2904, 2904]);
    expect(envelope.payload).not.toHaveProperty('cashRoundingMinor');
    expect(envelope.id).not.toBe(sent.id);
    expect(envelope.payload.clientRefundId).not.toBe(sent.payload.clientRefundId);
    expect(refundPayloadErrors(envelope.payload, 2)).toEqual([]);
  });

  it('C3: replacing negative two with positive three adds five, not three', () => {
    const correction = correctedRefund(v2(), mismatch(3, -2))!;
    expect(correction).toMatchObject({ fromMinor: 2902, toMinor: 2907, envelope: { payload: { cashRoundingMinor: 3, totalMinor: 2907 } } });
    expect(refundPayloadErrors(correction.envelope.payload, 2)).toEqual([]);
  });

  it('C4: only a v2 rounding rejection with a different safe integer offers a correction', () => {
    expect(correctedRefund(buildRefundEnvelope(sale, draft, till, 2, ids), mismatch(-2, 0))).toBeNull();
    const sent = v2();
    const outcomes: OrderRefundOutcome[] = [
      { kind: 'rejected', error: { code: 'amount_mismatch', message: 'Total mismatch', data: { expectedMinor: 952, serverMinor: 950 } } },
      mismatch(0.5, -2), mismatch(Number.MAX_SAFE_INTEGER + 1, -2), mismatch(-2, -2),
      { kind: 'rejected', error: { code: 'quantity_exceeds', message: 'Quantity exceeds', data: { expectedRoundingMinor: 0 } } },
      { kind: 'applied', refund: storeRefund, duplicate: false }, { kind: 'unknown', reason: 'network' },
      { kind: 'needs_admin', reason: 'session_closed', message: 'Ask a manager' },
    ];
    for (const outcome of outcomes) expect(correctedRefund(sent, outcome)).toBeNull();
  });

  it('C5: the explanation names the corrected and original amounts; the button confirms the corrected amount', () => {
    const from = formatMoney({ amount: 952, currency: 'EUR' });
    const to = formatMoney({ amount: 950, currency: 'EUR' });
    expect(refundCorrectionText(952, 950, 'EUR', englishT)).toBe(`The store worked out the cash rounding differently, so nothing was refunded. This refund comes to ${to}, not ${from}. Check it with the customer, then confirm.`);
    expect(refundCorrectionButtonText(950, 'EUR', englishT)).toBe(`Refund ${to}`);
  });

  it('C6: a below-zero correction is returned but not sent', async () => {
    const sent = v2({ ...sale, lines: [line('L1', 2, 2)] }, draft);
    const correction = correctedRefund(sent, mismatch(-2, 0))!;
    expect(correction).toMatchObject({ fromMinor: 1, toMinor: -1, envelope: { payload: { totalMinor: -1 } } });
    const fake = transport();
    expect(await sendTillRefund(refunds, fake, correction.envelope)).toEqual({ kind: 'not_sent', code: 'rounding_exceeds_rest' });
    expect(fake.send).not.toHaveBeenCalled();
  });

  it("C7: the sheet's answer offers a correction only when it stays above zero", () => {
    const sent = v2(sale, draft);
    const answered = (envelope: OrderRefundEnvelope, outcome: OrderRefundOutcome): RefundAttempt => ({
      kind: 'answered', outcome, record: { envelope, id: envelope.payload.clientRefundId, commandId: envelope.id,
        orderId: sale.id, sessionId: till.sessionId, registerId: till.registerId, createdAt: NOW, updatedAt: NOW,
        status: outcome.kind === 'applied' ? 'applied' : 'rejected' },
    });
    const rejection = mismatch(-2, 0);
    const flags = { sendAgain: false, signInAgain: false, done: false };
    const answer = refundAnswer(sent, answered(sent, rejection), 'EUR', englishT);
    expect(answer.message).toEqual({ text: refundCorrectionText(952, 950, 'EUR', englishT), ...flags });
    expect(answer.correction).toMatchObject({ fromMinor: 952, toMinor: 950, envelope: { payload: { totalMinor: 950, cashRoundingMinor: -2 } } });

    const zero = v2({ ...sale, lines: [line('L1', 1, 2), sale.lines[1]] }, draft);
    const negative = v2({ ...sale, lines: [line('L1', 2, 2)] }, draft);
    for (const envelope of [zero, negative]) {
      expect(refundAnswer(envelope, answered(envelope, rejection), 'EUR', englishT)).toEqual({
        correction: null, message: { text: REFUND_ROUNDING_EXCEEDS_TEXT, ...flags },
      });
    }

    const v1 = buildRefundEnvelope(sale, draft, till, 2, ids);
    for (const [envelope, attempt] of [
      [sent, answered(sent, { kind: 'applied', refund: storeRefund, duplicate: false })],
      [sent, answered(sent, { kind: 'rejected', error: { code: 'forbidden', message: 'Forbidden' } })],
      [sent, { kind: 'pending', record: { envelope: sent, id: sent.payload.clientRefundId, commandId: sent.id,
        orderId: sale.id, sessionId: till.sessionId, registerId: till.registerId, createdAt: NOW, updatedAt: NOW, status: 'pending' } }],
      [sent, { kind: 'not_sent', code: 'rounding_exceeds_rest' }],
      [v1, answered(v1, rejection)],
    ] as const) {
      expect(refundAnswer(envelope, attempt, 'EUR', englishT)).toEqual({ correction: null, message: refundMessage(attempt, 'EUR', englishT) });
    }
  });

  describe('order.refund v4: refunds found in Stripe', () => {
    const cashierCheckId = 'check-1';
    const checkedTill = { ...till, cashierCheckId };
    const found = (sent: OrderRefundEnvelope, foundRefundsMinor: unknown) =>
      refusal(sent, 'found_refunds_unconfirmed', foundRefundsMinor === undefined ? undefined : { foundRefundsMinor, requestedFoundRefundsMinor: 0 });
    const flags = { sendAgain: false, signInAgain: false, done: false };
    const sent = { ...buildRefundEnvelope(sale, { ...draft, restock: false, shippingMinor: 100, adjustmentMinor: -52 }, checkedTill, 2, ids, 4), attempt: 3 };

    it.each([[undefined, 1, 1], [1, 1, 1], [2, 2, 2], [3, 2, 3], [4, 4, 4], [5, 5, 5]] as const)(
      'f1: store at %s gets exactly the negotiated envelope with and without a cashier check', (orderRefund, unchecked, checked) => {
        const capabilities = orderRefund === undefined ? undefined : { orderCreate: 1, orderRefund };
        for (const [from, version] of [[till, unchecked], [checkedTill, checked]] as const) {
          const envelope = buildRefundEnvelope(sale, whole, from, 2, ids, refundVersion(capabilities, from.cashierCheckId));
          const expected = { id: 'command-1', type: 'order.refund', version, payload: {
            clientRefundId: 'refund-1', orderId: 'order-1', clientOrderId: 'client-1',
            lines: [{ orderLineId: 'L1', quantity: 2, restock: true }, { orderLineId: 'L2', quantity: 3, restock: true }],
            shippingMinor: 0, adjustmentMinor: 0, ...(version >= 2 ? { cashRoundingMinor: -2 } : {}),
            totalMinor: 2902, destination: 'original_method', reason: 'Damaged', registerId: 'r1', sessionId: 's1', cashierRef: 'sam',
            ...(version >= 3 && from === checkedTill ? { cashierCheckId } : {}), ...(version >= 5 ? { seenRefundIds: [] } : {}), createdAt: NOW,
          }, createdAt: NOW, deviceId: 'd1', attempt: 1 };
          expect(envelope).toStrictEqual(expected);
          expect(JSON.stringify(envelope)).toBe(JSON.stringify(expected));
        }
      });

    it('f2: the question keeps every choice and proposes a new refund for the cashier to confirm', () => {
      const attempt = found(sent, 1000);
      const fresh = { id: 'command-2', clientRefundId: 'refund-2', now: '2026-11-30T09:01:00.000Z' };
      const before = structuredClone(sent);
      expect(confirmedRefund(sent, attempt.outcome, fresh)).toStrictEqual({
        foundRefundsMinor: 1000, fromMinor: 1000, toMinor: 1000, envelope: {
          ...before, id: fresh.id, createdAt: fresh.now, attempt: 1,
          payload: { ...before.payload, clientRefundId: fresh.clientRefundId, createdAt: fresh.now, foundRefundsMinor: 1000 },
        },
      });
      expect(sent).toStrictEqual(before);
      const { message, correction } = refundAnswer(sent, attempt, 'EUR', englishT);
      expect(message).toEqual({ text: '€10.00 of this sale was already refunded in Stripe. Refund another €10.00?', ...flags });
      expect(correction).toMatchObject({ fromMinor: 1000, toMinor: 1000, envelope: { id: expect.any(String),
        payload: { clientRefundId: expect.any(String), foundRefundsMinor: 1000 } } });
      expect(correction!.envelope.id).not.toBe(sent.id);
      expect(correction!.envelope.payload.clientRefundId).not.toBe(sent.payload.clientRefundId);
    });

    it('f3: a new total asks again and replaces the earlier figure', () => {
      const first = confirmedRefund(sent, found(sent, 1000).outcome)!.envelope;
      const { message, correction } = refundAnswer(first, found(first, 1200), 'EUR', englishT);
      expect(message).toEqual({ text: '€12.00 of this sale was already refunded in Stripe. Refund another €10.00?', ...flags });
      expect(first.payload).toHaveProperty('foundRefundsMinor', 1000);
      expect(correction!.envelope.payload).toStrictEqual({ ...first.payload, foundRefundsMinor: 1200,
        clientRefundId: correction!.envelope.payload.clientRefundId, createdAt: correction!.envelope.createdAt });
    });

    it('f4: only a positive safe integer on a v4 refusal offers a confirmation', () => {
      const refused = 'The store refused this refund (found_refunds_unconfirmed). Nothing was refunded.';
      for (const value of [0, -1, 1.5, '1000', undefined, Number.MAX_SAFE_INTEGER + 1]) {
        const text = value === 0 ? 'The refund made in Stripe for this sale no longer counts, so nothing was refunded. Try the refund again.' : refused;
        expect(refundAnswer(sent, found(sent, value), 'EUR', englishT)).toEqual({ message: { text, ...flags }, correction: null });
      }
      for (const version of [1, 2, 3] as const) {
        const older = buildRefundEnvelope(sale, draft, checkedTill, 2, ids, version);
        expect(refundAnswer(older, found(older, 1000), 'EUR', englishT)).toEqual({ message: { text: refused, ...flags }, correction: null });
      }
      expect(confirmedRefund(sent, { kind: 'unknown', reason: 'network' })).toBeNull();
      expect(confirmedRefund(sent, refusal(sent, 'forbidden', { foundRefundsMinor: 1000 }).outcome)).toBeNull();
      expect(confirmedRefund(sent, found(sent, 1).outcome)).toMatchObject({ foundRefundsMinor: 1 });
    });

    it('f5: cash rounding and Stripe confirmation keep each other in either order', () => {
      const confirmed = confirmedRefund(sent, found(sent, 1000).outcome)!.envelope;
      expect(correctedRefund(confirmed, mismatch(-2, 0))!.envelope.payload).toMatchObject({
        cashRoundingMinor: -2, totalMinor: 998, foundRefundsMinor: 1000,
      });
      const corrected = correctedRefund(sent, mismatch(-2, 0))!.envelope;
      const { message, correction } = refundAnswer(corrected, found(corrected, 1000), 'EUR', englishT);
      expect(message).toEqual({ text: '€10.00 of this sale was already refunded in Stripe. Refund another €9.98?', ...flags });
      expect(correction).toMatchObject({ fromMinor: 998, toMinor: 998, envelope: { payload: {
        cashRoundingMinor: -2, totalMinor: 998, foundRefundsMinor: 1000,
      } } });
    });
  });

  describe("order.refund v3: the cashier's check id (#975)", () => {
    const cashierCheckId = '3f1c1c0e-6f0b-4c43-9d5b-0a6a3d0f7b11';
    const checkedTill: RefundTill = { ...till, cashierCheckId };
    const build = (from: RefundTill, orderRefund: number | undefined, selection = whole) => buildRefundEnvelope(sale, selection, from, 2, ids,
      refundVersion(orderRefund === undefined ? undefined : { orderCreate: 1, orderRefund }, from.cashierCheckId));

    it('K1: a store at 3 gets the id right after cashierRef, and otherwise the v2 refund with its cash rounding', () => {
      const envelope = build(checkedTill, 3);
      expect(envelope).toStrictEqual({ ...v2(), version: 3, payload: { ...v2().payload, cashierCheckId } });
      expect(envelope.payload).toMatchObject({ cashRoundingMinor: -2, totalMinor: 2904 - 2 });
      const keys = Object.keys(envelope.payload);
      expect(keys[keys.indexOf('cashierRef') + 1]).toBe('cashierCheckId');
      expect(refundPayloadErrors(envelope.payload, 3)).toEqual([]);
      expect(build(checkedTill, 4).version).toBe(4);
    });

    it.each([[2, 2], [1, 1], [undefined, 1]])("K2: a store at %s gets today's v%s envelope byte for byte, without the id", (orderRefund, version) => {
      const envelope = build(checkedTill, orderRefund);
      expect(envelope.version).toBe(version);
      expect(envelope.payload).not.toHaveProperty('cashierCheckId');
      expect(JSON.stringify(envelope)).toBe(JSON.stringify(build(till, orderRefund)));
    });

    it("K3: without an id a store at 3 gets today's v2 envelope byte for byte", () => {
      expect(JSON.stringify(build(till, 3))).toBe(JSON.stringify(v2()));
      expect(buildRefundEnvelope(sale, whole, till, 2, ids, 3).payload).not.toHaveProperty('cashierCheckId');
    });

    it('K4: a v3 refund refused for its rounding is offered corrected, still v3 with the id', () => {
      const sent = build(checkedTill, 3, draft);
      const { correction } = refundAnswer(sent, { kind: 'answered', outcome: mismatch(-2, 0), record: { envelope: sent, id: sent.payload.clientRefundId,
        commandId: sent.id, orderId: sale.id, sessionId: till.sessionId, registerId: till.registerId, createdAt: NOW, updatedAt: NOW, status: 'rejected' } }, 'EUR', englishT);
      expect(correction).toMatchObject({ fromMinor: 952, toMinor: 950,
        envelope: { version: 3, payload: { cashierCheckId, cashierRef: 'sam', cashRoundingMinor: -2, totalMinor: 950 } } });
      expect(refundPayloadErrors(correction!.envelope.payload, 3)).toEqual([]);
    });
  });
});

describe('#578: the rounding goes back once per order', () => {
  const cash = { id: 'surcharge-cash-rounding', description: 'Cash rounding', sku: TALLY_CASH_ROUNDING_SKU, price: -2, priceWithTax: -2 };
  const bridge = { id: 'surcharge-rounding', description: 'POS rounding', sku: 'TALLY-ROUNDING', price: -1, priceWithTax: -1 };
  const quantities = { L1: 2, L2: 3 };
  const v2 = (source: TillOrder) => buildRefundEnvelope(source, { ...draft, quantities }, till, 2, ids, refundVersion({ orderCreate: 1, orderRefund: 2 }));

  it.each([
    { state: 'Settled', metadata: { tallyRoundingMinor: -3 } },
    { state: 'Settled', metadata: { tallyCashRoundingMinor: -2 } },
    { state: 'Pending', metadata: { tallyRoundingMinor: -3 } },
  ])('T1: an earlier $state refund with marker $metadata keeps both roundings out', ({ state, metadata }) => {
    const earlier = { ...refundOf('L9', 1), state, metadata };
    const sale = { ...order([earlier]), surcharges: [bridge, cash] };
    expect(roundingReturned(sale)).toBe(true);
    expect(refundTotalMinor(sale, quantities, 2)).toBe(2904);
    const { payload } = v2(sale);
    expect(payload.totalMinor).toBe(2904);
    expect(payload).not.toHaveProperty('cashRoundingMinor');
  });

  it.each([
    { state: 'Failed', metadata: { tallyRoundingMinor: -3 } },
    ...[{}, null, { tallyRoundingMinor: 0 }, { tallyRoundingMinor: '-3' }].map(metadata => ({ state: 'Settled', metadata })),
  ])('T2: an earlier $state refund with metadata $metadata leaves rounding available', ({ state, metadata }) => {
    const earlier = { ...refundOf('L9', 1), state, metadata };
    const sale = { ...order([earlier]), surcharges: [bridge, cash] };
    expect(roundingReturned(sale)).toBe(false);
    expect(refundTotalMinor(sale, quantities, 2)).toBe(2904 - 3);
    expect(v2(sale).payload.cashRoundingMinor).toBe(-2);
  });

  it('T3: no refunds or no payments means rounding was not returned', () => {
    expect(roundingReturned(order())).toBe(false);
    expect(roundingReturned({ ...order(), payments: undefined })).toBe(false);
  });
});

describe('off-grid store rounding (#1004)', () => {
  const session = {
    url: 'http://127.0.0.1:3200/', email: 'cashier@example.com', token: 'test-token',
    settings: { currency: 'JPY', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
    stock: { trackInventory: true, outOfStockThreshold: 2 },
  };
  const sale = { ...order(), currencyCode: 'JPY', lines: [line('L1', 2, 190400)] };
  const envelope = buildRefundEnvelope(sale, draft, till, 2, ids, refundVersion({ orderCreate: 1, orderRefund: 2 }));
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { expectedRoundingMinor: 150, offGrid: true, action: 'shows the rejection without a correction' },
    { expectedRoundingMinor: 100, offGrid: false, action: 'offers a one-yen correction without sending it' },
  ])('$action for store rounding $expectedRoundingMinor', async ({ expectedRoundingMinor, offGrid }) => {
    const results = [{ id: envelope.id, status: 'rejected', error: { code: 'amount_mismatch', message: 'Different rounding',
      data: { expectedMinor: 95200, serverMinor: 95300, expectedRoundingMinor } } }];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ results }), { status: 200 })));
    const attempt = await sendTillRefund(refunds, storeRefundTransport(session, { currency: 'JPY', precision: 2 }), envelope);
    const { message, correction } = refundAnswer(envelope, attempt, 'JPY', englishT);
    expect(fetch).toHaveBeenCalledTimes(1);
    if (offGrid) {
      expect(correction).toBeNull();
      expect(message).toMatchObject({ text: REFUND_AMOUNT_MISMATCH_TEXT, sendAgain: false, done: false });
      const record = (await refunds.findOne(ids.clientRefundId).exec())?.toJSON();
      expect(record?.error?.data).toMatchObject({ expectedRoundingOffGrid: true });
      expect(record?.error?.data).not.toHaveProperty('expectedRoundingMinor');
    } else {
      expect(correction?.envelope.payload.cashRoundingMinor).toBe(1);
    }
  });

  it('ignores a numeric correction when the off-grid flag is set', () => {
    expect(correctedRefund(envelope, { kind: 'rejected', error: { code: 'amount_mismatch', message: 'x',
      data: { expectedRoundingOffGrid: true, expectedRoundingMinor: 5 } } })).toBeNull();
  });
});

describe('#525: a refund total below 0 is refused at the till', () => {
  // 1904 + 1 + 7 = 1912, cash-5 nearest -2 (paid 1910): a sale the plugin produces.
  const shipped = { ...order([refundOf('L1', 2)]), lines: [line('L1', 2, 1904), line('L2', 1, 1)], shippingWithTax: 7,
    surcharges: [{ id: 'surcharge-cash-rounding', description: 'Cash rounding', sku: TALLY_CASH_ROUNDING_SKU, price: -2, priceWithTax: -2 }] };

  it('keeps the negative figure and explains the refusal without storing or sending the refund', async () => {
    const quantities = { L1: 0, L2: 1 };
    expect(refundTotalMinor(shipped, quantities, 2)).toBe(-1);
    const envelope = buildRefundEnvelope(shipped, { quantities, reason: 'Returned', restock: true }, till, 2, ids);
    expect(envelope.payload.totalMinor).toBe(-1);
    const fake = transport();
    const attempt = await sendTillRefund(refunds, fake, envelope);
    expect(attempt).toEqual({ kind: 'not_sent', code: 'rounding_exceeds_rest' });
    expect(fake.send).not.toHaveBeenCalled();
    expect(await refunds.find().exec()).toHaveLength(0);
    expect(refundMessage(attempt, 'EUR', englishT)).toEqual({ text: REFUND_ROUNDING_EXCEEDS_TEXT, sendAgain: false, signInAgain: false, done: false });
  });

  it('still sends a zero total for the store to answer', async () => {
    // 1904 + 2 + 6 = 1912, cash-5 nearest -2: a sale the plugin produces.
    const sale = { ...shipped, lines: [line('L1', 2, 1904), line('L2', 2, 2)], shippingWithTax: 6 };
    const quantities = { L1: 0, L2: 2 };
    expect(refundTotalMinor(sale, quantities, 2)).toBe(0);
    const envelope = buildRefundEnvelope(sale, { quantities, reason: 'Returned', restock: true }, till, 2, ids);
    const fake = transport(applied(envelope.id));
    const attempt = await sendTillRefund(refunds, fake, envelope);
    expect(fake.send).toHaveBeenCalledOnce();
    expect(attempt.kind).toBe('answered');
  });
});

it('an empty refund of a bridged order sends nothing, not the bridge', () => {
  const sale = {
    ...order(order().lines.map(line => refundOf(line.id, line.quantity))),
    surcharges: [{ id: 'surcharge-rounding', description: 'POS rounding', sku: 'TALLY-ROUNDING', price: -2, priceWithTax: -2 }],
  };
  expect(refundTotalMinor(sale, {}, 2)).toBe(0);
  expect(refundTotalMinor(sale, { L1: 0, L2: 0 }, 2)).toBe(0);
});

it('places an unlinked (legacy) discount as the plugin does: the one line, or everything left on the highest line id', () => {
  expect(refundTotalMinor(discounted([line('L1', 2, 2000)], S1, LEGACY), { L1: 2 }, 2)).toBe(1750);
  expect(refundTotalMinor(discounted([line('L1', 2, 2000)], S1, null), { L1: 1 }, 2)).toBe(875);
  const two = discounted([line('L1', 2, 2000), line('L2', 1, 500)], S1, LEGACY);
  expect(refundTotalMinor(two, { L1: 2, L2: 1 }, 2)).toBe(2250);
  expect(refundLineTotals(two, { L1: 2, L2: 1 }, 2)).toEqual({ L1: 2000, L2: 250 });
  // Numeric-aware, as the plugin's localeCompare(..., { numeric: true }): 10 is after 9.
  expect(refundLineTotals(discounted([line('9', 1, 2000), line('10', 1, 500)], S1, LEGACY), { 9: 1, 10: 1 }, 2)).toEqual({ 9: 2000, 10: 250 });
  // A part of the order, or anything after an earlier refund by line: undiscounted, and the plugin answers discount_unlinked.
  expect(refundTotalMinor(two, { L1: 1 }, 2)).toBe(1000);
  expect(refundTotalMinor(discounted([line('L1', 2, 2000), line('L2', 1, 500)], S1, LEGACY, [refundOf('L1', 1)]), { L1: 1, L2: 1 }, 2))
    .toBe(1500);
});

describe('refund shipping and a custom amount', () => {
  const base = order();
  const payment = { ...base.payments![0], amount: 3404 };
  const sale = { ...base, shippingWithTax: 500, shipping: 420, total: 2860, totalWithTax: 3404, payments: [payment] };
  const cash = { id: 'surcharge-cash-rounding', description: 'Cash rounding', sku: TALLY_CASH_ROUNDING_SKU, price: -2, priceWithTax: -2 };
  const rounded = { ...sale, surcharges: [cash] };
  const shipped = { ...order([refundOf('L1', 2)]), lines: [line('L1', 2, 1904), line('L2', 1, 1)], shippingWithTax: 7, surcharges: [cash] };
  const prior = { ...refundOf('L1', 0), lines: [] };
  const partial = { ...sale, payments: [{ ...payment, refunds: [
    { ...prior, shipping: 200, total: 200 }, { ...prior, id: 'failed', shipping: 100, total: 100, state: 'Failed' },
  ] }] };
  const goodwill = { ...sale, payments: [{ ...payment, refunds: [{ ...prior, adjustment: 2000, total: 2000 }] }] };
  const yen = { ...sale, currencyCode: 'JPY', lines: [line('L1', 2, 190400), line('L2', 3, 100000)],
    shippingWithTax: 50000, shipping: 42000, total: 286000, totalWithTax: 340400, payments: [{ ...payment, amount: 340400 }] };
  const one = [{ orderLineId: 'L1', quantity: 1, restock: true }];
  const all = [{ orderLineId: 'L1', quantity: 2, restock: true }, { orderLineId: 'L2', quantity: 3, restock: true }];
  const none = { L1: 0, L2: 0 };
  const whole = { L1: 2, L2: 3 };
  afterEach(() => vi.unstubAllGlobals());

  it('A1: absent amounts and explicit zeros give the same items-only envelope', () => {
    const original = buildRefundEnvelope(sale, draft, till, 2, ids);
    expect(buildRefundEnvelope(sale, { ...draft, shippingMinor: 0, adjustmentMinor: 0 }, till, 2, ids)).toEqual(original);
    expect(original.payload).toMatchObject({ lines: one, shippingMinor: 0, adjustmentMinor: 0, totalMinor: 952 });
    expect(original.payload).not.toHaveProperty('cashRoundingMinor');
    expect(refundPayloadErrors(original.payload, original.version)).toEqual([]);
  });

  it.each([
    { name: 'A2: one unit and full shipping', source: sale, quantities: draft.quantities, lines: one,
      shippingMinor: 500, adjustmentMinor: 0, totalMinor: 952 + 500, problem: null },
    { name: 'A3: shipping alone carries no cash rounding', source: rounded, quantities: none, lines: [],
      shippingMinor: 500, adjustmentMinor: 0, totalMinor: 500, problem: null },
    { name: 'A4: positive adjustment alone', source: sale, quantities: none, lines: [],
      shippingMinor: 0, adjustmentMinor: 300, totalMinor: 300, problem: null },
    { name: 'A5: keep one euro back', source: sale, quantities: draft.quantities, lines: one,
      shippingMinor: 0, adjustmentMinor: -100, totalMinor: 852, problem: null },
    { name: 'A6: everything with shipping and cash rounding', source: rounded, quantities: whole, lines: all,
      shippingMinor: 500, adjustmentMinor: 0, totalMinor: 2904 - 2 + 500, cashRoundingMinor: -2, problem: null },
    { name: 'A7: shipping lets the cashier refund the rest of #525', source: shipped, quantities: { L1: 0, L2: 1 },
      lines: [{ orderLineId: 'L2', quantity: 1, restock: true }], shippingMinor: 7, adjustmentMinor: 0, totalMinor: 6, cashRoundingMinor: -2, problem: null },
    { name: 'A8: only settled shipping counts', source: partial, quantities: none, lines: [],
      shippingMinor: 300, adjustmentMinor: 0, totalMinor: 300, problem: null },
    { name: 'A8: over remaining shipping', source: partial, quantities: none, lines: [],
      shippingMinor: 301, adjustmentMinor: 0, totalMinor: 301, problem: 'shipping' },
    { name: 'A9: all the remaining money', source: goodwill, quantities: none, lines: [],
      shippingMinor: 0, adjustmentMinor: 1404, totalMinor: 1404, problem: null },
    { name: 'A9: a cent over', source: goodwill, quantities: none, lines: [],
      shippingMinor: 0, adjustmentMinor: 1405, totalMinor: 1405, problem: 'too_much' },
    { name: 'A10: zero total', source: sale, quantities: draft.quantities, lines: one,
      shippingMinor: 0, adjustmentMinor: -952, totalMinor: 0, problem: 'too_little' },
    { name: 'A10: negative total', source: sale, quantities: draft.quantities, lines: one,
      shippingMinor: 0, adjustmentMinor: -953, totalMinor: -1, problem: 'too_little', errors: ['totalMinor: expected a safe integer >= 0'] },
    { name: 'A11: nothing entered', source: sale, quantities: none, lines: [],
      shippingMinor: 0, adjustmentMinor: 0, totalMinor: 0, problem: 'empty' },
    { name: 'A12: items alone above the balance', source: goodwill, quantities: whole, lines: all,
      shippingMinor: 0, adjustmentMinor: 0, totalMinor: 2904, problem: 'too_much' },
    { name: 'A15: one yen above the balance', source: yen, quantities: draft.quantities, lines: one,
      shippingMinor: 0, adjustmentMinor: 2453, totalMinor: 3405, problem: null },
    { name: 'A15: two yen above the balance', source: yen, quantities: draft.quantities, lines: one,
      shippingMinor: 0, adjustmentMinor: 2454, totalMinor: 3406, problem: null },
    { name: 'A15: three yen above the balance', source: yen, quantities: draft.quantities, lines: one,
      shippingMinor: 0, adjustmentMinor: 2455, totalMinor: 3407, problem: null },
    { name: 'A15: four yen above the balance', source: yen, quantities: draft.quantities, lines: one,
      shippingMinor: 0, adjustmentMinor: 2456, totalMinor: 3408, problem: 'too_much' },
  ])('$name', ({ source, quantities, lines, shippingMinor, adjustmentMinor, totalMinor, cashRoundingMinor, problem, errors }) => {
    const selection = { ...draft, quantities, shippingMinor, adjustmentMinor };
    if (source === partial) expect(refundLimits(source, 2).shippingMinor).toBe(300);
    if (source === goodwill) expect(refundLimits(source, 2).moneyMinor).toBe(1404);
    expect(refundDraftProblem(source, selection, 2)).toBe(problem);
    expect(draftTotalMinor(source, selection, 2)).toBe(totalMinor);
    const { payload, version } = buildRefundEnvelope(source, selection, till, 2, ids, 2);
    expect(payload.lines).toEqual(lines);
    expect(payload).toMatchObject({ shippingMinor, adjustmentMinor, totalMinor });
    expect(payload.cashRoundingMinor).toBe(cashRoundingMinor);
    expect(refundPayloadErrors(payload, version)).toEqual(errors ?? []);
  });

  it.each([
    { name: 'A13: full shipping', shippingMinor: 500, adjustmentMinor: 0, totalMinor: 500, rawShipping: 50000, rawAdjustment: 0 },
    { name: 'A14: adjustment alone', shippingMinor: 0, adjustmentMinor: 300, totalMinor: 300, rawShipping: 0, rawAdjustment: 30000 },
  ])('$name in yen at precision 2', async ({ shippingMinor, adjustmentMinor, totalMinor, rawShipping, rawAdjustment }) => {
    const context: SyncContext = { connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers: {} };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { order: yen } })));
    expect(refundLimits(yen, 2)).toEqual({ shippingMinor: 500, moneyMinor: 3404 });
    const selection = { ...draft, quantities: none, shippingMinor, adjustmentMinor };
    expect(refundDraftProblem(yen, selection, 2)).toBeNull();
    const envelope = buildRefundEnvelope(yen, selection, till, 2, ids);
    expect(envelope.payload).toMatchObject({ lines: [], shippingMinor, adjustmentMinor, totalMinor });
    expect(envelope.payload).not.toHaveProperty('cashRoundingMinor');
    expect(refundPayloadErrors(envelope.payload, envelope.version)).toEqual([]);
    expect(await refundWire(context, envelope, { precision: 2, currency: 'JPY' })).toEqual({
      ...envelope.payload, shippingMinor: rawShipping, adjustmentMinor: rawAdjustment, totalMinor: rawShipping + rawAdjustment,
    });
  });

  it('A16: correcting v2 rounding keeps shipping and the signed adjustment', () => {
    const sent = buildRefundEnvelope(rounded, { ...draft, shippingMinor: 500, adjustmentMinor: -100 }, till, 2, ids, 2);
    expect(sent.payload).toMatchObject({ lines: one, shippingMinor: 500, adjustmentMinor: -100, totalMinor: 1352 });
    expect(sent.payload).not.toHaveProperty('cashRoundingMinor');
    expect(refundPayloadErrors(sent.payload, sent.version)).toEqual([]);
    const { envelope } = correctedRefund(sent, { kind: 'rejected', error: { code: 'amount_mismatch', message: 'Different rounding',
      data: { expectedRoundingMinor: -2, requestedRoundingMinor: 0 } } })!;
    expect(envelope.payload).toMatchObject({ lines: one, shippingMinor: 500, adjustmentMinor: -100, cashRoundingMinor: -2, totalMinor: 1350 });
    expect(refundPayloadErrors(envelope.payload, envelope.version)).toEqual([]);
  });
});

describe('refund money at store and ISO precision', () => {
  const context: SyncContext = { connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers: {} };
  const bridge = { id: 'surcharge-rounding', description: 'POS rounding', sku: 'TALLY-ROUNDING', price: -1, priceWithTax: -1 };
  const cash = { id: 'surcharge-cash-rounding', description: 'Cash rounding', sku: TALLY_CASH_ROUNDING_SKU, price: -2, priceWithTax: -2 };
  afterEach(() => vi.unstubAllGlobals());

  describe.each([['EUR', 2], ['JPY', 0]] as const)('%s at precision %i', (currencyCode, precision) => {
    const sale = { ...order(), currencyCode };
    const expected = {
      clientRefundId: 'refund-1', orderId: 'order-1', clientOrderId: 'client-1',
      lines: [{ orderLineId: 'L1', quantity: 1, restock: true }],
      shippingMinor: 0, adjustmentMinor: 0, totalMinor: 952, destination: 'original_method', reason: 'Damaged',
      registerId: 'r1', sessionId: 's1', cashierRef: 'sam', createdAt: NOW,
    };

    it('keeps the partial refund payload, including after an earlier refund', () => {
      expect(buildRefundEnvelope(sale, draft, till, precision, ids).payload).toEqual(expected);
      const remaining = { ...order([refundOf('L1', 1)]), currencyCode };
      expect(buildRefundEnvelope(remaining, draft, till, precision, ids).payload).toEqual(expected);
    });

    it('keeps linked and unlinked discount amounts', () => {
      for (const snapshot of [LINKED, LEGACY]) {
        const discountedSale = { ...discounted([line('L1', 2, 2000)], S1, snapshot), currencyCode };
        expect(buildRefundEnvelope(discountedSale, draft, till, precision, ids).payload).toEqual({ ...expected, totalMinor: 875 });
      }
    });

    it('keeps the v2 payload when the refund takes both kinds of rounding', () => {
      const whole = { ...draft, quantities: { L1: 2, L2: 3 } };
      const envelope = buildRefundEnvelope({ ...sale, surcharges: [bridge, cash] }, whole, till, precision, ids, 2);
      expect(envelope.payload).toEqual({ ...expected, lines: [
        { orderLineId: 'L1', quantity: 2, restock: true }, { orderLineId: 'L2', quantity: 3, restock: true },
      ], cashRoundingMinor: -2, totalMinor: 2904 - 3 });
    });

    it('needs no wire or order request and sends and stores the original envelope', async () => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const envelope = buildRefundEnvelope(sale, draft, till, precision, ids);
      expect(await refundWire(context, envelope, { precision, currency: currencyCode })).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
      const fake = transport(applied(envelope.id));
      await sendTillRefund(refunds, fake, envelope);
      const record = (await refunds.findOne(ids.clientRefundId).exec())!.toJSON();
      expect(record.envelope).not.toHaveProperty('wire');
      expect(record.envelope).toEqual(envelope);
      expect(fake.send).toHaveBeenCalledWith([envelope]);
    });
  });

  const base = order();
  const yen = { ...base, currencyCode: 'JPY', lines: [line('L1', 2, 190400), line('L2', 3, 100000)],
    total: 290400, totalWithTax: 290400, payments: base.payments!.map(payment => ({ ...payment, amount: 290400 })) };

  it.each([{ source: yen, iso: 952, raw: 95200 }, { source: { ...base, currencyCode: 'KWD' }, iso: 9520, raw: 952 }])(
    '#1495 T9: $source.currencyCode at two decimals keeps the sheet ids through a newer wire read', async ({ source, iso, raw }) => {
      const sale = structuredClone(source);
      sale.payments![0].refunds.push(refundOf('L2', 1));
      const envelope = buildRefundEnvelope(sale, draft, till, 2, ids, 5);
      expect(envelope.payload.totalMinor).toBe(iso);
      sale.payments![0].refunds.push({ ...refundOf('L2', 1), id: 'later' });
      const fetch = vi.fn().mockResolvedValue(Response.json({ data: { order: sale } }));
      vi.stubGlobal('fetch', fetch);
      const wire = await refundWire(context, envelope, { precision: 2, currency: sale.currencyCode });
      expect(fetch).toHaveBeenCalledOnce();
      expect(wire).toMatchObject({ totalMinor: raw, seenRefundIds: ['rf-L2'] });
    });

  it('f6: the question shows yen while the wire keeps the raw Stripe amount', async () => {
    const envelope = buildRefundEnvelope(yen, draft, till, 2, ids, 4);
    const attempt = refusal(envelope, 'found_refunds_unconfirmed', { foundRefundsMinor: 100000 });
    const { message, correction } = refundAnswer(envelope, attempt, 'JPY', englishT, 2);
    expect(message.text).toBe('¥1,000 of this sale was already refunded in Stripe. Refund another ¥952?');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { order: yen } })));
    const wire = await refundWire(context, correction!.envelope, { precision: 2, currency: 'JPY' });
    expect(wire).toMatchObject({ foundRefundsMinor: 100000, totalMinor: 95200 });
  });

  it('f7: a recorded refund closes the form and reports all, part or an unknown amount in yen', () => {
    const envelope = buildRefundEnvelope(yen, draft, till, 2, ids, 4);
    const answer = (refundedMinor?: unknown) => refundAnswer(envelope,
      refusal(envelope, 'refund_recorded', refundedMinor === undefined ? undefined : { refundedMinor }), 'JPY', englishT, 2);
    const done = (text: string) => ({ correction: null, message: { text, sendAgain: false, signInAgain: false, done: true } });
    expect(answer(95200)).toEqual(done('This refund was already paid back in Stripe: ¥952. Nothing more was refunded now.'));
    expect(answer(100000)).toEqual(done('This refund was already paid back in Stripe: ¥1,000. Nothing more was refunded now.'));
    expect(answer(30000)).toEqual(done('Stripe already paid back ¥300 of this ¥952 refund. Nothing more was refunded now. Check whether the customer got the other ¥652 before you refund it.'));
    for (const value of [undefined, 0, -1, 1.5, '30000', Number.MAX_SAFE_INTEGER + 1]) {
      expect(answer(value)).toEqual(done('This refund was already paid back in Stripe. Nothing more was refunded now. Check the amount in Stripe.'));
    }
  });

  it('uses ISO yen for line shares, rounding and linked discounts at precision 2', () => {
    expect(refundTotalMinor(yen, draft.quantities, 2)).toBe(952);
    const rounded = { ...yen, surcharges: [{ ...bridge, price: -300, priceWithTax: -300 }, { ...cash, price: -200, priceWithTax: -200 }] };
    const whole = { ...draft, quantities: { L1: 2, L2: 3 } };
    expect(buildRefundEnvelope(rounded, whole, till, 2, ids, 2).payload).toMatchObject({ cashRoundingMinor: -2, totalMinor: 2904 - 3 - 2 });
    const discount = discounted(yen.lines, [{ id: 'S1', priceWithTax: -25000 }], LINKED);
    const sale = { ...yen, customFields: discount.customFields, surcharges: discount.surcharges, tallyDiscounts: discount.tallyDiscounts };
    expect(refundLineTotals(sale, draft.quantities, 2)).toEqual({ L1: 1904 - 250, L2: 1000 });
    expect(() => refundMoney({ ...sale, surcharges: [] }, 2)).toThrow('Discount S1 is not on the order');
  });

  it('takes the unlinked discount in ISO yen on a full refund at precision 2', () => {
    const discount = discounted(yen.lines, [{ id: 'S1', priceWithTax: -25000 }], LEGACY);
    const unlinkedSale = { ...yen, customFields: discount.customFields, surcharges: discount.surcharges, tallyDiscounts: discount.tallyDiscounts };
    expect(refundLineTotals(unlinkedSale, { L1: 2, L2: 3 }, 2)).toEqual({ L1: 1904, L2: 1000 - 250 });
    expect(refundTotalMinor(unlinkedSale, { L1: 2, L2: 3 }, 2)).toBe(2904 - 250);
  });

  it('builds a store-unit wire once and resends the stored wire after a retry', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: { order: yen } }));
    vi.stubGlobal('fetch', fetch);
    const envelope = buildRefundEnvelope(yen, draft, till, 2, ids);
    const original = structuredClone(envelope.payload);
    const wire = await refundWire(context, envelope, { precision: 2, currency: 'JPY' });
    expect(wire).toEqual({ ...original, totalMinor: 95200 });
    expect(envelope.payload.totalMinor).toBe(952);
    expect(envelope.payload).toEqual(original);
    const fake = transport({ kind: 'retry', reason: 'network' }, applied(envelope.id));
    await sendTillRefund(refunds, fake, envelope, wire);
    expect((await refunds.findOne(ids.clientRefundId).exec())!.toJSON().envelope.wire).toEqual(wire);
    await sendTillRefund(refunds, fake, envelope);
    expect(fake.send.mock.calls).toEqual([[[{ ...envelope, payload: wire }]], [[{ ...envelope, payload: wire }]]]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(`${context.baseUrl}/admin-api`, expect.objectContaining({ method: 'POST' }));
  });
});

describe('fetchTillDiscounts', () => {
  const context: SyncContext = {
    connectorId: 'vendure', baseUrl: 'https://shop.example.com',
    headers: { Authorization: 'Bearer test-token', 'vendure-token': 'channel-1' }, signal: new AbortController().signal,
  };
  afterEach(() => vi.unstubAllGlobals());

  it("reads the order's TALLY-DISCOUNT surcharges with their ids, and nothing else", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: { order: { surcharges: [
      { id: '7', sku: 'TALLY-DISCOUNT', priceWithTax: -250 }, { id: '8', sku: 'TALLY-FEE', priceWithTax: 300 },
    ] } } }));
    vi.stubGlobal('fetch', fetch);
    expect(await fetchTillDiscounts(context, 'order-1')).toEqual([{ id: '7', priceWithTax: -250 }]);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`${context.baseUrl}/admin-api`);
    expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal });
    expect(JSON.parse(init.body).variables).toEqual({ id: 'order-1' });
  });

  it('throws for a 403', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({}, { status: 403 })));
    const request = fetchTillDiscounts(context, 'order-1');
    await expect(request).rejects.toThrow('Vendure API error: 403');
    await expect(request).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
    await expect(request).rejects.toMatchObject({ status: 403 });
  });

  it('throws for a 401', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({}, { status: 401 })));
    const request = fetchTillDiscounts(context, 'order-1');
    await expect(request).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
    await expect(request).rejects.toMatchObject({ status: 401 });
  });

  it('throws for a GraphQL FORBIDDEN with HTTP 200', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ errors: [
      { message: 'You are not currently authorized to perform this action', extensions: { code: 'FORBIDDEN' } },
    ] })));
    const request = fetchTillDiscounts(context, 'order-1');
    await expect(request).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
    await expect(request).rejects.toMatchObject({ status: 403 });
  });

  it('throws an ordinary error for other GraphQL errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ errors: [{ message: 'boom' }] })));
    const request = fetchTillDiscounts(context, 'order-1');
    await expect(request).rejects.toThrow('boom');
    await expect(request).rejects.not.toBeInstanceOf(ConnectorUnauthorizedError);
  });

  it('resolves to an empty array for a null order', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { order: null } })));
    await expect(fetchTillDiscounts(context, 'order-1')).resolves.toEqual([]);
  });
});

it('records an applied refund that the register can count', async () => {
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const fake = transport(applied(envelope.id));
  const attempt = await sendTillRefund(refunds, fake, envelope);
  expect(attempt.kind).toBe('answered');
  expect(attempt.kind === 'answered' && attempt.outcome.kind).toBe('applied');
  expect((await refunds.findOne('refund-1').exec())?.toJSON()).toMatchObject({
    status: 'applied', commandId: 'command-1', orderId: 'order-1', sessionId: 's1', result: { totalMinor: 952, byMethod: { cash: 952 } },
  });
  const message = refundMessage(attempt, 'EUR', englishT);
  expect(message.done).toBe(true);
  expect(message.text).toContain(formatMoney({ amount: 952, currency: 'EUR' }));
  expect(await pendingRefund(refunds, 'order-1')).toBeNull();
});

it('keeps an unanswered refund pending and sends the same envelope again', async () => {
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const fake = transport({ kind: 'retry', reason: 'network' }, applied(envelope.id));
  const first = await sendTillRefund(refunds, fake, envelope);
  expect(first.kind === 'answered' && first.outcome.kind).toBe('unknown');
  expect(await pendingRefund(refunds, 'order-1')).toMatchObject({ id: 'refund-1', commandId: 'command-1', status: 'pending' });
  expect(await pendingRefund(refunds, 'order-2')).toBeNull();
  const again = await sendTillRefund(refunds, fake, envelope);
  expect(fake.send.mock.calls[1][0][0].id).toBe('command-1');
  expect(again.kind === 'answered' && again.outcome.kind).toBe('applied');
  expect(again.kind === 'answered' && again.record.status).toBe('applied');
});

it('answers a new attempt while one is pending with the pending record', async () => {
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const fake = transport({ kind: 'retry', reason: 'timeout' });
  await sendTillRefund(refunds, fake, envelope);
  const attempt = await sendTillRefund(refunds, fake, { ...envelope, id: 'command-2' });
  expect(attempt).toMatchObject({ kind: 'pending', record: { id: 'refund-1', commandId: 'command-1', status: 'pending' } });
  expect(fake.send).toHaveBeenCalledTimes(1);
  expect(refundMessage(attempt, 'EUR', englishT)).toEqual({ text: REFUND_PENDING_TEXT, sendAgain: true, signInAgain: false, done: false });
});

it('says every rejection code and outcome in words', () => {
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const record: PosRefund = {
    id: 'refund-1', commandId: 'command-1', orderId: 'order-1', sessionId: 's1', registerId: 'r1', envelope,
    status: 'rejected', createdAt: NOW, updatedAt: NOW,
  };
  const say = (outcome: OrderRefundOutcome) => refundMessage({ kind: 'answered', outcome, record } satisfies RefundAttempt, 'EUR', englishT);
  const rejected = (code: string, data?: Record<string, unknown>) => say({ kind: 'rejected', error: { code, message: code, data } });
  const words = (text: string, flags: { sendAgain?: boolean; signInAgain?: boolean; done?: boolean } = {}) =>
    ({ text, sendAgain: false, signInAgain: false, done: false, ...flags });
  const refunded = `Refunded ${formatMoney({ amount: 952, currency: 'EUR' })} to the original payment.`;
  expect(say({ kind: 'applied', refund: storeRefund, duplicate: false })).toEqual(words(refunded, { done: true }));
  expect(say({ kind: 'applied', refund: storeRefund, duplicate: true })).toEqual(words(refunded, { done: true }));
  expect(rejected('nothing_to_refund')).toEqual(words(REFUND_NOTHING_TEXT));
  expect(rejected('quantity_exceeds')).toEqual(words(REFUND_QUANTITY_EXCEEDS_TEXT));
  expect(rejected('amount_mismatch')).toEqual(words(REFUND_AMOUNT_MISMATCH_TEXT));
  expect(rejected('discount_unlinked')).toEqual(words(REFUND_DISCOUNT_UNLINKED_TEXT));
  expect(rejected('rounding_exceeds_rest')).toEqual(words(REFUND_ROUNDING_EXCEEDS_TEXT));
  expect(REFUND_ROUNDING_EXCEEDS_TEXT).toBe("These items can't be refunded, because this order's rounding is more than what is left to refund on it. Leave the items blank and enter what is left under Other amount.");
  expect(rejected('order_state', { state: 'PaymentAuthorized' }))
    .toEqual(words("The store can't refund an order that is Payment authorized."));
  expect(rejected('not_till_order')).toEqual(words(REFUND_NOT_TILL_ORDER_TEXT));
  expect(rejected('forbidden')).toEqual(words(REFUND_FORBIDDEN_TEXT));
  expect(rejected('no_open_session')).toEqual(words(REFUND_NO_SESSION_TEXT));
  expect(rejected('invalid_payload')).toEqual(words('The store refused this refund (invalid_payload). Nothing was refunded.'));
  expect(say({ kind: 'unknown', reason: 'network' })).toEqual(words(REFUND_UNKNOWN_TEXT, { sendAgain: true }));
  expect(say({ kind: 'refused', status: 503, reason: 'status_503' }))
    .toEqual(words('The store refused the request (503). Nothing was refunded. Send it again or try later.', { sendAgain: true }));
  expect(say({ kind: 'unauthorized' })).toEqual(words(REFUND_UNAUTHORIZED_TEXT, { sendAgain: true, signInAgain: true }));
  expect(say({ kind: 'refunded_since', message: 'Another refund' })).toEqual(words("Can't send this refund. Check the quantities and amounts and try again."));
  expect(refundMessage({ kind: 'pending', record: { ...record, status: 'pending' } }, 'EUR', englishT))
    .toEqual(words(REFUND_PENDING_TEXT, { sendAgain: true }));
});

it('says a Pending card leg is in progress (#610)', () => {
  const record: PosRefund = {
    id: 'refund-1', commandId: 'command-1', orderId: 'order-1', sessionId: 's1', registerId: 'r1',
    envelope: buildRefundEnvelope(order(), draft, till, 2, ids), status: 'applied', createdAt: NOW, updatedAt: NOW,
  };
  const say = (refund: OrderRefundResult) => refundMessage({ kind: 'answered', record, outcome: { kind: 'applied', refund, duplicate: false } }, 'EUR', englishT);
  const words = (text: string) => ({ text, sendAgain: false, signInAgain: false, done: true });
  const money = (amount: number) => formatMoney({ amount, currency: 'EUR' });
  const cash = { id: 'rf-1', paymentId: 'p1', totalMinor: 500, state: 'Settled' };
  const card = { id: 'rf-2', paymentId: 'p2', totalMinor: 452, state: 'Pending' };
  const mixed = { totalMinor: 952, byMethod: { cash: 500, card: 452 }, refunds: [cash, card] };
  expect(say(mixed)).toEqual(words(`Refunded ${money(500)} to the original payment. The card refund of ${money(452)} is in progress until the card provider confirms it.`));
  expect(say({ totalMinor: 952, byMethod: { card: 952 }, refunds: [{ ...card, totalMinor: 952 }] }))
    .toEqual(words(`The card refund of ${money(952)} is in progress until the card provider confirms it.`));
  expect(say({ ...mixed, refunds: [cash, { ...card, state: 'pending' }] }))
    .toEqual(words(`Refunded ${money(952)} to the original payment.`));
});

describe('a refund an admin must finish (needs_admin)', () => {
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const base: PosRefund = {
    id: 'refund-1', commandId: 'command-1', orderId: 'order-1', sessionId: 's1', registerId: 'r1', envelope,
    status: 'pending', createdAt: NOW, updatedAt: NOW,
  };
  const parked = (reason: unknown): PosRefund =>
    ({ ...base, error: { code: 'needs_admin', message: 'Ask a manager', data: { reason, at: NOW } } });
  const words = (text: string) => ({ text, sendAgain: true, signInAgain: false, done: false });
  const say = (outcome: OrderRefundOutcome, record: PosRefund) => refundMessage({ kind: 'answered', outcome, record }, 'EUR', englishT);

  it('only a pending needs_admin record is held, with its stored message and a string reason', () => {
    expect(heldRefund(base)).toBeNull();
    expect(heldRefund({ ...base, error: { code: 'other', message: 'Wait' } })).toBeNull();
    expect(heldRefund({ ...parked('payment_failed'), status: 'rejected' })).toBeNull();
    expect(heldRefund(parked(7))).toEqual({ reason: '', message: 'Ask a manager' });
    expect(heldRefund(parked('payment_failed'))).toEqual({ reason: 'payment_failed', message: 'Ask a manager' });
  });

  it('m11, b9: a released_by_manager rejection says the manager ended the refund', () => {
    const error = { code: 'released_by_manager', message: 'Released' };
    expect(say({ kind: 'rejected', error, released: true }, { ...base, status: 'rejected', error })).toEqual({
      text: 'A manager ended this refund. You can start a new refund for this order.',
      sendAgain: false, signInAgain: false, done: false,
    });
  });

  it('b16 uses the refused wire total unchanged and displays the doubt in ISO yen', () => {
    const error = { code: 'refund_approval_required', message: 'Store text', data: { orderId: 'order-1', givenUpMinor: 100000 } };
    const wire = { ...envelope.payload, totalMinor: 95201 } as unknown as NonNullable<PosRefund['envelope']['wire']>;
    const attempt: RefundAttempt = { kind: 'answered', outcome: { kind: 'rejected', error },
      record: { ...base, status: 'rejected', envelope: { ...envelope, wire } } };
    expect(refundDoubt(attempt)).toEqual({ orderId: 'order-1', totalMinor: 95201, givenUpMinor: 100000 });
    expect(refundMessage(attempt, 'JPY', englishT, 2).text).toBe(englishT('vendurepos.till_refund.approval_required', { amount: '¥1,000' }));
  });

  it("b16 keeps the store's own amount through the transport", async () => {
    const session = {
      url: 'http://127.0.0.1:3200/', email: 'cashier@example.com', token: 'test-token',
      settings: { currency: 'JPY', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
      stock: { trackInventory: true, outOfStockThreshold: 2 },
    };
    const sale = { ...order(), currencyCode: 'JPY', lines: [line('L1', 2, 190400)] };
    const envelope = buildRefundEnvelope(sale, draft, till, 2, ids, refundVersion({ orderCreate: 1, orderRefund: 2 }));
    const error = { code: 'refund_approval_required', message: 'Store text', data: { orderId: 'order-1', givenUpMinor: 100000 } };
    const results = [{ id: envelope.id, status: 'rejected', error }];
    const fetch = vi.fn().mockResolvedValue(Response.json({ results }));
    vi.stubGlobal('fetch', fetch);
    try {
      const attempt = await sendTillRefund(refunds, storeRefundTransport(session, { currency: 'JPY', precision: 2 }), envelope);
      const { totalMinor } = JSON.parse(fetch.mock.calls[0][1].body).commands[0].payload;
      expect(refundDoubt(attempt)).toEqual({ orderId: 'order-1', totalMinor, givenUpMinor: 100000 });
      expect(refundMessage(attempt, 'JPY', englishT, 2).text).toContain('¥1,000');
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([undefined, 0, -1, 1.5, '952', Number.MAX_SAFE_INTEGER + 1])('b17 rejects an invalid wire total %s even with a valid payload', totalMinor => {
    const error = { code: 'refund_approval_required', message: 'Store text', data: { givenUpMinor: 500 } };
    const wire = { ...envelope.payload, totalMinor } as unknown as NonNullable<PosRefund['envelope']['wire']>;
    expect(refundDoubt({ kind: 'answered', outcome: { kind: 'rejected', error },
      record: { ...base, status: 'rejected', envelope: { ...envelope, wire } } })).toBeNull();
  });

  it("says TallyUI's needs_admin line for the store's first answer, whatever the record says", () => {
    const outcome: OrderRefundOutcome = { kind: 'needs_admin', reason: 'session_closed', message: 'Ask a manager' };
    expect(say(outcome, base)).toEqual(words(refundNeedsAdminLine('session_closed')));
    expect(say(outcome, { ...base, status: 'rejected' })).toEqual(words(refundNeedsAdminLine('session_closed')));
    expect(say({ ...outcome, reason: 'payment_failed' }, parked('session_closed'))).toEqual(words(refundNeedsAdminLine('payment_failed')));
  });

  it('says the line again when the form reopens on the parked record, by its stored reason', () => {
    expect(refundMessage({ kind: 'pending', record: parked('session_closed') }, 'EUR', englishT)).toEqual(words(refundNeedsAdminLine('session_closed')));
    expect(refundMessage({ kind: 'pending', record: parked('payment_failed') }, 'EUR', englishT)).toEqual(words(refundNeedsAdminLine('payment_failed')));
    expect(refundMessage({ kind: 'pending', record: parked(7) }, 'EUR', englishT)).toEqual(words(refundNeedsAdminLine('')));
    expect(refundMessage({ kind: 'pending', record: { ...parked('session_closed'), status: 'unsent' } }, 'EUR', englishT)).toEqual(words(REFUND_PENDING_TEXT));
  });

  it('keeps the line when a resend of the parked record is unknown or refused', () => {
    const line = words(refundNeedsAdminLine('session_closed'));
    expect(say({ kind: 'unknown', reason: 'network' }, parked('session_closed'))).toEqual(line);
    expect(say({ kind: 'refused', status: 503, reason: 'status_503' }, parked('session_closed'))).toEqual(line);
  });

  it('never says nothing was refunded while the record is still pending', () => {
    const refused: OrderRefundOutcome = { kind: 'refused', status: 503, reason: 'status_503' };
    expect(say(refused, base)).toEqual(words(REFUND_UNKNOWN_TEXT));
    expect(say(refused, { ...base, status: 'unsent', error: { code: 'refused', message: 'status_503', data: { status: 503 } } }))
      .toEqual(words('The store refused the request (503). Nothing was refunded. Send it again or try later.'));
  });
});

it('a refused resend after an unknown answer stays pending and says the answer is unknown', async () => {
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const fake = transport({ kind: 'retry', reason: 'timeout' }, { kind: 'refused', status: 503, reason: 'status_503' });
  const first = await sendTillRefund(refunds, fake, envelope);
  expect(refundMessage(first, 'EUR', englishT).text).toBe(REFUND_UNKNOWN_TEXT);
  const again = await sendTillRefund(refunds, fake, envelope);
  expect(again.kind === 'answered' && again.outcome.kind).toBe('refused');
  expect(again.kind === 'answered' && again.record.status).toBe('pending');
  expect(refundMessage(again, 'EUR', englishT)).toEqual({ text: REFUND_UNKNOWN_TEXT, sendAgain: true, signInAgain: false, done: false });
});

it("parks a refund the store answers needs_admin, and the reopened form says the same line", async () => {
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const fake = transport({
    kind: 'retry', reason: 'needs_admin:session_closed',
    needsAdmin: { id: envelope.id, reason: 'session_closed', message: 'The session closed before the refund finished.' },
  });
  const attempt = await sendTillRefund(refunds, fake, envelope);
  expect(attempt.kind === 'answered' && attempt.outcome.kind).toBe('needs_admin');
  const line = { text: refundNeedsAdminLine('session_closed'), sendAgain: true, signInAgain: false, done: false };
  expect(refundMessage(attempt, 'EUR', englishT)).toEqual(line);
  const record = await pendingRefund(refunds, 'order-1');
  expect(record).toMatchObject({ id: 'refund-1', status: 'pending', error: { code: 'needs_admin', data: { reason: 'session_closed' } } });
  expect(refundMessage({ kind: 'pending', record: record! }, 'EUR', englishT)).toEqual(line);
});

describe('#595: a refund sent again is counted in the session that pays it out', () => {
  const FLOAT = 10000;
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const lost: TransportOutcome = { kind: 'retry', reason: 'timeout' };
  const paid = (byMethod: Record<string, number>): TransportOutcome =>
    ({ kind: 'results', results: [{ id: envelope.id, status: 'applied', refund: { ...storeRefund, byMethod } }] });
  const record = async () => (await refunds.findOne(ids.clientRefundId).exec())!.toJSON();
  const terms = async (id: string) => deriveDrawerTerms({ session: { id, countedFloatMinor: FLOAT }, movements: [], ledgerRowsBySession: [],
    refunds: (await refunds.find().exec()).map((doc) => doc.toJSON() as PosRefund) });
  /** The first send in s1 loses its answer; the second is sent with `open` as the till's session. */
  async function sendTwice(second: TransportOutcome, open?: () => string | undefined, readers?: Parameters<typeof sendTillRefund>[4]) {
    const fake = transport(lost, second);
    await sendTillRefund(refunds, fake, envelope, undefined, undefined, () => 's1');
    return sendTillRefund(refunds, fake, envelope, undefined, readers, open);
  }
  const nothing = { amountMinor: 0, count: 0 };
  async function expectUntouched(...sessions: string[]) {
    for (const id of sessions) {
      expect(await terms(id)).toMatchObject({ cashRefunds: nothing, lateCashRefunds: nothing, otherTenders: {}, expected: { cash: FLOAT } });
    }
  }

  it('r1: applied while s2 is open: late in s2, and s1 does not move', async () => {
    await sendTwice(applied(envelope.id), () => 's2');
    expect(await record()).toMatchObject({ status: 'applied', sessionId: 's1', appliedSessionId: 's2' });
    expect(await terms('s2')).toMatchObject({ lateCashRefunds: { amountMinor: 952, count: 1 }, cashRefunds: nothing, expected: { cash: FLOAT - 952 } });
    await expectUntouched('s1');
  });

  it('r2: applied while its own session is still open: an ordinary refund of s1', async () => {
    await sendTwice(applied(envelope.id), () => 's1');
    expect(await record()).toMatchObject({ status: 'applied' });
    expect(await record()).not.toHaveProperty('appliedSessionId');
    expect(await terms('s1')).toMatchObject({ cashRefunds: { amountMinor: 952, count: 1 }, lateCashRefunds: nothing, expected: { cash: FLOAT - 952 } });
  });

  it('r3: paid back on a card: only the external figure of s2 falls', async () => {
    await sendTwice(paid({ external: 952 }), () => 's2');
    expect(await terms('s2')).toMatchObject({ lateCashRefunds: nothing, expected: { cash: FLOAT, external: -952 } });
    await expectUntouched('s1');
  });

  it('r4: part cash and part card: each figure of s2 falls by its part', async () => {
    await sendTwice(paid({ cash: 500, external: 452 }), () => 's2');
    expect(await terms('s2')).toMatchObject({ lateCashRefunds: { amountMinor: 500, count: 1 }, expected: { cash: FLOAT - 500, external: -452 } });
    await expectUntouched('s1');
  });

  it('r5: refused no_open_session: counted nowhere, and no session is written', async () => {
    const attempt = await sendTwice({ kind: 'results', results: [{ id: envelope.id, status: 'rejected', released: true,
      error: { code: 'no_open_session', message: 'No session' } }] }, () => 's2', { readVersion: async () => 1, readRefund: async () => null });
    expect(attempt).toMatchObject({ kind: 'answered', outcome: { kind: 'rejected', error: { code: 'no_open_session' } } });
    expect(await record()).toMatchObject({ status: 'rejected' });
    expect(await record()).not.toHaveProperty('appliedSessionId');
    await expectUntouched('s1', 's2');
  });

  it('r6: no answer in s2 and applied in s3: counted in s3 only', async () => {
    const fake = transport(lost, lost, applied(envelope.id));
    for (const id of ['s1', 's2', 's3']) await sendTillRefund(refunds, fake, envelope, undefined, undefined, () => id);
    expect(await record()).toMatchObject({ status: 'applied', appliedSessionId: 's3' });
    expect(await terms('s3')).toMatchObject({ lateCashRefunds: { amountMinor: 952, count: 1 }, expected: { cash: FLOAT - 952 } });
    await expectUntouched('s1', 's2');
  });

  it('r7: held for a manager: still pending and counted nowhere', async () => {
    await sendTwice({ kind: 'retry', reason: 'needs_admin:session_closed',
      needsAdmin: { id: envelope.id, reason: 'session_closed', message: 'The session closed before the refund finished.' } }, () => 's2');
    expect(await record()).toMatchObject({ status: 'pending', error: { code: 'needs_admin' } });
    expect(await record()).not.toHaveProperty('appliedSessionId');
    await expectUntouched('s1', 's2');
  });

  it('r8: without an open session to name, it counts in the session it was made in', async () => {
    await sendTwice(applied(envelope.id));
    expect(await record()).not.toHaveProperty('appliedSessionId');
    expect(await terms('s1')).toMatchObject({ cashRefunds: { amountMinor: 952, count: 1 }, expected: { cash: FLOAT - 952 } });
    await expectUntouched('s2');
  });
});

it('words every answer through the till translator', () => {
  const keyT = ((key: string, values?: Record<string, unknown>) => values ? `${key} ${JSON.stringify(values)}` : key) as AppT;
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const record: PosRefund = {
    id: 'refund-1', commandId: 'command-1', orderId: 'order-1', sessionId: 's1', registerId: 'r1', envelope,
    status: 'rejected', createdAt: NOW, updatedAt: NOW,
  };
  const say = (outcome: OrderRefundOutcome) => refundMessage({ kind: 'answered', outcome, record }, 'EUR', keyT).text;
  const rejected = (code: string, data?: Record<string, unknown>) => say({ kind: 'rejected', error: { code, message: code, data } });
  expect(rejected('forbidden')).toBe('vendurepos.till_refund.forbidden');
  expect(rejected('no_open_session')).toBe('vendurepos.till_refund.no_session');
  expect(rejected('order_state', { state: 'PaymentAuthorized' })).toBe('vendurepos.till_refund.order_state {"state":"vendurepos.order_state.payment_authorized"}');
  expect(rejected('invalid_payload')).toBe('vendurepos.till_refund.refused_code {"code":"invalid_payload"}');
  expect(say({ kind: 'unauthorized' })).toBe('vendurepos.till_refund.unauthorized');
  expect(say({ kind: 'refused', status: 503, reason: 'status_503' })).toBe('vendurepos.till_refund.refused_status {"status":503}');
  expect(refundCorrectionButtonText(950, 'EUR', keyT).startsWith('vendurepos.till_refund.correction_button ')).toBe(true);
});

describe('#1321: Stripe no longer has the payment', () => {
  const PAYMENT_UNKNOWN_TEXT = "Stripe no longer has this payment under the store's account. The till could not check whether an earlier try of this refund was paid. Look in the old Stripe account before you refund another way.";
  const envelope = buildRefundEnvelope(order(), draft, till, 2, ids);
  const refusal = (data?: Record<string, unknown>) => ({ code: 'payment_method_unavailable', message: 'Stripe no longer has payment pi_1', data: { paymentId: 'p1', method: 'stripe-terminal', ...data } });
  const words = (text: string) => ({ text, sendAgain: false, signInAgain: false, done: false });
  const say = (error: ReturnType<typeof refusal>) => refundMessage({ kind: 'answered', outcome: { kind: 'rejected', error }, record: {
    id: 'refund-1', commandId: 'command-1', orderId: 'order-1', sessionId: 's1', registerId: 'r1', envelope, status: 'rejected', createdAt: NOW, updatedAt: NOW,
  } }, 'EUR', englishT);

  it('(a) says that the till could not check, never that nothing was refunded', () => {
    expect(say(refusal({ stripeCheck: 'payment_unknown' }))).toEqual(words(PAYMENT_UNKNOWN_TEXT));
  });

  it('(b) parks a refused resend for a manager when the order shows no such refund', async () => {
    const fake = transport({ kind: 'retry', reason: 'timeout' },
      { kind: 'results', results: [{ id: envelope.id, status: 'rejected', error: refusal({ stripeCheck: 'payment_unknown' }) }] });
    const readRefund = vi.fn(async () => null);
    const send = () => sendTillRefund(refunds, fake, envelope, undefined, { readVersion: async () => 4, readRefund });
    expect(refundMessage(await send(), 'EUR', englishT).text).toBe(REFUND_UNKNOWN_TEXT);
    const attempt = await send();
    expect(refundMessage(attempt, 'EUR', englishT)).toEqual({
      text: 'Not finished. A manager must check this refund in the store admin before any money is handed over.',
      sendAgain: true, signInAgain: false, done: false,
    });
    expect(attempt).toMatchObject({ kind: 'answered', outcome: { kind: 'needs_admin', reason: 'resend_rejected' },
      record: { status: 'pending', error: { message: 'Stripe no longer has payment pi_1' } } });
    expect(readRefund).toHaveBeenCalledTimes(1);
  });

  it('(c) keeps the usual words for the same code without stripeCheck', () => {
    expect(say(refusal())).toEqual(words('The store refused this refund (payment_method_unavailable). Nothing was refunded.'));
  });
});

describe('#1305: no other refund of the order while one is unanswered', () => {
  const sale = order();
  const a = buildRefundEnvelope(sale, draft, till, 2, ids);
  const b = buildRefundEnvelope(sale, draft, till, 2, { id: 'command-b', clientRefundId: 'refund-b', now: NOW });
  const readers = { readVersion: async () => 4, readRefund: async () => null };
  const pendingA = { id: ids.clientRefundId, commandId: ids.id, status: 'pending' };
  const timeout: TransportOutcome = { kind: 'retry', reason: 'timeout' };

  it.each(['payment_method_disabled', 'payment_method_unavailable', 'order_state'])(
    'keeps A pending and does not send B after a resend refused with %s', async code => {
      const fake = transport(timeout, { kind: 'results', results: [
        { id: a.id, status: 'rejected', error: { code, message: code } },
      ] }, applied(b.id));
      await sendTillRefund(refunds, fake, a, undefined, readers);
      await sendTillRefund(refunds, fake, a, undefined, readers);
      expect(await pendingRefund(refunds, sale.id)).toMatchObject(pendingA);
      const attempt = await sendTillRefund(refunds, fake, b, undefined, readers);
      expect(attempt).toMatchObject({ kind: 'pending', record: pendingA });
      expect(fake.send.mock.calls.map(([batch]) => batch[0].id)).toEqual([a.id, a.id]);
      expect(await refunds.findOne('refund-b').exec()).toBeNull();
    });

  it('does not send B while A is in flight or after A times out', async () => {
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<TransportOutcome>();
    const fake = transport();
    fake.send.mockImplementationOnce(() => {
      started.resolve();
      return answer.promise;
    }).mockResolvedValueOnce(applied(b.id));
    const first = sendTillRefund(refunds, fake, a, undefined, readers);
    await started.promise;
    const second = sendTillRefund(refunds, fake, b, undefined, readers);
    for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(fake.send.mock.calls.map(([batch]) => batch[0].id)).toEqual([a.id]);
    answer.resolve(timeout);
    await first;
    expect(await second).toMatchObject({ kind: 'pending', record: pendingA });
    expect(fake.send).toHaveBeenCalledTimes(1);
  });

  it('sends and applies B when the store releases A on the refused resend', async () => {
    const code = 'payment_method_disabled';
    const fake = transport(timeout, { kind: 'results', results: [
      { id: a.id, status: 'rejected', released: true, error: { code, message: code } },
    ] }, applied(b.id));
    await sendTillRefund(refunds, fake, a, undefined, readers);
    await sendTillRefund(refunds, fake, a, undefined, readers);
    expect((await refunds.findOne(ids.clientRefundId).exec())?.status).toBe('rejected');
    const attempt = await sendTillRefund(refunds, fake, b, undefined, readers);
    expect(attempt).toMatchObject({ kind: 'answered', outcome: { kind: 'applied' }, record: { id: 'refund-b', status: 'applied' } });
    expect(fake.send.mock.calls.map(([batch]) => batch[0].id)).toEqual([a.id, a.id, b.id]);
  });
});

describe('#1328: a refund recorded after its register session was closed', () => {
  const eur = (amount: number) => formatMoney({ amount, currency: 'EUR' });
  const CLOSED = 'The register session of this refund was already closed.';
  const NO_CASH = 'There is no cash to hand over.';
  const legs = [
    { id: 'rf-1', paymentId: 'p1', totalMinor: 500, state: 'Settled' }, { id: 'rf-2', paymentId: 'p2', totalMinor: 250, state: 'Settled' },
    { id: 'rf-3', paymentId: 'p3', totalMinor: 202, state: 'Settled' },
  ];
  const refund = { totalMinor: 952, byMethod: { cash: 500, voucher: 250, card: 202 }, refunds: legs };
  const cash = { refundId: 'rf-1', method: 'cash', by: 'till' };
  const voucher = { refundId: 'rf-2', method: 'voucher', by: 'till' };
  const card = { refundId: 'rf-3', method: 'card', by: 'stripe' };
  const REFUNDED = `Refunded ${eur(952)} to the original payment.`;
  /** The store's answer, sent through the till as it arrives. */
  const answer = async (afterClose: unknown, status: 'applied' | 'duplicate' = 'applied', id = 'refund-1') => {
    const envelope = buildRefundEnvelope(order(), draft, till, 2, { ...ids, id: `command-${id}`, clientRefundId: id });
    const result = { id: envelope.id, status, refund: { ...refund, ...(afterClose === undefined ? {} : { afterClose }) } };
    const attempt = await sendTillRefund(refunds, transport({ kind: 'results', results: [result] }), envelope);
    return refundMessage(attempt, 'EUR', englishT);
  };
  const done = (text: string) => ({ text, sendAgain: false, signInAgain: false, done: true });

  it.each([
    { name: 'cash', paidNow: [cash], text: `Hand over ${eur(500)} in cash now.` },
    { name: 'another method', paidNow: [voucher], text: `Give back ${eur(250)} now by the other way the customer paid.` },
    { name: 'both', paidNow: [cash, voucher, card], text: `Hand over ${eur(500)} in cash now. Give back ${eur(250)} now by the other way the customer paid.` },
    { name: 'Stripe only', paidNow: [card], text: NO_CASH },
    { name: 'a cash tender that Stripe paid', paidNow: [{ ...cash, by: 'stripe' }], text: NO_CASH },
    { name: 'nothing', paidNow: [], text: NO_CASH },
  ])('(a) says what the till pays now: $name', async ({ paidNow, text }) => {
    expect(await answer({ paidNow })).toEqual(done(`${REFUNDED} ${CLOSED} ${text}`));
  });

  it("(b) names the cash in the till's units when the store counts in thousandths", async () => {
    const session = { url: 'http://127.0.0.1:3200/', email: 'cashier@example.com', token: 'test-token',
      settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } }, stock: { trackInventory: true, outOfStockThreshold: 2 } };
    const envelope = buildRefundEnvelope({ ...order(), lines: [line('L1', 2, 19040), line('L2', 3, 10000)] }, draft, till, 3, ids);
    const stored = { totalMinor: 9520, byMethod: { cash: 5000, card: 4520 }, refunds: [{ ...legs[0], totalMinor: 5000 }, { ...legs[2], totalMinor: 4520 }], afterClose: { paidNow: [cash] } };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ results: [{ id: envelope.id, status: 'applied', refund: stored }] }), { status: 200 })));
    try {
      const attempt = await sendTillRefund(refunds, storeRefundTransport(session, { currency: 'EUR', precision: 3 }), envelope);
      expect(refundMessage(attempt, 'EUR', englishT)).toEqual(done(`${REFUNDED} ${CLOSED} Hand over ${eur(500)} in cash now.`));
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    { name: 'missing', afterClose: undefined }, { name: 'null', afterClose: null }, { name: 'a list that is not an array', afterClose: { paidNow: { 0: cash } } },
    { name: 'an entry without a refundId', afterClose: { paidNow: [{ method: 'cash', by: 'till' }] } },
  ])('(c) keeps the usual words when afterClose is malformed or missing: $name', async ({ afterClose }) => {
    expect(await answer(afterClose)).toEqual(done(REFUNDED));
  });

  it('(d) says the same when the store answers that it had recorded the refund already', async () => {
    const first = await answer({ paidNow: [cash] });
    expect(first).toEqual(done(`${REFUNDED} ${CLOSED} Hand over ${eur(500)} in cash now.`));
    expect(await answer({ paidNow: [cash] }, 'duplicate', 'refund-2')).toEqual(first);
  });
});

describe('#1326, #1327: a refund that Stripe already holds', () => {
  const HELD = 'Stripe already has 3.00 EUR of this refund: re_1 for 3.00 EUR. It is not recorded in Vendure.';
  const REST = "That money may already have gone back to the customer. Don't give back any cash until a manager has checked it in the Stripe account that took the payment. The till can't start another refund for this order until this one is finished.";
  const held = { text: `${HELD} ${REST}`, sendAgain: true, signInAgain: false, done: false };
  const session = { url: 'http://127.0.0.1:3200/', email: 'cashier@example.com', token: 'test-token',
    settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } }, stock: { trackInventory: true, outOfStockThreshold: 2 } };
  const say = (attempt: RefundAttempt) => refundMessage(attempt, 'EUR', englishT);
  /** One send of the refund over the real transport; the store's reply is `reply`. */
  async function send(reply: () => Response) {
    vi.stubGlobal('fetch', vi.fn(async () => reply()));
    try {
      return await sendTillRefund(refunds, storeRefundTransport(session, { currency: 'EUR', precision: 2 }), buildRefundEnvelope(order(), draft, till, 2, ids));
    } finally { vi.unstubAllGlobals(); }
  }
  const needsAdmin = (reason: string, message: string) => () => new Response(JSON.stringify({ code: 'needs_admin', id: 'command-1', reason, message }), { status: 409 });
  const stored = async () => say({ kind: 'pending', record: (await pendingRefund(refunds, 'order-1'))! });

  it('(a), (b) row 28: names the money at Stripe at once and when the order is opened again, and keeps the refund', async () => {
    const attempt = await send(needsAdmin('held_at_stripe', HELD));
    expect(say(attempt)).toEqual(held);
    expect((await refunds.findOne('refund-1').exec())!.toJSON()).toMatchObject({ status: 'pending', error: { code: 'needs_admin', message: HELD, data: { reason: 'held_at_stripe' } } });
    expect(await stored()).toEqual(held);
  });

  it('(c), (d) row 28: says the same after a resend without an answer, and the usual words once the store has recorded it', async () => {
    await send(needsAdmin('held_at_stripe', HELD));
    expect(say(await send(() => { throw new TypeError('Network request failed'); }))).toEqual(held);
    expect(await stored()).toEqual(held);
    const attempt = await send(() => new Response(JSON.stringify({ results: [{ id: 'command-1', status: 'applied', refund: storeRefund }] }), { status: 200 }));
    expect(say(attempt)).toEqual({ text: `Refunded ${formatMoney({ amount: 952, currency: 'EUR' })} to the original payment.`, sendAgain: false, signInAgain: false, done: true });
  });

  it("(e), (f) rows 28, 29: keeps TallyUI's line for any other reason, starts cleanly without a message, and never says that nothing was refunded", async () => {
    const other = await send(needsAdmin('payment_failed', HELD));
    expect(say(other)).toEqual({ ...held, text: refundNeedsAdminLine('payment_failed') });
    expect(await stored()).toEqual({ ...held, text: refundNeedsAdminLine('payment_failed') });
    const record = { ...(await pendingRefund(refunds, 'order-1'))!, error: { code: 'needs_admin', message: '', data: { reason: 'held_at_stripe', at: NOW } } } as PosRefund;
    expect(say({ kind: 'answered', record, outcome: { kind: 'needs_admin', reason: 'held_at_stripe', message: '' } })).toEqual({ ...held, text: REST });
    expect(say({ kind: 'pending', record })).toEqual({ ...held, text: REST });
    for (const text of [held.text, REST, say(other).text]) expect(text).not.toMatch(/nothing was refunded/i);
  });
});

describe("the till prices a refund with the store's own count of what is left (app#1433)", () => {
  /** quantity, lineTotalWithTax, quantityLeft, cancelled, discountQuantity: a row of tallyRefundItemsLeft. */
  type Count = readonly [number, number, number, number, number];
  const row = (orderLineId: string, [quantity, lineTotalWithTax, quantityLeft, cancelled, discountQuantity]: Count) =>
    ({ orderLineId, quantityLeft, uncertain: false, quantity, lineTotalWithTax, cancelled, refundAsAmount: false, discountQuantity });
  const counted = (source: TillOrder, counts: Record<string, Count>): TillOrder =>
    ({ ...source, refundItemsLeft: Object.entries(counts).map(([id, count]) => row(id, count)) });
  const total = (source: TillOrder, quantity: number) =>
    buildRefundEnvelope(source, { ...draft, quantities: { L1: quantity } }, till, 2, ids).payload.totalMinor;
  const paid = (source: TillOrder, amount: number, refundedMinor: number): TillOrder => ({ ...source, payments: [{ ...source.payments![0], amount,
    refunds: [{ ...refundOf('L1', 0), lines: [], adjustment: refundedMinor, total: refundedMinor }] }] });
  afterEach(() => vi.unstubAllGlobals());

  it.each<{ name: string; discount?: number; snapshot?: string; inVendure?: number; placed?: number; refunds: [Count, number, number][] }>([
    { name: 'ba1: 2 mugs, 5.00 off, 1 cancelled', discount: -500, refunds: [[[1, 1000, 1, 1, 2], 1, 750]] },
    { name: 'ba2: 3 mugs, 6.00 off, 1 cancelled', discount: -600, refunds: [[[2, 2000, 2, 1, 3], 2, 1600]] },
    { name: 'ba3: as ba2, one by one', discount: -600, refunds: [[[2, 2000, 2, 1, 3], 1, 800], [[2, 2000, 1, 1, 3], 1, 800]] },
    { name: 'ba4: 2 mugs, 12.00 off, 1 cancelled', discount: -1200, refunds: [[[1, 1000, 1, 1, 2], 1, 400]] },
    { name: 'ba5: ba1 sold before the links', discount: -500, snapshot: LEGACY, refunds: [[[1, 1000, 1, 1, 2], 1, 750]] },
    { name: 'ba6: 2 mugs, no discount, 1 cancelled', refunds: [[[1, 1000, 1, 1, 2], 1, 1000]] },
    { name: 'ba7: 3 mugs, 6.00 off, an order edit took 1 away', discount: -600, placed: 3, refunds: [[[2, 2000, 1, 0, 2], 1, 700]] },
    { name: 'bb1: 3 mugs, 6.00 off, 1 refunded, then 1 cancelled', discount: -600, refunds: [[[2, 2000, 1, 1, 3], 1, 800]] },
    { name: 'bb2: 3 mugs, 1.00 off, 1 cancelled, one by one', discount: -100, refunds: [[[2, 2000, 2, 1, 3], 1, 967], [[2, 2000, 1, 1, 3], 1, 966]] },
    { name: 'bb3: 6 mugs, 2.00 off, refunds and cancels in turn', discount: -200,
      refunds: [[[6, 6000, 6, 0, 6], 1, 967], [[4, 4000, 3, 2, 6], 1, 966], [[3, 3000, 1, 3, 6], 1, 967]] },
    { name: 'bc1: a discount given on 0 items leaves the line at its total', discount: -500, refunds: [[[1, 1000, 1, 0, 0], 1, 1000]] },
    // Not in the table: only here does the count's line total differ from the order's own (2 mugs, 20.00).
    { name: 'a mug the dashboard refunded and put back in stock counts in the total', discount: -600, inVendure: 2, refunds: [[[3, 3000, 2, 0, 3], 2, 1600]] },
  ])('$name', ({ discount, snapshot = LINKED, inVendure, placed, refunds: steps }) => {
    for (const [count, quantity, expected] of steps) {
      const items = inVendure ?? count[0];
      const mug = { ...line('L1', items, items * 1000), orderPlacedQuantity: placed ?? count[4] };
      const sale = discounted([mug], discount === undefined ? [] : [{ id: 'S1', priceWithTax: discount }], snapshot);
      expect(total(counted(sale, { L1: count }), quantity)).toBe(expected);
    }
  });

  it('ba8: both items are above the money left after 10.00 was paid back as an amount', () => {
    const sale = discounted([line('L1', 1, 1000), line('L2', 1, 4875)], [{ id: 'S1', priceWithTax: -500 }], LINKED);
    const left = counted(paid(sale, 6375, 1000), { L1: [1, 1000, 1, 1, 2], L2: [1, 4875, 1, 0, 1] });
    const items = { quantities: { L1: 1, L2: 1 } };
    expect(draftTotalMinor(left, items, 2)).toBe(5625);
    expect(refundLimits(left, 2).moneyMinor).toBe(5375);
    expect(refundDraftProblem(left, items, 2)).toBe('too_much');
    expect(refundDraftProblem(left, { ...items, adjustmentMinor: -250 }, 2)).toBeNull();
  });

  it('a second amount stops at the money left', () => {
    const sale = discounted([line('L1', 1, 1000)], [{ id: 'S1', priceWithTax: -600 }], LINKED);
    const left = counted(paid(sale, 1400, 1000), { L1: [1, 1000, 1, 1, 2] });
    expect(refundDraftProblem(left, { quantities: {}, adjustmentMinor: 401 }, 2)).toBe('too_much');
    expect(refundDraftProblem(left, { quantities: {}, adjustmentMinor: 400 }, 2)).toBeNull();
  });

  it('items that come to nothing after their discount can go back alone, but not with an amount off', () => {
    const free = discounted([line('L1', 1, 1000)], [{ id: 'S1', priceWithTax: -1000 }], LINKED);
    expect(draftTotalMinor(free, { quantities: { L1: 1 } }, 2)).toBe(0);
    expect(refundDraftProblem(free, { quantities: { L1: 1 } }, 2)).toBeNull();
    expect(refundDraftProblem(free, { quantities: { L1: 1 }, adjustmentMinor: -1 }, 2)).toBe('too_little');
  });

  describe('bc3: yen at precision 2, 2 mugs, ¥500 off, 1 cancelled', () => {
    const context: SyncContext = { connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers: {} };
    const base = discounted([{ ...line('L1', 1, 100000), orderPlacedQuantity: 2 }], [], LINKED);
    const sale: VendureOrder = { ...base, currencyCode: 'JPY', payments: [{ ...base.payments![0], amount: 150000 }],
      surcharges: [{ id: 'S1', description: 'POS discount', sku: 'TALLY-DISCOUNT', price: -50000, priceWithTax: -50000 }] };
    const tillOrder: TillOrder = { ...sale, tallyDiscounts: [{ id: 'S1', priceWithTax: -50000 }] };
    const count: Count = [1, 100000, 1, 1, 2];
    const store = () => {
      const fetch = vi.fn(async (_url: string, _init: { body: string }) => Response.json({ data: { order: sale, tallyRefundItemsLeft: [row('L1', count)] } }));
      vi.stubGlobal('fetch', fetch);
      return () => fetch.mock.calls.map(([, init]) => JSON.parse(init.body).query.includes('tallyRefundItemsLeft'));
    };

    it('shows ¥750 and sends 75000, from the count it asks the store for', async () => {
      const asked = store();
      const envelope = buildRefundEnvelope(counted(tillOrder, { L1: count }), draft, till, 2, ids);
      expect(envelope.payload.totalMinor).toBe(750);
      const wire = await refundWire({ ...context, capabilities: { orderCreate: 1, refundItemsLeft: true } }, envelope, { precision: 2, currency: 'JPY' });
      expect(wire).toMatchObject({ totalMinor: 75000 });
      expect(asked()).toEqual([true]);
    });

    it('does not ask a store without the count, and keeps its own figures', async () => {
      const asked = store();
      const envelope = buildRefundEnvelope(tillOrder, draft, till, 2, ids);
      expect(envelope.payload.totalMinor).toBe(500);
      expect(await refundWire(context, envelope, { precision: 2, currency: 'JPY' })).toMatchObject({ totalMinor: 50000 });
      expect(asked()).toEqual([false]);
    });
  });

  const AS_AMOUNT = 'This item cannot be refunded by quantity: a refund failed or the order was changed after the sale. If it was not paid back, refund it under Other amount.';
  const CHECK_REFUNDS = 'An item may be missing here. This order was edited in the dashboard, or a refund failed. Check its refunds, then use Other amount.';
  const CANCELLED = "Some of these items were cancelled in the store's dashboard or have already been refunded. Check the quantities and try again.";
  const over = (refundableQuantity: number, refundAsAmount?: true) => ({ orderLineId: 'L1', quantity: 3, refundableQuantity, ...(refundAsAmount && { refundAsAmount }) });
  it.each<[string, Record<string, unknown> | undefined, string]>([
    ['without data', undefined, REFUND_QUANTITY_EXCEEDS_TEXT],
    ['data without lines', {}, REFUND_QUANTITY_EXCEEDS_TEXT],
    ['a line without the mark', { lines: [{ ...over(0), cancelled: 1 }] }, CANCELLED],
    ['nothing cancelled', { lines: [over(0)] }, REFUND_QUANTITY_EXCEEDS_TEXT],
    ['one of two lines cancelled', { lines: [over(0), { ...over(1), cancelled: 1 }] }, CANCELLED],
    ['0 cancelled', { lines: [{ ...over(0), cancelled: 0 }] }, REFUND_QUANTITY_EXCEEDS_TEXT],
    ['cancelled that is no number', { lines: [{ ...over(0), cancelled: 'x' }] }, REFUND_QUANTITY_EXCEEDS_TEXT],
    ['cancelled as text', { lines: [{ ...over(0), cancelled: '1' }] }, REFUND_QUANTITY_EXCEEDS_TEXT],
    ['a marked line with some left, 1 cancelled', { lines: [{ ...over(1, true), cancelled: 1 }] }, CHECK_REFUNDS],
    ['a marked line with 0 left, 1 cancelled', { lines: [{ ...over(0, true), cancelled: 1 }] }, AS_AMOUNT],
    ['a marked line beside a cancelled one', { lines: [over(1, true), { ...over(0), cancelled: 1 }] }, CHECK_REFUNDS],
    ['a marked line with some left', { lines: [over(1, true)] }, CHECK_REFUNDS],
    ['a marked line with some left beside one with 0 left', { lines: [over(1, true), over(0)] }, CHECK_REFUNDS],
    ['a marked line with 0 left', { lines: [over(0, true)] }, AS_AMOUNT],
    ['a marked line with more refunded than it has now', { lines: [over(-1, true)] }, AS_AMOUNT],
    ['two marked lines, one with 0 left', { lines: [over(1, true), over(0, true)] }, AS_AMOUNT],
    ['lines that are not a list', { lines: over(0, true) }, REFUND_QUANTITY_EXCEEDS_TEXT],
  ])('quantity_exceeds, %s', (_, data, text) => {
    const attempt = refusal(buildRefundEnvelope(order(), draft, till, 2, ids), 'quantity_exceeds', data);
    expect(refundMessage(attempt, 'EUR', englishT)).toEqual({ text, sendAgain: false, signInAgain: false, done: false });
  });
});

describe('money that was not paid at the till (#1457)', () => {
  type Payment = NonNullable<TillOrder['payments']>[number];
  const [payment] = order().payments!;
  const till = (amount: number, more: Partial<Payment> = {}): Payment => ({ ...payment, amount, ...more });
  const other = (amount: number, more: Partial<Payment> = {}): Payment => till(amount, { id: 'p2', metadata: {}, ...more });
  const back = (total: number, shipping = 0) => [{ ...refundOf('L1', 0), lines: [], total, shipping }];
  const sale = (payments: Payment[], more: Partial<TillOrder> = {}): TillOrder => ({ ...order(), shippingWithTax: 500, payments, ...more });

  it.each<[string, TillOrder, { moneyMinor: number; shippingMinor: number }, number]>([
    ['c1: all at the till', sale([till(3404)]), { moneyMinor: 3404, shippingMinor: 500 }, 0],
    ['c2: part of it elsewhere', sale([till(2277), other(599)]), { moneyMinor: 2277, shippingMinor: 500 }, 599],
    ["c3: the till's part refunded", sale([till(2277, { refunds: back(2277) }), other(599)]), { moneyMinor: 0, shippingMinor: 500 }, 599],
    ['c4: the other part refunded', sale([till(2277), other(599, { refunds: back(599) })]), { moneyMinor: 2277, shippingMinor: 500 }, 0],
    ['c5: the other part not settled', sale([till(2277), other(599, { state: 'Authorized' })]), { moneyMinor: 2277, shippingMinor: 500 }, 0],
    ['c6: nothing at the till, metadata null', sale([other(2876, { metadata: null })]), { moneyMinor: 0, shippingMinor: 500 }, 2876],
    ['c6: nothing at the till, metadata {}', sale([other(2876)]), { moneyMinor: 0, shippingMinor: 500 }, 2876],
    ['c6: nothing at the till, tender null', sale([other(2876, { metadata: { tender: null } })]), { moneyMinor: 0, shippingMinor: 500 }, 2876],
    ['c7: yen at precision 2', sale([till(227700), other(59900)], { currencyCode: 'JPY', shippingWithTax: 50000 }), { moneyMinor: 2277, shippingMinor: 500 }, 599],
    ["c8: shipping on the other payment's refund", sale([till(2277), other(599, { refunds: back(200, 200) })]), { moneyMinor: 2277, shippingMinor: 300 }, 399],
    ["an external card tender is the till's", sale([till(2277, { method: 'card', metadata: { tender: { method: 'card' } } }), other(599)]), { moneyMinor: 2277, shippingMinor: 500 }, 599],
    ['a failed refund of the other part does not count', sale([till(2277), other(599, { refunds: [{ ...back(599)[0], state: 'Failed' }] })]), { moneyMinor: 2277, shippingMinor: 500 }, 599],
    ['a pending refund of the other part counts', sale([till(2277), other(599, { refunds: [{ ...back(599)[0], state: 'Pending' }] })]), { moneyMinor: 2277, shippingMinor: 500 }, 0],
  ])('%s', (_, source, limits, elsewhere) => {
    expect(refundLimits(source, 2)).toEqual(limits);
    expect(moneyElsewhereMinor(source, 2)).toBe(elsewhere);
  });

  it.each([[2277, null], [2278, 'too_much']] as const)('c2: an amount of %s is %s', (adjustmentMinor, problem) => {
    expect(refundDraftProblem(sale([till(2277), other(599)]), { quantities: {}, adjustmentMinor }, 2)).toBe(problem);
  });

  // A line of 3 items for KWD 1.000, kept by the store as 100.
  const dinar = (payments: Payment[]) => sale(payments, { currencyCode: 'KWD', shippingWithTax: 0, lines: [line('L1', 3, 100)] });
  const yen = (...payments: Payment[]) => sale(payments, { currencyCode: 'JPY', shippingWithTax: 50000 });
  const item = { quantities: { L1: 1 } };
  const amount = (adjustmentMinor: number) => ({ quantities: {}, adjustmentMinor });
  const twoBack = [{ ...refundOf('L1', 2), total: 67 }];
  // Six lines of 9 items for 93.51 yen, one of each refunded before; 437 yen left at the till.
  const six = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6'];
  const oneBack = [{ ...refundOf('L1', 1), lines: six.map(orderLineId => ({ orderLineId, quantity: 1 })), total: 6234 }];
  const sixLines: TillOrder = { ...yen(till(49934, { refunds: oneBack }), other(6234)), shippingWithTax: 62, lines: six.map(id => line(id, 9, 9351)) };
  const seven = { quantities: Object.fromEntries(six.map(id => [id, 7])), shippingMinor: 1 };
  it.each<{ name: string; source: TillOrder; chosen: Parameters<typeof refundDraftProblem>[1]; problem: 'too_much' | null; before?: number; sums?: [till: number, store: number] }>([
    { name: 'f1: KWD, 1 of 3 items', source: dinar([till(90, { refunds: back(57) }), other(10)]), chosen: item, problem: null, before: 0 },
    { name: 'f2: KWD, the last item', source: dinar([till(100, { refunds: twoBack })]), chosen: item, problem: null, before: 2 },
    { name: 'f3: KWD, 1 of 3 items, 0.310 left', source: dinar([till(100, { refunds: back(69) })]), chosen: item, problem: 'too_much' },
    { name: 'f4: KWD, 0.330 of 0.330', source: dinar([till(33)]), chosen: amount(330), problem: null },
    { name: 'f4: KWD, 0.331 of 0.330', source: dinar([till(33)]), chosen: amount(331), problem: 'too_much' },
    { name: 'f5: JPY, 2277 of 2277', source: yen(till(227700), other(59900)), chosen: amount(2277), problem: null },
    { name: 'f5: JPY, 2278 of 2277', source: yen(till(227700), other(59900)), chosen: amount(2278), problem: 'too_much' },
    { name: 'f6: JPY, 1 of 0', source: yen(till(227700, { refunds: back(227700) }), other(59900)), chosen: amount(1), problem: 'too_much' },
    { name: 'f7: EUR, 22.77 of 22.77', source: sale([till(2277), other(599)]), chosen: amount(2277), problem: null },
    { name: 'f7: EUR, 22.78 of 22.77', source: sale([till(2277), other(599)]), chosen: amount(2278), problem: 'too_much' },
    { name: 'h1: JPY, six lines, 445 of 437', source: sixLines, chosen: seven, problem: null, sums: [445, 43700] },
    { name: 'h2: JPY, six lines, 450 of 437', source: sixLines, chosen: { ...seven, adjustmentMinor: 5 }, problem: null },
    { name: 'h2: JPY, six lines, 451 of 437', source: sixLines, chosen: { ...seven, adjustmentMinor: 6 }, problem: 'too_much' },
  ])('$name', ({ source, chosen, problem, before, sums }) => {
    expect(refundDraftProblem(source, chosen, 2)).toBe(problem);
    // The plugin's own share of the line, in store units, fits the 33 left at the till.
    if (before !== undefined) expect(Math.round((before + 1) * 100 / 3) - Math.round(before * 100 / 3)).toBeLessThanOrEqual(33);
    // The till's sum in yen, and the store's own in store units: all that is left at the till.
    if (sums) {
      expect(refundLimits(source, 2).moneyMinor).toBe(437);
      expect([draftTotalMinor(source, chosen, 2), vendureRefundable(source).lines.reduce((sum, row) =>
        sum + vendureLineRefundWithTax(row, chosen.quantities[row.orderLineId]), source.shippingWithTax)]).toEqual(sums);
    }
  });
});

describe('an items-only refund the store pays is not refused (app#1464)', () => {
  const sale = (currencyCode: string, lines: Line[], amount: number, back: ReturnType<typeof refundOf>[] = []): TillOrder =>
    ({ ...order(), currencyCode, lines, payments: [{ ...order().payments![0], amount, refunds: back }] });
  const asAmount = (total: number) => ({ ...refundOf('L1', 0), id: 'rf-amount', lines: [], adjustment: total, total });
  const dinar = (back: ReturnType<typeof refundOf>) => sale('KWD', [line('L1', 3, 100)], 100, [back]);
  const six = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6'];
  const oneOfEach = { ...refundOf('L1', 0), lines: six.map(orderLineId => ({ orderLineId, quantity: 1 })), items: 6234, total: 6234 };
  // 56106 paid; 1 of each went back, and 6234 more as an amount: 43638 left.
  const yen = sale('JPY', six.map(id => line(id, 9, 9351)), 56106, [oneOfEach, asAmount(6234)]);
  const seven = Object.fromEntries(six.map(id => [id, 7]));

  it.each<{ name: string; source: TillOrder; quantities?: Record<string, number>; adjustmentMinor?: number; total: number; left: number; storeUnits?: number; problem: 'too_much' | null }>([
    { name: 'g1: the last of 3 items in dinar', source: dinar({ ...refundOf('L1', 2), items: 67, total: 67 }), quantities: { L1: 1 }, total: 333, left: 330, storeUnits: 33, problem: null },
    { name: 'g2: 1 item in dinar after an amount took its money', source: dinar(asAmount(69)), quantities: { L1: 1 }, total: 333, left: 310, problem: 'too_much' },
    { name: 'g3: 7 of each of six lines in yen', source: yen, quantities: seven, total: 444, left: 436, storeUnits: 43638, problem: null },
    { name: 'g4: g3 and 5 yen more', source: yen, quantities: seven, adjustmentMinor: 5, total: 449, left: 436, problem: null },
    { name: 'g4: g3 and 6 yen more', source: yen, quantities: seven, adjustmentMinor: 6, total: 450, left: 436, problem: 'too_much' },
    { name: 'g5: only an amount in dinar, all of the money', source: sale('KWD', [line('L1', 1, 33)], 33), adjustmentMinor: 330, total: 330, left: 330, problem: null },
    { name: 'g5: only an amount in dinar, 1 fils over', source: sale('KWD', [line('L1', 1, 33)], 33), adjustmentMinor: 331, total: 331, left: 330, problem: 'too_much' },
    { name: 'g6: only an amount in yen, all of the money', source: sale('JPY', [line('L1', 1, 227700)], 227700), adjustmentMinor: 2277, total: 2277, left: 2277, problem: null },
    { name: 'g6: only an amount in yen, 1 yen over', source: sale('JPY', [line('L1', 1, 227700)], 227700), adjustmentMinor: 2278, total: 2278, left: 2277, problem: 'too_much' },
    { name: 'g7: 1 of 2 items in euro and all the money left', source: sale('EUR', [line('L1', 2, 1000)], 1000), quantities: { L1: 1 }, adjustmentMinor: 500, total: 1000, left: 1000, problem: null },
    { name: 'g7: 1 of 2 items in euro, 1 cent over', source: sale('EUR', [line('L1', 2, 1000)], 1000), quantities: { L1: 1 }, adjustmentMinor: 501, total: 1001, left: 1000, problem: 'too_much' },
  ])('$name', ({ source, quantities = {}, adjustmentMinor, total, left, storeUnits, problem }) => {
    expect(draftTotalMinor(source, { quantities, adjustmentMinor }, 2)).toBe(total);
    expect(refundLimits(source, 2).moneyMinor).toBe(left);
    if (storeUnits !== undefined) {
      const { lines, moneyWithTax } = vendureRefundable(source);
      expect(lines.reduce((sum, item) => sum + vendureLineRefundWithTax(item, quantities[item.orderLineId]), 0)).toBe(storeUnits);
      expect(moneyWithTax).toBe(storeUnits);
    }
    expect(refundDraftProblem(source, { quantities, adjustmentMinor }, 2)).toBe(problem);
  });
});

describe('without items the till takes what the store pays (app#1468)', () => {
  type Row = { name: string; source: TillOrder; problem: 'too_much' | null } & Partial<Parameters<typeof refundDraftProblem>[1]>;
  const [payment] = order().payments!;
  const sale = (currencyCode: string, amounts: number[], shippingWithTax = 0, more: Partial<TillOrder> = {}): TillOrder => ({ ...order(), currencyCode,
    shippingWithTax, payments: amounts.map((amount, index) => ({ ...payment, id: `p${index + 1}`, amount })), ...more });
  const yen = (money: number, shipping = 0) => sale('JPY', [money], shipping);
  const split = sale('JPY', [33350, 33350]);
  // 3 items for 1000 yen, one refunded for 333.33: 666.67 left.
  const twoLeft = sale('JPY', [], 0, { lines: [line('L1', 3, 100000)],
    payments: [{ ...payment, amount: 100000, refunds: [{ ...refundOf('L1', 1), items: 33333, total: 33333 }] }] });
  const elsewhere = { ...yen(49950), payments: [{ ...payment, amount: 49950 }, { ...payment, id: 'p2', amount: 50050, metadata: {} }] };
  afterEach(() => vi.unstubAllGlobals());

  it.each<Row>([
    { name: 'a1: 667 of 666.67', source: yen(66667), adjustmentMinor: 667, problem: 'too_much' },
    { name: 'a2: 666 of 666.67', source: yen(66667), adjustmentMinor: 666, problem: null },
    { name: 'a3: 666 of 666.33', source: yen(66633), adjustmentMinor: 666, problem: null },
    { name: 'a3: 667 of 666.33', source: yen(66633), adjustmentMinor: 667, problem: 'too_much' },
    { name: 'a4: all of the shipping, 666.67, is all of the money', source: yen(66667, 66667), shippingMinor: 667, problem: null },
    { name: 'a5: a4 and 1 yen', source: yen(66667, 66667), shippingMinor: 667, adjustmentMinor: 1, problem: 'too_much' },
    { name: 'a6: all of the shipping, 333.67, and 333', source: yen(66667, 33367), shippingMinor: 334, adjustmentMinor: 333, problem: null },
    { name: 'a7: a6 with 334', source: yen(66667, 33367), shippingMinor: 334, adjustmentMinor: 334, problem: 'too_much' },
    { name: 'a8: all of the shipping, 333.33, and 333', source: yen(66667, 33333), shippingMinor: 333, adjustmentMinor: 333, problem: null },
    { name: 'a8: all of the shipping, 333.33, and 334', source: yen(66667, 33333), shippingMinor: 333, adjustmentMinor: 334, problem: 'too_much' },
    { name: 'a9: 667 of 700 shipping', source: yen(66667, 70000), shippingMinor: 667, problem: 'too_much' },
    { name: 'a9: 666 of 700 shipping', source: yen(66667, 70000), shippingMinor: 666, problem: null },
    { name: 'a9: 667 of 700 shipping, less 1 yen', source: yen(66667, 70000), shippingMinor: 667, adjustmentMinor: -1, problem: null },
    { name: 'a10: all of the shipping, 667.10, of 667', source: yen(66700, 66710), shippingMinor: 667, problem: 'too_much' },
    { name: 'a10: 666 of the shipping, 667.10', source: yen(66700, 66710), shippingMinor: 666, problem: null },
    { name: 'a11: half a yen of shipping is all of the money', source: yen(50, 50), shippingMinor: 1, problem: null },
    { name: 'a12: 667 of 333.50 and 333.50', source: split, adjustmentMinor: 667, problem: null },
    { name: 'a12: 668 of 333.50 and 333.50', source: split, adjustmentMinor: 668, problem: 'too_much' },
    { name: 'a13: shipping that rounds to 0 is not counted when it is not refunded', source: yen(66700, 33), adjustmentMinor: 667, problem: null },
    { name: 'b1: 2 items that are 667 at the till and 666.67 at the store', source: twoLeft, quantities: { L1: 2 }, problem: null },
  ])('$name', async ({ source, quantities = {}, shippingMinor = 0, adjustmentMinor = 0, problem }) => {
    const chosen = { quantities, shippingMinor, adjustmentMinor };
    expect(refundDraftProblem(source, chosen, 2)).toBe(problem);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { order: source } })));
    const envelope = buildRefundEnvelope(source, { ...draft, ...chosen }, till, 2, ids);
    const wire = (await refundWire({ connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers: {} }, envelope, { precision: 2, currency: 'JPY' }))!;
    // The store's own check, in its units (the plugin's refund.service.ts).
    const { moneyWithTax, shippingWithTax } = vendureRefundable(source);
    expect(Number(wire.totalMinor) <= moneyWithTax && Number(wire.shippingMinor) <= shippingWithTax).toBe(problem === null);
  });

  it.each([[3, null], [4, 'too_much']] as const)('b2: with items the allowance is unchanged: %s yen more is %s', (adjustmentMinor, problem) => {
    expect(refundDraftProblem(twoLeft, { quantities: { L1: 2 }, adjustmentMinor }, 2)).toBe(problem);
  });

  it.each<[string, TillOrder, { amountMinor: number; shippingMinor: number }]>([
    ['c1: yen, no shipping', yen(66667), { amountMinor: 666, shippingMinor: 0 }],
    ['c1: yen, two payments, their sum rounded down', split, { amountMinor: 667, shippingMinor: 0 }],
    ['c2: euro, more shipping than money', sale('EUR', [300], 500), { amountMinor: 300, shippingMinor: 300 }],
    ['c3: euro, all of the shipping', sale('EUR', [3404], 500), { amountMinor: 3404, shippingMinor: 500 }],
    ['c4: yen, the shipping is all of the money', yen(66667, 66667), { amountMinor: 666, shippingMinor: 667 }],
    ['c5: yen, 0.10 more shipping than money', yen(66700, 66710), { amountMinor: 667, shippingMinor: 666 }],
    ['c6: dinar kept at 2 digits', sale('KWD', [33], 50), { amountMinor: 330, shippingMinor: 330 }],
    ['c7: yen, the rest paid elsewhere', elsewhere, { amountMinor: 499, shippingMinor: 0 }],
    ['c8: no money left', sale('EUR', [0], 500), { amountMinor: 0, shippingMinor: 0 }],
    ['c9: no money left, and shipping that rounds to 0', yen(0, 33), { amountMinor: 0, shippingMinor: 0 }],
  ])('%s', (_, source, payable) => {
    expect(refundPayable(source, 2)).toEqual(payable);
    if (source === elsewhere) expect(moneyElsewhereMinor(source, 2)).toBe(501);
  });
});
