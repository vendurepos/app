// @vitest-environment happy-dom
import type { OrderFilterBar, OrdersList } from '@tallyui/components';
import { createOrderBuilder, finalizeOrder, markTakenOverHandled, type PosOrder, type TakenOverSession } from '@tallyui/pos';
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { ORDER_SEARCH_DEBOUNCE_MS } from './order-list';
import { OrdersPanel, type OrdersScope } from './orders-panel';
import type { Session } from './session';
import { useTakenOverSessions, type TakeOverCollections } from './taken-over';

let list: ComponentProps<typeof OrdersList>, filterBar: ComponentProps<typeof OrderFilterBar>;
const connector = vi.hoisted(() => ({ discountsAreTaxedRows: true }));
vi.mock('react-native', () => {
  const box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return { Pressable: box, ScrollView: box, View: box, useWindowDimensions: () => ({ width: 1280 }) };
});
vi.mock('@tallyui/components', () => {
  const box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return {
    Button: box, HStack: box, IconButton: box, OrderStatusBadge: box, SearchInput: box, Table: box, TableBody: box,
    TableCell: box, TableHead: box, TableHeader: box, TableRow: box, Text: box, ToggleGroup: box, ToggleGroupItem: box, VStack: box,
    OrdersList: (props: typeof list) => { list = props; return null; },
    OrderFilterBar: (props: typeof filterBar) => { filterBar = props; return null; },
    useT: () => englishT,
  };
});
vi.mock('@tallyui/core', async (importOriginal) => ({ ...await importOriginal<typeof import('@tallyui/core')>(), useOptionalConnector: () => connector }));
vi.mock('@tallyui/pos', async (importOriginal) => ({ ...await importOriginal<typeof import('@tallyui/pos')>(), markTakenOverHandled: vi.fn() }));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-IE' }));
vi.mock('./nav-icons', () => ({ RefreshIcon: () => null }));
vi.mock('./order-list', async (importOriginal) => ({
  ...await importOriginal<typeof import('./order-list')>(),
  useOrderList: () => ({ orders: [], totalItems: 0, notice: null, loading: false, loadMore: vi.fn(), reload: vi.fn() }),
}));
vi.mock('./register-choice', () => ({ fetchRegisters: async () => [], registerFilterOptions: () => [] }));
vi.mock('./taken-over', () => ({ useTakenOverSessions: vi.fn() }));

const session = { url: 'https://shop.example.com' } as Session;
const takeOver = { orders: { name: 'orders' }, sessions: { name: 'sessions' }, commands: { name: 'commands' } } as unknown as TakeOverCollections;
const entry: TakenOverSession = {
  sessionId: 'session-1', registerId: 'drawer-1', count: 1, totals: [{ currency: 'EUR', count: 1, totalMinor: 952 }],
  markable: [{ orderId: 'order-1', commandId: 'command-1' }],
};
let container: HTMLDivElement, root: ReturnType<typeof createRoot>;

function refusedSale(): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', sku: 'MUG', unitPrice: { amount: 800, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 952 });
  return { ...finalizeOrder(builder.getSnapshot(), { registerId: 'till-1', cashierRef: 'cashier' }),
    syncStatus: 'rejected', error: { code: 'invalid_payload', message: 'Refused' } };
}
async function render(orders: PosOrder[], entries: TakenOverSession[], scope: OrdersScope = 'till') {
  vi.mocked(useTakenOverSessions).mockReturnValue(entries);
  await act(async () => root.render(createElement(OrdersPanel, {
    session, timezone: 'device', scope, onScopeChange: vi.fn(), registerId: 'drawer-1', cashier: 'cashier', onOpen: vi.fn(),
    till: { orders, onRetry: async () => 0, stuck: undefined, takeOver },
  })));
}
const count = () => container.querySelector('[data-testid="orders-scope-till-count"]')?.textContent;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('P1 the This till count is the orders that need attention plus the sessions taken over', async () => {
  await render([refusedSale()], [entry]);
  expect(count()).toBe('2');
  await render([], []);
  expect(container.querySelector('[data-testid="orders-scope-till"]')).not.toBeNull();
  expect(count()).toBeUndefined();
});

it('P2 the list gets the entries and marks one through TallyUI, and a failed mark reaches it', async () => {
  await render([], [entry]);
  expect(vi.mocked(useTakenOverSessions)).toHaveBeenLastCalledWith({ ...takeOver, discountsAreTaxedRows: true });
  expect(list.takenOver).toEqual([entry]);
  expect(list.registerName).toBeUndefined();
  await list.onTakenOverHandled!(entry);
  expect(vi.mocked(markTakenOverHandled).mock.calls).toEqual([[takeOver.orders, entry, { discountsAreTaxedRows: true }]]);
  const failed = new Error('storage');
  vi.mocked(markTakenOverHandled).mockRejectedValueOnce(failed);
  await expect(list.onTakenOverHandled!(entry)).rejects.toBe(failed);
});

it('a customer search ends at the next search, after 10 seconds and when the panel closes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => { signals.push(init.signal!); return new Promise(() => {}); });
  const ended = () => signals.map(signal => signal.aborted);
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await render([], [], 'store');
  filterBar.onCustomerSearch!('an');
  await wait(ORDER_SEARCH_DEBOUNCE_MS);
  expect(ended()).toEqual([false]);
  filterBar.onCustomerSearch!('ann');
  expect(ended()).toEqual([true]);
  await wait(ORDER_SEARCH_DEBOUNCE_MS);
  expect(ended()).toEqual([true, false]);
  await wait(10_000);
  expect(ended()).toEqual([true, true]);
  filterBar.onCustomerSearch!('anna');
  await wait(ORDER_SEARCH_DEBOUNCE_MS);
  expect(ended()).toEqual([true, true, false]);
  await act(async () => root.unmount());
  expect(ended()).toEqual([true, true, true]);
});
