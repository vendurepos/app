// @vitest-environment happy-dom
import { createOrderBuilder, type PosOrder, type ReceiptHold } from '@tallyui/pos';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import type { RxCollection } from 'rxdb';
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, it } from 'vitest';
import { autoPrintDue, receiptActions, receiptChangeMinor, receiptSkipDue, receiptSkippable, storedOrderNotPaid, useReceiptHold } from './receipt-hold';
import { englishT } from './__fixtures__/app-t-en';

it('a1 offers receipt actions and auto-prints only when due', () => {
  expect(receiptActions('print', englishT)).toEqual({ print: true, email: true, notice: null, noticePrints: false });
  expect(receiptActions('wait', englishT)).toEqual({ print: false, email: false, noticePrints: true,
    notice: 'Card approved, waiting for the store. Don’t take this payment again: the till keeps sending the sale by itself. Printing waits until the store confirms it.' });
  expect(receiptActions('not_paid', englishT)).toEqual({ print: false, email: false, noticePrints: true,
    notice: 'Not paid: the store did not take the card payment. Check this sale in Orders before giving a receipt.' });
  expect(autoPrintDue(null, null, 'print')).toBe(false);
  expect(autoPrintDue('o1', 'o1', 'print')).toBe(false);
  expect(autoPrintDue('o1', null, 'wait')).toBe(false);
  expect(autoPrintDue('o1', null, 'not_paid')).toBe(false);
  expect(autoPrintDue('o1', null, 'print')).toBe(true);
  expect(autoPrintDue('o2', 'o1', 'print')).toBe(true);
});

it('s1 holds stored receipts only for pending order states', () => {
  for (const state of ['PaymentAuthorized', 'ArrangingPayment']) expect(storedOrderNotPaid({ state })).toBe(true);
  for (const state of ['PaymentSettled', 'PartiallyShipped', 'Delivered', 'Cancelled', 'Modifying']) expect(storedOrderNotPaid({ state })).toBe(false);
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cash = { id: 'cash', method: 'cash', amountMinor: 100 };
const card = { id: 'card', method: 'card', amountMinor: 100, status: 'captured', captureMode: 'server' } as const;
it('k1 skips only receipts with no server leg counting toward paid', () => {
  expect(receiptSkippable({ payments: [cash] })).toBe(true);
  expect(receiptSkippable({ payments: [{ ...card, status: 'failed' }] })).toBe(true);
  expect(receiptSkippable({ payments: [card] })).toBe(false);
});

it('k2 skips once with auto-show off, waiting for confirmation of this card sale', () => {
  const cashOrder = { payments: [cash] };
  const cardOrder = { payments: [card] };
  expect(receiptSkipDue(cashOrder, 'o1', true, null, null, false)).toBe(false);
  expect(receiptSkipDue(cardOrder, 'o1', true, null, 'o1', false)).toBe(false);
  expect(receiptSkipDue(cardOrder, 'o1', false, 'o1', 'o1', false)).toBe(false);
  expect(receiptSkipDue(cashOrder, 'o1', false, null, null, false)).toBe(true);
  expect(receiptSkipDue(cardOrder, 'o1', false, null, null, false)).toBe(false);
  expect(receiptSkipDue(cardOrder, 'o1', false, null, 'o1', false)).toBe(true);
  expect(receiptSkipDue(cardOrder, 'o1', false, null, 'o2', false)).toBe(false);
});

it('reads the change from the receipt, where a cash leg keeps its own', () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190_000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', name: 'Tally Fixture Mug', sku: 'TALLY-MUG', unitPrice: { amount: 800, currency: 'EUR', taxInclusive: false }, quantity: 1 });
  const over = builder.addPayment({ method: 'cash', amountMinor: 952, tenderedMinor: 1000, changeMinor: 48 });
  expect(builder.getSnapshot().changeDueMinor).toBe(0);
  expect(receiptChangeMinor(builder.getSnapshot())).toBe(48);
  builder.removePayment(over);

  const exact = builder.addPayment({ method: 'cash', amountMinor: 952 });
  expect(receiptChangeMinor(builder.getSnapshot())).toBe(0);
  builder.removePayment(exact);

  const orderChange = builder.addPayment({ method: 'cash', amountMinor: 982 });
  expect(builder.getSnapshot().changeDueMinor).toBe(30);
  expect(receiptChangeMinor(builder.getSnapshot())).toBe(30);
  builder.removePayment(orderChange);

  builder.addPayment({ method: 'cash', amountMinor: 500 });
  builder.addPayment({ method: 'cash', amountMinor: 452, tenderedMinor: 500, changeMinor: 48 });
  expect(receiptChangeMinor(builder.getSnapshot())).toBe(48);
});

it('keeps a skippable cash receipt while held for change', () => {
  const cashOrder = { payments: [cash] };
  expect(receiptSkipDue(cashOrder, 'o1', false, null, null, true)).toBe(false);
  expect(receiptSkipDue(cashOrder, 'o1', false, null, null, false)).toBe(true);
});

type Doc = { toJSON(): PosOrder };
const subjects = new Map<string, BehaviorSubject<Doc | null>>();
function subject(id: string) {
  const existing = subjects.get(id);
  if (existing) return existing;
  const stream = new BehaviorSubject<Doc | null>(null);
  subjects.set(id, stream);
  return stream;
}
const orders = { findOne: (id: string) => ({ $: subject(id) }) } as unknown as RxCollection<PosOrder>;
let root: { render(node: unknown): void; unmount(): void } | undefined;
const renders: ReceiptHold[] = [];

function Probe({ collection, order, id }: { collection: RxCollection<PosOrder> | null; order: Parameters<typeof useReceiptHold>[1]; id: string }) {
  renders.push(useReceiptHold(collection, order, id));
  return null;
}
function render(id: string, payment: typeof cash | typeof card, collection: RxCollection<PosOrder> | null = orders) {
  root ??= createRoot(document.createElement('div'));
  act(() => root!.render(createElement(Probe, { collection, order: { payments: [payment] }, id })));
}
function emit(id: string, syncStatus: PosOrder['syncStatus'], warnings?: { code: 'payment_capture_failed' | 'payment_capture_uncertain' }[]) {
  const posOrder = { id, syncStatus, warnings } as PosOrder;
  act(() => subject(id).next({ toJSON: () => posOrder }));
}
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  subjects.clear();
  renders.length = 0;
});

it('u1 prints cash immediately and follows store capture updates for a card', () => {
  render('cash-sale', cash);
  expect(subject('cash-sale').value).toBeNull();
  expect(renders[0]).toBe('print');

  render('card-sale', card, null);
  expect(renders.at(-1)).toBe('wait');
  render('card-sale', card);
  expect(renders.at(-1)).toBe('wait');
  emit('card-sale', 'pending');
  expect(renders.at(-1)).toBe('wait');
  emit('card-sale', 'applied');
  expect(renders.at(-1)).toBe('print');
  emit('card-sale', 'applied', [{ code: 'payment_capture_failed' }]);
  expect(renders.at(-1)).toBe('not_paid');

  render('uncertain', card);
  emit('uncertain', 'applied', [{ code: 'payment_capture_uncertain' }]);
  expect(renders.at(-1)).toBe('not_paid');
  render('rejected', card);
  emit('rejected', 'rejected');
  expect(renders.at(-1)).toBe('not_paid');
});

it('u2 never uses the previous order’s capture on the first or later render after switching', () => {
  emit('A', 'applied');
  render('A', card);
  expect(renders.at(-1)).toBe('print');
  expect(subject('A').observed).toBe(true);
  const beforeSwitch = renders.length;
  render('B', card);
  expect(renders[beforeSwitch]).toBe('wait');
  expect(renders.slice(beforeSwitch)).not.toContain('print');
  expect(subject('A').observed).toBe(false);
  emit('B', 'applied');
  expect(renders.at(-1)).toBe('print');
});
