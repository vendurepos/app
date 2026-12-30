import { expect, it } from 'vitest';
import type { OrderHistoryRow } from '@tallyui/components';
import type { VendureOrder } from '@tallyui/connector-vendure';
import { ConnectorUnauthorizedError, formatMoney } from '@tallyui/core';
import type { PosOrder } from '@tallyui/pos';
import { englishT, SESSION_ENDED_TEXT } from './__fixtures__/app-t-en';
import {
  isoOrder, readableIsoOrder, orderCustomer, orderCustomerName, orderHeaderMeta, orderDetailNotice, orderDetailTarget, orderDetailView, toOrderStatus,
} from './order-detail';

const historyRow: OrderHistoryRow = {
  id: 'store-7', reference: 'ABC123', placedAt: '2026-01-02T03:04:05.000Z', totalMinor: 2856, currency: 'EUR',
  itemCount: 3, stateLabel: 'Payment settled',
};

// Only the fields orderDetailTarget reads; the rest of a PosOrder doesn't change which order opens.
const tillSale = (fields: Pick<PosOrder, 'syncStatus'> & Partial<Pick<PosOrder, 'serverRefs'>>) =>
  ({ id: 'client-1', ...fields }) as PosOrder;

const money = (amount: number) => formatMoney({ amount, currency: 'EUR' });

it('names the customer, calls absent and walk-in customers Guest, and uses email for an empty name', () => {
  const customer = { id: 'c1', firstName: 'Ada', lastName: 'Lovelace', emailAddress: 'ada@x' };
  expect(orderCustomerName({ customer }, englishT)).toBe('Ada Lovelace');
  expect(orderCustomerName({ customer: null }, englishT)).toBe('Guest');
  expect(orderCustomerName({ customer: { ...customer, emailAddress: 'walk-in@vendurepos.invalid' } }, englishT)).toBe('Guest');
  expect(orderCustomerName({ customer: { ...customer, firstName: '', lastName: '', emailAddress: 'x@y.z' } }, englishT)).toBe('x@y.z');
});

it('formats the sale instant in the store timezone, with the cashier and only a multi-register store’s register', () => {
  const customFields = {
    tallySaleAt: '2026-01-10T09:05:00Z', tallyCashierRef: 'sam@x', tallyRegisterId: null,
    tallyClientOrderId: null, tallySessionId: null, tallyRejected: null, tallyRejectedClientOrderId: null,
    tallyPayments: null, tallySnapshot: null, tallyShipping: null,
  };
  const order: Parameters<typeof orderHeaderMeta>[0] = {
    orderPlacedAt: '2026-01-10T08:00:00Z', updatedAt: '2026-01-10T07:00:00Z', customFields,
  };
  const options: Parameters<typeof orderHeaderMeta>[1] = {
    timezone: 'UTC', locale: 'en-GB', now: new Date('2026-01-10T12:00:00Z'), registers: [], t: englishT,
  };
  const meta = (fields: Partial<NonNullable<typeof order.customFields>>, overrides: Partial<typeof options> = {}) =>
    orderHeaderMeta({ ...order, customFields: { ...customFields, ...fields } }, { ...options, ...overrides });
  const registers = [{ id: 'r1', lastDeviceName: 'Front till' }, { id: 'r2', lastDeviceName: null }];
  expect(meta({})).toBe('Today · 09:05 · sam@x');
  expect(meta({ tallySaleAt: '2026-01-09T23:30:00Z' })).toBe('Yesterday · 23:30 · sam@x');
  expect(meta({ tallySaleAt: '2025-12-28T10:00:00Z' })).toBe('28 Dec 2025 · 10:00 · sam@x');
  expect(meta({ tallySaleAt: '2025-12-28T10:00:00Z' }, { locale: 'en-US' })).toBe('Dec 28, 2025 · 10:00 AM · sam@x');
  expect(orderHeaderMeta({ ...order, customFields: undefined }, options)).toBe('Today · 08:00');
  expect(orderHeaderMeta({ ...order, customFields: undefined, orderPlacedAt: null }, options)).toBe('Today · 07:00');
  expect(meta({ tallySaleAt: '2026-01-09T23:30:00Z' }, { timezone: 'Australia/Sydney' })).toBe('Today · 10:30 · sam@x');
  expect(meta({ tallyRegisterId: 'r1' }, { registers: [registers[0]] })).toBe('Today · 09:05 · sam@x');
  expect(meta({ tallyRegisterId: 'r1' }, { registers })).toBe('Today · 09:05 · sam@x · Front till');
  expect(meta({ tallyRegisterId: 'abcdef1234' }, { registers })).toBe('Today · 09:05 · sam@x · Register abcdef12');
  expect(meta({ tallyRegisterId: null }, { registers })).toBe('Today · 09:05 · sam@x');
  expect(meta({ tallyCashierRef: '  sam@x  ' })).toBe('Today · 09:05 · sam@x');
  expect(meta({ tallyCashierRef: '   ' })).toBe('Today · 09:05');
  expect(meta({ tallyCashierRef: null })).toBe('Today · 09:05');
});

it('opens a store order by its Vendure id', () => {
  expect(orderDetailTarget(historyRow, englishT)).toEqual({ orderId: 'store-7' });
  const withClientId: OrderHistoryRow = { ...historyRow, clientOrderId: 'client-9' };
  expect(orderDetailTarget(withClientId, englishT)).toEqual({ orderId: 'store-7' });
});

it('opens a waiting refund’s order with just its Vendure id', () => {
  expect(orderDetailTarget({ id: 'store-7' }, englishT)).toEqual({ orderId: 'store-7' });
});

it('opens a synced till sale by its server order id', () => {
  const sale = tillSale({ syncStatus: 'applied', serverRefs: { orderId: 'T_42', displayId: 'XYZ', totalMinor: 2856 } });
  expect(orderDetailTarget(sale, englishT)).toEqual({ orderId: 'T_42' });
});

it('notes a pending or rejected till sale instead of opening it', () => {
  expect(orderDetailTarget(tillSale({ syncStatus: 'pending' }), englishT)).toEqual({ note: "This sale hasn't reached the store yet. You can open it here once it has synced." });
  expect(orderDetailTarget(tillSale({ syncStatus: 'rejected' }), englishT)).toEqual({ note: "This sale hasn't reached the store yet. You can open it here once it has synced." });
  // Only an applied sale opens, and only once it carries the store's order id.
  expect(orderDetailTarget(tillSale({ syncStatus: 'rejected', serverRefs: { orderId: 'T_1', totalMinor: 1 } }), englishT))
    .toEqual({ note: "This sale hasn't reached the store yet. You can open it here once it has synced." });
  expect(orderDetailTarget(tillSale({ syncStatus: 'applied' }), englishT)).toEqual({ note: "This sale hasn't reached the store yet. You can open it here once it has synced." });
});

it('maps Vendure order states to the detail badge', () => {
  expect(toOrderStatus('Cancelled')).toBe('cancelled');
  for (const state of ['PaymentSettled', 'PartiallyShipped', 'Shipped', 'PartiallyDelivered', 'Delivered']) {
    expect(toOrderStatus(state)).toBe('completed');
  }
  expect(toOrderStatus('ArrangingPayment')).toBe('pending');
  expect(toOrderStatus('PaymentAuthorized')).toBe('pending');
  for (const state of ['AddingItems', 'Draft', 'Modifying', 'ArrangingAdditionalPayment', 'SomeCustomState']) {
    expect(toOrderStatus(state)).toBe('processing');
  }
});

const order = (() => {
  const line = (id: string, name: string, proratedLinePriceWithTax: number, tallyCustomName: string | null) => ({
    id, quantity: id === 'line-1' ? 2 : 1, proratedLinePriceWithTax, productVariant: { id: `v-${id}`, name, sku: `SKU-${id}` },
    customFields: {
      tallyCustomName, tallyCustomSku: null, tallyUnitPrice: null, tallyPriceIncludesTax: null, tallyClientLineId: null,
    },
  });
  // Only the fields orderDetailView reads; the rest of VendureOrder is the store's and unused here.
  return {
    id: 'store-7', code: 'ABC123', state: 'PaymentSettled', currencyCode: 'EUR',
    total: 2400, totalWithTax: 2856, subTotalWithTax: 2856,
    lines: [line('line-1', 'Mug', 1904, null), line('line-2', 'Open item', 952, 'Gift wrap')],
    surcharges: [], shippingLines: [],
    payments: [{
      id: 'pay-1', amount: 2856, state: 'Settled', method: 'tally-pos', metadata: { tender: { method: 'cash' } },
      refunds: [{ id: 'refund-1', total: 952, state: 'Settled' }],
    }],
  } as unknown as VendureOrder;
})();

it('converts JPY-p2 detail figures for display without changing the raw order', () => {
  const payment = order.payments![0];
  const raw = { ...order, currencyCode: 'JPY', total: 123400, totalWithTax: 123400, subTotalWithTax: 123400,
    lines: [{ ...order.lines[0], proratedLinePriceWithTax: 123400, discounts: [] }], taxSummary: [], discounts: [],
    payments: [{ ...payment, amount: 123400, refunds: [{ ...payment.refunds[0], total: 50000 }] }],
  };
  const original = structuredClone(raw);
  const iso = isoOrder(raw, 2)!;
  expect(iso).toMatchObject({ totalWithTax: 1234, lines: [{ proratedLinePriceWithTax: 1234 }], payments: [{ amount: 1234, refunds: [{ total: 500 }] }] });
  const yen = (amount: number) => formatMoney({ amount, currency: 'JPY' });
  expect(orderDetailView(iso, englishT)).toMatchObject({ total: yen(1234), lineItems: [{ total: yen(1234) }],
    payments: [{ text: `Cash ${yen(1234)} · Settled`, refunds: [{ text: `Refunded ${yen(500)} · Settled` }] }],
  });
  expect(raw).toEqual(original);
});

it('keeps the original EUR-p2 order for display', () => {
  expect(isoOrder(order, 2)).toBe(order);
});

it('refuses invalid precision and rethrows unrelated errors', () => {
  expect(isoOrder(order, 9)).toBeNull();
  expect(isoOrder(order, -1)).toBeNull();
  expect(() => isoOrder({ ...order, get currencyCode(): string { throw new Error('boom'); } }, 2)).toThrow('boom');
});

it('#1061 readableIsoOrder returns null on any conversion error', () => {
  const unreadable = { ...order, get currencyCode(): string { throw new Error('boom'); } };
  expect(() => isoOrder(unreadable, 2)).toThrow('boom');
  expect(readableIsoOrder(unreadable, 2)).toBeNull();
  expect(readableIsoOrder(order, 2)).toBe(order);
  const yen = { ...order, currencyCode: 'JPY', lines: order.lines.map(line => ({ ...line, discounts: [] })), taxSummary: [], discounts: [] };
  expect(readableIsoOrder(yen, 2)).toMatchObject({ total: 24, totalWithTax: 29 });
});

it("shows a Vendure order's lines, totals, payments and refunds as text", () => {
  expect(orderDetailView(order, englishT)).toEqual({
    orderNumber: 'ABC123',
    status: 'completed',
    lineItems: [
      { name: 'Mug', quantity: 2, total: money(1904) },
      { name: 'Gift wrap', quantity: 1, total: money(952) },
    ],
    subtotal: money(2856),
    tax: money(456),
    total: money(2856),
    payments: [{
      id: 'pay-1', text: `Cash ${money(2856)} · Settled`,
      refunds: [{ id: 'refund-1', text: `Refunded ${money(952)} · Settled` }],
    }],
    // A refund never makes money due again: Vendure keeps totalWithTax, so Remaining stays 0.
    paymentTotals: { total: money(2856), paid: money(2856), refunded: money(952), remaining: money(0) },
    state: '● Payment settled',
    fulfilments: [],
  });
  expect(orderDetailView({ ...order, payments: undefined }, englishT).payments).toEqual([]);
});

it('counts both Settled and Pending refunds and labels the Pending one In progress', () => {
  const payment = order.payments![0];
  const view = orderDetailView({ ...order, payments: [{ ...payment, refunds: [
    { ...payment.refunds[0], id: 'r1', total: 952, state: 'Settled' },
    { ...payment.refunds[0], id: 'r2', total: 500, state: 'Pending' },
  ] }] }, englishT);
  expect(view.payments[0].refunds.map(refund => refund.text)).toEqual([`Refunded ${money(952)} · Settled`, `Refunded ${money(500)} · In progress`]);
  expect(view.paymentTotals.refunded).toBe(money(1452));
});

// The smallest order orderDetailView reads; each test below adds only the fields it is about.
const bareOrder = (fields: Partial<VendureOrder>) => ({
  id: 'store-9', code: 'GHI789', state: 'PaymentSettled', currencyCode: 'EUR', total: 0, totalWithTax: 0, subTotalWithTax: 0,
  lines: [], surcharges: [], shippingLines: [], ...fields,
}) as unknown as VendureOrder;

it('orderCustomer gives who and where, never the walk-in email, and null for a guest without an address', () => {
  const ada = { id: 'c1', firstName: 'Ada', lastName: 'Lovelace', emailAddress: 'ada@x' };
  const walkIn = { id: 'c0', firstName: 'Walk-in', lastName: 'Customer', emailAddress: 'walk-in@vendurepos.invalid' };
  const address = { fullName: 'Dana Zone', streetLine1: '1 Havnegade', city: 'Copenhagen', postalCode: '1058', countryCode: 'DK', phoneNumber: null };
  // Vendure sends an order without an address as one whose parts are all null.
  const blank = { fullName: null, streetLine1: null, city: null, postalCode: null, countryCode: null };
  const mapped = { firstName: 'Dana Zone', address1: '1 Havnegade', city: 'Copenhagen', postcode: '1058', country: 'DK' };
  const placed = '2026-01-10T08:00:00Z';
  const named = { customer: { id: 'c1', name: 'Ada Lovelace', email: 'ada@x' } };
  const cases: [string, Partial<VendureOrder>, ReturnType<typeof orderCustomer>][] = [
    ['a named customer without an address', { customer: ada, billingAddress: blank, shippingAddress: blank }, named],
    ['a guest with a billing address', { customer: null, billingAddress: address }, { customer: null, billingAddress: mapped }],
    ['the walk-in with a shipping address', { customer: walkIn, shippingAddress: address }, { customer: null, shippingAddress: mapped }],
    ['a guest with neither', { customer: null, billingAddress: blank, shippingAddress: blank }, null],
    ['the walk-in with neither', { customer: walkIn, billingAddress: blank, shippingAddress: blank }, null],
    ['an order without orderPlacedAt', { customer: ada, orderPlacedAt: null, updatedAt: placed }, named],
    ['a total too large to convert at two decimals', { customer: ada, currencyCode: 'KWD', total: 1_000_000_000_000_000, totalWithTax: 1_000_000_000_000_000 }, named],
  ];
  for (const [name, fields, expected] of cases) {
    const result = orderCustomer(bareOrder({ orderPlacedAt: placed, ...fields }));
    expect(result, name).toEqual(expected);
    expect(JSON.stringify(result), name).not.toContain('walk-in@');
  }
});

it('Payment totals count only settled and authorized payments, and Remaining never goes below zero', () => {
  const payment = (id: string, amount: number, state: string, refunds: { id: string; total: number; state: string }[] = []) =>
    ({ id, amount, state, method: 'external', refunds });
  const on = (payments: unknown) => orderDetailView(bareOrder({ totalWithTax: 2856, payments } as Partial<VendureOrder>), englishT);
  // (a) The Declined payment is listed but not counted; a payment without tender metadata reads its method.
  const split = on([payment('p-1', 1000, 'Authorized'), payment('p-2', 1856, 'Declined')]);
  expect(split.paymentTotals).toEqual({ total: money(2856), paid: money(1000), refunded: null, remaining: money(1856) });
  expect(split.payments.map(p => p.text)).toEqual([`Card ${money(1000)} · Authorized`, `Card ${money(1856)} · Declined`]);
  // (b) No payments, whether empty or absent.
  for (const none of [[], undefined]) {
    expect(on(none).payments).toEqual([]);
    expect(on(none).paymentTotals).toEqual({ total: money(2856), paid: money(0), refunded: null, remaining: money(2856) });
  }
  // (c) An overpayment leaves nothing to pay, never a negative Remaining.
  expect(on([payment('p-3', 3000, 'Settled')]).paymentTotals.remaining).toBe(money(0));
  // (d) A Pending refund counts (#598); the order view shows it as In progress.
  expect(on([payment('p-4', 2856, 'Settled', [{ id: 'r-1', total: 500, state: 'Pending' }])]).paymentTotals.refunded).toBe(money(500));
});

it("shows Vendure's order state in words", () => {
  expect(orderDetailView(bareOrder({ state: 'PaymentSettled' }), englishT).state).toBe('● Payment settled');
  expect(orderDetailView(bareOrder({ state: 'PartiallyShipped' }), englishT).state).toBe('● Partially shipped');
});

it('lists fulfilments only on an order the till did not create', () => {
  const fulfillments = [
    { id: 'f1', state: 'Shipped', method: 'Courier', trackingCode: 'ABC123' },
    { id: 'f2', state: 'Pending', method: 'Pickup', trackingCode: '' },
  ];
  const web = bareOrder({ fulfillments, customFields: { tallyClientOrderId: null } as VendureOrder['customFields'] });
  expect(orderDetailView(web, englishT).fulfilments).toEqual([
    { id: 'f1', text: 'Courier · Shipped · Tracking ABC123' },
    { id: 'f2', text: 'Pickup · Pending' },
  ]);
  const till = { ...web, customFields: { ...web.customFields, tallyClientOrderId: 'client-1' } } as VendureOrder;
  expect(orderDetailView(till, englishT).fulfilments).toEqual([]);
});

it("lists the order's discount, fee, rounding and shipping under Items, and they add up to Subtotal and Total", () => {
  // A real store's order as the plugin saves it: the till's discount, a fee and rounding as surcharges, shipping apart.
  const order = {
    id: 'store-8', code: 'DEF456', state: 'PaymentSettled', currencyCode: 'EUR',
    total: 2130, totalWithTax: 2511, subTotalWithTax: 1916,
    lines: [{
      id: 'line-1', quantity: 2, proratedLinePriceWithTax: 1904, productVariant: { id: 'v-line-1', name: 'Mug', sku: 'SKU-line-1' },
      customFields: {
        tallyCustomName: null, tallyCustomSku: null, tallyUnitPrice: null, tallyPriceIncludesTax: null, tallyClientLineId: null,
      },
    }],
    surcharges: [
      { description: 'POS discount', sku: 'TALLY-DISCOUNT', price: -168, priceWithTax: -200 },
      { description: 'Gift wrap', sku: 'TALLY-FEE', price: 200, priceWithTax: 214 },
      { description: 'POS rounding', sku: 'TALLY-ROUNDING', price: -2, priceWithTax: -2 },
    ],
    shippingLines: [{
      shippingMethod: { name: 'Courier' }, price: 500, priceWithTax: 595, discountedPrice: 500, discountedPriceWithTax: 595,
    }],
    payments: [],
  } as unknown as VendureOrder;
  // Vendure counts surcharges in subTotalWithTax; totalWithTax adds the shipping.
  expect(1904 - 200 + 214 - 2).toBe(order.subTotalWithTax);
  expect(order.subTotalWithTax + 595).toBe(order.totalWithTax);
  const view = orderDetailView(order, englishT);
  expect(view.lineItems).toEqual([
    { name: 'Mug', quantity: 2, total: money(1904) },
    { name: 'POS discount', quantity: 1, total: money(-200) },
    { name: 'Gift wrap', quantity: 1, total: money(214) },
    { name: 'POS rounding', quantity: 1, total: money(-2) },
    { name: 'Courier', quantity: 1, total: money(595) },
  ]);
  expect(view.subtotal).toBe(money(1916));
  expect(view.total).toBe(money(2511));
});

it.each([
  { reason: 'D1 recorded name', recorded: '{"name":"Courier"}', methods: ['In-store collection'], expected: ['Courier'] },
  { reason: 'D2 null field', recorded: null, methods: ['Post'], expected: ['Post'] },
  { reason: 'D2 bad JSON', recorded: '{', methods: ['Post'], expected: ['Post'] },
  { reason: 'D2 JSON null', recorded: 'null', methods: ['Post'], expected: ['Post'] },
  { reason: 'D2 empty name', recorded: '{"name":""}', methods: ['Post'], expected: ['Post'] },
  { reason: 'D3 two lines', recorded: '{"name":"Courier"}', methods: ['Post', 'Express'], expected: ['Post', 'Express'] },
])('$reason lists shipping as $expected', ({ recorded, methods, expected }) => {
  const order = bareOrder({
    customFields: {
      tallySaleAt: null, tallyCashierRef: null, tallyRegisterId: null, tallyClientOrderId: null,
      tallySessionId: null, tallyRejected: null, tallyRejectedClientOrderId: null,
      tallyPayments: null, tallySnapshot: null, tallyShipping: recorded,
    },
    shippingLines: methods.map(name => ({
      shippingMethod: { name }, price: 500, priceWithTax: 595, discountedPrice: 500, discountedPriceWithTax: 595,
    })),
  });
  expect(orderDetailView(order, englishT).lineItems.map(item => item.name)).toEqual(expected);
});

it('says an order that is gone, a refused read and a failed read in words', () => {
  expect(orderDetailNotice(new ConnectorUnauthorizedError('x', 403), englishT))
    .toEqual({ text: "This till can't read the store's orders: its role lacks the Read order permission. Ask the store's admin to add it.", retry: false });
  expect(orderDetailNotice(new ConnectorUnauthorizedError('x', 401), englishT)).toEqual({ text: SESSION_ENDED_TEXT, retry: false });
  expect(orderDetailNotice(new Error('boom'), englishT)).toEqual({ text: "Can't load this order.", retry: true });
});

it('the order sheet header and notices read their English', () => {
  expect(orderDetailNotice(new Error('boom'), englishT).text).toBe("Can't load this order.");
  expect(englishT('vendurepos.order_detail.gone')).toBe("This order isn't in the store any more.");
  expect(englishT('vendurepos.order_sheet.loading')).toBe('Loading the order…');
});
