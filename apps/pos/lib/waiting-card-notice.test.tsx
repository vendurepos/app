// @vitest-environment happy-dom
import type { Order, PosOrder } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import type { RxCollection } from 'rxdb';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { WaitingCardNotice, waitingCardSale } from './waiting-card-notice';

vi.mock('@tallyui/components', () => ({
  Text: ({ testID, accessibilityRole, className, children }: { testID: string; accessibilityRole: string; className: string; children: ReactNode }) =>
    createElement('span', { 'data-testid': testID, role: accessibilityRole, className }, children),
  useT: () => englishT,
}));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));

type Sale = Pick<Order, 'id' | 'lineItems'>;
type Line = { productId: string; variantId?: string; custom?: unknown };
const mug: Line = { productId: 'mug', variantId: 'mug-s' };
const tote: Line = { productId: 'tote' };
const cap: Line = { productId: 'cap' };
const CREATED = new Date(2026, 11, 29, 14, 30).toISOString();
const TAKEN = new Date(2026, 11, 29, 14, 38).toISOString();
const card = { id: 'card', method: 'external', amountMinor: 952, captureMode: 'server', takenAt: TAKEN };
const cash = { id: 'cash', method: 'cash', amountMinor: 400, takenAt: TAKEN };

function waiting(over: Record<string, unknown> = {}): PosOrder {
  return { id: 'stored-1', saleId: 'sale-1', createdAt: CREATED, currency: 'EUR', syncStatus: 'pending', lines: [mug], payments: [card], ...over } as unknown as PosOrder;
}
const paying = (...lineItems: Line[]) => ({ id: 'sale-2', lineItems }) as unknown as Sale;
const shown = { amountMinor: 952, currency: 'EUR', at: TAKEN };

it.each<[string, PosOrder[], Sale, ReturnType<typeof waitingCardSale>]>([
  ['w1 a waiting card sale of the same product', [waiting()], paying(mug), shown],
  ['w2 applied', [waiting({ syncStatus: 'applied' })], paying(mug), null],
  ['w3 rejected', [waiting({ syncStatus: 'rejected' })], paying(mug), null],
  ['w4 cash only', [waiting({ payments: [cash] })], paying(mug), null],
  ['w5 a card leg the store does not capture', [waiting({ payments: [{ ...card, captureMode: undefined }] })], paying(mug), null],
  ['w6 another product', [waiting()], paying(tote), null],
  ['w7 another variant', [waiting()], paying({ ...mug, variantId: 'mug-m' }), null],
  ['w7 no variant on one side', [waiting()], paying({ productId: 'mug' }), null],
  ['w7 the same variant id under another product', [waiting()], paying({ ...tote, variantId: 'mug-s' }), null],
  ['w8 the same sale by saleId', [waiting({ saleId: 'sale-2' })], paying(mug), null],
  ['w8 the same sale by id', [waiting({ id: 'sale-2', saleId: undefined })], paying(mug), null],
  ['w9 custom on both sides', [waiting({ lines: [{ ...mug, custom: { name: 'Mug' } }] })], paying({ ...mug, custom: true }), null],
  ['w9 custom on the stored side', [waiting({ lines: [{ ...mug, custom: { name: 'Mug' } }] })], paying(mug), null],
  ['w9 custom on the sale being paid', [waiting()], paying({ ...mug, custom: true }), null],
  ['w10 cash and card: the card part only', [waiting({ payments: [cash, { ...card, amountMinor: 600 }] })], paying(mug), { ...shown, amountMinor: 600 }],
  ['w11 the newer of two, listed first', [waiting(), waiting({ id: 'stored-0', payments: [{ ...card, amountMinor: 100, takenAt: CREATED }] })], paying(mug), shown],
  ['w11 the newer of two, listed last', [waiting({ id: 'stored-0', payments: [{ ...card, amountMinor: 100, takenAt: CREATED }] }), waiting()], paying(mug), shown],
  ['w12 no takenAt: createdAt', [waiting({ payments: [{ ...card, takenAt: undefined }] })], paying(mug), { ...shown, at: CREATED }],
  ['w13 one product of several', [waiting({ lines: [mug, tote] })], paying(tote, cap), shown],
  ['two card legs: their sum and the later time', [waiting({ payments: [card, { ...card, id: 'card-2', amountMinor: 48, takenAt: CREATED }] })], paying(mug), { ...shown, amountMinor: 1000 }],
])('%s', (_, stored, sale, answer) => {
  expect(waitingCardSale(stored, sale)).toEqual(answer);
});

function fakeOrders(rows: PosOrder[] = []) {
  const docs = (list: PosOrder[]) => list.map(row => ({ toJSON: () => row }));
  const stream = new BehaviorSubject(docs(rows));
  const find = vi.fn((_query: unknown) => ({ $: stream }));
  return { collection: { find } as unknown as RxCollection<PosOrder>, find, stream, emit: (list: PosOrder[]) => act(() => stream.next(docs(list))) };
}
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const notice = () => container.querySelector('[data-testid="waiting-card-notice"]');
const render = (orders: RxCollection<PosOrder> | null, sale = paying(mug)) => act(() => root.render(createElement(WaitingCardNotice, { orders, sale })));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 29, 15, 0));
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('n1 says the amount and the time, with the day for another day', () => {
  const orders = fakeOrders([waiting()]);
  render(orders.collection);
  expect(orders.find).toHaveBeenCalledExactlyOnceWith({ selector: { syncStatus: 'pending' } });
  expect(notice()?.textContent).toBe("A card payment of €9.52 at 14:38 is approved and still waiting for the store. This sale has some of the same items. If it is the same customer, don't take payment again.");
  expect(notice()?.getAttribute('role')).toBe('alert');
  expect(notice()?.className).toBe('px-4 py-2 text-sm text-foreground');
  orders.emit([waiting({ payments: [{ ...card, takenAt: new Date(2026, 11, 28, 14, 38).toISOString() }] })]);
  expect(notice()?.textContent).toBe("A card payment of €9.52 at Mon 28 Dec 14:38 is approved and still waiting for the store. This sale has some of the same items. If it is the same customer, don't take payment again.");
});

it('n2 appears when a waiting sale arrives and goes when the store answers', () => {
  const orders = fakeOrders();
  render(orders.collection);
  expect(notice()).toBeNull();
  orders.emit([waiting()]);
  expect(notice()).not.toBeNull();
  orders.emit([]);
  expect(notice()).toBeNull();
});

it('n3 follows the sale being paid', () => {
  const orders = fakeOrders([waiting()]);
  render(orders.collection);
  expect(notice()).not.toBeNull();
  render(orders.collection, paying(tote));
  expect(notice()).toBeNull();
  expect(orders.find).toHaveBeenCalledOnce();
});

it('n4 renders nothing without a collection, never shows one collection’s rows for another, and unsubscribes', () => {
  const first = fakeOrders([waiting()]);
  render(null);
  expect(notice()).toBeNull();
  render(first.collection);
  expect(notice()).not.toBeNull();
  render(null);
  expect(notice()).toBeNull();
  expect(first.stream.observed).toBe(false);

  render(first.collection);
  expect(notice()).not.toBeNull();
  // The second collection has not answered yet, so only the first one's rows are in hand.
  const silent = { subscribe: () => ({ unsubscribe: () => undefined }) };
  render({ find: () => ({ $: silent }) } as unknown as RxCollection<PosOrder>);
  expect(notice()).toBeNull();
  expect(first.stream.observed).toBe(false);

  render(first.collection);
  expect(first.stream.observed).toBe(true);
  act(() => root.render(null));
  expect(first.stream.observed).toBe(false);
});
