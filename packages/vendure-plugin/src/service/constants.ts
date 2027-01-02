/** The plugin's `init` options, read at each command so a test may toggle them. */
export const TALLY_PLUGIN_OPTIONS = Symbol('TALLY_PLUGIN_OPTIONS');

// The one walk-in placeholder customer shared by every channel. Its own module, so StoreSetupService and
// OrderCreateService share it without importing each other.
export const WALK_IN_EMAIL = 'walk-in@vendurepos.invalid';

// The fixed refund reason a shopper sees in place of staff text.
export const SHOP_REFUND_REASON = 'Refunded';
// The fixed cancellation reason a shopper sees in place of staff text.
export const SHOP_CANCEL_REASON = 'Cancelled';

// The name of the plugin's in-store shipping method (TALLY_SHIPPING_METHOD_CODE), also its calculator's description and the
// fulfilment method recorded on every till order.
export const IN_STORE_COLLECTION = 'In-store collection';

// ADR 0005 ruling (a): the plugin-owned variant for custom till lines.
export const TALLY_CUSTOM_ITEM_SKU = 'TALLY-CUSTOM-ITEM';
// ADR 0005 ruling (a): the plugin-owned category for untaxed custom lines.
export const TALLY_NO_TAX_CATEGORY = 'POS no tax';

/** #540, TallyUI#1447: the plugin's tax-exempt support, read by /info and by order.create's gate (strictShapeErrors), so the
 * till is never offered what the gate refuses. Wire rule (Front desk, 2026-11-27): `taxExempt: true` means, for good, "an
 * accepted exempt order carries zero tax"; a new meaning gets a new field name. taxExemptCoupons is typed false: exempt sales cannot carry coupons. */
export type TaxExemptSupport = { taxExempt: boolean; taxExemptCoupons: false; taxExemptReason?: 'required' };
export const TAX_EXEMPT_SUPPORT: TaxExemptSupport = { taxExempt: true, taxExemptCoupons: false, taxExemptReason: 'required' };

// The order.create versions the server accepts (the plugin's own list; nothing is vendored for it). 6 (ADR-077) is
// accepted with coupons, Any picks refused and regular prices and line attributes display only; 7 (ADR-083) adds
// the sale note, kept as a public Vendure order note (P2.11a). 8's taxAddress and customer addresses are refused
// at that version. 9 adds coupon lines and 10 adds payments[].methodId. 11 (ADR-086 d2 amended)
// adds the customer's addresses as informational fields, stored on the order and refused when they would change its tax zone.
// 12 refuses customer.taxIds, lines[].sku and all meta except the one entry "Till clock at sale",
// which is kept as a private order note. 13 adds the staff-only
// taxExemptReason (vendurepos/app#542); under 'required', an exempt sale without one is refused at every version.
// 14 (TallyUI ADR-099) adds a custom line's informational virtual and downloadable flags: each must be true, and they are accepted and ignored (custom lines take no stock and are taxed by taxStatus/taxClass).
// 15 adds the optional cashierCheckId (ADR 0014 Amendment 1); a refused id is a warning, never a refusal.
// 16 (TallyUI ADR-091) allows a fractional line quantity where the store declares decimalQuantity; this plugin does not, so a fraction stays refused.
// 17 (TallyUI ADR-107, #1344) adds the optional payments[].sessionId, the till session that took the payment.
export const ORDER_CREATE_VERSIONS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
// Fees, shipping and custom lines are honoured (ADR 0005), so /tally/v1/info advertises every accepted version.
export const ADVERTISED_ORDER_CREATE_VERSIONS: readonly number[] = ORDER_CREATE_VERSIONS;

// The register contract versions this plugin implements (ADR 0003), shared by the five register.* commands; /info
// advertises this list and RegisterService's version gate reads it. Version 2 is ADR-078's take-over and resume; 3 (ADR-082)
// adds the closure's manager approval proof.
// 4 (TallyUI 6.11.0, desk ruling 2026-12-04) is 3 plus the closure's optional `openingFloat`.
// 5 (TallyUI 6.30.0, #983) is 4 plus the closure's optional `countNote`.
// 6 (TallyUI 6.33.0, Amendment 2 R9) is 5 with money in the store's units; accepted only on a channel that advertises moneyUnits 'store' (money-units.service.ts).
// 7 (TallyUI ADR-107, #595) is 5 plus the closure's optional refundIds and heldPayments; it says nothing about money units.
// 8 (TallyUI 6.58.0, #1378) is 7 plus the closure's optional leftOut and latePayments; it says nothing about money units.
export const REGISTER_VERSIONS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8];

// medusapos ADR 0023: an issued approval proof is good for 15 minutes, then a v3 closure refuses it as expired.
export const APPROVAL_TTL_MS = 15 * 60_000;
// medusapos ADR 0023: failed approval requests (never issued) count towards the limits for 15 minutes.
export const APPROVAL_FAILURE_WINDOW_MS = 15 * 60_000;
// medusapos ADR 0023: failed approvals per requesting cashier in the window; the next request is approval_rate_limited.
export const MAX_APPROVAL_FAILURES_PER_ACTOR = 5;
// medusapos ADR 0023: failed approvals per manager username in the window, across cashiers.
export const MAX_APPROVAL_FAILURES_PER_IDENTIFIER = 10;
// The route's body limit in bytes (1 MiB): 50 commands of up to about 20 kB each, as medusapos allows; Vendure's
// global parser keeps 100 kB. The one source for the parser's limit and the 413 body_too_large answer (ruling 20).
export const COMMANDS_BODY_MAX_BYTES = 1_048_576;
// #1174: an approval body carries at most one dropped till update of COMMANDS_BODY_MAX_BYTES, plus credentials and droppedBy (at most 1,534 characters, 4 UTF-8 bytes each) and the JSON keys.
export const APPROVALS_BODY_MAX_BYTES = COMMANDS_BODY_MAX_BYTES + 16_384;
// #1102: at most this many till updates in one dropped-commands approval: the command route's batch size.
export const MAX_DROPPED_COMMANDS = 50;
// #1102: the dropped list, as UTF-8 JSON, fits this many bytes; with the credentials it stays under Vendure's 100 kB body parser.
export const MAX_DROPPED_COMMANDS_BYTES = 65_536;
// ADR 0014 §2: the same window as approvals; cashier-check failures have their own counters.
export const CASHIER_CHECK_FAILURE_WINDOW_MS = APPROVAL_FAILURE_WINDOW_MS;
// TallyUI core's bound for cashierCheckId (front desk 2026-12-15): a longer, empty or non-string id is invalid_payload; any other unknown id warns unknown, so a bad check id never costs a sale.
export const CASHIER_CHECK_ID_MAX_LENGTH = 255;
// ADR 0014 Amendment 1 point 3: twelve hours covers one long shift. Compare the sale's own time to the server's
// verifiedAt so a sale made offline and sent later is still verified.
export const CASHIER_CHECK_ATTRIBUTION_MS = 12 * 60 * 60 * 1000;
// The till clock may run behind the server's verifiedAt by this much.
export const CASHIER_CHECK_SKEW_MS = 5 * 60 * 1000;
// ADR 0014 §2: the same per-actor threshold as approvals; cashier-check failures have their own counters.
export const MAX_CASHIER_CHECK_FAILURES_PER_ACTOR = MAX_APPROVAL_FAILURES_PER_ACTOR;
// ADR 0014 §2: the same per-identifier threshold as approvals; cashier-check failures have their own counters.
export const MAX_CASHIER_CHECK_FAILURES_PER_IDENTIFIER = MAX_APPROVAL_FAILURES_PER_IDENTIFIER;

// ADR 0007: the order.refund versions this plugin implements; /info advertises them and RefundService gates on them; 2 is 1 plus cashRoundingMinor (TallyUI ADR-080 amendment 4, ADR 0009 item 6).
// 3 adds the optional cashierCheckId (ADR 0014 Amendment 1); a refused id is a warning, never a refusal.
// 4 adds the optional foundRefundsMinor (ADR 0015): the total of the order's refunds found at Stripe, which the cashier has seen.
// 5 requires seenRefundIds so a till cannot refund from an old view of the order (#1495).
export const ORDER_REFUND_VERSIONS: readonly number[] = [1, 2, 3, 4, 5];

// ADR 0005 ruling (b): one shipping charge per order. /tally/v1/info advertises it and the strict shape check enforces it.
export const MAX_SHIPPING_LINES = 1;

// A request bound; the till never sends that many codes.
export const MAX_COUPON_CODES = 10;

// TallyUI ADR-094: a sanity cap on a cash method's rounding increment (no national cash rounding is coarser than this
// in minor units), since a write-off's size is bounded by the increment.
export const MAX_CASH_ROUNDING_INCREMENT_MINOR = 100000;

// The SKUs of the surcharges order.create writes (ADR 0005): a fee, a line discount, the tax rounding bridge, and
// the till's cash rounding (TallyUI ADR-094), untaxed, never part of the bridge.
// They are stored on orders, and order.create's fiscal check reads the fee and discount back, so they never change.
export const TALLY_FEE_SKU = 'TALLY-FEE';
export const TALLY_DISCOUNT_SKU = 'TALLY-DISCOUNT';
export const TALLY_ROUNDING_SKU = 'TALLY-ROUNDING';
export const TALLY_CASH_ROUNDING_SKU = 'TALLY-CASH-ROUNDING';

// TallyUI ADR-094: core's limit on order.create's cashRoundings entries, from the @tallyui/core server shape check.
export const MAX_CASH_ROUNDINGS = 16;
// Front desk ruling 2026-11-26. In a void-free TallyUI 5.0.0 sale, the largest single entry is 2(ceil(inc/2)−1) under
// nearest, inc−1 under up, and 2(inc−1) under down; all are below 2·inc. Voids can grow an entry without limit
// (TallyUI#1365), so an entry at or over 2 × the largest enabled increment is refused.
export const CASH_ROUNDING_BOUND_FACTOR = 2;

// Postgres two-int advisory lock namespaces: (namespace, key) keys stay apart from other plugins' single-bigint keys,
// and these must stay distinct from each other.
// StoreSetupService: the key (SETUP_LOCK_NAMESPACE, 0) is deliberately global, not per channel: the POS methods and
// the walk-in are rows shared by every channel. It is taken after a lock on the shipping method table (#1264).
export const SETUP_LOCK_NAMESPACE = 0x7a11;
// Ruling 14: (CUSTOMER_LOCK_NAMESPACE, hashtext(email)) serialises creating a customer per email.
export const CUSTOMER_LOCK_NAMESPACE = 0x7a12;
// #1262: with hashtext(lower(email)) & 255 appended, the tally_command row every sale that creates a customer writes.
export const CUSTOMER_LOCK_ROW_PREFIX = 'customer-lock:';
// ADR 0003: (REGISTER_LOCK_NAMESPACE, hashtext of the channel and register) serialises a register's commands across
// tills and instances.
export const REGISTER_LOCK_NAMESPACE = 0x7a13;
// #597: (STRIPE_INTENT_LOCK_NAMESPACE, hashtext of the PaymentIntent id) serialises the Stripe Terminal handler's
// createPayment in-use check and its createRefund list-then-post per PaymentIntent, until the transaction ends.
export const STRIPE_INTENT_LOCK_NAMESPACE = 0x7a14;

export const TALLY_STRIPE_TERMINAL_HANDLER_CODE = 'tally-stripe-terminal';
export const STRIPE_TERMINAL_SETUP_REFUSAL = "The store's Stripe Terminal setup cannot take this payment; check the method's secret key and the currency"; // Shown at the till for any Stripe Terminal setup refusal; the cause goes only to the server log (front desk, app#734).
