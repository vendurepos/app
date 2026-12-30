import {
  decideProductEdit, type ProductEditChange, type ProductEditResult, type ProductEditSnapshot,
  type CommandResult, type OrderCreatePayload, type OrderRefundPayload, type OrderRefundResult,
  type RegisterClosureSubmitPayload, type RegisterCommandResult, type RegisterSessionOpenPayload,
} from '@tallyui/core';
import { barcodeOf, CATALOGUE, type CatalogueProduct } from './catalogue';
import { demoFacetValues } from './facets';
import { demoCategoryImage, demoProductImage } from './product-images';
import type { TallyClosureRead } from '../closure-history';
import type { CouponPricingRequest } from '../coupon-pricing';
import type { SalesReportV2, SalesReportV3, SalesReportV5, SalesReportV6, SalesReportV7 } from '../sales-report';
import type { ListedRegister } from '../register-choice';

// All mutable demo data is saved together, including the command ledger.
export const DEMO_STORAGE_KEY = 'vendurepos.demo-store.v1';
// Matches the plugin's /tally/v1/info (order.create 1–10 since 3.2a-1) with the dev store's OrderLevelTaxCalculationStrategy.
export const DEMO_INFO = {
  contracts: { 'order.create': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], register: [1], 'order.refund': [1] },
  maxShippingLines: 1,
  coupons: true,
  lineTax: { none: true, classes: true },
  taxRounding: { granularity: 'per_rate_group_items', mode: 'half_up' },
  receiptEmail: { v: 1 }, // the demo answers the receipt-email route (lib/receipt-email.ts), sending and storing nothing
  // 10.2n: the demo answers the product edit route (fetch.ts); the plugin advertises it from vendurepos/app#878
  productEdit: { v: 1 },
  // CHECKLIST 9.5: the receipt's address and phone; the name is empty, so receipts keep DEMO_STORE_NAME.
  receiptStore: { v: 1, name: '', address: '12 Market Street\nDublin 2', phone: '020 915 0100' },
  // The channel's shipping methods (shipping-methods.service.ts).
  shippingMethods: [{ id: 'standard-shipping', name: 'Standard shipping' }, { id: 'express-shipping', name: 'Express shipping' }],
  // The channel's Tally POS tender methods (3.2a-2, payment-methods.service.ts): the till's tender tiles.
  paymentMethods: [
    { code: 'cash', name: 'Cash', kind: 'cash' }, { code: 'card-terminal', name: 'Card terminal', kind: 'card' },
    { code: 'voucher', name: 'Gift voucher', kind: 'other' },
  ],
};
// e2e only: the demo's /info without the order.refund contract, as a store on an older plugin answers.
export const DEMO_INFO_NO_REFUND_KEY = 'vendurepos.demo.info_no_refund';
// e2e only: the demo's /info without paymentMethods, as a store on a plugin before 3.2a answers.
export const DEMO_INFO_NO_METHODS_KEY = 'vendurepos.demo.info_no_methods';
// e2e only: a store that does not advertise coupon pricing.
export const DEMO_INFO_NO_COUPONS_KEY = 'vendurepos.demo.info_no_coupons';
export const DEMO_COUPON = { code: 'welcome10', id: 'demo-welcome10', percent: 10 } as const;
/** The demo's second register (CHECKLIST 6.6), listed by GET /tally/v1/registers so the register picker has another to choose. */
export const DEMO_FRONT_COUNTER = { id: 'demo-front-counter', name: 'Front counter' } as const;
// The demo exposes the seed's tax-exclusive EUR shop-floor channel.
export const DEMO_CHANNEL = { defaultCurrencyCode: 'EUR', pricesIncludeTax: false, defaultTaxZone: { id: 'DE' } };
// Category ids shared by settings, rates and variant reads.
export const DEMO_CATEGORIES = [{ id: '1', name: 'Standard', isDefault: true }, { id: '2', name: 'Reduced', isDefault: false }];
// Stable product collection ids, separate from tax categories.
const DEMO_COLLECTIONS = ['Coffee', 'Drinkware', 'Apparel', 'Stationery', 'Gifts']
  .map((name, index) => ({ id: `cat${index + 1}`, name }));
// Demo data for the till's custom-field search (CHECKLIST 1.11).
const DEMO_MATERIALS: Record<CatalogueProduct['category'], string> = {
  Drinkware: 'stoneware', Coffee: 'arabica', Apparel: 'cotton', Stationery: 'recycled paper', Gifts: 'gift card',
};
/** The collections as the Admin API lists them, each featuring its category's picture (CHECKLIST 1.5b). */
export const DEMO_COLLECTION_IMAGES = DEMO_COLLECTIONS.map(collection => ({ ...collection, isPrivate: false,
  featuredAsset: { id: `demo-collection-asset-${collection.id}`, preview: demoCategoryImage(collection.name as CatalogueProduct['category']) } }));
// The four rates in dev/vendure-store/src/seed.ts, before filtering to the channel's zone.
export const DEMO_RATES = [
  { name: 'Standard DE', value: 19, category: { id: '1' }, zoneId: 'DE' },
  { name: 'Reduced DE', value: 7, category: { id: '2' }, zoneId: 'DE' },
  { name: 'Standard DK', value: 25, category: { id: '1' }, zoneId: 'DK' },
  { name: 'Reduced DK', value: 25, category: { id: '2' }, zoneId: 'DK' },
].map(rate => ({ ...rate, enabled: true, customerGroup: null }));
/** The category a line's or charge's tax class names: by id, or by name ignoring case and outer spaces. */
function taxCategoryOf(taxClass: string) {
  return DEMO_CATEGORIES.find(category => category.id === taxClass || category.name.toLowerCase() === taxClass.trim().toLowerCase());
}
/** A category's rate, in percent, in the channel's tax zone. */
function zoneRate(categoryId: string): number {
  return DEMO_RATES.find(rate => rate.category.id === categoryId && rate.zoneId === DEMO_CHANNEL.defaultTaxZone.id)!.value;
}
/** An option's or group's code, as Vendure's: its name lower-cased, with spaces as dashes. */
function optionCode(name: string) {
  return name.toLowerCase().replace(/\s+/g, '-');
}
/**
 * Vendure's optionGroups on product `index` (the connector's VendureOptionGroup): its CATALOGUE group names in order,
 * each with its distinct option names across the variants. A variant's options are in group order.
 */
function demoOptionGroups(product: CatalogueProduct, index: number) {
  return product.optionGroups.map((name, groupIndex) => {
    const id = `${index + 1}-g${groupIndex}`;
    const names = [...new Set(product.variants.map(variant => variant.options[groupIndex]))];
    return { id, code: optionCode(name), name, options: names.map(option =>
      ({ id: `${index + 1}-${groupIndex}-${option}`, name: option, code: optionCode(option), groupId: id })) };
  });
}
// The unsupported_version refusal's data key for each contract, as the plugin's command services name it.
const CONTRACT_DATA_KEY = { 'order.create': 'orderCreate', 'order.refund': 'orderRefund', register: 'register' } as const;
// Stable initial timestamps allow the connector's updatedAt probes and checkpoints to work.
const SEED_TIME = '2026-01-01T00:00:00.000Z';
// The seeded orders' cashier: the demo sign-in's email (DEMO_CREDENTIALS in fetch.ts, which imports this file).
const SEED_CASHIER = 'cashier@demo.vendurepos.com';
// Only the seed's shop-floor location is visible in the simulated POS channel.
const STOCK_LOCATION_ID = '2';
// Display name of the location whose on-hand stock the till edits.
const STOCK_LOCATION_NAME = 'Shop floor';
// Vendure expresses tax rates as percentages.
const PERCENT = 100;
// Payload tax rates use parts per million; Vendure uses percentages.
const PPM_PER_PERCENT = 10_000;
// The plugin's v2 sales report lists at most this many products (report.service.ts MAX_PRODUCTS).
const DEMO_REPORT_MAX_PRODUCTS = 100;
// The real plugin records POS payments under this method code.
const DEMO_PAYMENT_METHOD = 'tally-pos';
// Ada Lovelace's (c1) seeded staff note, shown on her customer sheet and never on a receipt.
export const DEMO_CUSTOMER_NOTE = 'Prefers oat milk; ask before adding a pastry.';
// Read-time, no stored field: Margaret Mead (c7) bought as a storefront guest (no User); Dorothy Vaughan (c8) and till-made customers are unverified, as Admin createCustomer gives.
const DEMO_GUEST_EMAIL = 'margaret@demo.vendurepos.com';
const DEMO_VERIFIED_EMAILS = ['ada', 'grace', 'alan', 'katherine', 'barbara', 'donald'].map(name => `${name}@demo.vendurepos.com`);
export function demoCustomerUser(customer: { emailAddress: string }): { id: string; verified: boolean } | null {
  const email = customer.emailAddress.trim().toLowerCase();
  return email === DEMO_GUEST_EMAIL ? null : { id: `u-${email}`, verified: DEMO_VERIFIED_EMAILS.includes(email) };
}

export type DemoStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type Command = { id: string; type: string; version: number; payload: any };
type Session = RegisterSessionOpenPayload & { status: 'open' | 'counting' | 'closed' };
type Movement = { movementId: string; sessionId: string; type: string; amountMinor: number; reason?: string; voids?: string; createdAt?: string; createdBy?: string };
type Customer = { __typename: 'Customer'; id: string; firstName: string; lastName: string; emailAddress: string; phoneNumber: string | null;
  createdAt: string; addresses: DemoAddress[]; groups: { id: string; name: string }[] };
type DemoAddress = {
  id: string; fullName: string; company: string | null; streetLine1: string; streetLine2: string | null;
  city: string; province: string | null; postalCode: string; country: { code: string }; phoneNumber?: string | null;
  defaultBillingAddress: boolean; defaultShippingAddress: boolean;
};
// One Vendure Refund on one payment; paymentIndex is the order's payment, method its till method.
type DemoRefund = {
  id: string; orderId: string; paymentIndex: number; total: number; shipping: number;
  lines: { orderLineId: string; quantity: number }[]; reason: string;
  clientRefundId: string; sessionId: string; method: string;
  // The till's refund time and cashier (absent on refunds saved before 8.1f), read by salesReport().
  createdAt?: string; cashierRef?: string;
};
// The fields of order()'s detail the refund rules read.
type RefundableOrder = {
  id: string; shippingWithTax: number; customFields: { tallyClientOrderId: string | null };
  lines: { id: string; quantity: number; proratedLinePriceWithTax: number; productVariant: { id: string } }[];
  payments: { id: string; amount: number; metadata: { tender: { method: string } } }[];
};
// A Vendure customer history entry of type CUSTOMER_NOTE, as the Admin API's Customer.history lists it.
type CustomerNoteEntry = { id: string; type: 'CUSTOMER_NOTE'; createdAt: string; isPublic: boolean; data: { note: string } };
type State = {
  customers: Customer[];
  customerNotes: Record<string, CustomerNoteEntry[]>;
  stock: Record<string, { quantity: number; updatedAt: string }>;
  ledger: Record<string, { fingerprint: string; result: CommandResult }>;
  orders: OrderCreatePayload[]; sessions: Record<string, Session>;
  movements: Movement[]; closures: RegisterClosureSubmitPayload[];
  refunds: DemoRefund[];
  products: Record<string, { name?: string; enabled?: boolean; updatedAt: string }>;
  variants: Record<string, { sku?: string; price?: number; trackInventory?: 'TRUE' | 'FALSE'; updatedAt: string }>;
};

// Seeded order 1 stands for an order placed in the Vendure storefront, not at the till: it has no till id or cashier, and it has shipped.
const DEMO_WEB_ORDER = {
  clientOrderId: 'seed-order-1', state: 'Shipped',
  fulfillments: [{ id: 'f1', state: 'Shipped', method: 'Courier', trackingCode: 'DEMO-TRACK-0001' }],
};

function seed(): State {
  const stock: State['stock'] = {};
  let index = 0;
  for (const product of CATALOGUE) for (const variant of product.variants) {
    index++;
    if (product.trackInventory) stock[String(index)] = { quantity: variant.shopFloorStock, updatedAt: SEED_TIME };
  }
  const groupsByEmail: Record<string, Customer['groups']> = {
    'ada@demo.vendurepos.com': [{ id: 'g1', name: 'Coffee club' }],
    'alan@demo.vendurepos.com': [{ id: 'g2', name: 'Trade' }, { id: 'g1', name: 'Coffee club' }],
  };
  const customers: Customer[] = [
    ['Ada', 'Lovelace', 'ada@demo.vendurepos.com', '2026-02-03T10:00:00.000Z', '12 Engine Row', 'London', null, 'N1 9GU', 'GB', null],
    ['Grace', 'Hopper', 'grace@demo.vendurepos.com', '2026-03-14T10:00:00.000Z', '40 Compiler Court', 'Arlington', 'VA', '22202', 'US', null],
    ['Alan', 'Turing', 'alan@demo.vendurepos.com', '2026-04-21T10:00:00.000Z', '7 Enigma Lane', 'Wilmslow', null, 'SK9 1AA', 'GB', 'Bombe Works'],
    ['Katherine', 'Johnson', 'katherine@demo.vendurepos.com', '2026-05-09T10:00:00.000Z', '500 Orbit Drive', 'Hampton', 'VA', '23681', 'US', null],
    ['Barbara', 'Liskov', 'barbara@demo.vendurepos.com', '2026-06-30T10:00:00.000Z', '32 Substitution Street', 'Cambridge', 'MA', '02139', 'US', null],
    ['Donald', 'Knuth', 'donald@demo.vendurepos.com', '2026-08-12T10:00:00.000Z', '353 Volume Way', 'Stanford', 'CA', '94305', 'US', null],
    ['Margaret', 'Mead', 'margaret@demo.vendurepos.com', '2026-09-05T10:00:00.000Z'],
    ['Dorothy', 'Vaughan', 'dorothy@demo.vendurepos.com', '2026-10-18T10:00:00.000Z'],
  ].map(([firstName, lastName, emailAddress, createdAt, streetLine1, city, province, postalCode, code, company], index) => ({
    __typename: 'Customer', id: `c${index + 1}`, firstName: firstName!, lastName: lastName!, emailAddress: emailAddress!, phoneNumber: null,
    groups: groupsByEmail[emailAddress!] ?? [],
    createdAt: createdAt!, addresses: streetLine1 ? [{ id: `a${index + 1}`, fullName: `${firstName} ${lastName}`, company,
      streetLine1, streetLine2: null, city: city!, province, postalCode: postalCode!, country: { code: code! },
      defaultBillingAddress: true, defaultShippingAddress: true }] : [],
  }));
  const variants = CATALOGUE.flatMap(product => product.variants.map(variant => ({
    ...variant, title: [product.name, ...variant.options].join(' '),
  })));
  // Server-side history predates the stock baseline; it does not decrement today's till stock.
  const orders: OrderCreatePayload[] = [
    { skus: ['TALLY-MUG'], ratePpm: 190_000, createdAt: '2025-12-28T10:00:00.000Z' },
    { skus: ['ESP-250', 'FIL-500'], ratePpm: 70_000, createdAt: '2025-12-29T11:00:00.000Z' },
    { skus: ['TOTE'], ratePpm: 190_000, createdAt: '2025-12-30T14:00:00.000Z', customer: { customerId: customers[0].id, email: customers[0].emailAddress } },
  ].map(({ skus, ratePpm, createdAt, customer }, orderIndex) => {
    const clientOrderId = `seed-order-${orderIndex + 1}`;
    const lines = skus.map((sku, lineIndex) => {
      const variantIndex = variants.findIndex(variant => variant.sku === sku);
      const variant = variants[variantIndex];
      return { clientLineId: `${clientOrderId}-${lineIndex + 1}`, variantId: String(variantIndex + 1),
        title: variant.title, quantity: 1, unitPriceMinor: variant.priceMinor };
    });
    const subtotalMinor = lines.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0);
    const taxMinor = Math.round(subtotalMinor * ratePpm / 1_000_000);
    const totalMinor = subtotalMinor + taxMinor;
    return { clientOrderId, createdAt, currency: 'EUR', pricesIncludeTax: false, lines, customer,
      cashierRef: SEED_CASHIER,
      subtotalMinor, taxMinor, totalMinor,
      payments: [{ clientPaymentId: `${clientOrderId}-payment`, method: 'cash', amountMinor: totalMinor }],
      display: { currency: 'EUR', exponent: 2, taxInclusive: false, subtotalMinor, discountMinor: 0,
        taxMinor, totalMinor, orderDiscountMinor: 0,
        lines: lines.map(line => ({ clientLineId: line.clientLineId, amountMinor: line.unitPriceMinor * line.quantity, discounts: [] })) },
      taxByRate: [{ ratePpm, netMinor: subtotalMinor, taxMinor, grossMinor: totalMinor }],
    };
  });
  const customerNotes: State['customerNotes'] = {
    c1: [{ id: 'cn1', type: 'CUSTOMER_NOTE', createdAt: '2026-02-03T10:05:00.000Z', isPublic: false, data: { note: DEMO_CUSTOMER_NOTE } }],
  };
  return { stock, ledger: {}, orders, sessions: {}, movements: [], closures: [], customers, customerNotes, refunds: [], products: {}, variants: {} };
}

// Front counter's closure yesterday in device time (the app's store zone), so the Closures list shows another register (CHECKLIST 8.2).
function seededClosure(): TallyClosureRead {
  const now = new Date(), cash = { cash: 15000 };
  const at = (hours: number, minutes = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hours, minutes);
  return { closureId: 'demo-front-counter-closure-1', sessionId: 'demo-front-counter-session-1', registerId: DEMO_FRONT_COUNTER.id, number: 1,
    businessDay: at(12).toLocaleDateString('en-CA'), openedAt: at(8).toISOString(), closedAt: at(17, 30).toISOString(), closedBy: null,
    approvedBy: null, tillExpected: cash, counted: cash, expected: cash, variance: { cash: 0 }, periodSalesTotalMinor: 24550, periodRefundsTotalMinor: 0,
    perpetualSalesTotalMinor: 24550, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: 'demo', orderIds: [],
    movementIds: [], receivedAt: at(17, 30).toISOString(), countedFloatMinor: 12000 };
}

/** A stock entry's next updatedAt: now, and always later than the last. */
function nextUpdatedAt(updatedAt: string): string {
  return new Date(Math.max(Date.now(), Date.parse(updatedAt) + 1)).toISOString();
}

/** Canonical command content, like the plugin's fingerprint, without its Node-only SHA-256 import. */
function fingerprint({ type, version, payload }: Command): string {
  return JSON.stringify({ type, version, payload }, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

function demoOrderCode(id: string): string {
  return `DEMO-${id.padStart(6, '0')}`;
}

function sameEmail(a: string, b: string | undefined): boolean {
  return a.trim().toLowerCase() === b?.trim().toLowerCase();
}

function couponAmountMinor(line: { unitPriceMinor: number; quantity: number }): number {
  return Math.round(line.unitPriceMinor * line.quantity * DEMO_COUPON.percent / PERCENT);
}

export function largestRemainder(total: number, weights: number[]): number[] {
  const sum = weights.reduce((sum, weight) => sum + weight, 0);
  const exact = weights.map(weight => total * (sum === 0 ? 1 : weight) / (sum || weights.length));
  const shares = exact.map(Math.floor);
  const remaining = total - shares.reduce((sum, share) => sum + share, 0);
  const ranked = exact.map((share, index) => ({ index, remainder: share - shares[index] }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of ranked.slice(0, remaining)) shares[index]++;
  return shares;
}

export class DemoStore {
  private state: State;
  constructor(private storage?: DemoStorage) {
    const saved = storage?.getItem(DEMO_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved); // State saved before customers existed gets the seeded ones; before refunds, none; before variant edits, none; before customer notes, the seeded ones.
      this.state = { ...parsed, customers: Array.isArray(parsed.customers) ? parsed.customers : seed().customers,
        customerNotes: parsed.customerNotes && typeof parsed.customerNotes === 'object' ? parsed.customerNotes : seed().customerNotes,
        products: parsed.products && typeof parsed.products === 'object' ? parsed.products : {},
        refunds: Array.isArray(parsed.refunds) ? parsed.refunds : [], variants: parsed.variants && typeof parsed.variants === 'object' ? parsed.variants : {} };
    } else this.state = seed();
  }

  info() {
    const noRefund = this.storage?.getItem(DEMO_INFO_NO_REFUND_KEY) === '1', noMethods = this.storage?.getItem(DEMO_INFO_NO_METHODS_KEY) === '1';
    const noCoupons = this.storage?.getItem(DEMO_INFO_NO_COUPONS_KEY) === '1';
    if (!noRefund && !noMethods && !noCoupons) return DEMO_INFO;
    const { 'order.refund': _refund, ...contracts } = DEMO_INFO.contracts;
    const { paymentMethods, coupons, ...info } = DEMO_INFO;
    return { ...info, contracts: noRefund ? contracts : DEMO_INFO.contracts,
      ...(!noMethods ? { paymentMethods } : {}), ...(!noCoupons ? { coupons } : {}) };
  }

  priceCoupons(body: unknown): { status: number; body: unknown } {
    const invalid = { status: 400, body: { code: 'invalid_payload', message: 'Expected a sale to price' } };
    if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid;
    const { currency, codes, lines } = body as CouponPricingRequest;
    if (currency !== DEMO_CHANNEL.defaultCurrencyCode || !Array.isArray(codes) || codes.length < 1 || codes.length > 10
      || codes.some(code => typeof code !== 'string' || !code.length)
      || !Array.isArray(lines) || lines.length < 1 || lines.length > 100
      || lines.some(line => typeof line?.clientLineId !== 'string' || !line.clientLineId.length
        || !Number.isInteger(line.quantity) || line.quantity < 1
        || !Number.isInteger(line.unitPriceMinor) || line.unitPriceMinor < 0
        || (line.discountMinor !== undefined && (!Number.isInteger(line.discountMinor) || line.discountMinor < 0)))) return invalid;
    const unknown = codes.find(code => code.toLowerCase() !== DEMO_COUPON.code);
    if (unknown) return { status: 200, body: { refusal: `Coupon ${unknown} isn't valid` } };
    const amounts = [];
    for (const line of lines) {
      const price = line.unitPriceMinor * line.quantity;
      const amountMinor = couponAmountMinor(line);
      if (!amountMinor) continue;
      if (amountMinor + (line.discountMinor ?? 0) > price) {
        return { status: 200, body: { refusal: `Coupon ${codes[0]} and the line's discount together exceed its price` } };
      }
      amounts.push({ lineId: line.clientLineId, amountMinor });
    }
    if (!amounts.length) return { status: 200, body: { refusal: `Coupon ${codes[0]} doesn't apply to this sale` } };
    const coupon = { couponId: DEMO_COUPON.id, code: DEMO_COUPON.code, lines: amounts };
    return { status: 200, body: { priced: Object.fromEntries(codes.map(code => [code, coupon])) } };
  }

  reset(): void {
    this.state = seed();
    this.storage?.removeItem(DEMO_STORAGE_KEY);
  }

  customers({ q = '', take = 20 }: { q?: string; take?: number } = {}) {
    const items = this.state.customers.filter(customer =>
      [customer.emailAddress, customer.firstName, customer.lastName].some(value => value.toLowerCase().includes(q.toLowerCase())))
      .sort((a, b) => a.lastName.localeCompare(b.lastName));
    return { totalItems: items.length, items: items.slice(0, take) };
  }

  customer(id: string) {
    return this.state.customers.find(customer => customer.id === id) ?? null;
  }

  customerList(): Customer[] { return this.state.customers; }

  /** The customer's CUSTOMER_NOTE history entries, as Customer.history lists them; none for a customer without notes. */
  customerHistory(id: string): CustomerNoteEntry[] { return this.state.customerNotes[id] ?? []; }

  /** addNoteToCustomer: appends a note entry and returns the customer; null for an unknown customer. */
  addCustomerNote(input: { id: string; note: string; isPublic: boolean }) {
    const customer = this.customer(input.id);
    if (!customer) return null;
    const total = Object.values(this.state.customerNotes).reduce((sum, entries) => sum + entries.length, 0);
    (this.state.customerNotes[input.id] ??= []).push({ id: `cn${total + 1}`, type: 'CUSTOMER_NOTE', createdAt: new Date().toISOString(),
      isPublic: input.isPublic, data: { note: input.note } });
    this.save();
    return customer;
  }

  /** GET /tally/v1/registers/:id: a listed register and its closures, newest first; null for an unknown id.
   * Its live session carries its movements, as in the plugin's registers.controller / register.service. */
  register(id: string, skip: number, take: number) {
    const listed = this.registers().find(item => item.id === id);
    if (!listed) return null;
    const stored = this.state.closures.filter(closure => closure.registerId === id).reverse().map(({ approval: _approval, ...p }): TallyClosureRead => ({
      ...p, businessDay: p.businessDay ?? null, closedBy: p.closedBy ?? null, approvedBy: p.approvedBy ?? null, ...this.closureFigures(p), receivedAt: p.closedAt,
      countedFloatMinor: this.state.sessions[p.sessionId].countedFloatMinor }));
    const items = stored.length || id !== DEMO_FRONT_COUNTER.id ? stored : [seededClosure()];
    const live = Object.values(this.state.sessions).find(session => session.registerId === id && session.status !== 'closed');
    const session = live ? { id: live.sessionId, status: live.status, openedAt: live.openedAt, openedBy: live.openedBy ?? null,
      deviceName: live.deviceName ?? null, countedFloatMinor: live.countedFloatMinor, ...this.figures(live.sessionId),
      movements: this.state.movements.filter(row => row.sessionId === live.sessionId).map(row => ({ id: row.movementId, type: row.type, amountMinor: row.amountMinor,
        reason: row.reason ?? null, voids: row.voids ?? null, createdAt: row.createdAt ?? live.openedAt, createdBy: row.createdBy ?? null })), failedRefunds: [] } : null;
    return { version: 1, register: { id, receivedAt: listed.receivedAt }, counters: {}, session,
      closures: { items: items.slice(skip, skip + take), totalItems: items.length, skip, take } };
  }

  /** GET /tally/v1/registers: one row per register seen in a session, newest first, then Front counter if it has none. */
  registers(): ListedRegister[] {
    const sessions = Object.values(this.state.sessions).reverse();
    const items: ListedRegister[] = [];
    for (const { registerId, openedAt, deviceName } of sessions) {
      if (items.some(item => item.id === registerId)) continue;
      const live = sessions.find(session => session.registerId === registerId && session.status !== 'closed');
      items.push({
        id: registerId, receivedAt: openedAt,
        lastDeviceName: deviceName ?? (registerId === DEMO_FRONT_COUNTER.id ? DEMO_FRONT_COUNTER.name : null),
        session: live && live.status !== 'closed'
          ? { status: live.status, openedAt: live.openedAt, openedBy: live.openedBy ?? null, deviceName: live.deviceName ?? null } : null,
      });
    }
    if (!items.some(item => item.id === DEMO_FRONT_COUNTER.id)) {
      items.push({ id: DEMO_FRONT_COUNTER.id, receivedAt: '2026-01-01T00:00:00.000Z', lastDeviceName: DEMO_FRONT_COUNTER.name, session: null });
    }
    return items;
  }

  createCustomer(input: { firstName: string; lastName: string; emailAddress: string; phoneNumber?: string }) {
    if (this.state.customers.some(customer => sameEmail(customer.emailAddress, input.emailAddress))) return {
      __typename: 'EmailAddressConflictError', errorCode: 'EMAIL_ADDRESS_CONFLICT_ERROR', message: 'The email address is not available.',
    };
    const customer: Customer = { ...input, __typename: 'Customer', id: `c${this.state.customers.length + 1}`, phoneNumber: input.phoneNumber ?? null,
      createdAt: new Date().toISOString(), addresses: [], groups: [] };
    this.state.customers.push(customer);
    this.save();
    return customer;
  }

  updateCustomer(input: { id: string; firstName?: string; lastName?: string; emailAddress?: string; phoneNumber?: string }) {
    const customer = this.state.customers.find(customer => customer.id === input.id);
    if (!customer) return null;
    if (input.emailAddress !== undefined && this.state.customers.some(other => other.id !== input.id && sameEmail(other.emailAddress, input.emailAddress))) return {
      __typename: 'EmailAddressConflictError', errorCode: 'EMAIL_ADDRESS_CONFLICT_ERROR', message: 'The email address is not available.',
    };
    for (const field of ['firstName', 'lastName', 'emailAddress', 'phoneNumber'] as const) {
      if (input[field] !== undefined) customer[field] = input[field];
    }
    this.save();
    return customer;
  }

  /** createCustomerAddress (with customerId) or updateCustomerAddress: Vendure's AddressInput fields, as given. */
  saveAddress({ id, countryCode, ...fields }: Partial<Omit<DemoAddress, 'country'>> & { countryCode?: string }, customerId?: string) {
    const owner = this.state.customers.find(customer => customerId ? customer.id === customerId : customer.addresses.some(address => address.id === id));
    if (!owner) return null;
    let address = owner.addresses.find(entry => entry.id === id);
    // Seeded ids follow the customer's index, so a new id is the first one no address holds.
    const taken = new Set(this.state.customers.flatMap(customer => customer.addresses.map(entry => entry.id)));
    let next = 1; while (taken.has(`a${next}`)) next += 1;
    if (!address) owner.addresses.push(address = { id: `a${next}`, fullName: '', company: null,
      streetLine1: '', streetLine2: null, city: '', province: null, postalCode: '', country: { code: '' }, defaultBillingAddress: false, defaultShippingAddress: false });
    Object.assign(address, fields, countryCode !== undefined ? { country: { code: countryCode } } : {});
    this.save();
    return address;
  }

  /** deleteCustomerAddress: as Vendure, the first remaining address by id takes over a deleted default. */
  deleteAddress(id: string): boolean {
    const owner = this.state.customers.find(customer => customer.addresses.some(address => address.id === id));
    if (!owner) return false;
    const removed = owner.addresses.find(address => address.id === id)!;
    owner.addresses = owner.addresses.filter(address => address.id !== id);
    if ((removed.defaultBillingAddress || removed.defaultShippingAddress) && owner.addresses.length > 0) {
      const [next] = [...owner.addresses].sort((a, b) => (a.id < b.id ? -1 : 1));
      if (removed.defaultBillingAddress) next.defaultBillingAddress = true;
      if (removed.defaultShippingAddress) next.defaultShippingAddress = true;
    }
    this.save();
    return true;
  }

  products() {
    let variantIndex = 0;
    // Each product's bundled picture; variants keep featuredAsset null and fall back to it, as in Vendure.
    const assets: { id: string; preview: string }[] = CATALOGUE.map((product, index) =>
      ({ id: `demo-asset-${index + 1}`, preview: demoProductImage(product.slug) }));
    return CATALOGUE.map((product, index) => ({
      id: String(index + 1), createdAt: SEED_TIME, updatedAt: this.state.products[index + 1]?.updatedAt ?? SEED_TIME,
      name: this.state.products[index + 1]?.name ?? product.name, slug: product.slug, description: `${product.name} (VendurePOS dev seed)`,
      enabled: this.state.products[index + 1]?.enabled ?? true,
      featuredAsset: assets[index], assets: [assets[index]], collections: DEMO_COLLECTION_IMAGES.filter(collection => collection.name === product.category)
        .map(({ id, name, featuredAsset }) => ({ id, name, featuredAsset })), facetValues: demoFacetValues(product),
      optionGroups: demoOptionGroups(product, index),
      customFields: { material: DEMO_MATERIALS[product.category], tags: [] },
      variants: product.variants.map(variant => {
        const id = String(++variantIndex);
        const category = DEMO_CATEGORIES.find(category => category.name === product.taxCategory)!;
        const rate = zoneRate(category.id);
        const edit = this.state.variants[id];
        const stockAt = this.state.stock[id]?.updatedAt ?? SEED_TIME, editAt = edit?.updatedAt ?? SEED_TIME;
        const price = edit?.price ?? variant.priceMinor;
        return {
          id, productId: String(index + 1), updatedAt: editAt > stockAt ? editAt : stockAt,
          name: [product.name, ...variant.options].join(' '), sku: edit?.sku ?? variant.sku,
          price, priceWithTax: Math.round(price * (PERCENT + rate) / PERCENT),
          currencyCode: DEMO_CHANNEL.defaultCurrencyCode, enabled: true, featuredAsset: null,
          trackInventory: edit?.trackInventory ?? (product.trackInventory ? 'TRUE' : 'FALSE'), outOfStockThreshold: 0, useGlobalOutOfStockThreshold: true,
          stockLevels: [{ stockLocationId: STOCK_LOCATION_ID, stockOnHand: this.state.stock[id]?.quantity ?? variant.shopFloorStock, stockAllocated: 0 }],
          options: variant.options.map((name, optionIndex) => ({
            id: `${index + 1}-${optionIndex}-${name}`, name, code: optionCode(name), groupId: `${index + 1}-g${optionIndex}`,
          })),
          taxCategory: { id: category.id },
          customFields: { barcode: barcodeOf(variantIndex - 1), supplierCode: `SUP-${String(variantIndex).padStart(4, '0')}` },
        };
      }),
    }));
  }
  productEditSnapshot(productId: string, variantId?: string): ProductEditSnapshot | 'product_not_found' | 'variant_not_found' {
    const product = this.products().find(row => row.id === productId);
    if (!product) return 'product_not_found';
    const variant = variantId !== undefined ? product.variants.find(row => row.id === variantId)
      : product.variants.length === 1 ? product.variants[0] : undefined;
    if (variantId !== undefined && !variant) return 'variant_not_found';
    const snapshot: ProductEditSnapshot = variant ? {
      sku: { value: variant.sku === '' ? null : variant.sku },
      basePrice: { amount: variant.price, currency: DEMO_CHANNEL.defaultCurrencyCode, taxInclusive: DEMO_CHANNEL.pricesIncludeTax },
      stockOnHand: { quantity: variant.stockLevels[0].stockOnHand, location: { id: STOCK_LOCATION_ID, name: STOCK_LOCATION_NAME } },
      manageStock: { value: variant.trackInventory === 'TRUE' ? 'on' : 'off' },
    } : {};
    if (variantId !== undefined) return snapshot;
    return { ...snapshot, name: { value: product.name }, status: { value: product.enabled ? 'enabled' : 'disabled', options: [
      { value: 'enabled', label: 'Enabled', leavesTill: false }, { value: 'disabled', label: 'Disabled', leavesTill: true },
    ] }, readOnly: {
      categories: { reason: "Vendure sets a product's collections by each collection's filters; change them in the Vendure Admin." },
      meta: { reason: 'Custom fields are edited in the Vendure Admin.' },
    } };
  }

  applyProductEdit(productId: string, body: { change: ProductEditChange; variantId?: string }): ProductEditResult {
    const { change, variantId } = body;
    const fresh = this.productEditSnapshot(productId, variantId);
    if (typeof fresh === 'string') return { status: 'refused', code: 'not_found' };
    if (change.field === 'salePrice' || change.field === 'categories' || change.field === 'meta') {
      return { status: 'refused', code: 'invalid', message: `${change.field} is not editable in Vendure` };
    }
    if ((change.field === 'name' && (typeof change.to !== 'string' || change.to.trim() === '')) ||
        (change.field === 'sku' && change.to !== null && (typeof change.to !== 'string' || change.to === '')) ||
        ((change.field === 'stockOnHand' || change.field === 'basePrice') && (!Number.isInteger(change.to) || change.to < 0 || change.to > 2147483647)) ||
        (change.field === 'status' && change.to !== 'enabled' && change.to !== 'disabled')) return { status: 'refused', code: 'invalid' };
    const decision = decideProductEdit(change, fresh);
    if ('status' in decision) return decision;
    const product = this.products().find(row => row.id === productId)!;
    if (change.field === 'name' || change.field === 'status') {
      this.state.products[productId] = { ...this.state.products[productId], updatedAt: nextUpdatedAt(product.updatedAt),
        ...(change.field === 'name' ? { name: change.to } : { enabled: change.to === 'enabled' }) };
    } else {
      const variant = variantId === undefined ? product.variants[0] : product.variants.find(row => row.id === variantId)!;
      const { id } = variant;
      switch (change.field) {
        case 'sku': this.state.variants[id] = { ...this.state.variants[id], sku: change.to ?? '', updatedAt: nextUpdatedAt(variant.updatedAt) }; break;
        case 'basePrice': this.updateVariants([{ id, price: change.to }]); break;
        case 'stockOnHand': this.updateVariants([{ id, stockLevels: [{ stockLocationId: STOCK_LOCATION_ID, stockOnHand: change.to }] }]); break;
        case 'manageStock': this.updateVariants([{ id, trackInventory: change.to === 'on' ? 'TRUE' : 'FALSE' }]); break;
      }
    }
    this.save();
    return { status: 'saved', snapshot: this.productEditSnapshot(productId, variantId) as ProductEditSnapshot };
  }

  /** Vendure's updateProductVariants: sets a variant's price, stock on hand and stock tracking, and bumps its updatedAt so the variant feed re-delivers it. */
  updateVariants(inputs: { id: string; price?: number; stockLevels?: { stockLocationId: string; stockOnHand: number }[]; trackInventory?: 'TRUE' | 'FALSE' }[]) {
    // The demo has one stock location, nothing allocated and threshold 0, so the stock it stores is stockLevels[0].stockOnHand.
    const current = new Map(this.products().flatMap(product => product.variants).map(variant => [variant.id, variant]));
    for (const { id, price, stockLevels, trackInventory } of inputs) {
      const variant = current.get(id);
      if (!variant) continue;
      const updatedAt = nextUpdatedAt(variant.updatedAt);
      this.state.variants[id] = { ...this.state.variants[id], ...(price !== undefined ? { price } : {}), ...(trackInventory ? { trackInventory } : {}), updatedAt };
      if (stockLevels?.[0]) this.state.stock[id] = { quantity: stockLevels[0].stockOnHand, updatedAt };
    }
    this.save();
    const updated = new Map(this.products().flatMap(product => product.variants).map(variant => [variant.id, variant]));
    return inputs.flatMap(({ id }) => updated.get(id) ?? []);
  }

  /** The store's orders in the connector's VendureOrderSummary shape (TallyUI 3.9.0 listVendureOrders). */
  orderSummaries(): Record<string, unknown>[] {
    return this.state.orders.map((order, index) => {
      const id = String(index + 1);
      const customer = this.state.customers.find(customer =>
        order.customer?.customerId ? customer.id === order.customer.customerId : sameEmail(customer.emailAddress, order.customer?.email));
      const web = order.clientOrderId === DEMO_WEB_ORDER.clientOrderId;
      return {
        id, code: demoOrderCode(id), state: web ? DEMO_WEB_ORDER.state : 'PaymentSettled', orderPlacedAt: order.createdAt, updatedAt: order.createdAt,
        currencyCode: order.currency, totalQuantity: order.lines.reduce((sum, line) => sum + line.quantity, 0),
        total: order.totalMinor - order.taxMinor, totalWithTax: order.totalMinor,
        customer: customer ? { id: customer.id, firstName: customer.firstName, lastName: customer.lastName, emailAddress: customer.emailAddress } : null,
        customFields: {
          tallyClientOrderId: web ? null : order.clientOrderId, tallySaleAt: order.createdAt,
          tallyRegisterId: order.registerId ?? null, tallySessionId: order.sessionId ?? null,
          tallyCashierRef: web ? null : order.cashierRef ?? null,
          tallyRejected: false, tallyRejectedClientOrderId: null,
        },
      };
    });
  }

  order(id: string): Record<string, unknown> | null {
    const payload = this.state.orders[Number(id) - 1];
    if (!payload) return null;
    const summary = this.orderSummaries()[Number(id) - 1];
    const info = this.info();
    const listedCodes = info.paymentMethods?.map(listed => listed.code) ?? [];
    const surcharges = (payload.fees ?? []).map((fee, index) => {
      const gross = payload.pricesIncludeTax ? fee.amountMinor : fee.amountMinor + fee.taxMinor;
      return { id: `${id}-fee-${index}`, description: fee.name, sku: '', price: gross - fee.taxMinor, priceWithTax: gross };
    });
    const shippingLines = (payload.shipping ?? []).map(entry => {
      const gross = payload.pricesIncludeTax ? entry.amountMinor : entry.amountMinor + entry.taxMinor;
      const net = gross - entry.taxMinor;
      return { shippingMethod: { name: entry.name }, price: net, priceWithTax: gross,
        discountedPrice: net, discountedPriceWithTax: gross };
    });
    const charges = [...surcharges, ...shippingLines];
    const goodsGross = payload.totalMinor - charges.reduce((sum, charge) => sum + charge.priceWithTax, 0);
    const goodsNet = payload.totalMinor - payload.taxMinor - charges.reduce((sum, charge) => sum + charge.price, 0);
    const variants = this.products().flatMap(product => product.variants);
    const lineDetails = payload.lines.map(line => {
      const variant = variants.find(variant => variant.id === line.variantId);
      const taxClass = line.custom?.taxClass;
      const category = (variant ? DEMO_CATEGORIES.find(category => category.id === variant.taxCategory.id)
        : taxClass !== undefined ? taxCategoryOf(taxClass) : undefined)
        ?? DEMO_CATEGORIES.find(category => category.isDefault)!;
      const taxRate = !variant && line.custom?.taxStatus === 'none' ? 0
        : zoneRate(category.id);
      return { variant, taxRate };
    });
    const allocations = (payload.coupons ?? []).flatMap(coupon => coupon.lines ?? []);
    const weights = payload.lines.map(line => {
      const coupons = allocations.filter(share => share.clientLineId === line.clientLineId)
        .reduce((sum, share) => sum + share.discountMinor + (payload.pricesIncludeTax ? share.discountTaxMinor : 0), 0);
      return Math.max(0, line.unitPriceMinor * line.quantity - (line.discountMinor ?? 0) - coupons);
    });
    // Share the total on the other tax basis using each line's own rate (#1216).
    const grossWeights = payload.pricesIncludeTax ? weights
      : weights.map((weight, index) => weight * (PERCENT + lineDetails[index].taxRate));
    const netWeights = payload.pricesIncludeTax
      ? weights.map((weight, index) => weight / (PERCENT + lineDetails[index].taxRate)) : weights;
    const grossShares = largestRemainder(goodsGross, grossWeights);
    const netShares = largestRemainder(goodsNet, netWeights);
    const lines = payload.lines.map((line, index) => {
      const { variant, taxRate } = lineDetails[index];
      const unitPrice = line.unitPriceMinor;
      const linePrice = unitPrice * line.quantity;
      return {
        id: `${id}-${index + 1}`, quantity: line.quantity, orderPlacedQuantity: line.quantity,
        productVariant: { id: line.variantId ?? '', name: line.custom ? line.custom.name : line.title ?? variant!.name,
          sku: variant?.sku ?? line.custom?.sku ?? '' },
        customFields: { tallyCustomName: line.custom?.name ?? null, tallyCustomSku: line.custom?.sku ?? null,
          tallyUnitPrice: unitPrice, tallyPriceIncludesTax: payload.pricesIncludeTax, tallyClientLineId: line.clientLineId },
        taxRate, discounts: [],
        proratedLinePrice: netShares[index], proratedLinePriceWithTax: grossShares[index],
        discountedLinePrice: netShares[index], discountedLinePriceWithTax: grossShares[index],
        proratedUnitPrice: Math.round(netShares[index] / line.quantity), proratedUnitPriceWithTax: Math.round(grossShares[index] / line.quantity),
        unitPrice, linePrice,
        unitPriceWithTax: payload.pricesIncludeTax ? unitPrice : Math.round(unitPrice * (PERCENT + taxRate) / PERCENT),
        linePriceWithTax: payload.pricesIncludeTax ? linePrice : Math.round(linePrice * (PERCENT + taxRate) / PERCENT),
      };
    });
    return {
      ...summary, active: false, couponCodes: (payload.coupons ?? []).map(c => c.code), discounts: [],
      fulfillments: payload.clientOrderId === DEMO_WEB_ORDER.clientOrderId ? DEMO_WEB_ORDER.fulfillments : [],
      customFields: { ...summary.customFields as Record<string, unknown>, tallyPayments: JSON.stringify(payload.payments), tallyShipping: null,
        tallySnapshot: JSON.stringify({ display: payload.display, taxByRate: payload.taxByRate }) },
      lines, surcharges, shippingLines,
      // Vendure counts surcharges in the subtotal; shipping stays outside it.
      subTotal: [...netShares, ...surcharges.map(charge => charge.price)].reduce((sum, amount) => sum + amount, 0),
      subTotalWithTax: [...grossShares, ...surcharges.map(charge => charge.priceWithTax)].reduce((sum, amount) => sum + amount, 0),
      shipping: shippingLines.reduce((sum, line) => sum + line.price, 0),
      shippingWithTax: shippingLines.reduce((sum, line) => sum + line.priceWithTax, 0),
      taxSummary: payload.taxByRate?.map(rate => ({ description: rate.code ?? `${rate.ratePpm / PPM_PER_PERCENT}%`,
        taxRate: rate.ratePpm / PPM_PER_PERCENT, taxBase: rate.netMinor, taxTotal: rate.taxMinor }))
        ?? [{ description: 'Tax', taxRate: 0, taxBase: payload.totalMinor - payload.taxMinor, taxTotal: payload.taxMinor }],
      // The plugin's R2: a leg's methodId, else its till method when /info lists that code, else tally-pos.
      payments: payload.payments.map((payment, index) => ({ id: `${id}-p${index + 1}`,
        method: payment.methodId ?? (listedCodes.includes(payment.method) ? payment.method : DEMO_PAYMENT_METHOD),
        amount: payment.amountMinor, state: 'Settled', transactionId: payment.clientPaymentId, createdAt: payload.createdAt,
        metadata: { tender: payment },
        refunds: this.state.refunds.filter(refund => refund.orderId === id && refund.paymentIndex === index).map(refund => ({
          id: refund.id, total: refund.total, items: refund.total - refund.shipping, shipping: refund.shipping, adjustment: 0,
          state: 'Settled', reason: refund.reason, lines: refund.lines,
          metadata: { tallyMethod: refund.method, tallySessionId: refund.sessionId, tallyClientRefundId: refund.clientRefundId },
        })) })),
    };
  }

  /**
   * GET /tally/v1/reports/sales/v7, aggregated as the plugin's salesV7 (report.service.ts) does: till sales only (not the
   * storefront order), sale time in [from, to), the register and cashier filters, and each order's amounts from order().
   * `online` is the storefront order (Shipped, never Cancelled) placed in the range, null under a register or cashier filter.
   */
  salesReport(query: { from: string; to: string; timezone: string; registerId?: string; cashierId?: string }): SalesReportV7 {
    type Detail = { subTotal: number; subTotalWithTax: number; shipping: number; shippingWithTax: number;
      lines: { quantity: number; proratedLinePriceWithTax: number; productVariant: { id: string; name: string; sku: string } }[];
      taxSummary: { description: string; taxRate: number; taxBase: number; taxTotal: number }[] };
    const from = Date.parse(query.from), to = Date.parse(query.to);
    const inRange = (at: string) => Date.parse(at) >= from && Date.parse(at) < to;
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: query.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
    const hourKey = (at: string) => {
      const part = Object.fromEntries(parts.formatToParts(new Date(at)).map(({ type, value }) => [type, value]));
      return `${part.year}-${part.month}-${part.day}T${part.hour}`;
    };
    const bucket = <T>(map: Map<string, T>, key: string, make: () => T) => map.get(key) ?? map.set(key, make()).get(key)!;
    const byHour = new Map<string, SalesReportV2['byHour'][number]>();
    const hourOf = (at: string) => { const hour = hourKey(at); return bucket(byHour, hour, () => ({ hour, orderCount: 0, salesMinor: 0, refundsMinor: 0 })); };
    const byMethod = new Map<string, SalesReportV2['byMethod'][number] & { ids: Set<string> }>();
    const methodOf = (method: string) => bucket(byMethod, method, () => ({ method, salesMinor: 0, refundsMinor: 0, orderCount: 0, refundCount: 0, ids: new Set<string>() }));
    const products = new Map<string, SalesReportV2['products'][number]>();
    const taxes = new Map<string, SalesReportV2['taxes'][number]>();
    const orders = { count: 0, salesMinor: 0, taxMinor: 0, discountsMinor: 0, itemCount: 0 };
    const totals: number[] = [];
    const categories = new Map<string, SalesReportV3['categories'][number]>();
    // Keyed by cashierRef; '' (no cashier, or an empty one) is the plugin's null row.
    const cashiers = new Map<string, SalesReportV5['cashiers'][number]>();
    const brands = new Map<string, SalesReportV5['brands'][number]>();
    const syncedProducts = this.products();
    const collectionsOf = new Map(syncedProducts.flatMap(product => product.variants.map(variant => [variant.id, product.collections])));
    const brandOf = new Map<string, { id: string; name: string }>();
    for (const product of syncedProducts) {
      const brand = product.facetValues.find(value => value.facet.id === '2');
      if (brand) for (const variant of product.variants) brandOf.set(variant.id, { id: brand.id, name: brand.name });
    }
    // A till sale the register filter keeps: the refunds' test, before their own cashier filter.
    const tillSale = (payload: OrderCreatePayload) => payload.clientOrderId !== DEMO_WEB_ORDER.clientOrderId
      && (query.registerId === undefined || payload.registerId === query.registerId);
    this.state.orders.forEach((payload, index) => {
      if (!tillSale(payload) || !inRange(payload.createdAt)) return;
      if (query.cashierId !== undefined && payload.cashierRef !== query.cashierId) return;
      const id = String(index + 1);
      const detail = this.order(id) as unknown as Detail;
      const sales = detail.subTotalWithTax + detail.shippingWithTax;
      const hour = hourOf(payload.createdAt);
      hour.orderCount++;
      hour.salesMinor += sales;
      orders.count++;
      orders.salesMinor += sales;
      totals.push(sales);
      const cashier = bucket(cashiers, payload.cashierRef || '', () => ({ cashierId: payload.cashierRef || null, orderCount: 0, salesMinor: 0 }));
      cashier.orderCount++;
      cashier.salesMinor += sales;
      orders.taxMinor += detail.subTotalWithTax - detail.subTotal + detail.shippingWithTax - detail.shipping;
      orders.discountsMinor += payload.discountMinor ?? 0;
      for (const line of detail.lines) {
        orders.itemCount += line.quantity;
        const { id: productVariantId, name, sku } = line.productVariant;
        const product = bucket(products, productVariantId, () => ({ productVariantId, sku, name, quantity: 0, salesMinor: 0 }));
        product.quantity += line.quantity;
        product.salesMinor += line.proratedLinePriceWithTax;
        for (const { id: collectionId, name: collection } of collectionsOf.get(productVariantId) ?? []) {
          const row = bucket(categories, collectionId, () => ({ collectionId, name: collection, quantity: 0, salesMinor: 0 }));
          row.quantity += line.quantity;
          row.salesMinor += line.proratedLinePriceWithTax;
        }
        const brand = brandOf.get(productVariantId);
        if (brand) {
          const row = bucket(brands, brand.id, () => ({ facetValueId: brand.id, name: brand.name, quantity: 0, salesMinor: 0 }));
          row.quantity += line.quantity;
          row.salesMinor += line.proratedLinePriceWithTax;
        }
      }
      for (const payment of payload.payments) {
        const method = methodOf(payment.method);
        method.salesMinor += payment.amountMinor;
        method.ids.add(id);
      }
      for (const row of detail.taxSummary) {
        const tax = bucket(taxes, `${row.description}\u0000${row.taxRate}`, () => ({ description: row.description, ratePercent: row.taxRate, baseMinor: 0, taxMinor: 0 }));
        tax.baseMinor += row.taxBase;
        tax.taxMinor += row.taxTotal;
      }
    });
    const refunds = { count: 0, totalMinor: 0, orderCount: 0 };
    const refundedSales = new Set<string>();
    const refundRows: NonNullable<SalesReportV7['refundRows']> = [];
    for (const refund of this.state.refunds) {
      const sale = this.state.orders[Number(refund.orderId) - 1];
      if (!refund.createdAt || !inRange(refund.createdAt) || !sale || !tillSale(sale)) continue;
      // A refund counts under its own cashier, else its sale's, as the plugin's cashier filter reads it.
      if (query.cashierId !== undefined && (refund.cashierRef ?? sale.cashierRef) !== query.cashierId) continue;
      hourOf(refund.createdAt).refundsMinor += refund.total;
      const method = methodOf(refund.method);
      method.refundsMinor += refund.total;
      method.refundCount++;
      refunds.count++;
      refunds.totalMinor += refund.total;
      refundedSales.add(refund.orderId);
      refundRows.push({ kind: 'refund', id: refund.id, orderId: refund.orderId, orderCode: String(this.order(refund.orderId)!.code),
        reason: refund.reason || null, amountMinor: refund.total, at: new Date(refund.createdAt).toISOString() });
    }
    refunds.orderCount = refundedSales.size;
    // The storefront order, placed (orderSummaries' orderPlacedAt) in the range, on the till sales' per-order total.
    const web = this.state.orders.flatMap((payload, index) => payload.clientOrderId === DEMO_WEB_ORDER.clientOrderId && inRange(payload.createdAt)
      ? [this.order(String(index + 1)) as unknown as Detail] : []);
    const online: SalesReportV6['online'] = query.registerId !== undefined || query.cashierId !== undefined ? null
      : { orderCount: web.length, salesMinor: web.reduce((sum, detail) => sum + detail.subTotalWithTax + detail.shippingWithTax, 0) };
    // A day is its hours' date in the same zone, so the day and hour rows add up alike.
    const byDay = new Map<string, SalesReportV2['byDay'][number]>();
    for (const hour of byHour.values()) {
      const day = bucket(byDay, hour.hour.slice(0, 10), () => ({ day: hour.hour.slice(0, 10), orderCount: 0, salesMinor: 0, refundsMinor: 0 }));
      day.orderCount += hour.orderCount;
      day.salesMinor += hour.salesMinor;
      day.refundsMinor += hour.refundsMinor;
    }
    const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const sortedProducts = [...products.values()].sort((a, b) => b.salesMinor - a.salesMinor || ascending(a.sku, b.sku));
    totals.sort((a, b) => a - b);
    const mid = totals.length >> 1;
    const medianMinor = !totals.length ? 0 : totals.length % 2 ? totals[mid] : Math.round((totals[mid - 1] + totals[mid]) / 2);
    return {
      version: 7, from: query.from, to: query.to, timezone: query.timezone, currencyCode: 'EUR',
      registerId: query.registerId ?? null, cashierId: query.cashierId ?? null,
      orders: { ...orders, medianMinor, largestMinor: totals.length ? totals[totals.length - 1] : null }, refunds,
      categories: [...categories.values()].sort((a, b) => b.salesMinor - a.salesMinor || ascending(a.name, b.name)),
      byMethod: [...byMethod.values()].map(({ ids, ...row }) => ({ ...row, orderCount: ids.size })).sort((a, b) => ascending(a.method, b.method)),
      byDay: [...byDay.values()].sort((a, b) => ascending(a.day, b.day)),
      byHour: [...byHour.values()].sort((a, b) => ascending(a.hour, b.hour)),
      products: sortedProducts.slice(0, DEMO_REPORT_MAX_PRODUCTS), productsTruncated: sortedProducts.length > DEMO_REPORT_MAX_PRODUCTS,
      taxes: [...taxes.values()].sort((a, b) => a.ratePercent - b.ratePercent),
      // The demo has no cash rounding.
      cashRounding: { salesMinor: 0, orderCount: 0, unexplainedOrderCount: 0, refundedMinor: 0, refundCount: 0, netMinor: 0 },
      // The plugin's order: sales descending, then cashier id in code-unit order, no cashier last.
      cashiers: [...cashiers.values()].sort((a, b) => b.salesMinor - a.salesMinor || Number(a.cashierId === null) - Number(b.cashierId === null)
        || ascending(a.cashierId ?? '', b.cashierId ?? '')),
      // The plugin's brands: each line under its product's public brand facet value, sales descending, then name, then id.
      brands: [...brands.values()].sort((a, b) => b.salesMinor - a.salesMinor || ascending(a.name, b.name) || ascending(a.facetValueId, b.facetValueId)),
      online,
      refundRows: refundRows.sort((a, b) => ascending(a.at, b.at) || ascending(a.id, b.id)),
    };
  }

  apply(command: Command): CommandResult {
    const { id, type, version, payload: p } = command;
    const refuse = (code: string, message: string, data?: Record<string, unknown>): CommandResult =>
      ({ id, status: 'rejected', error: { code, message, ...(data ? { data } : {}) } });
    const isOrder = type === 'order.create';
    const isRefund = type === 'order.refund';
    const contract = isOrder ? 'order.create' : isRefund ? 'order.refund' : 'register';
    const versions = DEMO_INFO.contracts[contract];
    if (!versions.includes(version)) return refuse('unsupported_version', isOrder ? 'Unsupported order.create version'
      : `${contract} version ${version} is not supported; this server supports ${versions.join(', ')}`,
    { [CONTRACT_DATA_KEY[contract]]: Math.max(...versions) });
    const content = fingerprint(command);
    const previous = this.state.ledger[id];
    if (previous) return previous.fingerprint !== content
      ? refuse('idempotency_mismatch', 'Command id was already used with a different payload')
      : { ...previous.result, status: previous.result.status === 'rejected' ? 'rejected' : 'duplicate' };
    if (isRefund) {
      const refund = this.refund(p, refuse);
      // A refusal is not recorded, as the plugin's refusals are Unstored: only an applied refund is.
      if ('status' in refund) return refund;
      const result: CommandResult = { id, status: 'applied', refund };
      this.state.ledger[id] = { fingerprint: content, result };
      this.save();
      return result;
    }
    let result: CommandResult = { id, status: 'applied' };
    if (isOrder && p.shipping?.length > 1) result = refuse('invalid_payload', 'shipping[1]: shipping_single: this store takes one shipping charge per order');
    if (isOrder && result.status !== 'rejected') {
      for (const field of ['fees', 'shipping', 'lines'] as const) {
        for (const [i, entry] of (p[field] ?? []).entries()) {
          const taxClass = field === 'lines' ? entry.custom?.taxClass : entry.taxClass;
          if (taxClass !== undefined && !taxCategoryOf(taxClass)) {
            const path = `${field}[${i}]${field === 'lines' ? '.custom' : ''}.taxClass`;
            result = refuse('invalid_payload', `${path}: tax_class_unknown: no tax category "${taxClass}" in this store`, { reason: 'tax_class_unknown', path });
            break;
          }
        }
        if (result.status === 'rejected') break;
      }
    }
    if (isOrder && result.status !== 'rejected') {
      // Match the plugin's findVariant in order-create.service.ts (#880).
      const products = this.products();
      for (const line of p.lines) {
        if (!line.variantId) continue;
        const product = products.find(product => product.variants.some(variant => variant.id === line.variantId));
        if (!product || product.enabled === false) {
          result = refuse('unknown_variant', `Variant ${line.variantId} is missing or disabled`);
          break;
        }
      }
    }
    if (isOrder && result.status === 'applied') {
      for (const { code, discountMinor, discountTaxMinor } of p.coupons ?? []) {
        if (code.toLowerCase() !== DEMO_COUPON.code) {
          result = refuse('coupon_invalid', `Coupon ${code} isn't valid`, { couponCode: code });
          break;
        }
        let serverMinor = 0;
        for (const line of p.lines) serverMinor += couponAmountMinor(line);
        if (serverMinor === 0) {
          result = refuse('coupon_invalid', `Coupon ${code} doesn't apply to this sale`, { couponCode: code });
          break;
        }
        // The plugin compares one amount per coupon in the order's tax mode. The demo compares exactly because its prices exclude tax.
        const tillMinor = discountMinor + (p.pricesIncludeTax ? discountTaxMinor : 0);
        if (tillMinor !== serverMinor) {
          result = refuse('total_mismatch', "The POS coupon amounts differ from the server's", {
            fields: [{ field: `coupon:${code}`, tillMinor, serverMinor }],
          });
          break;
        }
      }
    }
    if (isOrder && result.status === 'applied') {
      this.state.orders.push(p);
      for (const line of p.lines) {
        if (line.variantId) this.adjustStock(line.variantId, -line.quantity);
      }
      const orderId = String(this.state.orders.length);
      result.serverRefs = { orderId, displayId: demoOrderCode(orderId), totalMinor: p.totalMinor };
    } else if (type === 'register.session.open') {
      const winner = Object.values(this.state.sessions).find(session => session.registerId === p.registerId && session.status !== 'closed');
      if (winner) result = refuse('register_session_already_open', `Register ${p.registerId} already has session ${winner.sessionId} open`, { sessionId: winner.sessionId });
      else {
        this.state.sessions[p.sessionId] = { ...p, status: 'open' };
        result.register = { session: this.liveSession(p.sessionId) };
      }
    } else if (type === 'register.closure.submit') {
      const last = this.state.closures.filter(closure => closure.registerId === p.registerId).at(-1);
      const counters = { lastClosureNumber: last?.number ?? 0, perpetualSalesTotalMinor: last?.perpetualSalesTotalMinor ?? 0,
        perpetualRefundsTotalMinor: last?.perpetualRefundsTotalMinor ?? 0 };
      if (p.number !== counters.lastClosureNumber + 1) result = refuse('register_closure_number_invalid',
        `Closure number ${p.number} is not ${counters.lastClosureNumber + 1}`, { counters });
      else {
        const { expected, variance } = this.closureFigures(p);
        this.state.closures.push(p);
        this.state.sessions[p.sessionId].status = 'closed';
        result.register = {
          closure: { serverClosureId: p.closureId, number: p.number, expected, variance },
          counters: { ...counters, lastClosureNumber: p.number, perpetualSalesTotalMinor: p.perpetualSalesTotalMinor,
            perpetualRefundsTotalMinor: p.perpetualRefundsTotalMinor },
        };
      }
    } else if (!isOrder) {
      if (type === 'register.session.transition') this.state.sessions[p.sessionId].status = p.status;
      else this.state.movements.push({ ...p, ...(type === 'register.movement.void' ? { type: 'void', amountMinor: 0 } : {}) });
      result.register = { session: this.liveSession(p.sessionId) };
    }
    this.state.ledger[id] = { fingerprint: content, result };
    this.save();
    return result;
  }

  private save(): void { this.storage?.setItem(DEMO_STORAGE_KEY, JSON.stringify(this.state)); }
  /** Moves a tracked variant's stock by delta and bumps its updatedAt; untracked variants have no stock entry. */
  private adjustStock(variantId: string, delta: number): void {
    const stock = this.state.stock[variantId];
    if (stock) {
      stock.quantity += delta;
      stock.updatedAt = nextUpdatedAt(stock.updatedAt);
    }
  }

  private liveSession(id: string): NonNullable<RegisterCommandResult['session']> {
    return { id, status: this.state.sessions[id].status, ...this.figures(id) };
  }

  /** A closure's expected and variance, as register.closure.submit answers them. */
  private closureFigures(p: RegisterClosureSubmitPayload) {
    const { expected } = this.figures(p.sessionId, p);
    return { expected, variance: Object.fromEntries(Object.entries(p.counted).map(([key, value]) => [key, value - (expected[key] ?? 0)])) };
  }

  private figures(id: string, closure?: RegisterClosureSubmitPayload) {
    const expected: Record<string, number> = { cash: this.state.sessions[id].countedFloatMinor };
    const orders = this.state.orders.filter(order => closure ? closure.orderIds.includes(order.clientOrderId) : order.sessionId === id);
    const movements = this.state.movements.filter(row => row.sessionId === id && (!closure || closure.movementIds.includes(row.movementId)));
    for (const order of orders) for (const payment of order.payments) expected[payment.method] = (expected[payment.method] ?? 0) + payment.amountMinor;
    const voided = new Set(movements.filter(row => row.type === 'void').map(row => row.voids));
    for (const row of movements) if (!voided.has(row.movementId)) {
      if (row.type === 'paid_in') expected.cash += row.amountMinor;
      if (row.type === 'paid_out') expected.cash -= row.amountMinor;
    }
    // The plugin's sessionRefunds: every refund the session made, live or at a closure alike.
    for (const refund of this.state.refunds) if (refund.sessionId === id) expected[refund.method] = (expected[refund.method] ?? 0) - refund.total;
    return { expected, salesCount: orders.length };
  }

  /** order.refund v1 as the plugin's refund.service.ts apply, for one channel and a cashier with every permission. */
  private refund(p: OrderRefundPayload, refuse: (code: string, message: string, data?: Record<string, unknown>) => CommandResult): CommandResult | OrderRefundResult {
    const session = this.state.sessions[p.sessionId];
    if (!session || session.registerId !== p.registerId || session.status === 'closed') return refuse('no_open_session',
      `Session ${p.sessionId} is not open on register ${p.registerId}`, { sessionId: p.sessionId });
    const order = this.order(p.orderId) as RefundableOrder | null;
    if (!order) return refuse('invalid_payload', `orderId: no order ${p.orderId} in this channel`);
    if (p.clientOrderId !== undefined && p.clientOrderId !== order.customFields.tallyClientOrderId) {
      return refuse('invalid_payload', `clientOrderId: order ${p.orderId} is ${order.customFields.tallyClientOrderId}`);
    }
    const earlier = this.state.refunds.find(refund => refund.clientRefundId === p.clientRefundId);
    if (earlier) return refuse('invalid_payload', `clientRefundId: ${p.clientRefundId} is already refund ${earlier.id}`);
    const previous = this.state.refunds.filter(refund => refund.orderId === order.id);
    const lines = [];
    for (const [index, input] of p.lines.entries()) {
      const line = order.lines.find(line => line.id === input.orderLineId);
      if (!line) return refuse('invalid_payload', `lines[${index}].orderLineId: no line ${input.orderLineId} on order ${p.orderId}`);
      lines.push({ input, line });
    }
    type Line = RefundableOrder['lines'][number];
    const refundedOf = (line: Line) => previous.flatMap(refund => refund.lines)
      .filter(refundLine => refundLine.orderLineId === line.id).reduce((sum, refundLine) => sum + refundLine.quantity, 0);
    // ADR 0007: a line's share of its total, so a whole line is the line total and partial refunds add up to it.
    const shareOf = (line: Line, quantity: number) => {
      if (line.quantity === 0) return 0;
      const before = refundedOf(line);
      return Math.round((before + quantity) * line.proratedLinePriceWithTax / line.quantity)
        - Math.round(before * line.proratedLinePriceWithTax / line.quantity);
    };
    const over = lines.map(({ input, line }) => ({
      orderLineId: input.orderLineId, quantity: input.quantity, refundableQuantity: line.quantity - refundedOf(line),
    })).filter(line => line.quantity > line.refundableQuantity);
    if (over.length) return refuse('quantity_exceeds', 'A refunded quantity is more than the line has left to refund', { lines: over });
    const { totalMinor, shippingMinor, adjustmentMinor } = p;
    if (!lines.length && shippingMinor === 0 && adjustmentMinor === 0) return refuse('nothing_to_refund', 'Nothing to refund');
    const refundableShipping = order.shippingWithTax - previous.reduce((sum, refund) => sum + refund.shipping, 0);
    const remainderOf = (index: number) => Math.max(0, order.payments[index].amount - previous
      .filter(refund => refund.paymentIndex === index).reduce((sum, refund) => sum + refund.total, 0));
    const moneyRemainder = order.payments.reduce((sum, _payment, index) => sum + remainderOf(index), 0);
    const raw = lines.reduce((sum, { input, line }) => sum + shareOf(line, input.quantity), 0) + shippingMinor + adjustmentMinor;
    const server = Math.min(Math.max(raw, 0), moneyRemainder);
    if (shippingMinor > refundableShipping || raw !== server || server !== totalMinor) {
      return refuse('amount_mismatch', `Refund total ${totalMinor} does not match the server's ${server}`,
        { expectedMinor: totalMinor, serverMinor: server });
    }
    if (server === 0) return refuse('nothing_to_refund', 'Nothing to refund');

    const refunds: OrderRefundResult['refunds'] = [];
    const byMethod: Record<string, number> = {};
    let left = server;
    for (const [index, payment] of order.payments.entries()) {
      const share = Math.min(left, remainderOf(index));
      if (share === 0) continue;
      const stored: DemoRefund = {
        id: String(this.state.refunds.length + 1), orderId: order.id, paymentIndex: index, total: share,
        shipping: refunds.length ? 0 : shippingMinor,
        lines: refunds.length ? [] : lines.map(({ input }) => ({ orderLineId: input.orderLineId, quantity: input.quantity })),
        reason: p.reason, clientRefundId: p.clientRefundId, sessionId: p.sessionId, method: payment.metadata.tender.method,
        createdAt: p.createdAt, cashierRef: p.cashierRef,
      };
      this.state.refunds.push(stored);
      refunds.push({ id: stored.id, paymentId: payment.id, totalMinor: share, state: 'Settled' });
      byMethod[stored.method] = (byMethod[stored.method] ?? 0) + share;
      left -= share;
      if (left === 0) break;
    }
    // Every POS order is fulfilled at create, so the whole refunded quantity goes back to tracked stock.
    for (const { input, line } of lines) {
      if (input.restock) this.adjustStock(line.productVariant.id, input.quantity);
    }
    return { totalMinor: server, byMethod, refunds };
  }
}
