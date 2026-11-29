import { ORDER_TAX_EXEMPT_CERTIFICATE_MAX, ORDER_TAX_EXEMPT_REASON_MAX } from './value-ranges';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** #540: an exempt order.create's own checks, as core's payloadShapeErrors makes them (the vendored copy predates taxExempt):
 * `taxExempt` is true when present, and an exempt payload carries only tax-exclusive amounts and every tax figure 0, so the
 * server charges the till's amounts as sent and never derives a net. [] when the payload is not exempt. */
export function taxExemptPayloadErrors(payload: unknown): string[] {
  if (!isObject(payload) || !Object.hasOwn(payload, 'taxExempt')) return [];
  if (payload.taxExempt !== true) return ['taxExempt: expected true when present'];
  const errors: string[] = [];
  if (payload.pricesIncludeTax === true) errors.push('pricesIncludeTax: expected false on a tax-exempt order');
  for (const group of ['lines', 'fees', 'shipping']) {
    const rows = payload[group];
    const field = group === 'lines' ? 'taxInclusive' : 'amountIncludesTax';
    if (Array.isArray(rows)) rows.forEach((row, index) => {
      if (isObject(row) && row[field] === true) errors.push(`${group}[${index}].${field}: expected not true on a tax-exempt order`);
    });
  }
  const checkTax = (row: unknown, prefix: string) => {
    if (isObject(row) && Object.hasOwn(row, 'taxMinor') && row.taxMinor !== 0) errors.push(`${prefix}taxMinor: expected 0 on a tax-exempt order`);
  };
  checkTax(payload, '');
  for (const group of ['fees', 'shipping', 'taxByRate']) {
    const rows = payload[group];
    if (Array.isArray(rows)) rows.forEach((row, index) => checkTax(row, `${group}[${index}].`));
  }
  checkTax(payload.display, 'display.');
  return errors;
}

export function taxExemptReasonErrors(payload: unknown): string[] {
  if (!isObject(payload) || !Object.hasOwn(payload, 'taxExemptReason')) return [];
  const errors: string[] = [];
  if (payload.taxExempt !== true) errors.push('taxExemptReason: expected only on a tax-exempt order');
  const reason = payload.taxExemptReason;
  if (!isObject(reason) || (Object.getPrototypeOf(reason) !== Object.prototype && Object.getPrototypeOf(reason) !== null)) {
    return [...errors, 'taxExemptReason: expected an object'];
  }
  for (const [key, max] of [['text', ORDER_TAX_EXEMPT_REASON_MAX], ['certificateId', ORDER_TAX_EXEMPT_CERTIFICATE_MAX]] as const) {
    const value = reason[key];
    if (key === 'certificateId' && value === undefined) continue;
    if (typeof value !== 'string' || !value.length || value !== value.trim()) errors.push(`taxExemptReason.${key}: expected a non-empty trimmed string`);
    else if (value.length > max) errors.push(`taxExemptReason.${key}: expected at most ${max} characters`);
  }
  return errors;
}
