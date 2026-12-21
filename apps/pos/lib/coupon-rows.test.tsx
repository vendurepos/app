// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { CouponRows } from './coupon-rows';

vi.mock('react-native', () => ({
  View: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}));
vi.mock('./nav-icons', () => ({ DiscountIcon: () => null }));
vi.mock('@tallyui/components', () => ({
  HStack: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  Text: ({ testID, children }: { testID: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  IconButton: ({ testID, accessibilityLabel, onPress }: { testID: string; accessibilityLabel: string; onPress(): void }) =>
    createElement('button', { 'data-testid': testID, 'aria-label': accessibilityLabel, onClick: onPress }),
  XIcon: () => null,
  useT: () => englishT,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const coupons = [{ code: 'SAVE', amountMinor: 90 }, { code: 'BONUS', amountMinor: 10 }];
const money = (minor: number) => `€${(minor / 100).toFixed(2)}`;
function render(onRemove?: (code: string) => void) {
  act(() => root.render(createElement(CouponRows, { coupons, money, testID: 'cart-coupon', onRemove })));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('shows each code with its negative amount in coupon order', () => {
  render();
  expect(Array.from(container.children, (row) => row.textContent)).toEqual(['SAVE−€0.90', 'BONUS−€0.10']);
  expect(container.querySelector('[data-testid="cart-coupon-SAVE"]')?.textContent).toBe('−€0.90');
  expect(container.querySelector('[data-testid="cart-coupon-BONUS"]')?.textContent).toBe('−€0.10');
});

it('removes only the coupon whose button was pressed', () => {
  const onRemove = vi.fn();
  render(onRemove);
  const button = container.querySelector<HTMLButtonElement>('[data-testid="cart-coupon-BONUS-remove"]')!;
  expect(button.getAttribute('aria-label')).toBe('Remove coupon BONUS');
  act(() => button.click());
  expect(onRemove.mock.calls).toEqual([['BONUS']]);
});

it('shows no buttons without onRemove', () => {
  render();
  expect(container.querySelector('button')).toBeNull();
});
