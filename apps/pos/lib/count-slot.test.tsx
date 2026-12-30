// @vitest-environment happy-dom
import type { useRegisterSession } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { CloseWarningLine } from './close-warnings';
import { CountSlot } from './count-slot';

const closeSession = vi.fn();
vi.mock('@tallyui/components', () => ({
  Card: ({ testID, children }: { testID: string; children: ReactNode }) => createElement('div', { 'data-testid': testID }, children),
  VStack: ({ children }: { children: ReactNode }) => children,
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  Button: ({ testID, onPress, disabled, children }: { testID: string; onPress(): void; disabled: boolean; children: ReactNode }) =>
    createElement('button', { 'data-testid': testID, onClick: onPress, disabled }, children),
  RegisterCount: ({ disabled }: { disabled?: boolean }) => createElement('button', { 'data-testid': 'count-close', onClick: () => closeSession(), disabled }, 'Close'),
  useT: () => englishT,
}));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));

const waiting: CloseWarningLine = { code: 'waitingRefund', id: 'rf-1', orderId: 'order-1', amountMinor: 952, createdAt: new Date(2026, 11, 24, 14, 5).toISOString() };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  closeSession.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function render(lines: CloseWarningLine[] | null) {
  const backToSelling = vi.fn();
  const onOpenOrder = vi.fn();
  const register = { closing: false, actions: { backToSelling } } as unknown as ReturnType<typeof useRegisterSession>;
  act(() => root.render(createElement(CountSlot, { lines, currency: 'EUR', register, approving: false, onOpenOrder })));
  const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  return { close: button('count-close'), open: button('close-warning-open-rf-1'), backToSelling, onOpenOrder };
}

it('s1: Close cannot be pressed while the order button leaves the count', async () => {
  const { close, open, backToSelling, onOpenOrder } = render([waiting]);
  let finish!: () => void;
  backToSelling.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  expect(close.disabled).toBe(false);
  act(() => open.click());
  expect(close.disabled).toBe(true);
  act(() => close.click());
  expect(closeSession).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(onOpenOrder).toHaveBeenCalledExactlyOnceWith('order-1');
  expect(close.disabled).toBe(false);
});

it('s2: Close works again after the way back to selling fails', async () => {
  const { close, open, backToSelling, onOpenOrder } = render([waiting]);
  let fail!: (error: Error) => void;
  backToSelling.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { fail = reject; }));
  act(() => open.click());
  expect(close.disabled).toBe(true);
  await act(async () => fail(new Error('Failed')));
  expect(onOpenOrder).not.toHaveBeenCalled();
  expect(close.disabled).toBe(false);
  act(() => close.click());
  expect(closeSession).toHaveBeenCalledOnce();
});

it('s3: without lines there is no card and Close works', () => {
  const { close } = render(null);
  expect(container.querySelector('[data-testid="close-warnings"]')).toBeNull();
  act(() => close.click());
  expect(closeSession).toHaveBeenCalledOnce();
});
