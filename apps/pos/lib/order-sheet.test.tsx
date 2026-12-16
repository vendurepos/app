// @vitest-environment happy-dom
import type { OrderHistoryRow } from '@tallyui/components';
import type { VendureOrder } from '@tallyui/connector-vendure';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readableIsoOrder, useOrderDetail } from './order-detail';
import { OrderSheet } from './order-sheet';
import type { Session } from './session';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => ({
  Button: ({ testID, children }: { testID: string; children: ReactNode }) => createElement('button', { 'data-testid': testID }, children),
  HStack: ({ children }: { children: ReactNode }) => children,
  VStack: ({ children }: { children: ReactNode }) => children,
  Text: () => null, OrderDetail: () => null, RecordTabs: () => null, useT: () => (key: string) => key,
}));
vi.mock('./order-detail', async importOriginal => ({
  ...await importOriginal<typeof import('./order-detail')>(), useOrderDetail: vi.fn(), readableIsoOrder: vi.fn(),
}));
vi.mock('./order-notes', () => ({ useOrderNotes: () => [] }));
vi.mock('./register-choice', () => ({ fetchRegisters: async () => [] }));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));

const order: VendureOrder = {
  id: '1', code: 'TEST', state: 'PaymentSettled', active: false, customer: null, orderPlacedAt: null, updatedAt: '2026-01-02T03:04:05Z',
  currencyCode: 'EUR', totalQuantity: 0, total: 0, totalWithTax: 0, subTotal: 0, subTotalWithTax: 0, shipping: 0, shippingWithTax: 0,
  lines: [], shippingLines: [], surcharges: [], discounts: [], couponCodes: [], taxSummary: [],
};
const props = { session: { moneyPrecision: 2 } as Session, row: { id: order.id } as OrderHistoryRow, timezone: 'UTC', onClose: vi.fn() };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(useOrderDetail).mockReturnValue({ order, notice: null, loading: false, reload: vi.fn() });
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it('does not offer or render a receipt for an unreadable order', async () => {
  vi.mocked(readableIsoOrder).mockReturnValue(null);
  const receipt = vi.fn();
  await act(async () => root.render(createElement(OrderSheet, { ...props, receipt })));
  expect(container.querySelector('[data-testid="order-sheet-receipt"]')).toBeNull();
  expect(receipt).not.toHaveBeenCalled();
});

it('offers a receipt for a readable order', async () => {
  vi.mocked(readableIsoOrder).mockReturnValue(order);
  await act(async () => root.render(createElement(OrderSheet, { ...props, receipt: vi.fn() })));
  expect(container.querySelector('[data-testid="order-sheet-receipt"]')).not.toBeNull();
});
