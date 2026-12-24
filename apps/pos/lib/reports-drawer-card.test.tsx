// @vitest-environment happy-dom
import { deriveDrawerTerms, type useRegisterSession } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { ReportsDrawerCard } from './reports-drawer-card';

vi.mock('react-native', () => ({ View: ({ children }: { children: ReactNode }) => children, Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => ({
  Button: () => null,
  Card: ({ children }: { children: ReactNode }) => children,
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
}));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en' }));
vi.mock('./use-app-t', () => ({ useAppT: () => englishT }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

type Register = ReturnType<typeof useRegisterSession>;
const sale = { session_id: 's2', status: 'captured', kind: 'cash', method_id: 'cash', amountMinor: 1904 };
const busy = {
  movements: [
    { id: 'm1', session_id: 's2', type: 'paid_in', amountMinor: 2000, voided_by: null, voids: null },
    { id: 'm2', session_id: 's2', type: 'paid_out', amountMinor: 550, voided_by: null, voids: null },
  ],
  refunds: [
    { status: 'applied', sessionId: 's2', result: { byMethod: { cash: 300 } } },
    { status: 'applied', sessionId: 's1', appliedSessionId: 's2', result: { byMethod: { cash: 952 } } },
  ],
};

/** The card's texts after its status line, with the drawer terms TallyUI derives from these rows. */
function draw(rows: Partial<typeof busy>, blind = false) {
  const terms = deriveDrawerTerms({ session: { id: 's2', countedFloatMinor: 10000 }, movements: [], ledgerRowsBySession: [sale], ...rows } as never);
  const register = { session: { id: 's2', status: 'open', opened_at_gmt: '2026-12-24T09:00:00.000Z' }, terms, blind } as unknown as Register;
  act(() => root.render(createElement(ReportsDrawerCard, { register, currency: 'EUR', cashier: 'Sam', onPrintXReport: async () => {}, onOpenRegister: () => {} })));
  return { terms, texts: Array.from(container.querySelectorAll('span')).slice(1).map((node) => node.textContent) };
}

it('d1: a day without refunds or movements reads as before', () => {
  expect(draw({}).texts).toEqual(['Opening float €100.00', '+', 'Cash sales · 1 €19.04', '=', 'Expected in drawer €119.04']);
});

it('d2: refunds, late refunds and movements are terms of the sum, and it adds up', () => {
  const { terms, texts } = draw(busy);
  expect(texts).toEqual(['Opening float €100.00', '+', 'Cash sales · 1 €19.04', '−', 'Cash refunds · 1 €3.00', '−', 'Late refunds · 1 €9.52',
    '+', 'Paid in €20.00', '−', 'Paid out €5.50', '=', 'Expected in drawer €121.02']);
  const shown = (text: string | null) => Math.round(Number(text!.split('€')[1]) * 100);
  let sum = shown(texts[0]);
  for (let index = 1; texts[index] !== '='; index += 2) sum += (texts[index] === '−' ? -1 : 1) * shown(texts[index + 1]);
  expect(sum).toBe(terms.expected.cash);
  expect(Array.from(container.querySelectorAll('[data-testid]')).map((node) => node.getAttribute('data-testid'))).toEqual([
    'reports-drawer-status', 'reports-drawer-float', 'reports-drawer-cash-sales', 'reports-drawer-cash-refunds', 'reports-drawer-late-refunds',
    'reports-drawer-paid-in', 'reports-drawer-paid-out', 'reports-drawer-expected',
  ]);
});

it('d3: a blind register shows no figure', () => {
  expect(draw(busy, true).texts).toEqual([]);
  expect(container.querySelector('[data-testid="reports-drawer-status"]')).not.toBeNull();
});
