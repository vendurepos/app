import type { OrderCreatePayload } from '../vendored/commands';
import { CASHIER_CHECK_ID_MAX_LENGTH } from './constants';

// Postgres int4: the column type of the default MoneyStrategy's money columns, of the
// tallyUnitPrice `int` custom field and of OrderLine.quantity. A larger value would fail after the
// claim instead of being refused before it (review 3).
export const MAX_INT4 = 2_147_483_647;
// Vendure's default varchar length for the string custom fields and the ledger's columns.
export const MAX_STRING = 255;
// The customerId bound both plugins share; a longer one is refused as invalid_payload (#43).
export const CUSTOMER_ID_MAX = 64;
export const SESSION_ID_MAX = 36; // a UUID's length, the contract's sessionId bound
// TallyUI core's ORDER_NOTE_MAX (ADR-083): order.create 7's note, in UTF-16 code units.
export const ORDER_NOTE_MAX = 1000;
// TallyUI core's ORDER_TAX_EXEMPT_REASON_MAX, in UTF-16 code units.
export const ORDER_TAX_EXEMPT_REASON_MAX = 200;
// TallyUI core's ORDER_TAX_EXEMPT_CERTIFICATE_MAX, in UTF-16 code units.
export const ORDER_TAX_EXEMPT_CERTIFICATE_MAX = 64;
// order.create 11's address fields (5.2a): Vendure's Address columns are varchar(255), and the field is stored on the
// order and may later prefill a customer address.
export const ORDER_ADDRESS_FIELD_MAX = 255;

/**
 * The largest amount the store's money columns hold (N2): int4 for the default MoneyStrategy, and
 * the safe-integer range for a strategy with bigint columns (BigIntMoneyStrategy).
 */
export function maxMoneyMinor(moneyColumnType: unknown): number {
  return moneyColumnType === 'bigint' || moneyColumnType === 'int8' ? Number.MAX_SAFE_INTEGER : MAX_INT4;
}

/**
 * Range errors of a payload whose shape is already valid (payloadShapeErrors), answered as
 * `invalid_payload` before the claim; [] when every value fits. `maxMoney` bounds the amounts that
 * land in the store's money columns (maxMoneyMinor). Every length bound lives here, after the
 * replay read and the collision lookup (ADR-038 #220 step 4). `version` is the command's; the customer addresses are
 * checked from 11 (strict-shape.ts refuses them before).
 */
export function valueRangeErrors(payload: OrderCreatePayload, maxMoney: number, version: number): string[] {
  const errors: string[] = [];
  const { cashierCheckId } = payload as { cashierCheckId?: unknown };
  if (version >= 15 && cashierCheckId !== undefined && (typeof cashierCheckId !== 'string' || cashierCheckId.length < 1 || cashierCheckId.length > CASHIER_CHECK_ID_MAX_LENGTH)) {
    errors.push(`cashierCheckId: expected a non-empty string of at most ${CASHIER_CHECK_ID_MAX_LENGTH} characters`);
  }
  const minor = (value: unknown, path: string, max: number) => {
    if (value === undefined) return;
    if (!Number.isSafeInteger(value) || (value as number) < 0) errors.push(`${path}: expected a non-negative integer`);
    else if ((value as number) > max) errors.push(`${path}: expected at most ${max}`);
  };
  const text = (value: unknown, path: string, max = MAX_STRING) => {
    if (typeof value === 'string' && value.length > max) errors.push(`${path}: expected at most ${max} characters`);
  };
  // N3: tallySaleAt and orderPlacedAt are written from it after the claim.
  if (!Number.isFinite(Date.parse(payload.createdAt))) errors.push('createdAt: expected a date');
  for (const field of ['subtotalMinor', 'taxMinor', 'totalMinor', 'discountMinor'] as const) minor(payload[field], field, maxMoney);
  for (const field of ['clientOrderId', 'registerId', 'cashierRef'] as const) text(payload[field], field);
  text(payload.sessionId, 'sessionId', SESSION_ID_MAX);
  // P2.11a: order.create 7's note is a non-empty string of at most ORDER_NOTE_MAX.
  const note = (payload as { note?: unknown }).note;
  if (note !== undefined && (typeof note !== 'string' || !note.length)) errors.push('note: expected a non-empty string');
  else text(note, 'note', ORDER_NOTE_MAX);
  // #43 (Front desk, 2026-09-30): an over-long customerId is malformed; the message is TallyUI core's.
  // The vendored payload-shape.ts checks only a non-empty string (its comment there predates #43);
  // the length bound is refused here, after the replay read.
  const customerId = payload.customer?.customerId;
  if (typeof customerId === 'string' && customerId.length > CUSTOMER_ID_MAX) {
    errors.push(`customer.customerId: expected a string of at most ${CUSTOMER_ID_MAX} characters`);
  }
  // The bound both plugins share (RFC 5321's 254), inside Vendure's varchar(255) emailAddress.
  text(payload.customer?.email, 'customer.email', 254);
  // 5.2a: v11's addresses, informational strings with a country code (the vendored type predates them).
  const addresses = payload.customer as { billing?: unknown; shipping?: unknown } | undefined;
  for (const field of version >= 11 ? ['billing', 'shipping'] as const : []) {
    const address = addresses?.[field];
    if (address === undefined) continue;
    if (typeof address !== 'object' || address === null || Array.isArray(address)) {
      errors.push(`customer.${field}: expected an object`);
      continue;
    }
    for (const [key, value] of Object.entries(address)) {
      if (typeof value !== 'string') errors.push(`customer.${field}.${key}: expected a string`);
      else text(value, `customer.${field}.${key}`, ORDER_ADDRESS_FIELD_MAX);
    }
    const { country } = address as { country?: unknown };
    if (country === undefined || country === '') errors.push(`customer.${field}.country: expected a country code`);
  }
  for (const [path, item] of [
    ...(payload.fees ?? []).map((fee, index) => [`fees[${index}]`, fee] as const),
    ...(payload.shipping ?? []).map((shipping, index) => [`shipping[${index}]`, shipping] as const),
    ...payload.lines.flatMap((line, index) => line.custom ? [[`lines[${index}].custom`, line.custom] as const] : []),
  ]) {
    if (item.name.length < 1 || item.name.length > 255) errors.push(`${path}.name: expected 1 to 255 characters`);
    text(item.taxClass, `${path}.taxClass`, 64);
    if ('sku' in item) text(item.sku, `${path}.sku`, 64);
    if ('methodId' in item) text(item.methodId, `${path}.methodId`, 64);
    if ('amountMinor' in item) minor(item.amountMinor, `${path}.amountMinor`, maxMoney);
    if ('amountIncludesTax' in item && typeof item.amountIncludesTax !== 'boolean') errors.push(`${path}.amountIncludesTax: expected a boolean`);
    if ('taxMinor' in item) minor(item.taxMinor, `${path}.taxMinor`, maxMoney);
  }
  payload.lines.forEach((line, index) => {
    const path = `lines[${index}]`;
    if (version >= 14 && line.custom) {
      const flags = line.custom as { virtual?: unknown; downloadable?: unknown };
      for (const field of ['virtual', 'downloadable'] as const) {
        if (flags[field] !== undefined && flags[field] !== true) errors.push(`${path}.custom.${field}: expected true`);
      }
    }
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) errors.push(`${path}.quantity: expected a positive integer`);
    else if (line.quantity > MAX_INT4) errors.push(`${path}.quantity: expected at most ${MAX_INT4}`);
    minor(line.unitPriceMinor, `${path}.unitPriceMinor`, MAX_INT4);
    minor(line.discountMinor, `${path}.discountMinor`, maxMoney);
    text(line.clientLineId, `${path}.clientLineId`);
    // v6's display-only fields (P2.11a): checked here, read by nothing.
    const { regularUnitPriceMinor, attributes } = line as unknown as { regularUnitPriceMinor?: unknown; attributes?: unknown };
    minor(regularUnitPriceMinor, `${path}.regularUnitPriceMinor`, Number.MAX_SAFE_INTEGER);
    if (attributes !== undefined && (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes)
      || Object.values(attributes).some(value => typeof value !== 'string' || value.length > MAX_STRING))) {
      errors.push(`${path}.attributes: expected an object of strings of at most ${MAX_STRING} characters`);
    }
  });
  payload.payments.forEach((payment, index) => {
    const path = `payments[${index}]`;
    minor(payment.amountMinor, `${path}.amountMinor`, maxMoney);
    // Stored only in the tallyPayments text.
    for (const field of ['tenderedMinor', 'changeMinor'] as const) minor(payment[field], `${path}.${field}`, Number.MAX_SAFE_INTEGER);
    for (const field of ['clientPaymentId', 'reference'] as const) text(payment[field], `${path}.${field}`);
    // v10 (3.2a-1): the store's payment method id, 1 to 64 characters.
    const { methodId, sessionId } = payment as unknown as { methodId?: unknown; sessionId?: unknown };
    if (methodId !== undefined && (typeof methodId !== 'string' || methodId.length < 1 || methodId.length > 64)) {
      errors.push(`${path}.methodId: expected 1 to 64 characters`);
    }
    if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > SESSION_ID_MAX)) {
      errors.push(`${path}.sessionId: expected 1 to ${SESSION_ID_MAX} characters`);
    }
  });
  return errors;
}
