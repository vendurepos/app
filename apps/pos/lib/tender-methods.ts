import { vendurePaymentMethodToIso, VendureRegisterPrecisionError, type VendureMoneyUnits } from '@tallyui/connector-vendure';
import { paymentMethodOf, type PaymentMethodDescriptor } from '@tallyui/core';
import { createLogger } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { STRIPE_TERMINAL_PROVIDER } from './payment-drivers';

// The order.create version that carries a payment's methodId (@tallyui/pos index.js:526,
// PAYMENT_METHOD_ID_ORDER_CREATE_VERSION). Below it a merchant tile's leg would land under tally-pos.
export const MIN_ORDER_CREATE_METHOD_ID = 10;
// The plugin's own limit on a methodId (value-ranges.ts text(), 64 characters).
const CODE_MAX = 64;
const KINDS = ['cash', 'card', 'other'];
// The plugin's MAX_CASH_ROUNDING_INCREMENT_MINOR.
const MAX_ROUNDING_INCREMENT = 100_000;
const ROUNDING_MODES = ['nearest', 'up', 'down'];

/** One of /tally/v1/info's paymentMethods entries, as the plugin lists them (payment-methods.service.ts). */
export type ListedTenderMethod = {
  code: string; name: string; kind: 'cash' | 'card' | 'other';
  /** Server mode is the plugin's Stripe Terminal, taken by the driver in payment-drivers.ts. */
  capture?: { mode: 'manual' } | { mode: 'server'; provider: typeof STRIPE_TERMINAL_PROVIDER };
  /** A rounding cash method's cash rounding (ADR-094, plugin ADR 0009). */
  rounding?: { incrementMinor: number; mode: 'nearest' | 'up' | 'down' };
};

// A listed rounding the till can apply: a safe-integer increment from 2 (an increment of 1 rounds nothing) to the
// plugin's limit, and a known mode.
const validRounding = (rounding: unknown): rounding is NonNullable<ListedTenderMethod['rounding']> => {
  const { incrementMinor, mode } = (rounding ?? {}) as Record<string, unknown>;
  return typeof incrementMinor === 'number' && Number.isSafeInteger(incrementMinor) && incrementMinor >= 2 &&
    incrementMinor <= MAX_ROUNDING_INCREMENT && typeof mode === 'string' && ROUNDING_MODES.includes(mode);
};

/** The till's tender methods: entries it dropped, by count only. */
export const tenderMethodsLogger = createLogger('tender-methods');

const usable = (entry: unknown): entry is ListedTenderMethod => {
  const { code, name, kind, capture } = (entry ?? {}) as Record<string, unknown>;
  return typeof code === 'string' && code.length > 0 && code.length <= CODE_MAX && !code.includes('\0') &&
    typeof name === 'string' && name.length > 0 && typeof kind === 'string' && KINDS.includes(kind) &&
    (capture === undefined || (capture !== null && typeof capture === 'object' && 'mode' in capture && (capture.mode === 'manual' ||
      (kind === 'card' && capture.mode === 'server' && 'provider' in capture && capture.provider === STRIPE_TERMINAL_PROVIDER))));
};

/**
 * The store's Tally POS payment methods as TenderPane descriptors, or undefined for the default tiles: when /info lists
 * none, or the store's order.create is below MIN_ORDER_CREATE_METHOD_ID. Malformed entries and captures other than manual or Stripe Terminal cards are dropped (logged as a
 * count), and a repeated code keeps its first entry. A cash entry's valid rounding becomes its `defaults.rounding`, which
 * TallyUI reads; an invalid one is ignored (logged as a count), and a rounding on any other kind is ignored.
 * With store units, the connector converts valid cash increments to ISO minor units; an increment of one rounds nothing.
 * Null means unknown store units and makes a rounding cash method unavailable, with the catalogue's message from `t`; undefined uses the raw increment for callers that know no conversion is needed.
 * A precision error marks only that method `unavailable`, with the connector's message.
 */
export function parseTenderMethods(body: unknown, orderCreate: number, units?: VendureMoneyUnits): PaymentMethodDescriptor[] | undefined;
export function parseTenderMethods(body: unknown, orderCreate: number, units: VendureMoneyUnits | null | undefined, t: AppT): PaymentMethodDescriptor[] | undefined;
export function parseTenderMethods(body: unknown, orderCreate: number, units?: VendureMoneyUnits | null, t?: AppT): PaymentMethodDescriptor[] | undefined {
  const listed = (body as { paymentMethods?: unknown } | null | undefined)?.paymentMethods;
  if (!Array.isArray(listed) || !(orderCreate >= MIN_ORDER_CREATE_METHOD_ID)) return undefined;
  const methods: PaymentMethodDescriptor[] = [];
  let unrounded = 0;
  for (const entry of listed.filter(usable)) {
    if (methods.some((method) => method.id === entry.code)) continue;
    const descriptor = paymentMethodOf(entry.kind === 'cash' ? 'cash' : 'external');
    if (entry.capture?.mode === 'server') {
      descriptor.capture = { mode: 'server', provider: STRIPE_TERMINAL_PROVIDER,
        hardware: { discovery: 'server', readers: [], defaultReader: null, lockToDefault: false } };
      descriptor.capabilities = { ...descriptor.capabilities, offline: 'none' };
    }
    const rounding = entry.kind === 'cash' ? entry.rounding : undefined;
    if (validRounding(rounding)) {
      if (units === null) {
        // The till can't read this store's money units, so it can't convert the cash increment (#1041).
        // The overloads require t with null units.
        if (!t) throw new TypeError('parseTenderMethods needs a translator when units are null');
        descriptor.unavailable = { message: t('vendurepos.tender_methods.units_unknown') };
      } else {
        try {
          const { incrementMinor, mode } = units ? vendurePaymentMethodToIso({ code: entry.code, rounding }, units).rounding : rounding;
          if (incrementMinor >= 2) descriptor.defaults.rounding = { incrementMinor, mode };
        } catch (error) {
          if (!(error instanceof VendureRegisterPrecisionError)) throw error;
          descriptor.unavailable = { message: error.message };
        }
      }
    } else if (rounding !== undefined) unrounded++;
    methods.push({ ...descriptor, id: entry.code, title: entry.name, kind: entry.kind });
  }
  const dropped = listed.length - listed.filter(usable).length;
  if (dropped > 0) tenderMethodsLogger.warn(`Dropped ${dropped} of the store's payment methods that the till cannot offer`);
  if (unrounded > 0) tenderMethodsLogger.warn(`Ignored ${unrounded} of the store's cash roundings that the till cannot apply`);
  return methods.length ? methods : undefined;
}

/** Whether the till can record this method offline and send it later; the plugin's Stripe Terminal cannot. */
export const settlesLater = (method: PaymentMethodDescriptor): boolean => method.capabilities.offline !== 'none';

/** IDs of the store's server-capture methods, in listed order. */
export function cardReaderMethodIds(methods: readonly PaymentMethodDescriptor[] | undefined): string[] {
  return methods?.filter((method) => method.capture.mode === 'server').map((method) => method.id) ?? [];
}
