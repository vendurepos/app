// @vitest-environment happy-dom
import type { OrderCustomerProps, OrderHistoryRow } from '@tallyui/components';
import type { VendureOrder } from '@tallyui/connector-vendure';
import { act, createElement, Fragment, isValidElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readableIsoOrder, useOrderDetail } from './order-detail';
import { OrderSheet } from './order-sheet';
import type { Session } from './session';

// TallyUI's rule (its lib/draws.ts, not exported): OrderDetail draws the footer and its line only when some child draws.
function draws(node: ReactNode): boolean {
  if (node == null || typeof node === 'boolean' || node === '' || node === 0) return false;
  if (Array.isArray(node)) return node.some(draws);
  if (isValidElement(node) && node.type === Fragment) return draws((node.props as { children?: ReactNode }).children);
  return true;
}

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => ({
  Button: ({ testID, children }: { testID: string; children: ReactNode }) => createElement('button', { 'data-testid': testID }, children),
  HStack: ({ children }: { children: ReactNode }) => children,
  VStack: ({ children }: { children: ReactNode }) => children,
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  OrderDetail: ({ orderNumber, customerSlot, footerSlot, onSync, syncDisabled }: import('@tallyui/components').OrderDetailProps) =>
    createElement('div', null, orderNumber, customerSlot, createElement('button', { 'data-testid': 'order-detail-sync', onClick: onSync, disabled: syncDisabled }),
      draws(footerSlot) ? createElement('div', { 'data-testid': 'order-detail-footer' }, footerSlot) : null),
  OrderCustomer: ({ order }: OrderCustomerProps) => createElement('div', { 'data-testid': 'order-customer' }, JSON.stringify(order)),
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

it('ends with the customer section before the footer, and leaves out whichever has nothing to draw', async () => {
  const shown = async (fields: Partial<VendureOrder>, footer?: () => ReactNode) => {
    const found = { ...order, ...fields };
    vi.mocked(useOrderDetail).mockReturnValue({ order: found, notice: null, loading: false, revision: 0, reload: vi.fn() });
    vi.mocked(readableIsoOrder).mockReturnValue(found);
    await act(async () => root.render(createElement(OrderSheet, { ...props, footer })));
    return container.querySelector('[data-testid="order-detail-footer"]');
  };
  const refund = () => createElement('div', { 'data-testid': 'refund' }, 'Refund');
  const ids = (slot: Element | null) => Array.from(slot?.children ?? []).map(child => child.getAttribute('data-testid'));
  const customer = { id: 'c1', firstName: 'Ada', lastName: 'Lovelace', emailAddress: 'ada@x' };

  const both = await shown({ customer }, refund);
  expect(ids(both)).toEqual(['order-customer', 'refund']);
  expect(both?.textContent).toContain('"name":"Ada Lovelace","email":"ada@x"');
  // A guest without an address: the footer alone.
  expect(ids(await shown({ customer: null }, refund))).toEqual(['refund']);
  // Neither: nothing that draws, so OrderDetail draws no line above an empty footer.
  expect(await shown({ customer: null })).toBeNull();
  expect(await shown({ customer: null }, () => null)).toBeNull();
});
