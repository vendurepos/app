// @vitest-environment happy-dom
import type { useRegisterSession } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { CloseWarningLine } from './close-warnings';
import { CloseWarningsCard } from './close-warnings-card';

vi.mock('@tallyui/components', () => ({
  Card: ({ testID, children }: { testID: string; children: ReactNode }) => createElement('div', { 'data-testid': testID }, children),
  VStack: ({ children }: { children: ReactNode }) => children,
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  Button: ({ testID, onPress, disabled, children }: { testID: string; onPress(): void; disabled: boolean; children: ReactNode }) =>
    createElement('button', { 'data-testid': testID, onClick: onPress, disabled }, children),
  useT: () => translator,
}));
vi.mock('./language-setting', () => ({ useDateLocale: () => locale }));

const first = { code: 'waitingRefund', id: 'rf-1', orderId: 'order-1', amountMinor: 952, createdAt: new Date(2026, 11, 24, 14, 5).toISOString() } as const;
const second = { ...first, id: 'rf-2', orderId: 'order-2' };
let locale: string;
let translator: typeof englishT;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 25, 9, 0));
  locale = 'en-GB';
  translator = englishT;
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function render(lines: CloseWarningLine[], currency = 'EUR', closing = false, approving = false) {
  const backToSelling = vi.fn().mockResolvedValue(undefined);
  const onOpenOrder = vi.fn();
  const onLeaving = vi.fn();
  const register = { closing, actions: { backToSelling } } as unknown as ReturnType<typeof useRegisterSession>;
  act(() => root.render(createElement(CloseWarningsCard, { lines, currency, register, approving, onOpenOrder, onLeaving })));
  const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="close-warning-open-${id}"]`)!;
  const error = () => container.querySelector('[data-testid="close-warnings-error"]');
  return { button, error, backToSelling, onOpenOrder, onLeaving };
}

it('c1: shows parked and partly paid sales without buttons and renders nothing without warnings', () => {
  render([{ code: 'parkedSales', count: 2 }, { code: 'partlyPaidSale' }]);
  expect(container.querySelector('[data-testid="close-warning-parkedSales"]')?.textContent).toBe('2 parked sales');
  expect(container.querySelector('[data-testid="close-warning-partlyPaidSale"]')?.textContent).toBe('A sale is partly paid');
  expect(container.querySelector('button')).toBeNull();
  render([]);
  expect(container.childNodes).toHaveLength(0);
});

it('c2: waits for the register to return to selling before opening the order', async () => {
  const { button, backToSelling, onOpenOrder, onLeaving } = render([first]);
  let finish!: () => void;
  backToSelling.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  expect(button('rf-1').textContent).toBe('Go back and open its order');
  act(() => button('rf-1').click());
  expect(backToSelling).toHaveBeenCalledOnce();
  expect(onOpenOrder).not.toHaveBeenCalled();
  expect(onLeaving.mock.calls).toEqual([[true]]);
  await act(async () => finish());
  expect(onOpenOrder).toHaveBeenCalledExactlyOnceWith('order-1');
  expect(onLeaving.mock.calls).toEqual([[true], [false]]);
});

it('c3: opens the second refund’s order from its own button', async () => {
  const { button, onOpenOrder } = render([first, second]);
  await act(async () => button('rf-2').click());
  expect(onOpenOrder).toHaveBeenCalledExactlyOnceWith('order-2');
});

it('c4: shows a failure without opening the order and clears it on the next press', async () => {
  const { button, error, backToSelling, onOpenOrder, onLeaving } = render([first]);
  backToSelling.mockRejectedValueOnce(new Error('Failed'));
  await act(async () => button('rf-1').click());
  expect(onOpenOrder).not.toHaveBeenCalled();
  expect(onLeaving).toHaveBeenLastCalledWith(false);
  expect(error()?.textContent).toBe("The register couldn't go back to selling. Try again.");
  let finish!: () => void;
  backToSelling.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  act(() => button('rf-1').click());
  expect(error()).toBeNull();
  await act(async () => finish());
  expect(onOpenOrder).toHaveBeenCalledExactlyOnceWith('order-1');
});

it('c5: disables every refund button while going back and while the register is closing', async () => {
  const { button, backToSelling, onOpenOrder } = render([first, second]);
  let finish!: () => void;
  backToSelling.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  act(() => button('rf-1').click());
  expect(button('rf-1').disabled).toBe(true);
  expect(button('rf-2').disabled).toBe(true);
  act(() => button('rf-2').click());
  expect(backToSelling).toHaveBeenCalledOnce();
  expect(onOpenOrder).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(onOpenOrder).toHaveBeenCalledExactlyOnceWith('order-1');
  expect(button('rf-1').disabled).toBe(false);
  const closing = render([first], 'EUR', true);
  expect(closing.button('rf-1').disabled).toBe(true);
});

it('c6: uses the German date locale and the translator supplied to the card', () => {
  locale = 'de-DE';
  translator = (key: string, values?: Record<string, string | number>) => {
    switch (key) {
      case 'vendurepos.close_warnings.title': return 'Vor dem Abschluss';
      case 'vendurepos.close_warnings.waiting_refund': return `Erstattung von ${values?.amount} vom ${values?.time} noch nicht bestätigt.`;
      case 'vendurepos.close_warnings.open_order': return 'Zurück und Bestellung öffnen';
      case 'vendurepos.close_warnings.follow_up': return 'Zurück zum Verkauf oder trotzdem abschließen.';
      default: throw new Error(key);
    }
  };
  const { button } = render([first]);
  expect(container.querySelector('[data-testid="close-warnings-title"]')?.textContent).toBe('Vor dem Abschluss');
  expect(container.querySelector('[data-testid="close-warning-waitingRefund"]')?.textContent).toBe('Erstattung von €9.52 vom Do., 24. Dez. 14:05 noch nicht bestätigt.');
  expect(button('rf-1').textContent).toBe('Zurück und Bestellung öffnen');
  expect(container.querySelector('[data-testid="close-warnings-follow-up"]')?.textContent).toBe('Zurück zum Verkauf oder trotzdem abschließen.');
});

it('c7: shows a yen refund without decimals', () => {
  render([{ ...first, amountMinor: 1200 }], 'JPY');
  expect(container.querySelector('[data-testid="close-warning-waitingRefund"]')?.textContent).toContain('¥1,200 from');
});

it('c8: disables every refund button while waiting for close approval', async () => {
  const { button, backToSelling, onOpenOrder } = render([first, second], 'EUR', false, true);
  expect(button('rf-1').disabled).toBe(true);
  expect(button('rf-2').disabled).toBe(true);
  await act(async () => button('rf-1').click());
  expect(backToSelling).not.toHaveBeenCalled();
  expect(onOpenOrder).not.toHaveBeenCalled();
  render([first, second], 'EUR', false, false);
  expect(button('rf-1').disabled).toBe(false);
  expect(button('rf-2').disabled).toBe(false);
});
