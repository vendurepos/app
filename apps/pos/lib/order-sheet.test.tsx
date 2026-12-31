// @vitest-environment happy-dom
import type { OrderCustomerProps, OrderHistoryRow } from '@tallyui/components';
import type { VendureOrder } from '@tallyui/connector-vendure';
import type { ServerCapabilities } from '@tallyui/core';
import { act, createElement, Fragment, isValidElement, useEffect, useState, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  vi.mocked(useOrderDetail).mockReturnValue({ order, stale: false, notice: null, loading: false, revision: 0, reload: vi.fn() });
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

it.each(['lands', 'fails'])('keeps the order read without the count as stale when the store turns out to count, and the new read %s', async outcome => {
  const actual = await vi.importActual<typeof import('./order-detail')>('./order-detail');
  const lines = [{ id: 'L1' }] as VendureOrder['lines'];
  const count = { orderLineId: 'L1', quantityLeft: 1, uncertain: false, quantity: 1, lineTotalWithTax: 1000, cancelled: 0, refundAsAmount: false, discountQuantity: 1 };
  const asked: boolean[] = [];
  const answers: ((counts?: object[]) => void)[] = [];
  vi.stubGlobal('fetch', (_url: string, init: { body: string }) => new Promise<Response>((resolve, reject) => {
    asked.push(JSON.parse(init.body).query.includes('tallyRefundItemsLeft'));
    answers.push(counts => counts ? resolve(Response.json({ data: { order: { ...order, lines }, tallyRefundItemsLeft: counts } })) : reject(new Error('Offline')));
  }));
  const t = ((key: string) => key) as Parameters<typeof useOrderDetail>[2];
  let detail!: ReturnType<typeof useOrderDetail>;
  const renders: (boolean | null)[] = [];
  const Probe = ({ capabilities }: { capabilities?: ServerCapabilities }) => {
    detail = actual.useOrderDetail(props.session, '1', t, capabilities);
    renders.push(detail.order && detail.stale);
    return null;
  };
  const show = (capabilities?: ServerCapabilities) => act(async () => root.render(createElement(Probe, { capabilities })));
  const old = { ...order, lines };
  await show();
  expect(detail).toMatchObject({ order: null, stale: false });
  await act(async () => answers[0]([]));
  expect(detail).toMatchObject({ stale: false, loading: false });
  expect(detail.order).toEqual(old);
  renders.length = 0;
  await show({ orderCreate: 1, refundItemsLeft: true });
  expect(detail).toMatchObject({ stale: true, notice: null, loading: true });
  expect(detail.order).toEqual(old);
  if (outcome === 'fails') {
    await act(async () => answers[1]());
    expect(detail).toMatchObject({ stale: true, notice: { text: 'vendurepos.order_detail.failed', retry: true }, loading: false });
    expect(detail.order).toEqual(old);
    await act(async () => detail.reload());
    expect(detail).toMatchObject({ stale: true, loading: true });
  }
  expect(new Set(renders)).toEqual(new Set([true])); // Not one render took the old order for the current one.
  await act(async () => answers.at(-1)!([count]));
  expect(detail).toMatchObject({ stale: false, notice: null, loading: false });
  expect(detail.order).toEqual({ ...old, refundItemsLeft: [count] });
  await act(async () => detail.reload());
  expect(detail).toMatchObject({ order: { refundItemsLeft: [count] }, stale: true, loading: true });
  await act(async () => answers.at(-1)!([{ ...count, quantityLeft: 0 }]));
  expect(detail).toMatchObject({ order: { refundItemsLeft: [{ ...count, quantityLeft: 0 }] }, stale: false, notice: null, loading: false });
  expect(asked).toEqual(outcome === 'fails' ? [false, true, true, true] : [false, true, true]);
});

it('keeps the footer mounted, with its state, when the answer changes, and tells it the order is stale until the new read lands', async () => {
  const actual = await vi.importActual<typeof import('./order-detail')>('./order-detail');
  vi.mocked(useOrderDetail).mockImplementation(actual.useOrderDetail);
  vi.mocked(readableIsoOrder).mockReturnValue(order);
  const reads: (() => void)[] = [];
  vi.stubGlobal('fetch', (_url: string, init: { body: string }) => new Promise<Response>((resolve, reject) => {
    if (!JSON.parse(init.body).query.startsWith('query Order($id')) reject(new Error('Offline'));
    else reads.push(() => resolve(Response.json({ data: { order, tallyRefundItemsLeft: [] } })));
  }));
  const mounts = vi.fn();
  const unmounts = vi.fn();
  const Footer = ({ stale }: { stale: boolean }) => {
    const [mount] = useState(() => mounts.mock.calls.length + 1);
    useEffect(() => { mounts(); return unmounts; }, []);
    return createElement('i', { 'data-testid': 'footer' }, `mount ${mount}, stale ${stale}`);
  };
  const footer = (_order: VendureOrder, _reload: () => void, stale: boolean) => createElement(Footer, { stale });
  const show = (capabilities?: ServerCapabilities) => act(async () => root.render(createElement(OrderSheet, { ...props, footer, capabilities })));
  const text = () => container.querySelector('[data-testid="footer"]')?.textContent;
  await show();
  await act(async () => reads[0]());
  expect(text()).toBe('mount 1, stale false');
  await show({ orderCreate: 1, refundItemsLeft: true });
  expect(text()).toBe('mount 1, stale true');
  await act(async () => reads[1]());
  expect(text()).toBe('mount 1, stale false');
  expect(mounts).toHaveBeenCalledOnce();
  expect(unmounts).not.toHaveBeenCalled();
});

describe('a refund starts only from an order read after the last one (#1456)', () => {
  const COUNTS: ServerCapabilities = { orderCreate: 1, refundItemsLeft: true };
  const refunded = (total: number, surcharges: object[] = []) => ({ ...order, surcharges, payments: [{ id: 'p1', amount: 1000, refunds: [{ id: 'r1', total }] }] });
  /** The real hook on an order read with nothing refunded; the test settles every read itself. */
  const openOrder = async (firstLands = true) => {
    const actual = await vi.importActual<typeof import('./order-detail')>('./order-detail');
    const reads: { signal?: AbortSignal; lands(total: number, surcharges?: object[]): Promise<void>; fails(): Promise<void> }[] = [];
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise<Response>((resolve, reject) => {
      reads.push({
        signal: signal ?? undefined,
        lands: (total, surcharges) => act(async () => resolve(Response.json({ data: { order: refunded(total, surcharges), tallyRefundItemsLeft: [] } }))),
        fails: () => act(async () => reject(new Error('Offline'))),
      });
    }));
    const t = ((key: string) => key) as Parameters<typeof useOrderDetail>[2];
    let detail!: ReturnType<typeof useOrderDetail>;
    const renders = new Set<string>();
    const total = () => detail.order?.payments?.[0].refunds[0].total;
    const Probe = ({ capabilities, id }: { capabilities?: ServerCapabilities; id: string | null }) => {
      detail = actual.useOrderDetail(props.session, id, t, capabilities);
      if (detail.order) renders.add(`${total()} refunded, stale ${detail.stale}`);
      return null;
    };
    const show = (capabilities?: ServerCapabilities, id: string | null = '1') => act(async () => root.render(createElement(Probe, { capabilities, id })));
    await show();
    if (firstLands) await reads[0].lands(0);
    return {
      reads, renders, show, reload: () => act(async () => detail.reload()),
      now: () => ({ refunded: total(), stale: detail.stale, loading: detail.loading, notice: detail.notice }),
    };
  };
  const failed = { text: 'vendurepos.order_detail.failed', retry: true };

  it('d1 to d4: stale from the refund until a read lands, also while it fails', async () => {
    const { reads, renders, reload, now } = await openOrder();
    expect(now()).toEqual({ refunded: 0, stale: false, loading: false, notice: null });
    renders.clear();
    await reload();
    expect(now()).toEqual({ refunded: 0, stale: true, loading: true, notice: null });
    await reads[1].fails();
    expect(now()).toEqual({ refunded: 0, stale: true, loading: false, notice: failed });
    await reload();
    expect(now()).toMatchObject({ refunded: 0, stale: true, loading: true });
    await reads[2].lands(400);
    expect(now()).toEqual({ refunded: 400, stale: false, loading: false, notice: null });
    expect([...renders]).toEqual(['0 refunded, stale true', '400 refunded, stale false']); // Not one render took the old balance for the current one.
  });

  it('d5: after a refused refund the form keeps what was typed, and is stale until the read lands', async () => {
    const actual = await vi.importActual<typeof import('./order-detail')>('./order-detail');
    vi.mocked(useOrderDetail).mockImplementation(actual.useOrderDetail);
    vi.mocked(readableIsoOrder).mockReturnValue(order);
    const reads: (() => void)[] = [];
    vi.stubGlobal('fetch', (_url: string, init: { body: string }) => new Promise<Response>((resolve, reject) => {
      if (!JSON.parse(init.body).query.startsWith('query Order($id')) reject(new Error('Offline'));
      else reads.push(() => resolve(Response.json({ data: { order } })));
    }));
    const Form = ({ stale, reload }: { stale: boolean; reload: () => void }) => {
      const [typed, setTyped] = useState('nothing');
      return createElement('button', { 'data-testid': 'form', onClick: () => { setTyped('2 mugs'); reload(); } }, `${typed}, stale ${stale}`);
    };
    const footer = (_order: VendureOrder, reload: () => void, stale: boolean) => createElement(Form, { stale, reload });
    const form = () => container.querySelector<HTMLButtonElement>('[data-testid="form"]')!;
    await act(async () => root.render(createElement(OrderSheet, { ...props, footer })));
    await act(async () => reads[0]());
    expect(form().textContent).toBe('nothing, stale false');
    await act(async () => form().click());
    expect(form().textContent).toBe('2 mugs, stale true');
    await act(async () => reads[1]());
    expect(form().textContent).toBe('2 mugs, stale false');
  });

  it('d6: of two reads the second counts, whichever lands first', async () => {
    const { reads, renders, reload, now } = await openOrder();
    renders.clear();
    await reload();
    await reload();
    await reads[1].lands(400);
    expect(now()).toMatchObject({ refunded: 0, stale: true, loading: true });
    await reads[2].lands(700);
    expect(now()).toMatchObject({ refunded: 700, stale: false, loading: false });
    await reload();
    await reload();
    await reads[4].lands(900);
    expect(now()).toMatchObject({ refunded: 900, stale: false, loading: false });
    await reads[3].lands(800);
    expect(now()).toMatchObject({ refunded: 900, stale: false, loading: false });
    expect([...renders]).toEqual(['0 refunded, stale true', '700 refunded, stale false', '700 refunded, stale true', '900 refunded, stale false']);
  });

  it('d7: another answer on counting refunds is stale until read again, also with a refund in between', async () => {
    const { reads, renders, show, reload, now } = await openOrder();
    renders.clear();
    await show(COUNTS);
    expect(now()).toMatchObject({ refunded: 0, stale: true, loading: true });
    await reload();
    await reads[1].lands(400);
    expect(now()).toMatchObject({ refunded: 0, stale: true, loading: true });
    await reads[2].lands(700);
    expect(now()).toMatchObject({ refunded: 700, stale: false, loading: false });
    expect([...renders]).toEqual(['0 refunded, stale true', '700 refunded, stale false']);
  });

  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  /** An order open with nothing refunded, and the read after a reload that had no answer in 10 seconds. */
  const timedOut = async () => {
    fakeTimers();
    const opened = await openOrder();
    await opened.reload();
    await pass(9_999);
    expect(opened.now()).toEqual({ refunded: 0, stale: true, loading: true, notice: null });
    await pass(1);
    expect(opened.now()).toEqual({ refunded: 0, stale: true, loading: false, notice: failed });
    return opened;
  };
  afterEach(() => { vi.useRealTimers(); });

  it('e1: a read with no answer in 10 seconds is a failed read, and its request is aborted', async () => {
    const { reads } = await timedOut();
    expect(reads[1].signal?.aborted).toBe(true);
  });

  it('e2: Try again after the time limit reads the new order', async () => {
    const { reads, reload, now } = await timedOut();
    await reload();
    await reads[2].lands(400);
    expect(now()).toEqual({ refunded: 400, stale: false, loading: false, notice: null });
  });

  it('e3: the late answer of a timed-out read changes nothing', async () => {
    const { reads, now } = await timedOut();
    await reads[1].lands(400);
    expect(now()).toEqual({ refunded: 0, stale: true, loading: false, notice: failed });
  });

  it('e4: one limit covers the order and the till discounts read after it', async () => {
    fakeTimers();
    const { reads, reload, now } = await openOrder();
    await reload();
    await pass(6_000);
    await reads[1].lands(400, [{ sku: 'TALLY-DISCOUNT' }]);
    expect(reads).toHaveLength(3);
    await pass(3_999);
    expect(now()).toEqual({ refunded: 0, stale: true, loading: true, notice: null });
    await pass(1);
    expect(now()).toEqual({ refunded: 0, stale: true, loading: false, notice: failed });
    expect(reads[2].signal?.aborted).toBe(true);
  });

  it('e5: the first read of an order has the same limit', async () => {
    fakeTimers();
    const { now } = await openOrder(false);
    await pass(10_000);
    expect(now()).toEqual({ refunded: undefined, stale: false, loading: false, notice: failed });
  });

  it.each([['another order', '2'], ['no order, the sheet closed', null]])('e6: a read still out is aborted without a notice on %s', async (_to, id) => {
    fakeTimers();
    const { reads, show, reload, now } = await openOrder();
    await reload();
    await show(undefined, id);
    expect(now()).toMatchObject({ refunded: undefined, notice: null });
    await reads[1].fails(); // As fetch does once its signal aborts; vitest fails the run on an unhandled rejection.
    await pass(9_999);
    expect(now()).toMatchObject({ refunded: undefined, notice: null });
    expect(reads.map(read => read.signal?.aborted)).toEqual(id ? [false, true, false] : [false, true]);
  });
});

it('ends with the customer section before the footer, and leaves out whichever has nothing to draw', async () => {
  const shown = async (fields: Partial<VendureOrder>, footer?: () => ReactNode) => {
    const found = { ...order, ...fields };
    vi.mocked(useOrderDetail).mockReturnValue({ order: found, stale: false, notice: null, loading: false, revision: 0, reload: vi.fn() });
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
