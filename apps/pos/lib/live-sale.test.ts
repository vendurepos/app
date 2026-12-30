// @vitest-environment happy-dom
import type { CashRounding, Payment } from '@tallyui/pos';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { liveSaleView, usePublishLiveSale, type LiveSale, type LiveSaleRef, type LiveSaleView } from './live-sale';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const leg = { id: 'leg-1', method: 'cash', amountMinor: 500 } as unknown as Payment;
const rounding = { legId: 'leg-1', amountMinor: -2 } as unknown as CashRounding;
const saleOf = (view: ReturnType<LiveSale['registerView']>): LiveSale => ({ registerView: () => view, park: async () => null, order: {} as LiveSale['order'], switching: false });
const outside = { id: 'leg-2', method: 'cash', amountMinor: 300, noSessionRegisterId: 'register-1' } as unknown as Payment;
const empty = { takenLegs: [], outsideSessionLegs: [], saving: false, cashRoundings: [] } satisfies LiveSaleView;

function Published({ live, sale }: { live: LiveSaleRef; sale: LiveSale }) {
  usePublishLiveSale(live, sale);
  return null;
}

let root: { render(node: unknown): void; unmount(): void };
let live: LiveSaleRef;
beforeEach(() => {
  root = createRoot(document.createElement('div'));
  live = { current: null };
});
afterEach(() => act(() => root.unmount()));

it('counts nothing while no sale is mounted', () => {
  expect(liveSaleView(live)).toEqual(empty);
  expect(liveSaleView(live)).not.toHaveProperty('saleId');
});

it('passes the mounted sale’s view through whole, its id, saving flag and cash roundings included', () => {
  const view = { takenLegs: [leg], outsideSessionLegs: [outside], saving: true, cashRoundings: [rounding], saleId: 'sale-1' };
  act(() => root.render(createElement(Published, { live, sale: saleOf(view) })));
  expect(liveSaleView(live)).toBe(view);
  expect(liveSaleView(live).saleId).toBe('sale-1');
});

it('reads the view when the register asks, not when the sale was published', () => {
  let view: ReturnType<LiveSale['registerView']> = { ...empty, saleId: 'sale-1' };
  act(() => root.render(createElement(Published, { live, sale: { ...saleOf(view), registerView: () => view } })));
  view = { takenLegs: [leg], outsideSessionLegs: [], saving: false, cashRoundings: [], saleId: 'sale-1' };
  expect(liveSaleView(live).takenLegs).toEqual([leg]);
});

it('withdraws the sale when it unmounts', () => {
  act(() => root.render(createElement(Published, { live, sale: saleOf({ ...empty, takenLegs: [leg], saleId: 'sale-1' }) })));
  act(() => root.render(null));
  expect(live.current).toBeNull();
  expect(liveSaleView(live)).toEqual(empty);
});

it('follows the sale across renders, and a remount publishes the new sale', () => {
  const first = saleOf({ ...empty, takenLegs: [leg], saleId: 'sale-1' });
  const second = saleOf({ ...empty, saving: true, saleId: 'sale-2' });
  act(() => root.render(createElement(Published, { key: 'a', live, sale: first })));
  expect(live.current).toBe(first);
  act(() => root.render(createElement(Published, { key: 'b', live, sale: second })));
  expect(live.current).toBe(second);
  expect(liveSaleView(live).saving).toBe(true);
});

it('an old sale’s cleanup leaves a newer sale published', () => {
  const first = saleOf({ ...empty, saleId: 'sale-1' });
  const second = saleOf({ ...empty, takenLegs: [leg], saleId: 'sale-2' });
  const other = createRoot(document.createElement('div'));
  act(() => root.render(createElement(Published, { live, sale: first })));
  act(() => other.render(createElement(Published, { live, sale: second })));
  act(() => root.unmount());
  expect(live.current).toBe(second);
  act(() => other.unmount());
  expect(live.current).toBeNull();
  root = createRoot(document.createElement('div'));
});
