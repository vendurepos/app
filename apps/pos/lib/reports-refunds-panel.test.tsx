// @vitest-environment happy-dom
import type { SalesCardPanelProps, SalesCardsProps, SalesFiltersBarProps } from '@tallyui/components';
import type { ProductTraits } from '@tallyui/core';
import type { PosRefund, PosRefundCollection, SalesFigures } from '@tallyui/pos';
import { act, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReportsPanel } from './reports-panel';
import type { StoreSales } from './store-sales';

vi.mock('react-native', () => ({
  Platform: { OS: 'web' }, ScrollView: ({ children }: { children: ReactNode }) => children,
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@tallyui/components', () => ({
  VStack: ({ children }: { children: ReactNode }) => children,
  Button: () => null, Text: () => null, useT: () => (key: string) => key,
  SalesFiltersBar: (props: SalesFiltersBarProps) => { filterBar = props; return null; },
  SalesCards: ({ onOpenCard }: SalesCardsProps) => <button onClick={() => onOpenCard!('refunds')}>Refunds</button>,
  SalesCardPanel: (props: SalesCardPanelProps) => { panels.push(props); return null; },
}));
vi.mock('./till-sales-hero', () => ({ TillSalesHero: () => null }));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));
vi.mock('./use-store-sales', () => ({ useStoreSales: () => store }));
vi.mock('./use-fresh-list', () => ({ useFreshList: (collection: unknown) => collection === refunds ? refundList : [] }));

const refunds = {} as PosRefundCollection;
let refundList: PosRefund[];
let filterBar: SalesFiltersBarProps;
const figures = { range: { from: '2026-11-17', to: '2026-11-17' }, refunds: { count: 1, amountMinor: 952, orders: 1 } } as SalesFigures;
const online = { status: 'ok', figures, hourly: null } as const;
const onOpenOrders = vi.fn();
const panels: SalesCardPanelProps[] = [];
let store: StoreSales;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function render(answer: StoreSales) {
  store = answer;
  return act(async () => root.render(
    <ReportsPanel session={null} units={null} orders={null} refunds={refunds} products={[]} traits={{} as ProductTraits<unknown>}
      collections={null} currency="EUR" timezone="Europe/Madrid" onOpenOrders={onOpenOrders} />
  ));
}
const pressRefunds = () => act(async () => container.querySelector('button')!.click());

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  onOpenOrders.mockClear();
  panels.length = 0;
  refundList = [{ id: 'r', orderId: 's', status: 'applied', envelope: { payload: { createdAt: new Date().toISOString(), totalMinor: 952 } } }] as PosRefund[];
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it.each([online, { status: 'loading' } as const])('opens Orders without a panel when the store status is $status', async (answer) => {
  await render(answer);
  await pressRefunds();
  expect(onOpenOrders).toHaveBeenCalledTimes(1);
  expect(panels.at(-1)!.card).toBeNull();
  expect(panels.every(({ card }) => card === null)).toBe(true);
});

it('opens Refunds offline with the till list and the refund time in Madrid', async () => {
  await render({ status: 'offline' });
  await pressRefunds();
  const panel = panels.at(-1)!;
  expect(panel.card).toBe('refunds');
  expect(onOpenOrders).not.toHaveBeenCalled();
  expect(panel.refunds).toEqual(refundList);
  expect(panel.refundTime!({ id: 'r', orderId: 's', amountMinor: 952, at: '2026-11-17T14:05:00Z' })).toBe('15:05');
});

it('lists only the selected cashier’s refunds when two cashiers refund the same order', async () => {
  const refund = refundList[0];
  refundList = ['alice', 'bob'].map((cashierRef) => ({
    ...refund, id: `r-${cashierRef}`, envelope: { ...refund.envelope, payload: { ...refund.envelope.payload, cashierRef } },
  }));
  await render({ status: 'offline' });
  await pressRefunds();
  expect(panels.at(-1)!.card).toBe('refunds');
  expect(panels.at(-1)!.refunds).toEqual(refundList);

  const { filters, onFiltersChange } = filterBar;
  await act(async () => onFiltersChange({ ...filters, cashierId: 'alice' }));
  const panel = panels.at(-1)!;
  expect(panel.refunds).toEqual([refundList[0]]);
  expect(panel.figures.refunds.rows).toHaveLength(1);
});

it('closes Refunds as soon as store figures arrive and keeps it closed back offline', async () => {
  await render({ status: 'offline' });
  await pressRefunds();
  expect(panels.at(-1)!.card).toBe('refunds');
  panels.length = 0;
  await render(online);
  expect(panels[0].card).toBeNull();
  await render({ status: 'offline' });
  expect(panels.at(-1)!.card).toBeNull();
});
