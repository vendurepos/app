import { expect, it } from 'vitest';
import { ConnectorUnauthorizedError } from '@tallyui/core';
import type { VendureOrderSummary } from '@tallyui/connector-vendure';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { orderHistoryNotice, orderStateLabel, orderStateWords, toOrderHistoryRow } from './order-history';
import { SESSION_ENDED_TEXT } from './catalogue-status';

const codes = [
  'Created', 'Draft', 'AddingItems', 'ArrangingPayment', 'PaymentAuthorized', 'PaymentSettled',
  'PartiallyShipped', 'Shipped', 'PartiallyDelivered', 'Delivered', 'Modifying', 'ArrangingAdditionalPayment',
  'Cancelled', 'Authorized', 'Settled', 'Declined', 'Error', 'Pending', 'Failed',
];
const keyT = ((key: string) => key) as AppT;

it('reads each Vendure state code from the catalogue', () => {
  const snake = [
    'created', 'draft', 'adding_items', 'arranging_payment', 'payment_authorized', 'payment_settled',
    'partially_shipped', 'shipped', 'partially_delivered', 'delivered', 'modifying', 'arranging_additional_payment',
    'cancelled', 'authorized', 'settled', 'declined', 'error', 'pending', 'failed',
  ];
  codes.forEach((code, index) => expect(orderStateLabel(code, keyT)).toBe(`vendurepos.order_state.${snake[index]}`));
});

it('says each Vendure state code in the English it had', () => {
  for (const code of codes) expect(orderStateLabel(code, englishT)).toBe(orderStateWords(code));
  expect(orderStateLabel('PaymentSettled', englishT)).toBe('Payment settled');
  expect(orderStateLabel('ArrangingAdditionalPayment', englishT)).toBe('Arranging additional payment');
  expect(orderStateLabel('Cancelled', englishT)).toBe('Cancelled');
});

it('says a custom state in PascalCase words', () => {
  expect(orderStateLabel('AwaitingPickup', englishT)).toBe('Awaiting pickup');
  expect(orderStateLabel('AwaitingPickup', keyT)).toBe('Awaiting pickup');
});

it('maps a POS sale and an admin order to history rows', () => {
  const customFields = {
    tallyClientOrderId: 'client-1', tallySaleAt: null, tallyRegisterId: null, tallySessionId: null,
    tallyCashierRef: null, tallyRejected: null, tallyRejectedClientOrderId: null,
  };
  const sale: VendureOrderSummary = {
    id: 'store-1', code: 'ABC123', state: 'PaymentSettled', orderPlacedAt: '2026-01-02T03:04:05.000Z',
    updatedAt: '2026-01-03T03:04:05.000Z', currencyCode: 'EUR', totalQuantity: 2, total: 1600,
    totalWithTax: 1904, customer: null, customFields,
  };
  expect(toOrderHistoryRow(sale, englishT)).toEqual({
    id: 'store-1', clientOrderId: 'client-1', reference: 'ABC123', placedAt: '2026-01-02T03:04:05.000Z',
    totalMinor: 1904, currency: 'EUR', itemCount: 2, stateLabel: 'Payment settled',
  });
  const admin: VendureOrderSummary = {
    ...sale, id: 'store-2', orderPlacedAt: null, customFields: { ...customFields, tallyClientOrderId: null },
  };
  const row = toOrderHistoryRow(admin, englishT);
  expect(row.placedAt).toBe(admin.updatedAt);
  expect('clientOrderId' in row).toBe(false);
});

it('reports missing Read order permission without a retry', () => {
  expect(orderHistoryNotice(new ConnectorUnauthorizedError('x', 403), englishT))
    .toEqual({ text: "This till can't read the store's orders: its role lacks the Read order permission. Ask the store's admin to add it.", retry: false });
});

it('reports an ended session without a retry', () => {
  expect(orderHistoryNotice(new ConnectorUnauthorizedError('x', 401), englishT))
    .toEqual({ text: SESSION_ENDED_TEXT, retry: false });
});

it('words the ended session through t', () => {
  expect(orderHistoryNotice(new ConnectorUnauthorizedError('x', 401), keyT))
    .toEqual({ text: 'vendurepos.catalogue_notice.session_ended', retry: false });
});

it('offers a retry for other history failures', () => {
  expect(orderHistoryNotice(new Error('boom'), englishT)).toEqual({ text: "Can't load the store's orders.", retry: true });
});
