// @vitest-environment happy-dom
import type { OrderHistoryRow } from '@tallyui/components';
import type { VendureOrder } from '@tallyui/connector-vendure';
import type { ServerCapabilities } from '@tallyui/core';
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
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  OrderDetail: ({ orderNumber, customerSlot, onSync, syncDisabled }: import('@tallyui/components').OrderDetailProps) =>
    createElement('div', null, orderNumber, customerSlot, createElement('button', { 'data-testid': 'order-detail-sync', onClick: onSync, disabled: syncDisabled })),
  RecordTabs: ({ tabs }: { tabs: { content: ReactNode }[] }) => tabs[0].content,
  useT: () => (key: string) => key,
}));
vi.mock('./order-detail', async importOriginal => ({
  ...await importOriginal<typeof import('./order-detail')>(), useOrderDetail: vi.fn(), readableIsoOrder: vi.fn(),
}));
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
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline')));
  vi.mocked(useOrderDetail).mockReturnValue({ order, notice: null, loading: false, revision: 0, reload: vi.fn() });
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

it('Sync reloads the order, notes and fields, disables while loading and keeps the order with a notice on failure', async () => {
  const actual = await vi.importActual<typeof import('./order-detail')>('./order-detail');
  vi.mocked(useOrderDetail).mockImplementation(actual.useOrderDetail);
  vi.mocked(readableIsoOrder).mockReturnValue(order);
  let fail!: (error: Error) => void;
  const reads = { Order: 0, OrderNotes: 0, OrderCustomFields: 0 };
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const { query } = JSON.parse(init.body);
    if (query.includes('CustomerCustomFieldConfig')) return Response.json({ data: { globalSettings: { serverConfig: {
      entityCustomFields: [{ entityName: 'Order', customFields: [{ name: 'poNumber', type: 'string', list: false }] }],
    } } } });
    if (query.includes('OrderNotes')) {
      if (++reads.OrderNotes > 1) throw new Error('Offline');
      return Response.json({ data: { order: { history: { items: [{ id: 'h1', isPublic: true, data: { note: 'Keep me' } }] } } } });
    }
    if (query.includes('OrderCustomFields')) {
      if (++reads.OrderCustomFields > 1) throw new Error('Offline');
      return Response.json({ data: { order: { customFields: { poNumber: 'PO-2041' } } } });
    }
    if (++reads.Order > 1) return new Promise<Response>((_, reject) => { fail = reject; });
    return Response.json({ data: { order } });
  });
  await act(async () => root.render(createElement(OrderSheet, props)));
  const sync = container.querySelector<HTMLButtonElement>('[data-testid="order-detail-sync"]')!;
  expect(reads).toEqual({ Order: 1, OrderNotes: 1, OrderCustomFields: 1 });
  expect(sync.disabled).toBe(false);
  await act(async () => sync.click());
  expect(sync.disabled).toBe(true);
  expect(reads).toEqual({ Order: 2, OrderNotes: 2, OrderCustomFields: 2 });
  expect(container.textContent).toContain(order.code);
  await act(async () => fail(new Error('Offline')));
  expect(sync.disabled).toBe(false);
  expect(container.textContent).toContain(order.code);
  expect(container.querySelector('[data-testid="order-sheet-notice"]')?.textContent).toBe('vendurepos.order_detail.failed');
  expect(container.querySelector('[data-testid="order-sheet-field-poNumber"]')?.textContent).toBe('poNumber: PO-2041');
  expect(container.querySelector('[data-testid="order-sheet-order-note-h1"]')?.textContent).toContain('Keep me');
});

it('asks for what is left to refund only on a store that counts it, and not again for the same answer', async () => {
  const actual = await vi.importActual<typeof import('./order-detail')>('./order-detail');
  vi.mocked(useOrderDetail).mockImplementation(actual.useOrderDetail);
  vi.mocked(readableIsoOrder).mockReturnValue(order);
  const asked: boolean[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const { query } = JSON.parse(init.body);
    if (!query.startsWith('query Order($id')) throw new Error('Offline');
    asked.push(query.includes('tallyRefundItemsLeft'));
    return Response.json({ data: { order, tallyRefundItemsLeft: [] } });
  });
  const show = (capabilities?: ServerCapabilities) => act(async () => root.render(createElement(OrderSheet, { ...props, capabilities })));
  await show();
  expect(asked).toEqual([false]);
  await show({ orderCreate: 1 });
  expect(asked).toEqual([false]);
  await show({ orderCreate: 1, refundItemsLeft: true });
  expect(asked).toEqual([false, true]);
  await show({ orderCreate: 1, refundItemsLeft: true });
  expect(asked).toEqual([false, true]);
  expect(container.textContent).toContain(order.code);
});

it.each(['lands', 'fails'])('drops the order read without the count when the store turns out to count, and the new read %s', async outcome => {
  const actual = await vi.importActual<typeof import('./order-detail')>('./order-detail');
  const lines = [{ id: 'L1' }] as VendureOrder['lines'];
  const count = { orderLineId: 'L1', quantityLeft: 1, uncertain: false, quantity: 1, lineTotalWithTax: 1000, cancelled: 0, refundAsAmount: false, discountQuantity: 1 };
  const answers: ((counts?: object[]) => void)[] = [];
  vi.stubGlobal('fetch', () => new Promise<Response>((resolve, reject) => {
    answers.push(counts => counts ? resolve(Response.json({ data: { order: { ...order, lines }, tallyRefundItemsLeft: counts } })) : reject(new Error('Offline')));
  }));
  const t = ((key: string) => key) as Parameters<typeof useOrderDetail>[2];
  let detail!: ReturnType<typeof useOrderDetail>;
  const Probe = ({ capabilities }: { capabilities?: ServerCapabilities }) => { detail = actual.useOrderDetail(props.session, '1', t, capabilities); return null; };
  const show = (capabilities?: ServerCapabilities) => act(async () => root.render(createElement(Probe, { capabilities })));
  await show();
  await act(async () => answers[0]([]));
  expect(detail.order).toEqual({ ...order, lines });
  await show({ orderCreate: 1, refundItemsLeft: true });
  expect(answers).toHaveLength(2);
  expect(detail).toMatchObject({ order: null, notice: null, loading: true });
  await act(async () => answers[1](outcome === 'lands' ? [count] : undefined));
  if (outcome === 'fails') {
    expect(detail).toMatchObject({ order: null, notice: { text: 'vendurepos.order_detail.failed', retry: true }, loading: false });
    return;
  }
  const counted = { ...order, lines, refundItemsLeft: [count] };
  expect(detail).toMatchObject({ order: counted, notice: null, loading: false });
  await act(async () => detail.reload());
  await show({ orderCreate: 1, refundItemsLeft: true });
  expect(answers).toHaveLength(3);
  expect(detail).toMatchObject({ order: counted, loading: true });
});
