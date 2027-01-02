import { toIsoMinor, toVendureStoreOrder, vendureDiscountedLineTotal, vendureLineRefundWithTax, vendureOrderToIso, vendureRefundable, vendureRefundToStore, type VendureOrder } from '@tallyui/connector-vendure';
import { ConnectorUnauthorizedError, formatMoney, minorUnitDigits, type OrderRefundEnvelope, type OrderRefundPayload, type OrderRefundResult, type OrderRefundWire, type ServerCapabilities, type SyncContext } from '@tallyui/core';
import {
  mintUuid, RefundAnswerPendingError, refundNeedsAdminLine, submitOrderRefund,
  type CommandTransport, type OrderRefundOutcome, type PosRefund, type PosRefundCollection,
} from '@tallyui/pos';
import type { AppT } from './app-strings';
import { orderStateLabel } from './order-history';
import { recoveringRefundTransport, type RefundReaders, type RefundVersion } from './refund-versions';

export type RefundTill = { sessionId: string; registerId: string; deviceId: string; cashierRef: string; cashierCheckId?: string };
export type RefundDraft = { quantities: Readonly<Record<string, number>>; reason: string; restock: boolean; shippingMinor?: number; adjustmentMinor?: number };
type RefundAmounts = Pick<RefundDraft, 'quantities' | 'shippingMinor' | 'adjustmentMinor'>;

export type RefundDiscount = { id: string; priceWithTax: number };
/** fetchTillDiscounts reads the ids of the order's TALLY-DISCOUNT surcharges. */
export type TillOrder = VendureOrder & { tallyDiscounts?: RefundDiscount[] };
// The plugin's TALLY_DISCOUNT_SKU (packages/vendure-plugin/src/service/constants.ts): the surcharge of a till line discount.
export const TALLY_DISCOUNT_SKU = 'TALLY-DISCOUNT';
// The plugin's TALLY_ROUNDING_SKU (packages/vendure-plugin/src/service/constants.ts): the "POS rounding" bridge.
export const TALLY_ROUNDING_SKU = 'TALLY-ROUNDING';
// The plugin's TALLY_CASH_ROUNDING_SKU (packages/vendure-plugin/src/service/constants.ts): a cash leg's rounding (ADR-094).
export const TALLY_CASH_ROUNDING_SKU = 'TALLY-CASH-ROUNDING';

/** The order's TALLY-DISCOUNT surcharges with their ids; [] for no order. */
export async function fetchTillDiscounts(context: SyncContext, orderId: string): Promise<RefundDiscount[]> {
  const query = `query TillDiscounts($id: ID!) { order(id: $id) { surcharges { id sku priceWithTax } } }`;
  const response = await fetch(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query, variables: { id: orderId } }),
  });
  if (response.status === 401 || response.status === 403) throw new ConnectorUnauthorizedError(`Vendure API error: ${response.status}`, response.status);
  if (!response.ok) throw new Error(`Vendure API error: ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) throw body.errors[0].extensions?.code === 'FORBIDDEN' ? new ConnectorUnauthorizedError(body.errors[0].message, 403) : new Error(body.errors[0].message);
  const surcharges: { id: string; sku: string; priceWithTax: number }[] = body.data.order?.surcharges ?? [];
  return surcharges.filter(item => item.sku === TALLY_DISCOUNT_SKU).map(({ id, priceWithTax }) => ({ id, priceWithTax }));
}

export type RefundMoney = { lines: Readonly<Record<string, number>>; surcharges: readonly number[]; discounts: readonly number[] };

function discountSurchargeIndex(order: TillOrder, discount: RefundDiscount): number {
  return order.surcharges.findIndex(item => item.sku === TALLY_DISCOUNT_SKU && item.priceWithTax === discount.priceWithTax);
}

export function refundOrderMatches(order: TillOrder): boolean {
  return (order.tallyDiscounts ?? []).every(discount => discountSurchargeIndex(order, discount) >= 0);
}

/** The refund's figures in ISO minor units, read through the connector's mapping, never converted here. */
export function refundMoney(order: TillOrder, precision: number): RefundMoney {
  // pricesIncludeTax only labels the result.
  const store = toVendureStoreOrder(order, false, precision);
  // #1433: the store's count has the line totals that go with its quantities.
  const counted = order.refundItemsLeft && vendureOrderToIso(order, precision).refundItemsLeft;
  const lines = Object.fromEntries(counted?.map(row => [row.orderLineId, row.lineTotalWithTax])
    ?? store.lines.map(line => [line.id, line.totalMinor + line.taxMinor]));
  const surcharges = store.fees.map(fee => fee.totalMinor + fee.taxMinor);
  const discounts = (order.tallyDiscounts ?? []).map(discount => {
    const index = discountSurchargeIndex(order, discount);
    if (index < 0) throw new Error(`Discount ${discount.id} is not on the order`);
    return surcharges[index];
  });
  return { lines, surcharges, discounts };
}

/** Each line's total for a refund, after its till discount where the plugin's lineTotalsForRefund (#460) places one. */
export function refundLineTotals(order: TillOrder, quantities: RefundDraft['quantities'], precision: number): Record<string, number> {
  const money = refundMoney(order, precision);
  const lines = vendureRefundable(order).lines;
  const totals = Object.fromEntries(lines.map(line => [line.orderLineId, money.lines[line.orderLineId]]));
  const discounts = order.tallyDiscounts ?? [];
  if (!discounts.length) return totals;
  // The discount's share for the items the line still has; one given on 0 items leaves the line as it is.
  const discounted = (line: (typeof lines)[number], discount: number) => line.discountQuantity === 0 ? totals[line.orderLineId]
    : vendureDiscountedLineTotal({ ...line, lineTotalWithTax: totals[line.orderLineId] }, discount);
  let links: unknown;
  try { links = JSON.parse(order.customFields?.tallySnapshot ?? '').lineDiscounts; } catch { /* unparsable: unlinked */ }
  if (typeof links === 'object' && links !== null && !Array.isArray(links)) {
    const linked = Object.entries(links).map(([lineId, id]) => [lineId, discounts.find(item => item.id === String(id))] as const);
    // A missing or unlinked discount: the plugin refuses (discount_unlinked), so undiscounted, and the till shows that answer.
    if (linked.some(([, discount]) => !discount) || discounts.some(discount => !linked.some(([, item]) => item === discount))) return totals;
    for (const [lineId, discount] of linked) {
      const line = lines.find(line => line.orderLineId === lineId);
      if (line) totals[lineId] = discounted(line, money.discounts[discounts.indexOf(discount!)]);
    }
    return totals;
  }
  const sum = money.discounts.reduce((total, discount) => total + discount, 0);
  // Unlinked: the one line, or everything left with no earlier refund by line on the highest refunded line id; else undiscounted.
  if (lines.length === 1) return { [lines[0].orderLineId]: discounted(lines[0], sum) };
  const whole = lines.every(line => line.refundedQuantity === 0 && (quantities[line.orderLineId] ?? 0) === line.refundableQuantity);
  const last = !whole ? undefined : lines.map(line => line.orderLineId)
    .filter(id => (quantities[id] ?? 0) > 0).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
  return last === undefined ? totals : { ...totals, [last]: totals[last] + sum };
}

export function takesEverythingLeft(order: TillOrder, quantities: RefundDraft['quantities']): boolean {
  return Object.values(quantities).some(quantity => quantity > 0)
    && vendureRefundable(order).lines.every(line => (quantities[line.orderLineId] ?? 0) === line.refundableQuantity);
}

/** #578 (desk 2026-12-16): an earlier Refund of the order that is not Failed already returned its rounding
 * (metadata.tallyRoundingMinor, or tallyCashRoundingMinor on refunds made before it), as the plugin's roundingReturned. */
export function roundingReturned(order: TillOrder): boolean {
  return (order.payments ?? []).flatMap(payment => payment.refunds ?? []).some(refund => {
    const metadata = refund.metadata as Record<string, unknown> | null | undefined;
    return refund.state !== 'Failed' && [metadata?.tallyRoundingMinor, metadata?.tallyCashRoundingMinor].some(minor => typeof minor === 'number' && minor !== 0);
  });
}

function roundingGoes(order: TillOrder, quantities: RefundDraft['quantities']): boolean {
  return takesEverythingLeft(order, quantities) && !roundingReturned(order);
}

/** Sum the order's cash rounding surcharges in ISO minor units. */
export function saleCashRoundingMinor(order: TillOrder, precision: number): number {
  const money = refundMoney(order, precision);
  return order.surcharges.reduce((sum, surcharge, index) => sum + (surcharge.sku === TALLY_CASH_ROUNDING_SKU ? money.surcharges[index] : 0), 0);
}

/** Version 4 confirms refunds found in Stripe with or without a cashier's check id. Version 3 only adds that id. */
export function refundVersion(capabilities: ServerCapabilities | undefined, cashierCheckId?: string): RefundVersion {
  if ((capabilities?.orderRefund ?? 0) >= 5) return 5;
  if ((capabilities?.orderRefund ?? 0) >= 4) return 4;
  if (cashierCheckId && (capabilities?.orderRefund ?? 0) >= 3) return 3;
  return (capabilities?.orderRefund ?? 0) >= 2 ? 2 : 1;
}

/** Sum of vendureLineRefundWithTax over the lines with a quantity above 0; quantities are by order line id. */
export function refundTotalMinor(order: TillOrder, quantities: RefundDraft['quantities'], precision: number): number {
  const totals = refundLineTotals(order, quantities, precision);
  let total = 0;
  for (const line of vendureRefundable(order).lines) {
    const quantity = quantities[line.orderLineId] ?? 0;
    // The plugin's own line-share rule, so partial refunds add up to the line and never trip amount_mismatch.
    if (quantity > 0) total += vendureLineRefundWithTax({ ...line, lineTotalWithTax: totals[line.orderLineId] }, quantity);
  }
  // The plugin's roundingForRefund adds the bridge and the cash rounding only when this refund takes everything left on the lines, unless an earlier refund already returned it (#578).
  if (roundingGoes(order, quantities)) {
    const money = refundMoney(order, precision);
    total += order.surcharges.reduce((sum, surcharge, index) => sum + (surcharge.sku === TALLY_ROUNDING_SKU || surcharge.sku === TALLY_CASH_ROUNDING_SKU
      ? money.surcharges[index] : 0), 0);
  }
  return total;
}

/** The plugin's isTender (packages/vendure-plugin/src/service/refund.service.ts): a payment made at the till, whatever its method is now. */
const isTillPayment = (payment: NonNullable<TillOrder['payments']>[number]) => Boolean((payment.metadata as { tender?: unknown } | null | undefined)?.tender);

/** In store units. */
function moneyLeft(order: TillOrder, atTill: boolean): number {
  const payments = (order.payments ?? []).filter(payment => isTillPayment(payment) === atTill);
  return vendureRefundable({ ...order, payments }).moneyWithTax;
}

function moneyLeftMinor(order: TillOrder, precision: number, atTill: boolean): number {
  return toIsoMinor(moneyLeft(order, atTill), precision, minorUnitDigits(order.currencyCode));
}

/** As the store: shipping counts the refunds of every payment, money only the till's own payments. */
export function refundLimits(order: TillOrder, precision: number): { shippingMinor: number; moneyMinor: number } {
  const { shippingWithTax } = vendureRefundable(order);
  return { shippingMinor: toIsoMinor(shippingWithTax, precision, minorUnitDigits(order.currencyCode)), moneyMinor: moneyLeftMinor(order, precision, true) };
}

/** The most the store pays without items. Money is rounded down: rounded to the nearest it can be a yen the store does not have (#1468). */
export function refundPayable(order: TillOrder, precision: number): { amountMinor: number; shippingMinor: number } {
  const limits = refundLimits(order, precision);
  const money = moneyLeft(order, true);
  const digits = minorUnitDigits(order.currencyCode);
  const amountMinor = precision > digits ? Math.floor(money / 10 ** (precision - digits)) : limits.moneyMinor;
  // The rounded figure is sent as all of the shipping, so when that does not fit the most is one less.
  const shippingMinor = vendureRefundable(order).shippingWithTax <= money ? limits.shippingMinor
    : Math.max(0, Math.min(amountMinor, limits.shippingMinor - 1));
  return { amountMinor, shippingMinor };
}

/** What is left on the settled payments that were not made at the till: only the store's dashboard refunds it. */
export function moneyElsewhereMinor(order: TillOrder, precision: number): number {
  return moneyLeftMinor(order, precision, false);
}

export function draftTotalMinor(order: TillOrder, draft: RefundAmounts, precision: number): number {
  return refundTotalMinor(order, draft.quantities, precision) + (draft.shippingMinor ?? 0) + (draft.adjustmentMinor ?? 0);
}

export function refundDraftProblem(order: TillOrder, draft: RefundAmounts, precision: number): 'empty' | 'shipping' | 'too_little' | 'too_much' | null {
  const { quantities, shippingMinor = 0, adjustmentMinor = 0 } = draft;
  const count = Object.values(quantities).filter(quantity => quantity > 0).length;
  if (!count && !shippingMinor && !adjustmentMinor) return 'empty';
  const limits = refundLimits(order, precision);
  if (shippingMinor < 0 || shippingMinor > limits.shippingMinor) return 'shipping';
  const total = draftTotalMinor(order, draft, precision);
  if (total <= 0) return shippingMinor || adjustmentMinor ? 'too_little' : null;
  const digits = minorUnitDigits(order.currencyCode);
  if (!count && precision > digits) {
    // Without items the store's own total is known (vendureRefundToStore): all of the shipping goes unrounded, the rest times the factor.
    const factor = 10 ** (precision - digits);
    const shipping = shippingMinor > 0 && shippingMinor === limits.shippingMinor ? vendureRefundable(order).shippingWithTax : shippingMinor * factor;
    return shipping + adjustmentMinor * factor > moneyLeft(order, true) ? 'too_much' : null;
  }
  // The wire carries the store's recomputed total, and per line the till's share can be up to 2 yen off it (a store finer than the
  // currency) or one store unit of 10 fils (a dinar kept at 2 digits). Without items there is no slack: these stores' money is exact in the currency.
  const slack = precision === digits || !count ? 0 : precision > digits ? 2 * count + 1 : (count + 1) * 10 ** (digits - precision);
  return total > limits.moneyMinor + slack ? 'too_much' : null;
}

/** The ids of every refund on the order, over all its payments and in any state. */
export function orderRefundIds(order: TillOrder): string[] {
  return (order.payments ?? []).flatMap(payment => payment.refunds.map(refund => refund.id));
}

/** Whether the order has a refund that is not in `seen`. One found at Stripe is left out, as in the store's own check (foundAtStripe in
 * the plugin's refund.service.ts): the store asks about it itself, and refunds nothing until the cashier has confirmed it. */
export function hasUnseenRefund(order: TillOrder, seen: readonly string[]): boolean {
  return (order.payments ?? []).flatMap(payment => payment.refunds).some(refund => !seen.includes(refund.id)
    && (refund.state === 'Failed' || (refund.metadata as Record<string, unknown> | null | undefined)?.tallyFoundAtStripe === undefined));
}

/** Take refund ids from the sheet because the wire's later order read may include another till's refund (#1495). */
export function buildRefundEnvelope(order: TillOrder, draft: RefundDraft, till: RefundTill, precision: number,
  ids?: { id?: string; clientRefundId?: string; now?: string }, version: RefundVersion = 1): OrderRefundEnvelope {
  const id = ids?.id ?? mintUuid();
  const clientRefundId = ids?.clientRefundId ?? mintUuid();
  const now = ids?.now ?? new Date().toISOString();
  const clientOrderId = order.customFields?.tallyClientOrderId;
  const cashRoundingMinor = version >= 2 && roundingGoes(order, draft.quantities) ? saleCashRoundingMinor(order, precision) : 0;
  const payload: OrderRefundPayload = {
    clientRefundId, orderId: order.id,
    // Left out, never undefined or null, for an order without one: the plugin checks it against the order's when sent.
    ...(clientOrderId ? { clientOrderId } : {}),
    lines: order.lines
      .filter((line) => (draft.quantities[line.id] ?? 0) > 0)
      .map((line) => ({ orderLineId: line.id, quantity: draft.quantities[line.id], restock: draft.restock })),
    shippingMinor: draft.shippingMinor ?? 0, adjustmentMinor: draft.adjustmentMinor ?? 0,
    ...(cashRoundingMinor !== 0 ? { cashRoundingMinor } : {}),
    totalMinor: draftTotalMinor(order, draft, precision),
    destination: 'original_method',
    reason: draft.reason.trim(),
    registerId: till.registerId, sessionId: till.sessionId, cashierRef: till.cashierRef,
    ...(version >= 3 && till.cashierCheckId ? { cashierCheckId: till.cashierCheckId } : {}),
    ...(version >= 5 ? { seenRefundIds: orderRefundIds(order) } : {}),
    createdAt: now,
  };
  return { id, type: 'order.refund', version: version as OrderRefundEnvelope['version'], payload, createdAt: now, deviceId: till.deviceId, attempt: 1 };
}

/** Build time only, never on a resend. */
export async function refundWire(context: SyncContext, envelope: OrderRefundEnvelope, money: { precision: number; currency: string }): Promise<OrderRefundWire | undefined> {
  const wire = await vendureRefundToStore(context, envelope.payload, money);
  return Object.is(wire, envelope.payload) ? undefined : wire;
}

export type RefundCorrection = { envelope: OrderRefundEnvelope; fromMinor: number; toMinor: number };

/** Adopt the store's figure, never sent until the cashier confirms (desk 2026-11-30). */
export function correctedRefund(envelope: OrderRefundEnvelope, outcome: OrderRefundOutcome,
  ids?: { id?: string; clientRefundId?: string; now?: string }): RefundCorrection | null {
  if (envelope.version === 1 || outcome.kind !== 'rejected' || outcome.error.code !== 'amount_mismatch') return null;
  // The store's rounding is off the currency's grid (the connector removed expectedRoundingMinor, #1004): the till shows the
  // rejection and never offers or sends a correction.
  if (outcome.error.data?.expectedRoundingOffGrid === true) return null;
  const expected = outcome.error.data?.expectedRoundingMinor;
  const { cashRoundingMinor: sent = 0, ...rest } = envelope.payload;
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected === sent) return null;
  const fromMinor = rest.totalMinor;
  const toMinor = fromMinor - sent + expected;
  const createdAt = ids?.now ?? new Date().toISOString();
  const payload = { ...rest, clientRefundId: ids?.clientRefundId ?? mintUuid(), createdAt, totalMinor: toMinor,
    ...(expected !== 0 ? { cashRoundingMinor: expected } : {}) };
  return { fromMinor, toMinor, envelope: { ...envelope, id: ids?.id ?? mintUuid(), attempt: 1, createdAt, payload } };
}

/** ADR 0015 decision 6: the refund the cashier may confirm after the store named what was already refunded in Stripe. Never sent until then. */
export function confirmedRefund(envelope: OrderRefundEnvelope, outcome: OrderRefundOutcome,
  ids?: { id?: string; clientRefundId?: string; now?: string }): (RefundCorrection & { foundRefundsMinor: number }) | null {
  if (envelope.version < 4 || outcome.kind !== 'rejected' || outcome.error.code !== 'found_refunds_unconfirmed') return null;
  const foundRefundsMinor = outcome.error.data?.foundRefundsMinor;
  if (typeof foundRefundsMinor !== 'number' || !Number.isSafeInteger(foundRefundsMinor) || foundRefundsMinor <= 0) return null;
  const createdAt = ids?.now ?? new Date().toISOString();
  const payload = { ...envelope.payload, clientRefundId: ids?.clientRefundId ?? mintUuid(), createdAt, foundRefundsMinor };
  return { foundRefundsMinor, fromMinor: payload.totalMinor, toMinor: payload.totalMinor,
    envelope: { ...envelope, id: ids?.id ?? mintUuid(), attempt: 1, createdAt, payload } };
}

export function refundCorrectionText(fromMinor: number, toMinor: number, currency: string, t: AppT): string {
  const from = formatMoney({ amount: fromMinor, currency }) ?? '';
  const to = formatMoney({ amount: toMinor, currency }) ?? '';
  return t('vendurepos.till_refund.correction', { to, from });
}

export function refundCorrectionButtonText(toMinor: number, currency: string, t: AppT): string {
  return t('vendurepos.till_refund.correction_button', { amount: formatMoney({ amount: toMinor, currency }) ?? '' });
}

/** The order's refund still waiting for an answer, if any: the form offers only "Send again" for it. */
export async function pendingRefund(refunds: PosRefundCollection, orderId: string): Promise<PosRefund | null> {
  const doc = await refunds.findOne({ selector: { orderId, status: 'pending' } }).exec();
  // The same data as toJSON(), typed as the PosRefund submitOrderRefund returns rather than deep-readonly.
  return doc ? doc.toMutableJSON() : null;
}

/** #1328: a leg of a refund recorded after its session closed that was paid only then, by Stripe or by the till. */
type PaidNow = { refundId: string; method?: unknown; by?: unknown };
export type RefundAttempt =
  | { kind: 'answered'; outcome: OrderRefundOutcome; record: PosRefund; paidNow?: PaidNow[] }
  | { kind: 'pending'; record: PosRefund }
  // #525: the till's own refusal; nothing stored, nothing sent.
  | { kind: 'not_sent'; code: 'rounding_exceeds_rest' };
// A caller without readers cannot learn what a resend did, so it never answers "Nothing was refunded" to one.
const NO_READERS: RefundReaders = {
  readVersion: async () => undefined,
  readRefund: async () => { throw new Error('No reader for the refund'); },
};
/** How long storing the store's answer on the till may take: a write stuck in its storage never ends by itself (#1510). */
export const REFUND_WRITE_TIMEOUT_MS = 20_000;
/**
 * submitOrderRefund at the version the store speaks (#1297), with RefundAnswerPendingError as { kind: 'pending' }; any other error is rethrown.
 * `openSessionId` names the till's register session as the store's answer arrives (#595): TallyUI counts an applied refund there,
 * since a cash refund is paid from that drawer. Without it the refund counts in the session it was made in.
 */
export async function sendTillRefund(refunds: PosRefundCollection, transport: CommandTransport<OrderRefundEnvelope>,
  envelope: OrderRefundEnvelope, wire?: OrderRefundWire, readers = NO_READERS, openSessionId?: () => string | undefined): Promise<RefundAttempt> {
  // #525, desk ruling 2026-11-26: a total below 0 is the order's negative rounding taking more than the lines left
  // (shipping still on the order). The till never sends it; the plugin's invalid_payload stays the backstop.
  if (envelope.payload.totalMinor < 0) return { kind: 'not_sent', code: 'rounding_exceeds_rest' };
  // Read before submitOrderRefund writes the record: a pending one means an earlier press may have reached the store.
  const stored = await refunds.findOne(envelope.payload.clientRefundId).exec();
  const resent = stored?.status === 'pending' && stored.commandId === envelope.id;
  // #1328: TallyUI's parser drops afterClose, so it is read here from the raw answer.
  let paidNow: PaidNow[] | undefined;
  const reading: typeof transport = { send: async envelopes => {
    const answer = await transport.send(envelopes);
    for (const result of answer.kind === 'results' ? answer.results : []) {
      const entries = (result.refund as { afterClose?: { paidNow?: unknown } } | undefined)?.afterClose?.paidNow;
      if (result.id !== envelope.id || !Array.isArray(entries)) continue;
      const named = entries.filter(entry => typeof entry?.refundId === 'string');
      paidNow = entries.length && !named.length ? undefined : named;
    }
    return answer;
  } };
  const recovering = recoveringRefundTransport(reading, { ...readers, resent });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let giveUp!: () => void;
  const tooLate = new Promise<never>((_, reject) => { giveUp = () => reject(new Error("The store's answer to the refund could not be stored in time")); });
  // The clock starts once the store is done: a slow store must never end a send early.
  const timed: typeof transport = { send: envelopes => recovering.send(envelopes).finally(() => { timer = setTimeout(giveUp, REFUND_WRITE_TIMEOUT_MS); }) };
  try {
    const { outcome, record } = await Promise.race([tooLate, submitOrderRefund({ refunds, transport: timed, envelope, ...(wire ? { wire } : {}),
      ...(openSessionId ? { openSessionId } : {}) })]);
    return { kind: 'answered', outcome, record, ...(outcome.kind === 'applied' && paidNow ? { paidNow } : {}) };
  } catch (error) {
    if (error instanceof RefundAnswerPendingError) return { kind: 'pending', record: error.record };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export type RefundDoubt = { orderId: string; totalMinor: number; givenUpMinor: number };
export function refundDoubt(attempt: RefundAttempt): RefundDoubt | null {
  if (attempt.kind !== 'answered' || attempt.outcome.kind !== 'rejected' || attempt.outcome.error.code !== 'refund_approval_required') return null;
  const { wire, payload } = attempt.record.envelope;
  const totalMinor = (wire ?? payload).totalMinor;
  const givenUpMinor = attempt.outcome.error.data?.givenUpMinor;
  if (typeof totalMinor !== 'number' || !Number.isSafeInteger(totalMinor) || totalMinor <= 0
    || typeof givenUpMinor !== 'number' || !Number.isSafeInteger(givenUpMinor) || givenUpMinor <= 0) return null;
  return { orderId: payload.orderId, totalMinor, givenUpMinor };
}

export type RefundMessage = { text: string; sendAgain: boolean; signInAgain: boolean; done: boolean; doubt?: RefundDoubt; notSent?: boolean };

/** The till refuses below 0 (#525) and the plugin refuses 0 (#469), so show the rounding-exceeds text straight away. */
export function refundAnswer(envelope: OrderRefundEnvelope, attempt: RefundAttempt, currency: string, t: AppT, precision = minorUnitDigits(currency)):
  { message: RefundMessage; correction: RefundCorrection | null } {
  const corrected = attempt.kind === 'answered' ? correctedRefund(envelope, attempt.outcome) : null;
  if (!corrected) {
    const confirmed = attempt.kind === 'answered' ? confirmedRefund(envelope, attempt.outcome) : null;
    if (!confirmed) return { message: refundMessage(attempt, currency, t, precision), correction: null };
    const { foundRefundsMinor, ...correction } = confirmed;
    const found = toIsoMinor(foundRefundsMinor, precision, minorUnitDigits(currency));
    const text = t('vendurepos.till_refund.found_question', { found: formatMoney({ amount: found, currency }) ?? '',
      amount: formatMoney({ amount: correction.toMinor, currency }) ?? '' });
    return { message: { text, sendAgain: false, signInAgain: false, done: false }, correction };
  }
  const correction = corrected.toMinor > 0 ? corrected : null;
  const text = correction ? refundCorrectionText(correction.fromMinor, correction.toMinor, currency, t) : t('vendurepos.till_refund.rounding_exceeds');
  return { message: { text, sendAgain: false, signInAgain: false, done: false }, correction };
}

/** #1326, #1327: the store's message names the money that Stripe already holds for the refund; any other reason gets TallyUI's line. */
function needsAdminLine(reason: string, detail: string | undefined, t: AppT): string {
  return reason === 'held_at_stripe' ? t('vendurepos.till_refund.held_at_stripe', { detail: detail ?? '' }).trim() : refundNeedsAdminLine(reason);
}
/** The reason and message of a record TallyUI parked needs_admin, or null for any other record. */
export function heldRefund(record: PosRefund): { reason: string; message: string } | null {
  if (record.status !== 'pending' || record.error?.code !== 'needs_admin') return null;
  const reason = record.error.data?.reason;
  return { reason: typeof reason === 'string' ? reason : '', message: record.error.message };
}
function parkedNeedsAdminLine(record: PosRefund, t: AppT): string | null {
  const held = heldRefund(record);
  return held ? needsAdminLine(held.reason, held.message, t) : null;
}

/** Distinguish Pending card refunds from amounts already refunded (#610). */
export function refundAppliedText(refund: OrderRefundResult, currency: string, t: AppT): string {
  const pendingMinor = refund.refunds.reduce((sum, leg) => leg.state === 'Pending' ? sum + leg.totalMinor : sum, 0);
  const money = (amount: number) => formatMoney({ amount, currency }) ?? '';
  if (pendingMinor === 0) return t('vendurepos.till_refund.applied', { amount: money(refund.totalMinor) });
  if (pendingMinor >= refund.totalMinor) return t('vendurepos.till_refund.in_progress', { amount: money(pendingMinor) });
  return t('vendurepos.till_refund.applied_in_progress', { refunded: money(refund.totalMinor - pendingMinor), pending: money(pendingMinor) });
}

/** #1328: what the till still pays for a refund recorded after its session closed. */
function afterCloseText(refund: OrderRefundResult, paidNow: PaidNow[], currency: string, t: AppT): string {
  const sum = (legs: PaidNow[]) => refund.refunds.reduce((total, leg) => legs.some(paid => paid.refundId === leg.id) ? total + leg.totalMinor : total, 0);
  const money = (amount: number) => formatMoney({ amount, currency }) ?? '';
  const till = paidNow.filter(paid => paid.by === 'till');
  const cash = sum(till.filter(paid => paid.method === 'cash'));
  const other = sum(till.filter(paid => paid.method !== 'cash'));
  return [t('vendurepos.till_refund.after_close'),
    ...(cash > 0 ? [t('vendurepos.till_refund.after_close_cash', { amount: money(cash) })] : []),
    ...(other > 0 ? [t('vendurepos.till_refund.after_close_not_cash', { amount: money(other) })] : []),
    ...(cash > 0 || other > 0 ? [] : [t('vendurepos.till_refund.after_close_none')])].join(' ');
}

/** The cashier's words for a refund attempt, with what the form offers next. */
export function refundMessage(attempt: RefundAttempt, currency: string, t: AppT, precision = minorUnitDigits(currency)): RefundMessage {
  const message = (text: string, flags: Partial<Omit<RefundMessage, 'text'>> = {}): RefundMessage =>
    ({ text, sendAgain: false, signInAgain: false, done: false, ...flags });
  if (attempt.kind === 'not_sent') return message(t('vendurepos.till_refund.rounding_exceeds'));
  const parked = parkedNeedsAdminLine(attempt.record, t);
  if (attempt.kind === 'pending') return message(parked ?? t('vendurepos.till_refund.pending'), { sendAgain: true });
  const { outcome } = attempt;
  switch (outcome.kind) {
    case 'applied':
      return message(`${refundAppliedText(outcome.refund, currency, t)}${attempt.paidNow ? ` ${afterCloseText(outcome.refund, attempt.paidNow, currency, t)}` : ''}`, { done: true });
    case 'rejected': {
      const { error } = outcome;
      if (error.data?.stripeCheck === 'payment_unknown') return message(t('vendurepos.till_refund.payment_unknown'));
      switch (error.code) {
        case 'released_by_manager': return message(t('vendurepos.till_refund.ended_by_manager'));
        case 'refund_approval_required': {
          const doubt = refundDoubt(attempt);
          if (!doubt) return message(t('vendurepos.till_refund.refused_code', { code: error.code }));
          const amount = toIsoMinor(doubt.givenUpMinor, precision, minorUnitDigits(currency));
          return message(t('vendurepos.till_refund.approval_required', { amount: formatMoney({ amount, currency }) ?? '' }), { doubt });
        }
        case 'found_refunds_unconfirmed':
          return message(error.data?.foundRefundsMinor === 0 ? t('vendurepos.till_refund.found_gone')
            : t('vendurepos.till_refund.refused_code', { code: error.code }));
        case 'refund_recorded': {
          const raw = error.data?.refundedMinor;
          if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
            return message(t('vendurepos.till_refund.recorded_unknown'), { done: true });
          }
          const refunded = toIsoMinor(raw, precision, minorUnitDigits(currency));
          const total = attempt.record.envelope.payload.totalMinor;
          const money = (amount: number) => formatMoney({ amount, currency }) ?? '';
          if (refunded >= total) return message(t('vendurepos.till_refund.recorded', { amount: money(refunded) }), { done: true });
          return message(t('vendurepos.till_refund.recorded_part', {
            refunded: money(refunded), amount: money(total), rest: money(total - refunded),
          }), { done: true });
        }
        case 'nothing_to_refund': return message(t('vendurepos.till_refund.nothing'));
        case 'refunds_changed': return message(t('vendurepos.till_refund.refunds_changed'));
        case 'quantity_exceeds': {
          const rows: { refundableQuantity: number; cancelled?: unknown; refundAsAmount?: true }[] = Array.isArray(error.data?.lines) ? error.data.lines : [];
          const marked = rows.filter(row => row.refundAsAmount === true);
          if (!marked.length) {
            const cancelled = rows.some(row => typeof row.cancelled === 'number' && row.cancelled > 0);
            return message(cancelled ? t('vendurepos.till_refund.quantity_cancelled') : t('vendurepos.till_refund.quantity_exceeds'));
          }
          return message(marked.some(row => row.refundableQuantity <= 0) ? t('vendurepos.till_refund.as_amount') : t('vendurepos.till_refund.check_refunds'));
        }
        case 'amount_mismatch': return message(t('vendurepos.till_refund.amount_mismatch'));
        case 'order_state': return message(t('vendurepos.till_refund.order_state', { state: orderStateLabel(String(error.data?.state ?? ''), t) }));
        case 'not_till_order': return message(t('vendurepos.till_refund.not_till_order'));
        case 'forbidden': return message(t('vendurepos.till_refund.forbidden'));
        case 'no_open_session': return message(t('vendurepos.till_refund.no_session'));
        case 'discount_unlinked': return message(t('vendurepos.till_refund.discount_unlinked'));
        case 'rounding_exceeds_rest': return message(t('vendurepos.till_refund.rounding_exceeds'));
        default: return message(t('vendurepos.till_refund.refused_code', { code: error.code }));
      }
    }
    case 'needs_admin':
      return message(needsAdminLine(outcome.reason, outcome.message, t), { sendAgain: true });
    case 'unknown':
      return message(parked ?? t('vendurepos.till_refund.unknown'), { sendAgain: true });
    case 'refused':
      if (parked) return message(parked, { sendAgain: true });
      // Still pending: the store may hold an earlier send of this envelope, so "Nothing was refunded" is not known.
      if (attempt.record.status === 'pending') return message(t('vendurepos.till_refund.unknown'), { sendAgain: true });
      return message(t('vendurepos.till_refund.refused_status', { status: outcome.status }), { sendAgain: true });
    case 'unauthorized':
      return message(t('vendurepos.till_refund.unauthorized'), { sendAgain: true, signInAgain: true });
    case 'refunded_since':
      // Our transport has no readRefundedSince, so TallyUI never gives this outcome here. Nothing was sent.
      return message(t('vendurepos.refund_sheet.failed'));
  }
}
