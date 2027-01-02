// vendurepos addition, ruling 17; to be upstreamed to @tallyui/core/server.
// Front desk ruling 17 (ADR 0002 §5): a field the command's version does not know, misspelt or from a later version,
// is an unstored invalid_payload in step 4 (after the replay read, so a stored answer wins), since a money field
// accepted and ignored (v1 `discountMinor`) would charge the full price for a sale the till discounted. The contract
// declares no free-form map inside order.create.
import { COUNT_NOTE_MAX_CODE_POINTS } from '../vendored/count-note';
import { MAX_SHIPPING_LINES, type TaxExemptSupport } from './constants';
import { tillClockAtSale } from './till-clock';

type Fields = Record<string, number>;
// Each field with the version that introduced it, from src/vendored/commands.ts (`locationId`, declared unversioned, is refused below).
const since = (version: number, names: string): Fields => Object.fromEntries(names.split(' ').map(name => [name, version]));
const ENVELOPE = since(1, 'id type version createdAt deviceId attempt payload');

export function refundEnvelopeStrictErrors(command: Record<string, unknown>, version: number): string[] {
  return Object.keys(command).filter(key => !Object.hasOwn(ENVELOPE, key)).slice(0, 10)
    .map(key => `envelope.${key}: unknown field in order.refund version ${version}`);
}

const PAYLOAD = {
  ...since(1, 'clientOrderId createdAt currency pricesIncludeTax lines subtotalMinor taxMinor totalMinor payments customer registerId cashierRef locationId'),
  discountMinor: 2, ...since(3, 'display taxByRate sessionId'), ...since(5, 'fees shipping'), ...since(6, 'coupons'), note: 7, taxAddress: 8,
  cashRoundings: 1, taxExempt: 1, meta: 12, taxExemptReason: 13, cashierCheckId: 15,
};
const LINE = { ...since(1, 'clientLineId variantId title quantity unitPriceMinor taxInclusive'), discountMinor: 2, custom: 5,
  ...since(6, 'regularUnitPriceMinor attributes anyAttributes'), sku: 12 };
const FEE = since(1, 'clientFeeId name amountMinor amountIncludesTax taxStatus taxClass taxMinor');
const SHIPPING = since(1, 'clientShippingId name methodId amountMinor amountIncludesTax taxStatus taxClass taxMinor');
const LINE_CUSTOM = { ...since(1, 'name sku taxClass taxStatus'), ...since(14, 'virtual downloadable') };
const PAYMENT = { ...since(1, 'clientPaymentId method amountMinor tenderedMinor changeMinor reference'), methodId: 10, sessionId: 17 };
// TallyUI ADR-094: core has no version gate on cashRoundings, so it is accepted at every version.
const CASH_ROUNDING = since(1, 'paymentId minor');
const CUSTOMER = { email: 1, customerId: 3, billing: 8, shipping: 8, taxIds: 12 };
const TAX_EXEMPT_REASON = since(13, 'text certificateId');
// v11 (5.2a): the fields of customer.billing and customer.shipping, declared with the addresses at version 8.
const ADDRESS = since(8, 'firstName lastName company address1 address2 city state postcode country phone');
const COUPON = { ...since(6, 'code couponId discountMinor discountTaxMinor'), lines: 9 };
const COUPON_LINE = since(9, 'clientLineId discountMinor discountTaxMinor');
const DISPLAY_COUPON = since(6, 'code amountMinor');
// Inside v3's `display` and `taxByRate` (their parents carry the version).
const DISPLAY = { ...since(1, 'currency exponent taxInclusive subtotalMinor discountMinor taxMinor totalMinor orderDiscountMinor lines'), fees: 5, shipping: 5, coupons: 6 };
const DISPLAY_FEE = since(1, 'clientFeeId amountMinor');
const DISPLAY_SHIPPING = since(1, 'clientShippingId amountMinor');
const DISPLAY_LINE = since(1, 'clientLineId amountMinor discounts');
const DISPLAY_DISCOUNT = since(1, 'discountId label amountMinor');
const TAX_RATE = since(1, 'ratePpm code netMinor taxMinor grossMinor');

/** Fields the command's version does not know, by full path, e.g. 'lines[2].discountMinr: unknown field in
 * order.create version 1' or 'discountMinor: requires order.create version 2, command is version 1'; [] when none.
 * Payload paths are relative to the payload, as in payloadShapeErrors; envelope fields read `envelope.<field>`. */
export function strictShapeErrors(command: Record<string, unknown>, version: number, supported: TaxExemptSupport): string[] {
  const errors: string[] = [];
  const full = () => errors.length >= 10; // The cap, for every push.
  const check = (value: unknown, fields: Fields, path: string): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    for (const key of Object.keys(value)) {
      const at = path ? `${path}.${key}` : key;
      const first = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (full()) break;
      if (first === undefined) errors.push(`${at}: unknown field in order.create version ${version}`);
      else if (first > version) errors.push(`${at}: requires order.create version ${first}, command is version ${version}`);
    }
    return true;
  };
  const each = (items: unknown, fields: Fields, path: string, then?: (item: Record<string, unknown>, at: string) => void) =>
    (Array.isArray(items) ? items : []).forEach((item, index) => {
      if (check(item, fields, `${path}[${index}]`)) then?.(item, `${path}[${index}]`);
    });
  check(command, ENVELOPE, 'envelope');
  const payload = command.payload;
  if (!check(payload, PAYLOAD, '')) return errors;
  // Front desk ruling 19: an instruction field, refused in every version until it is honoured: vendurepos/app#35
  // (ADR 0002 "Stock", §5).
  if (Object.hasOwn(payload, 'locationId') && !full()) errors.push('payload.locationId: not supported by this server yet');
  // P2.11a: Any picks (order.create 6) are refused until this server honours them; v6's regular prices and
  // line attributes are display only (value-ranges.ts checks them, nothing reads them), so no amount depends on them.
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  const unsupported = (path: string) => { if (!full()) errors.push(`${path}: not supported by this server`); };
  if (Object.hasOwn(payload, 'taxExempt')) {
    if (!supported.taxExempt) unsupported('taxExempt');
    if (payload.taxExempt === true && supported.taxExempt && supported.taxExemptReason === 'required' && !Object.hasOwn(payload, 'taxExemptReason') && !full()) {
      errors.push('taxExemptReason: required on a tax-exempt sale by this server (order.create 13)');
    }
    if (Object.hasOwn(payload, 'coupons') && !supported.taxExemptCoupons) unsupported('taxExempt with coupons');
  }
  (Array.isArray(payload.lines) ? payload.lines : []).forEach((line, index) => {
    if (isObject(line) && Object.hasOwn(line, 'anyAttributes')) unsupported(`lines[${index}].anyAttributes`);
    if (isObject(line) && Object.hasOwn(line, 'sku')) unsupported(`lines[${index}].sku`);
  });
  // 3.2a-1: v8's tax address is refused until this server honours it; the customer addresses are refused before 11 and
  // honoured from 11 (5.2a), each checked field by field.
  if (Object.hasOwn(payload, 'taxAddress')) unsupported('taxAddress');
  if (Object.hasOwn(payload, 'meta') && !tillClockAtSale({ type: command.type as string, version, payload })) unsupported('meta');
  if (isObject(payload.customer) && Object.hasOwn(payload.customer, 'taxIds')) unsupported('customer.taxIds');
  check(payload.taxExemptReason, TAX_EXEMPT_REASON, 'taxExemptReason');
  for (const field of ['billing', 'shipping']) {
    if (!isObject(payload.customer) || !Object.hasOwn(payload.customer, field)) continue;
    if (version >= 11) check(payload.customer[field], ADDRESS, `customer.${field}`);
    else unsupported(`customer.${field}`);
  }
  each(payload.lines, LINE, 'lines', (line, at) => check(line.custom, LINE_CUSTOM, `${at}.custom`));
  each(payload.fees, FEE, 'fees');
  each(payload.shipping, SHIPPING, 'shipping');
  each(payload.coupons, COUPON, 'coupons', (coupon, at) => each(coupon.lines, COUPON_LINE, `${at}.lines`));
  each(payload.payments, PAYMENT, 'payments');
  each(payload.cashRoundings, CASH_ROUNDING, 'cashRoundings');
  check(payload.customer, CUSTOMER, 'customer');
  if (check(payload.display, DISPLAY, 'display')) {
    each(payload.display.coupons, DISPLAY_COUPON, 'display.coupons');
    each(payload.display.lines, DISPLAY_LINE, 'display.lines', (line, at) => each(line.discounts, DISPLAY_DISCOUNT, `${at}.discounts`));
    each(payload.display.fees, DISPLAY_FEE, 'display.fees');
    each(payload.display.shipping, DISPLAY_SHIPPING, 'display.shipping');
  }
  each(payload.taxByRate, TAX_RATE, 'taxByRate');
  if (Array.isArray(payload.shipping) && payload.shipping.length > MAX_SHIPPING_LINES && !full()) {
    errors.push('shipping[1]: shipping_single: this store takes one shipping charge per order');
  }
  return errors;
}

// ADR-070 d1 for the register commands (ADR 0003), until core checks fields (TallyUI #255) and map keys (#256): each
// type's version 1 fields, and the declared maps' keys, PaymentMethodKind, both declared at version 1.
const REGISTER_PAYLOADS: Record<string, Fields> = {
  'register.session.open': { ...since(1, 'sessionId registerId storeKey businessDay openedAt openedBy expectedFloatMinor countedFloatMinor openingVarianceMinor'), ...since(2, 'deviceName supersedes') },
  'register.session.transition': since(1, 'sessionId status at counted closedBy approvedBy'),
  'register.movement.record': since(1, 'movementId sessionId type amountMinor reason createdAt createdBy'),
  'register.movement.void': since(1, 'movementId sessionId voids createdAt createdBy'),
  'register.closure.submit': { ...since(1, 'closureId sessionId registerId number businessDay openedAt closedAt closedBy approvedBy tillExpected '
    + 'counted periodSalesTotalMinor periodRefundsTotalMinor perpetualSalesTotalMinor perpetualRefundsTotalMinor unsyncedCount '
    + 'unsyncedTotalMinor softwareVersion orderIds movementIds'), ...since(3, 'approval'), ...since(4, 'openingFloat'), ...since(5, 'countNote'), ...since(7, 'refundIds heldPayments'), ...since(8, 'leftOut latePayments') },
};
const METHOD_KINDS = since(1, 'cash external');
const OPENING_FLOAT = since(4, 'countedMinor expectedMinor varianceMinor');

const MAX_SEEN_REFUND_IDS = 1000;
export function seenRefundIdsError(value: unknown): string | undefined {
  if ((Array.isArray(value) && value.length > MAX_SEEN_REFUND_IDS) || refundIdsError(value)) {
    return `seenRefundIds: expected an array of at most ${MAX_SEEN_REFUND_IDS} non-empty strings of at most 64 characters`;
  }
}

export function refundIdsError(value: unknown): string | undefined {
  if (!Array.isArray(value) || !value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 64 && !id.includes('\u0000'))) {
    return 'refundIds: expected an array of non-empty strings of at most 64 characters';
  }
}

export function heldPaymentsError(value: unknown): string | undefined {
  if (!Array.isArray(value)) return 'heldPayments: expected an array';
  const seen = new Set<string>();
  for (const [index, row] of value.entries()) {
    const path = `heldPayments[${index}]`;
    if (typeof row !== 'object' || row === null || (Object.getPrototypeOf(row) !== Object.prototype && Object.getPrototypeOf(row) !== null)
      || Object.keys(row).length !== 3 || !['clientPaymentId', 'method', 'amountMinor'].every(key => Object.hasOwn(row, key))) {
      return `${path}: expected exactly { clientPaymentId, method, amountMinor }`;
    }
    const { clientPaymentId, method, amountMinor } = row;
    if (typeof clientPaymentId !== 'string' || !clientPaymentId.length || clientPaymentId.length > 64 || clientPaymentId.includes('\u0000') || seen.has(clientPaymentId)) {
      return `${path}.clientPaymentId: expected a unique non-empty string of at most 64 characters`;
    }
    seen.add(clientPaymentId);
    if (typeof method !== 'string' || !method.length) return `${path}.method: expected a non-empty string`;
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return `${path}.amountMinor: expected a positive safe integer`;
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 64 && !value.includes('\u0000');
const hasKeys = (value: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));

function leftOutError(value: unknown): string | undefined {
  if (!isPlainObject(value) || !hasKeys(value, ['orderIds', 'paymentIds'])) return 'leftOut: expected exactly { orderIds, paymentIds }';
  for (const key of ['orderIds', 'paymentIds']) {
    const ids = value[key];
    if (!Array.isArray(ids) || !ids.every(isId) || new Set(ids).size !== ids.length) {
      return `leftOut.${key}: expected an array of unique non-empty strings of at most 64 characters`;
    }
  }
}

function latePaymentsError(value: unknown): string | undefined {
  if (!Array.isArray(value)) return 'latePayments: expected an array';
  const seen = new Set<string>();
  for (const [index, row] of value.entries()) {
    const path = `latePayments[${index}]`;
    if (!isPlainObject(row) || !hasKeys(row, ['clientOrderId', 'clientPaymentId', 'sessionId', 'state', 'amountMinor'], ['saleCount', 'taxRates'])
      || Object.hasOwn(row, 'saleCount') !== Object.hasOwn(row, 'taxRates')) {
      return `${path}: expected clientOrderId, clientPaymentId, sessionId, state, amountMinor, and saleCount with taxRates or neither`;
    }
    for (const key of ['clientOrderId', 'sessionId']) {
      if (!isId(row[key])) return `${path}.${key}: expected a non-empty string of at most 64 characters`;
    }
    const { clientPaymentId, state, amountMinor, saleCount, taxRates } = row;
    if (!isId(clientPaymentId) || seen.has(clientPaymentId)) {
      return `${path}.clientPaymentId: expected a unique non-empty string of at most 64 characters`;
    }
    seen.add(clientPaymentId);
    if (state !== 'captured' && state !== 'failed') return `${path}.state: expected captured or failed`;
    const counted = Object.hasOwn(row, 'saleCount');
    if (!Number.isSafeInteger(amountMinor) || (amountMinor === 0 && !counted)) {
      return `${path}.amountMinor: expected a safe integer, not 0 without saleCount`;
    }
    if (!counted) continue;
    if (saleCount !== 1 && saleCount !== -1) return `${path}.saleCount: expected 1 or -1`;
    if (!Array.isArray(taxRates)) return `${path}.taxRates: expected an array`;
    const bad = taxRates.findIndex(rate => !isPlainObject(rate) || !hasKeys(rate, ['ratePpm', 'netMinor', 'taxMinor'], ['code'])
      || !Number.isSafeInteger(rate.ratePpm) || (rate.ratePpm as number) < 0 || !Number.isSafeInteger(rate.netMinor) || !Number.isSafeInteger(rate.taxMinor)
      || (Object.hasOwn(rate, 'code') && (typeof rate.code !== 'string' || !rate.code.length || rate.code.includes('\u0000'))));
    if (bad !== -1) return `${path}.taxRates[${bad}]: expected { ratePpm, code?, netMinor, taxMinor }`;
  }
}

/** A register command's unknown fields and map keys by path, worded as strictShapeErrors words them, e.g.
 * 'counted.card: unknown key in register.closure.submit version 1'; [] when none. The payload's shape is already valid. */
export function registerStrictErrors(command: Record<string, unknown>, type: string, version: number): string[] {
  const errors: string[] = [];
  const check = (value: object, fields: Fields, path: string, what: string) => {
    for (const key of Object.keys(value)) {
      const at = path ? `${path}.${key}` : key;
      const first = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (errors.length >= 10) break;
      if (first === undefined) errors.push(`${at}: unknown ${what} in ${type} version ${version}`);
      else if (first > version) errors.push(`${at}: requires ${type} version ${first}, command is version ${version}`);
    }
  };
  check(command, ENVELOPE, 'envelope', 'field');
  const payload = command.payload as Record<string, object | undefined>;
  check(payload, REGISTER_PAYLOADS[type], '', 'field');
  for (const map of ['counted', 'tillExpected']) if (payload[map]) check(payload[map], METHOD_KINDS, map, 'key');
  // Register v3's opaque manager proof (ADR-082): a string, never parsed.
  const approval: unknown = payload.approval;
  if (type === 'register.closure.submit' && approval !== undefined && (typeof approval !== 'string' || !approval.length)) {
    errors.push('approval: expected a non-empty string');
  }
  const openingFloat = payload.openingFloat;
  if (type === 'register.closure.submit' && version >= 4 && openingFloat !== undefined && errors.length < 10) {
    if (typeof openingFloat !== 'object' || openingFloat === null ||
        (Object.getPrototypeOf(openingFloat) !== Object.prototype && Object.getPrototypeOf(openingFloat) !== null)) {
      errors.push('openingFloat: expected an object');
    } else {
      check(openingFloat, OPENING_FLOAT, 'openingFloat', 'field');
      const { countedMinor, expectedMinor, varianceMinor } = openingFloat as Record<string, unknown>;
      if (errors.length < 10 && (!Number.isSafeInteger(countedMinor) || (countedMinor as number) < 0))
        errors.push('openingFloat.countedMinor: expected a safe integer >= 0');
      if (errors.length < 10 && expectedMinor !== undefined && (!Number.isSafeInteger(expectedMinor) || (expectedMinor as number) < 0))
        errors.push('openingFloat.expectedMinor: expected a safe integer >= 0');
      if (errors.length < 10 && varianceMinor !== undefined && !Number.isSafeInteger(varianceMinor))
        errors.push('openingFloat.varianceMinor: expected a safe integer');
    }
  }
  const countNote: unknown = payload.countNote;
  if (type === 'register.closure.submit' && version >= 5 && countNote !== undefined && errors.length < 10 &&
      (typeof countNote !== 'string' || !countNote.trim().length || Array.from(countNote).length > COUNT_NOTE_MAX_CODE_POINTS)) {
    errors.push(`countNote: expected a non-blank string of at most ${COUNT_NOTE_MAX_CODE_POINTS} code points`);
  }
  if (type === 'register.closure.submit' && version >= 7 && payload.refundIds !== undefined && errors.length < 10) {
    const error = refundIdsError(payload.refundIds);
    if (error) errors.push(error);
  }
  if (type === 'register.closure.submit' && version >= 7 && payload.heldPayments !== undefined && errors.length < 10) {
    const error = heldPaymentsError(payload.heldPayments);
    if (error) errors.push(error);
  }
  if (type === 'register.closure.submit' && version >= 8 && payload.leftOut !== undefined && errors.length < 10) {
    const error = leftOutError(payload.leftOut);
    if (error) errors.push(error);
  }
  if (type === 'register.closure.submit' && version >= 8 && payload.latePayments !== undefined && errors.length < 10) {
    const error = latePaymentsError(payload.latePayments);
    if (error) errors.push(error);
  }
  return errors;
}
