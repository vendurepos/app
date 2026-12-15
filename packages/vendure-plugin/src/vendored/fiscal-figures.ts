// vendored from medusapos@8667f71 packages/medusa-plugin/src/workflows/tally-order-create/fiscal-figures.ts, with the v5 plumbing's local changes (e82e8aa, a71d29c) that ADR 0002 "Vendored with local changes" lists; @tallyui/core@3.9.1's copy adds refusals, so re-vendoring it is its own change; the store-precision rule (Amendment 2 §2: the signature, the scaled total and tax equality, the cashRoundings grid) is copied verbatim from @tallyui/core@6.33.0 src/server/fiscal-figures.ts lines 10-21, 115-118 and 136-137 (money cutover P2)
import type { CommandError, OrderCreatePayload } from './commands.js' with { 'resolution-mode': 'import' }
import { currencyDecimals } from './money.js'

// BRIDGE (TallyUI order.create): replace when @tallyui/core adds CommandError.data.
export type CommandErrorWithData = CommandError & { data?: Record<string, unknown> }

// BRIDGE (TallyUI ADR-065 order.create v3; spec-order-create-v3, PR to follow): a local copy until
// @tallyui/core exports it. Replace with the @tallyui/core export at the next TallyUI bump; the golden
// fixture __fixtures__/order-create-v3.json must still pass unchanged.
export interface OrderCreateDisplay {
  fees?: Array<{ clientFeeId: string; amountMinor: number }>;
  shipping?: Array<{ clientShippingId: string; amountMinor: number }>;
  currency: string;
  exponent: number;
  taxInclusive: boolean;
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
  orderDiscountMinor: number;
  lines: Array<{
    clientLineId: string;
    amountMinor: number;
    discounts: Array<{ discountId: string; label?: string; amountMinor: number }>;
  }>;
}

// BRIDGE (TallyUI ADR-065 order.create v3; spec-order-create-v3, PR to follow): a local copy until
// @tallyui/core exports it. Replace with the @tallyui/core export at the next TallyUI bump; the golden
// fixture __fixtures__/order-create-v3.json must still pass unchanged.
export interface OrderCreateTaxRate {
  ratePpm: number;
  code?: string;
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
}

// BRIDGE (TallyUI ADR-065 order.create v3; spec-order-create-v3, PR to follow): a local copy until
// @tallyui/core exports it. Replace with the @tallyui/core export at the next TallyUI bump; the golden
// fixture __fixtures__/order-create-v3.json must still pass unchanged.
export type OrderCreatePayloadV3 = OrderCreatePayload & {
  display?: OrderCreateDisplay; taxByRate?: OrderCreateTaxRate[]; sessionId?: string
  cashRoundings?: Array<{ paymentId: string; minor: number }>
  customer?: { email?: string; customerId?: string } | null
}

export function fiscalFiguresErrors(payload: OrderCreatePayloadV3, options: { precision?: number } = {}): string[] {
  // Amendment 2 §2: display is ISO at e, payload is at the store's precision p, and they are compared in the finer unit.
  const { precision } = options
  if (precision !== undefined && (!Number.isSafeInteger(precision) || precision < 0)) throw new TypeError('fiscalFiguresErrors: precision must be a safe integer >= 0')
  let delta = 0
  if (precision !== undefined && typeof payload.currency === 'string' && payload.currency && payload.currency !== 'XXX') {
    try { delta = precision - currencyDecimals(payload.currency) } catch { delta = 0 }
  }
  const s = 10n ** BigInt(Math.max(delta, 0))
  const r = 10n ** BigInt(Math.max(-delta, 0))
  const scaled = s !== 1n || r !== 1n
  const suffix = scaled ? " at the store's precision" : ''
  const errors: string[] = []
  const check = (valid: boolean, path: string, expected: string) => {
    if (!valid && errors.length < 10) errors.push(`${path}: expected ${expected}`)
  }
  const object = (value: unknown, path: string, keys: string[]): value is Record<string, unknown> => {
    const valid = typeof value === 'object' && value !== null && !Array.isArray(value)
    check(valid, path, 'an object')
    if (valid) for (const key of Object.keys(value)) check(keys.includes(key), `${path}.${key}`, 'no unknown key')
    return valid
  }
  const money = (value: Record<string, unknown>, path: string, keys: string[]) => {
    for (const key of keys) check(Number.isSafeInteger(value[key]), `${path}.${key}`, 'a safe integer')
  }
  const { display, taxByRate } = payload
  if (object(display, 'display', ['currency', 'exponent', 'taxInclusive', 'subtotalMinor', 'discountMinor', 'taxMinor', 'totalMinor', 'orderDiscountMinor', 'lines', 'fees', 'shipping'])) {
    check(typeof display.currency === 'string', 'display.currency', 'a string')
    check(Number.isInteger(display.exponent) && display.exponent >= 0, 'display.exponent', 'an integer >= 0')
    check(typeof display.taxInclusive === 'boolean', 'display.taxInclusive', 'a boolean')
    money(display, 'display', ['subtotalMinor', 'discountMinor', 'taxMinor', 'totalMinor', 'orderDiscountMinor'])
    for (const [field, id] of [['fees', 'clientFeeId'], ['shipping', 'clientShippingId']] as const) {
      const charges = display[field]
      if (charges === undefined) continue
      check(Array.isArray(charges), `display.${field}`, 'an array')
      const ids = new Set(field === 'fees' ? payload.fees?.map(item => item.clientFeeId) : payload.shipping?.map(item => item.clientShippingId))
      if (Array.isArray(charges)) charges.forEach((charge, index) => {
        const path = `display.${field}[${index}]`
        if (!object(charge, path, [id, 'amountMinor'])) return
        const value = (charge as Record<string, unknown>)[id]
        check(typeof value === 'string', `${path}.${id}`, 'a string')
        money(charge, path, ['amountMinor'])
        check(ids.has(value as string), `${path}.${id}`, `a payload.${field}[].${id}`)
      })
    }
    check(Array.isArray(display.lines), 'display.lines', 'an array')
    if (Array.isArray(display.lines)) display.lines.forEach((line, index) => {
      const path = `display.lines[${index}]`
      if (!object(line, path, ['clientLineId', 'amountMinor', 'discounts'])) return
      check(typeof line.clientLineId === 'string', `${path}.clientLineId`, 'a string')
      money(line, path, ['amountMinor'])
      check(Array.isArray(line.discounts), `${path}.discounts`, 'an array')
      if (Array.isArray(line.discounts)) line.discounts.forEach((discount, index) => {
        const discountPath = `${path}.discounts[${index}]`
        if (!object(discount, discountPath, ['discountId', 'label', 'amountMinor'])) return
        check(typeof discount.discountId === 'string', `${discountPath}.discountId`, 'a string')
        if (discount.label !== undefined) check(typeof discount.label === 'string', `${discountPath}.label`, 'a string')
        money(discount, discountPath, ['amountMinor'])
      })
    })
  }
  check(Array.isArray(taxByRate), 'taxByRate', 'an array')
  if (Array.isArray(taxByRate)) taxByRate.forEach((rate, index) => {
    const path = `taxByRate[${index}]`
    if (!object(rate, path, ['ratePpm', 'code', 'netMinor', 'taxMinor', 'grossMinor'])) return
    check(Number.isInteger(rate.ratePpm), `${path}.ratePpm`, 'an integer')
    if (rate.code !== undefined) check(typeof rate.code === 'string', `${path}.code`, 'a string')
    money(rate, path, ['netMinor', 'taxMinor', 'grossMinor'])
  })
  if (errors.length || !display || !Array.isArray(taxByRate)) return errors
  if (display.fees !== undefined || display.shipping !== undefined) {
    const charges = [...(display.fees ?? []), ...(display.shipping ?? [])].reduce((sum, charge) => sum + BigInt(charge.amountMinor), 0n)
    check(BigInt(display.subtotalMinor) - BigInt(display.discountMinor) + charges + (display.taxInclusive ? 0n : BigInt(display.taxMinor)) === BigInt(display.totalMinor),
      'display.totalMinor', 'subtotalMinor - discountMinor + fees + shipping + taxMinor when not taxInclusive')
  }
  check(display.currency === payload.currency, 'display.currency', 'payload.currency')
  check(scaled ? Number.isSafeInteger(payload.totalMinor) && BigInt(display.totalMinor) * s === BigInt(payload.totalMinor) * r
    : display.totalMinor === payload.totalMinor, 'display.totalMinor', 'payload.totalMinor' + suffix)
  check(scaled ? Number.isSafeInteger(payload.taxMinor) && BigInt(display.taxMinor) * s === BigInt(payload.taxMinor) * r
    : display.taxMinor === payload.taxMinor, 'display.taxMinor', 'payload.taxMinor' + suffix)
  check(taxByRate.length > 0 || payload.taxMinor === 0, 'taxByRate', 'a non-empty array when payload.taxMinor is nonzero')
  check(Number.isSafeInteger(payload.taxMinor) && taxByRate.reduce((sum, rate) => sum + BigInt(rate.taxMinor), 0n) === BigInt(payload.taxMinor), 'taxByRate', 'the sum of taxMinor to equal payload.taxMinor')
  taxByRate.forEach((rate, index) => check(BigInt(rate.grossMinor) === BigInt(rate.netMinor) + BigInt(rate.taxMinor), `taxByRate[${index}].grossMinor`, 'netMinor + taxMinor'))
  const ids = new Set(Array.isArray(payload.lines) ? payload.lines.map(line => line?.clientLineId) : [])
  const seen = new Set<string>()
  display.lines.forEach((line, index) => {
    check(ids.has(line.clientLineId), `display.lines[${index}].clientLineId`, 'a payload.lines[].clientLineId')
    check(!seen.has(line.clientLineId), `display.lines[${index}].clientLineId`, 'no duplicate clientLineId')
    seen.add(line.clientLineId)
  })
  if (!errors.length) {
    // CORE (6.33.0) fiscal-figures.ts:136-137, the rounding legs on the ISO grid.
    if (s > 1n) payload.cashRoundings?.forEach((entry, index) => check(Number.isSafeInteger(entry.minor) && BigInt(entry.minor) % s === 0n,
      `cashRoundings[${index}].minor`, 'a whole ISO minor unit' + suffix))
  }
  try {
    check(display.exponent === currencyDecimals(payload.currency), 'display.exponent', 'the currency decimals')
  } catch {
    // Leave unsupported currencies to the planner's unsupported_currency rejection.
  }
  return errors
}
