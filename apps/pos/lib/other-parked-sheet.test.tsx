// @vitest-environment happy-dom
import type { ParkedOrderSummary } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import type { RxCollection } from 'rxdb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { OtherParkedSheet } from './other-parked-sheet';
import { readParkedTakeoverAdvertised, requestParkedTakeover, restampTakenOver, type TakeoverResult } from './parked-takeover';
import type { Session } from './session';

const fields: Record<string, (value: string) => void> = {};
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? children : null,
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
  Input: ({ children }: { children: ReactNode }) => children,
  Label: () => null,
  Button: (props: { testID: string; disabled?: boolean; children: ReactNode; onPress(): void }) =>
    createElement('button', { 'data-testid': props.testID, disabled: props.disabled, onClick: props.onPress }, props.children),
  InputField: (props: { testID: string; value: string; onChangeText(value: string): void }) => {
    fields[props.testID] = props.onChangeText;
    return createElement('input', { 'data-testid': props.testID, value: props.value, readOnly: true });
  },
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  useT: () => englishT,
}));
vi.mock('./parked-takeover', async (importOriginal) => ({
  ...await importOriginal<typeof import('./parked-takeover')>(),
  readParkedTakeoverAdvertised: vi.fn(), requestParkedTakeover: vi.fn(), restampTakenOver: vi.fn(),
}));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));
vi.mock('@tallyui/pos', () => ({ useCurrencyFormatter: () => ({ amount }: { amount: number }) => String(amount) }));

const session = { url: 'https://shop.example.com' } as Session;
const drafts = {} as RxCollection;
const cashierRef = 'Current@example.com';
const others: ParkedOrderSummary[] = [
  { id: 'one', parkedBy: 'Ann@Example.com', parkedAt: '2026-12-17T10:00:00Z', source: 'local', itemCount: 1, totalMinor: 230 },
  { id: 'two', parkedBy: 'Mo', parkedAt: 'unknown', source: 'local', itemCount: 3, totalMinor: 910, paidMinor: 2 },
];
const expected = { draftId: 'one', parkedBy: 'Ann@Example.com', parkedAt: others[0].parkedAt };
const takeover = { ...expected, takenBy: cashierRef, approvedBy: '1', approvedByName: 'Manager', takenAt: '2026-12-17T11:00:00Z' };
const onTakenOver = vi.fn();
const onOpenChange = vi.fn((open: boolean) => render(open));
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function render(open: boolean, cashier = cashierRef) {
  root.render(createElement(OtherParkedSheet, { session, drafts, cashierRef: cashier, others, currency: 'EUR', open, onOpenChange, onTakenOver }));
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  vi.mocked(readParkedTakeoverAdvertised).mockResolvedValue(true);
  vi.mocked(requestParkedTakeover).mockResolvedValue({ ok: true, takeover });
  container = document.createElement('div');
  root = createRoot(container);
  act(() => render(true));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const element = (id: string) => container.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
const choose = () => act(() => element('other-parked-one-take-over')!.click());
async function submit() {
  choose();
  act(() => {
    fields['takeover-username']('  manager  ');
    fields['takeover-password']('pw-secret');
  });
  await act(async () => { element('takeover-confirm')!.click(); });
}

it('lists the stamped cashiers in order, with local dates, item counts, totals and held payment', () => {
  expect(Array.from(container.querySelectorAll('[data-testid$="-by"]'), node => node.textContent)).toEqual([
    `Parked by Ann@Example.com, ${new Date(others[0].parkedAt).toLocaleString('en-GB')}`, 'Parked by Mo, unknown',
  ]);
  expect(element('other-parked-one-items')?.textContent).toBe('1 item, 230');
  expect(element('other-parked-two-items')?.textContent).toBe('3 items, 910');
  expect(element('other-parked-one-payment')).toBeNull();
  expect(element('other-parked-two-payment')?.textContent).toBe('Holds a payment');
});

it.each([
  [false, englishT('vendurepos.parked_takeover.plugin_old')], [null, englishT('vendurepos.manager_approval.store_unreachable')],
] as const)('does not send credentials when the fresh capability read returns %s', async (flag, message) => {
  vi.mocked(readParkedTakeoverAdvertised).mockResolvedValue(flag);
  await submit();
  expect(readParkedTakeoverAdvertised).toHaveBeenCalledWith(session, expect.any(AbortSignal));
  expect(element('takeover-error')?.textContent).toBe(message);
  expect(element('takeover-password')?.value).toBe('');
  expect(requestParkedTakeover).not.toHaveBeenCalled();
});

it('requests the selected triple for this cashier and returns to the list after its matching restamp', async () => {
  vi.mocked(restampTakenOver).mockResolvedValue('restamped');
  await submit();
  expect(requestParkedTakeover).toHaveBeenCalledWith(session, { ...expected, takenBy: cashierRef, username: 'manager', password: 'pw-secret' }, vi.mocked(readParkedTakeoverAdvertised).mock.calls[0][1]);
  expect(restampTakenOver).toHaveBeenCalledWith(drafts, expected, takeover, cashierRef);
  expect(onTakenOver).toHaveBeenCalledTimes(1);
  expect(element('takeover-confirm')).toBeNull();
  choose();
  expect(element('takeover-password')?.value).toBe('');
});

it('reports mismatch without opening Parked', async () => {
  vi.mocked(restampTakenOver).mockResolvedValue('mismatch');
  await submit();
  expect(element('takeover-error')?.textContent).toBe(englishT('vendurepos.parked_takeover.mismatch'));
  expect(element('takeover-password')?.value).toBe('');
  expect(onTakenOver).not.toHaveBeenCalled();
});

it.each(['gone', 'changed'] as const)('returns to the list with a %s notice until another selection', async outcome => {
  vi.mocked(restampTakenOver).mockResolvedValue(outcome);
  await submit();
  expect(element('other-parked-notice')?.textContent).toBe(englishT(`vendurepos.parked_takeover.${outcome}`));
  expect(element('takeover-confirm')).toBeNull();
  expect(onTakenOver).not.toHaveBeenCalled();
  choose();
  expect(element('takeover-password')?.value).toBe('');
  act(() => element('takeover-back')!.click());
  expect(element('other-parked-notice')).toBeNull();
});

it('clears a gone notice when the signed-in cashier changes', async () => {
  vi.mocked(restampTakenOver).mockResolvedValue('gone');
  await submit();
  expect(element('other-parked-notice')?.textContent).toBe(englishT('vendurepos.parked_takeover.gone'));
  act(() => render(true, 'Next cashier'));
  expect(element('other-parked-notice')).toBeNull();
});

it('reports a rejected restamp and allows another confirm with a fresh password', async () => {
  vi.mocked(restampTakenOver).mockRejectedValueOnce(new Error('write failed'));
  await submit();
  expect(element('takeover-error')?.textContent).toBe(englishT('vendurepos.parked_takeover.restamp_failed'));
  expect(element('takeover-password')?.value).toBe('');
  act(() => fields['takeover-password']('new password'));
  expect(element('takeover-confirm')?.disabled).toBe(false);
});

it('shows who already took and approved the sale without writing or offering confirm again', async () => {
  const recorded = { takenBy: 'Different Cashier', approvedByName: 'Other Manager', takenAt: takeover.takenAt };
  vi.mocked(requestParkedTakeover).mockResolvedValue({ ok: false, code: 'recorded', recorded });
  await submit();
  expect(element('takeover-recorded')?.textContent).toBe(englishT('vendurepos.parked_takeover.recorded', recorded));
  expect(restampTakenOver).not.toHaveBeenCalled();
  expect(element('takeover-confirm')).toBeNull();
  expect(element('takeover-password')?.value).toBe('');
});

it.each(['approvedByName', 'takenBy'] as const)('reports mismatch for a recorded answer with blank %s', async field => {
  const recorded = { takenBy: cashierRef, approvedByName: 'Manager', takenAt: takeover.takenAt, [field]: '  ' };
  vi.mocked(requestParkedTakeover).mockResolvedValue({ ok: false, code: 'recorded', recorded });
  await submit();
  expect(element('takeover-error')?.textContent).toBe(englishT('vendurepos.parked_takeover.mismatch'));
  expect(element('takeover-recorded')).toBeNull();
  expect(restampTakenOver).not.toHaveBeenCalled();
});

it.each([
  ['forbidden', 'vendurepos.parked_takeover.forbidden'], ['invalid_credentials', 'vendurepos.manager_approval.invalid_credentials'],
  ['failed', 'vendurepos.parked_takeover.failed'], ['session_gone', 'vendurepos.parked_takeover.failed'], ['request_unknown', 'vendurepos.parked_takeover.failed'],
] as const)('reports %s and clears the password', async (code, key) => {
  vi.mocked(requestParkedTakeover).mockResolvedValue({ ok: false, code });
  await submit();
  expect(element('takeover-error')?.textContent).toBe(englishT(key));
  expect(element('takeover-password')?.value).toBe('');
  expect(restampTakenOver).not.toHaveBeenCalled();
});

it('aborts the capability read on close and ignores a late advertised flag', async () => {
  let answer!: (advertised: boolean) => void;
  vi.mocked(readParkedTakeoverAdvertised).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await submit();
  const signal = vi.mocked(readParkedTakeoverAdvertised).mock.calls[0][1];
  expect(signal?.aborted).toBe(false);
  act(() => element('other-parked-close')!.click());
  expect(signal?.aborted).toBe(true);
  await act(async () => { answer(true); });
  expect(requestParkedTakeover).not.toHaveBeenCalled();
});

it('ignores a late successful restamp after closing and reopening', async () => {
  let answer!: (outcome: 'restamped') => void;
  vi.mocked(restampTakenOver).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await submit();
  act(() => element('other-parked-close')!.click());
  act(() => render(true));
  await act(async () => { answer('restamped'); });
  expect(onTakenOver).not.toHaveBeenCalled();
  expect(element('other-parked-notice')).toBeNull();
  choose();
  expect(element('takeover-error')).toBeNull();
});

it('clears the selection and password when the signed-in cashier changes', () => {
  choose();
  act(() => fields['takeover-password']('pw-secret'));
  act(() => render(true, 'Next cashier'));
  expect(element('takeover-password')).toBeNull();
  choose();
  expect(element('takeover-password')?.value).toBe('');
});

it('aborts the pending take-over request when the sheet unmounts', async () => {
  vi.mocked(requestParkedTakeover).mockReturnValueOnce(new Promise(() => undefined));
  await submit();
  const signal = vi.mocked(requestParkedTakeover).mock.calls[0][2];
  expect(signal?.aborted).toBe(false);
  act(() => root.unmount());
  expect(signal?.aborted).toBe(true);
});

it('aborts the POST and drops its answer after closing, even when the same sale is selected again', async () => {
  let answer!: (result: TakeoverResult) => void;
  vi.mocked(requestParkedTakeover).mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  await submit();
  expect(element('takeover-confirm')?.disabled).toBe(true);
  const signal = vi.mocked(requestParkedTakeover).mock.calls[0][2];
  expect(signal?.aborted).toBe(false);
  act(() => element('other-parked-close')!.click());
  expect(signal?.aborted).toBe(true);
  expect(onOpenChange).toHaveBeenCalledWith(false);
  act(() => render(true));
  choose();
  expect(element('takeover-password')?.value).toBe('');
  act(() => fields['takeover-password']('new password'));
  await act(async () => { answer({ ok: true, takeover }); });
  expect(restampTakenOver).not.toHaveBeenCalled();
  expect(onTakenOver).not.toHaveBeenCalled();
  expect(element('takeover-password')?.value).toBe('new password');
  expect(element('takeover-error')).toBeNull();
});

it('T-D2: reports a sale discarded with a manager’s approval and does not restamp it', async () => {
  vi.mocked(requestParkedTakeover).mockResolvedValue({ ok: false, code: 'discarded' });
  await submit();
  expect(element('takeover-error')?.textContent).toBe("This parked sale was discarded with a manager's approval, so it can't be taken over.");
  expect(element('takeover-password')?.value).toBe('');
  expect(restampTakenOver).not.toHaveBeenCalled();
  expect(onTakenOver).not.toHaveBeenCalled();
});
