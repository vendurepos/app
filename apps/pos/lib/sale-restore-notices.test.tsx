// @vitest-environment happy-dom
import type { useSale } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SaleRestoreNotices } from './sale-restore-notices';

vi.mock('@tallyui/components', () => ({
  Notice: ({ testID, title, children, actions }: {
    testID: string; title: string; children: ReactNode; actions?: { testID: string; label: string; onPress(): void }[];
  }) => createElement('div', { 'data-testid': testID }, title, children, actions?.map((action) =>
    createElement('button', { key: action.testID, 'data-testid': action.testID, onClick: action.onPress }, action.label))),
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  useT: () => (key: string, params?: Record<string, string>) => params ? `${key} ${Object.values(params).join(' ')}` : key,
}));
vi.mock('@tallyui/pos', () => ({
  useCurrencyFormatter: () => ({ amount }: { amount: number }) => `€${(amount / 100).toFixed(2)}`,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const dismissRestored = vi.fn();
const dismissDemoted = vi.fn();
const dismissDiscountsRemoved = vi.fn();
function render({ restored = false, demoted = [], discountsRemoved = null, onOpenParked, unknown = [], recheck = [], over = [], changes = {}, release = () => null }: {
  demoted?: ReturnType<typeof useSale>['demoted']; onOpenParked?: () => void;
  discountsRemoved?: ReturnType<typeof useSale>['discountsRemoved'];
  restored?: boolean; unknown?: string[]; recheck?: string[]; over?: string[];
  changes?: Record<string, { tillMinor: number; serverMinor: number }>;
  release?: (id: string) => string | null;
} = {}) {
  const sale = {
    demoted, dismissDemoted, discountsRemoved, dismissDiscountsRemoved,
    restored: restored ? { at: '2026-12-17T10:00:00Z' } : null, dismissRestored, restartLegs: { unknown, recheck },
    restartRelease: (id: string) => over.includes(id) ? 'server_amount_differs' : release(id),
    restartAmountChange: (id: string) => changes[id] ?? null,
    order: { currency: 'EUR', payments: [{ id: 'p1', amountMinor: 500 }, { id: 'p2', amountMinor: 300 }] },
  } as unknown as ReturnType<typeof useSale>;
  act(() => root.render(createElement(SaleRestoreNotices, { sale, onOpenParked })));
}
const element = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  dismissRestored.mockClear();
  dismissDemoted.mockClear();
  dismissDiscountsRemoved.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('renders nothing without a restore or restart legs', () => {
  render();
  expect(container.childNodes.length).toBe(0);
});

it.each([
  ['other-register', 'pos_cart.demoted_other_register'],
  ['other-session', 'pos_cart.demoted_other_session'],
  ['card-payment', 'pos_cart.demoted_card_payment'],
  ['not-restored', 'pos_cart.demoted_unfinished'],
] as const)('shows the demoted title for %s', (reason, key) => {
  render({ demoted: [{ id: 's1', reason }] });
  expect(element('cart-demoted')?.firstChild?.textContent).toBe(`${key} 1`);
});

it('shows the unfinished count for mixed reasons', () => {
  render({ demoted: [{ id: 's1', reason: 'other-register' }, { id: 's2', reason: 'other-session' }] });
  expect(element('cart-demoted')?.firstChild?.textContent).toBe('pos_cart.demoted_unfinished 2');
});

it('shows the demoted notice without a restore or restart legs', () => {
  render({ demoted: [{ id: 's1', reason: 'not-restored' }] });
  expect(element('cart-demoted')).not.toBeNull();
});

it('offers only Dismiss without a Parked opener and dismisses once on press', () => {
  render({ demoted: [{ id: 's1', reason: 'other-session' }] });
  expect(element('cart-demoted-open')).toBeNull();
  expect(element('cart-demoted-dismiss')?.textContent).toBe('pos_cart.demoted_dismiss');
  act(() => element('cart-demoted-dismiss')!.click());
  expect(dismissDemoted).toHaveBeenCalledTimes(1);
});

it('opens Parked once on press when given an opener', () => {
  const onOpenParked = vi.fn();
  render({ demoted: [{ id: 's1', reason: 'other-register' }], onOpenParked });
  expect(element('cart-demoted-open')?.textContent).toBe('pos_cart.demoted_open');
  act(() => element('cart-demoted-open')!.click());
  expect(onOpenParked).toHaveBeenCalledTimes(1);
});

it('shows the restored notice and dismisses it on press', () => {
  render({ restored: true });
  expect(element('cart-restored')?.textContent).toContain('pos_cart.restored_body');
  act(() => element('cart-restored-dismiss')!.click());
  expect(dismissRestored).toHaveBeenCalledTimes(1);
});

it.each([
  ['a discount', true, [], 'pos_cart.discounts_removed_discount'],
  ['one coupon', false, ['TEN'], 'pos_cart.discounts_removed_coupon TEN'],
  ['two coupons', false, ['TEN', 'VIP'], 'pos_cart.discounts_removed_coupons TEN, VIP'],
  ['a discount and one coupon', true, ['TEN'], 'pos_cart.discounts_removed_discount_coupon TEN'],
  ['a discount and two coupons', true, ['TEN', 'VIP'], 'pos_cart.discounts_removed_discount_coupons TEN, VIP'],
] as const)('says new store settings removed %s', (_, discount, coupons, title) => {
  render({ discountsRemoved: { discount, coupons } });
  expect(element('cart-discounts-removed')?.firstChild?.textContent).toBe(title);
});

it('dismisses the removed discounts once on press', () => {
  render({ discountsRemoved: { discount: true, coupons: [] } });
  expect(element('cart-discounts-removed-dismiss')?.textContent).toBe('pos_cart.demoted_dismiss');
  act(() => element('cart-discounts-removed-dismiss')!.click());
  expect(dismissDiscountsRemoved).toHaveBeenCalledTimes(1);
});

it('shows only the listed unknown payment and its amount', () => {
  render({ unknown: ['p1'] });
  expect(element('cart-restart-unknown-p1')?.textContent).toBe('pos_cart.restart_unknown_line €5.00');
  expect(element('cart-restart-unknown-p2')).toBeNull();
  expect(container.querySelector('[data-testid^="cart-restart-recheck-"]')).toBeNull();
});

it('shows only the listed recheck payment and its amount', () => {
  render({ recheck: ['p2'] });
  expect(element('cart-restart-recheck-p2')?.textContent).toBe('pos_cart.restart_recheck_line €3.00');
  expect(element('cart-restart-recheck-p1')).toBeNull();
  expect(container.querySelector('[data-testid^="cart-restart-unknown-"]')).toBeNull();
});

it('lists unknown legs before recheck legs regardless of payment order', () => {
  render({ unknown: ['p2'], recheck: ['p1'] });
  const lines = element('cart-restart-legs')!.querySelectorAll('[data-testid]');
  expect(Array.from(lines, (line) => line.getAttribute('data-testid'))).toEqual(['cart-restart-unknown-p2', 'cart-restart-recheck-p1']);
});

it('shows the restart warning without the restored notice when restored is false', () => {
  render({ restored: false, recheck: ['p2'] });
  expect(element('cart-restart-legs')?.textContent).toContain('pos_cart.restart_title');
  expect(element('cart-restored')).toBeNull();
});

it('shows the till and store amounts when the payment amount changed', () => {
  render({ changes: { p1: { tillMinor: 500, serverMinor: 450 } } });
  expect(element('cart-restart-amount-p1')?.textContent).toBe('pos_cart.restart_amount_changed_line €5.00 €4.50');
  expect(element('cart-restart-legs')?.textContent).toContain('pos_cart.restart_title');
  expect(container.querySelector('[data-testid^="cart-restart-over-"]')).toBeNull();
});

it('shows only the over line when an overpayment has a recorded change', () => {
  render({ over: ['p2'], changes: { p2: { tillMinor: 300, serverMinor: 350 } } });
  expect(element('cart-restart-over-p2')?.textContent).toBe('pos_cart.restart_amount_over_line_from €3.00 €3.50');
  expect(element('cart-restart-amount-p2')).toBeNull();
});

it('uses the payment amount for an overpayment without a recorded change', () => {
  render({ over: ['p1'] });
  expect(element('cart-restart-over-p1')?.textContent).toBe('pos_cart.restart_amount_over_line €5.00');
});

it('renders nothing for a lookup_first release alone', () => {
  render({ release: () => 'lookup_first' });
  expect(container.childNodes.length).toBe(0);
});

it('lists amount changes after unknown and recheck legs', () => {
  render({ unknown: ['p2'], recheck: ['p1'], changes: { p1: { tillMinor: 500, serverMinor: 450 } } });
  const lines = element('cart-restart-legs')!.querySelectorAll('[data-testid]');
  expect(Array.from(lines, (line) => line.getAttribute('data-testid'))).toEqual([
    'cart-restart-unknown-p2', 'cart-restart-recheck-p1', 'cart-restart-amount-p1',
  ]);
});
