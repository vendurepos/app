// @vitest-environment happy-dom
import { saleErrorText } from '@tallyui/components';
import { CurrencyProvider, EARLIER_CASH_OTHER_REGISTER, EARLIER_CASH_SALE_FINISHED, PARKED_CASH_ALREADY_RECORDED, PARKED_CASH_CHANGED, PARKED_SALE_SAVING, PARKED_SALE_SAVING_CASH, REGISTER_CLOSING, type ParkedDiscardApproval } from '@tallyui/pos';
import { act, createElement, Fragment, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import type { RxCollection } from 'rxdb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { approvalFailureText } from './manager-approval';
import { ParkedDiscardSheet } from './parked-discard-sheet';
import { parkedInstance, readParkedDiscardAdvertised, requestParkedDiscard, type DiscardResult } from './parked-takeover';
import type { Session } from './session';

const fields: Record<string, (value: string) => void> = {};
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => ({
  Dialog: ({ open, onOpenChange, children }: { open: boolean; onOpenChange(next: boolean): void; children: ReactNode }) =>
    open ? createElement(Fragment, null, children,
      createElement('button', { 'data-testid': 'dialog-dismiss', onClick: () => onOpenChange(false) }),
    ) : null,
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
  saleErrorText: vi.fn((_t, sentence: string) => sentence),
}));
vi.mock('./parked-takeover', async (importOriginal) => ({
  ...await importOriginal<typeof import('./parked-takeover')>(),
  readParkedDiscardAdvertised: vi.fn(), requestParkedDiscard: vi.fn(), parkedInstance: vi.fn(),
}));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));

const session = { url: 'https://shop.example.com' } as Session;
const drafts = {} as RxCollection;
const cashierRef = 'Current@example.com';
const triple = { draftId: 'draft-1', parkedBy: 'Ann@Example.com', parkedAt: '2026-12-17T10:00:00.000Z' };
const target = { triple, sessionId: 'session-b' };
const discard = { ...triple, sessionId: 'session-b', discardedBy: cashierRef, approvedBy: 'manager-1', approvedByName: 'Mia Manager', discardedAt: '2026-12-17T11:00:00.000Z' };
const discardWithApproval = vi.fn<(id: string, approval: ParkedDiscardApproval) => Promise<void>>();
const onClose = vi.fn();
const onDiscarded = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function render(current: Parameters<typeof ParkedDiscardSheet>[0]['target'] = target) {
  root.render(<CurrencyProvider currencyCode="EUR" locale="en-GB">
    <ParkedDiscardSheet session={session} drafts={drafts} target={current} cashierRef={cashierRef} currency="EUR"
      discardWithApproval={discardWithApproval} onClose={onClose} onDiscarded={onDiscarded} />
  </CurrencyProvider>);
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  vi.mocked(readParkedDiscardAdvertised).mockResolvedValue(true);
  vi.mocked(requestParkedDiscard).mockResolvedValue({ ok: true, discard });
  vi.mocked(parkedInstance).mockResolvedValue('same');
  discardWithApproval.mockResolvedValue(undefined);
  container = document.createElement('div');
  root = createRoot(container);
  act(() => render());
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const element = (id: string) => container.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
async function submit() {
  act(() => {
    fields['discard-username']('  manager  ');
    fields['discard-password']('pw-secret');
  });
  await act(async () => { element('discard-confirm')!.click(); });
}

it('is closed with no target', () => {
  act(() => render(null));
  expect(element('discard-confirm')).toBeNull();
});

it.each([
  ['f1', 'given_back', 'Cash given back to the customer: €5.00'],
  ['f2', 'kept', 'Cash kept in the drawer: €5.00'],
] as const)('%s: shows the manager the amount and stamps the %s answer', async (_, answer, line) => {
  const cash = { answer, amountMinor: 500 };
  act(() => render({ ...target, cash }));
  expect(container.textContent).not.toContain('register report');
  expect(container.textContent).toContain('A manager signs in to approve discarding it.');
  expect(element('discard-cash')?.textContent).toBe(line);
  await submit();
  expect(discardWithApproval).toHaveBeenCalledWith('draft-1', {
    sessionId: 'session-b', approvedBy: 'manager-1', approvedByName: 'Mia Manager', cash,
  });
});

it('f3: omits the cash key when there was no cash question', async () => {
  expect(element('discard-cash')).toBeNull();
  await submit();
  expect(discardWithApproval.mock.calls[0][1]).not.toHaveProperty('cash');
});

it('f4: shows the cash change refusal and keeps the approval and close warning', async () => {
  act(() => render({ ...target, cash: { answer: 'given_back', amountMinor: 500 } }));
  discardWithApproval.mockRejectedValueOnce(new Error(PARKED_CASH_CHANGED));
  await submit();
  expect(saleErrorText).toHaveBeenCalledWith(englishT, PARKED_CASH_CHANGED);
  expect(element('discard-error')?.textContent).toBe(PARKED_CASH_CHANGED);
  expect(element('discard-finish')).not.toBeNull();
  expect(onDiscarded).not.toHaveBeenCalled();
  act(() => element('discard-close')!.click());
  expect(element('discard-close-warning')?.textContent).toBe(englishT('vendurepos.parked_discard.close_owed'));
  act(() => element('discard-close-keep')!.click());
  await act(async () => { element('discard-finish')!.click(); });
  expect(requestParkedDiscard).toHaveBeenCalledTimes(1);
  expect(discardWithApproval).toHaveBeenCalledTimes(2);
});

it('f5: a sentence from a different step gets the existing finish failure text', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error(EARLIER_CASH_SALE_FINISHED));
  await submit();
  expect(element('discard-error')?.textContent).toBe(englishT('vendurepos.parked_discard.finish_failed'));
  expect(saleErrorText).not.toHaveBeenCalled();
});

it.each([PARKED_SALE_SAVING, PARKED_SALE_SAVING_CASH, REGISTER_CLOSING, PARKED_CASH_ALREADY_RECORDED, EARLIER_CASH_OTHER_REGISTER])('f6: shows why the sale can’t be discarded yet and offers Finish (%s)', async (sentence) => {
  discardWithApproval.mockRejectedValueOnce(new Error(sentence));
  await submit();
  expect(saleErrorText).toHaveBeenCalledWith(englishT, sentence);
  expect(element('discard-error')?.textContent).toBe(sentence);
  expect(element('discard-finish')).not.toBeNull();
  expect(onDiscarded).not.toHaveBeenCalled();
});

it('S1: a store without parkedDiscard gets plain text, no request and no stamp', async () => {
  vi.mocked(readParkedDiscardAdvertised).mockResolvedValue(false);
  await submit();
  expect(readParkedDiscardAdvertised).toHaveBeenCalledWith(session, expect.any(AbortSignal));
  expect(element('discard-error')?.textContent).toBe('The store’s VendurePOS plugin needs updating before a manager can approve discarding a parked sale.');
  expect(requestParkedDiscard).not.toHaveBeenCalled();
  expect(discardWithApproval).not.toHaveBeenCalled();
  expect(element('discard-password')?.value).toBe('');
});

it('S2: an unreadable /info says the store is unreachable and sends nothing', async () => {
  vi.mocked(readParkedDiscardAdvertised).mockResolvedValue(null);
  await submit();
  expect(element('discard-error')?.textContent).toBe(approvalFailureText('store_unreachable', englishT));
  expect(requestParkedDiscard).not.toHaveBeenCalled();
  expect(discardWithApproval).not.toHaveBeenCalled();
});

it('S3: a matching 200 for this till stamps once with the 200’s session and approver, then closes', async () => {
  await submit();
  expect(requestParkedDiscard).toHaveBeenCalledWith(session, { ...triple, sessionId: 'session-b', discardedBy: cashierRef, username: 'manager', password: 'pw-secret' },
    vi.mocked(readParkedDiscardAdvertised).mock.calls[0][1]);
  expect(parkedInstance).toHaveBeenCalledWith(drafts, triple);
  expect(discardWithApproval).toHaveBeenCalledTimes(1);
  expect(discardWithApproval).toHaveBeenCalledWith('draft-1', { sessionId: 'session-b', approvedBy: 'manager-1', approvedByName: 'Mia Manager' });
  expect(onDiscarded).toHaveBeenCalledTimes(1);
  expect(element('discard-recorded-by')).toBeNull();
  expect(element('discard-error')).toBeNull();
});

it.each([{ draftId: 'draft-2' }, { parkedBy: 'ann@example.com' }, { parkedAt: discard.discardedAt }, { approvedBy: '' }, { sessionId: '' }])(
  'S4: a 200 for a different record (%j) stamps nothing', async (change) => {
    vi.mocked(requestParkedDiscard).mockResolvedValue({ ok: true, discard: { ...discard, ...change } });
    await submit();
    expect(element('discard-error')?.textContent).toBe('The store recorded a different discard. Nothing changed on this till.');
    expect(parkedInstance).not.toHaveBeenCalled();
    expect(discardWithApproval).not.toHaveBeenCalled();
    expect(onDiscarded).not.toHaveBeenCalled();
  });

it('S5: a failed stamp offers Finish, which stamps with the same 200 and sends no new request', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  expect(element('discard-error')?.textContent).toBe('The store recorded the discard, but this till couldn’t finish it. Press Finish discarding to try again.');
  expect(element('discard-confirm')).toBeNull();
  expect(element('discard-finish')?.textContent).toBe('Finish discarding');
  expect(onDiscarded).not.toHaveBeenCalled();
  await act(async () => { element('discard-finish')!.click(); });
  expect(requestParkedDiscard).toHaveBeenCalledTimes(1);
  expect(readParkedDiscardAdvertised).toHaveBeenCalledTimes(1);
  expect(discardWithApproval).toHaveBeenCalledTimes(2);
  expect(discardWithApproval).toHaveBeenLastCalledWith('draft-1', { sessionId: 'session-b', approvedBy: 'manager-1', approvedByName: 'Mia Manager' });
  expect(onDiscarded).toHaveBeenCalledTimes(1);
  expect(element('discard-error')).toBeNull();
});

it.each([
  ['gone', 'This parked sale is no longer on this till.'],
  ['changed', 'This parked sale changed while the store answered. Nothing was discarded; try again.'],
] as const)('S6: a draft %s before the stamp is left alone with a notice', async (outcome, text) => {
  vi.mocked(parkedInstance).mockResolvedValue(outcome);
  await submit();
  expect(element('discard-notice')?.textContent).toBe(text);
  expect(discardWithApproval).not.toHaveBeenCalled();
  expect(onDiscarded).not.toHaveBeenCalled();
  expect(element('discard-finish')).toBeNull();
  expect(element('discard-confirm')).not.toBeNull();
});

it('S6: a draft already stamped closes without stamping again', async () => {
  vi.mocked(parkedInstance).mockResolvedValue('discarded');
  await submit();
  expect(discardWithApproval).not.toHaveBeenCalled();
  expect(onDiscarded).toHaveBeenCalledTimes(1);
});

it('S7: a sale taken over at the store is not discarded', async () => {
  vi.mocked(requestParkedDiscard).mockResolvedValue({ ok: false, code: 'taken_over' });
  await submit();
  expect(element('discard-error')?.textContent).toBe('This parked sale was taken over by another cashier, so it can’t be discarded. Nothing changed on this till.');
  expect(discardWithApproval).not.toHaveBeenCalled();
});

it.each([
  ['invalid_credentials', approvalFailureText('invalid_credentials', englishT)],
  ['forbidden', 'This user can’t approve discarding a parked sale.'],
  ['rate_limited', approvalFailureText('rate_limited', englishT)],
  ['session_gone', approvalFailureText('session_gone', englishT)],
  ['session_ended', approvalFailureText('session_ended', englishT)],
  ['failed', 'The store couldn’t record the discard. Try again.'],
  ['request_unknown', 'The store couldn’t record the discard. Try again.'],
] as const)('S8: %s shows its text, stamps nothing and clears the password', async (code, text) => {
  vi.mocked(requestParkedDiscard).mockResolvedValue({ ok: false, code });
  await submit();
  expect(element('discard-error')?.textContent).toBe(text);
  expect(element('discard-password')?.value).toBe('');
  expect(discardWithApproval).not.toHaveBeenCalled();
  expect(element('discard-confirm')).not.toBeNull();
});

const stored = { ...discard, sessionId: 'session-other', discardedBy: 'Other@example.com', approvedBy: 'manager-2', approvedByName: 'Sam Supervisor' };
const recordedBy = `The store already recorded this discard: asked by Other@example.com, approved by Sam Supervisor, ${new Date(stored.discardedAt).toLocaleString('en-GB')}.`;
function expectDoneUntilClosed() {
  expect(onDiscarded).not.toHaveBeenCalled();
  expect(element('discard-recorded-by')?.textContent).toBe(recordedBy);
  expect(element('discard-finish')).toBeNull();
  expect(element('discard-confirm')).toBeNull();
  act(() => element('discard-close')!.click());
  expect(onDiscarded).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
}

it('S9: a replayed 200 from another till stamps with the 200’s values and stays open to say who discarded it', async () => {
  vi.mocked(requestParkedDiscard).mockResolvedValue({ ok: true, discard: stored });
  await submit();
  expect(discardWithApproval).toHaveBeenCalledTimes(1);
  expect(discardWithApproval).toHaveBeenCalledWith('draft-1', { sessionId: 'session-other', approvedBy: 'manager-2', approvedByName: 'Sam Supervisor' });
  expectDoneUntilClosed();
});

it('S9: the Finish retry of another till’s 200 also stays open to say who discarded it', async () => {
  vi.mocked(requestParkedDiscard).mockResolvedValue({ ok: true, discard: stored });
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  expect(element('discard-finish')).not.toBeNull();
  await act(async () => { element('discard-finish')!.click(); });
  expect(discardWithApproval).toHaveBeenCalledTimes(2);
  expect(discardWithApproval).toHaveBeenLastCalledWith('draft-1', { sessionId: 'session-other', approvedBy: 'manager-2', approvedByName: 'Sam Supervisor' });
  expect(element('discard-error')).toBeNull();
  expectDoneUntilClosed();
});

it('S9: another till’s 200 for a draft already stamped stays open to say who discarded it', async () => {
  vi.mocked(requestParkedDiscard).mockResolvedValue({ ok: true, discard: stored });
  vi.mocked(parkedInstance).mockResolvedValue('discarded');
  await submit();
  expect(discardWithApproval).not.toHaveBeenCalled();
  expectDoneUntilClosed();
});

it('aborts the request on close and drops its late answer', async () => {
  let answer!: (result: DiscardResult) => void;
  vi.mocked(requestParkedDiscard).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await submit();
  const signal = vi.mocked(requestParkedDiscard).mock.calls[0][2];
  expect(signal?.aborted).toBe(false);
  act(() => element('discard-close')!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(signal?.aborted).toBe(true);
  await act(async () => { answer({ ok: true, discard }); });
  expect(discardWithApproval).not.toHaveBeenCalled();
  expect(element('discard-password')?.value).toBe('');
});

it('clears a kept approval when the target changes', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  expect(element('discard-finish')).not.toBeNull();
  act(() => render({ triple: { ...triple, draftId: 'draft-2' }, sessionId: 'session-b' }));
  expect(element('discard-finish')).toBeNull();
  expect(element('discard-error')).toBeNull();
});

it('C1: closing after a failed stamp asks before dropping the approval', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  act(() => element('discard-close')!.click());
  expect(element('discard-close-warning')?.textContent).toBe('The store has recorded this discard, but this till hasn’t finished it. If you close now, you’ll need to start the discard again to finish it.');
  expect(element('discard-error')).toBeNull();
  expect(element('discard-close-keep')?.textContent).toBe('Keep open');
  expect(element('discard-close-anyway')?.textContent).toBe('Close anyway');
  expect(onClose).not.toHaveBeenCalled();
  expect(onDiscarded).not.toHaveBeenCalled();
  expect(element('discard-finish')).toBeNull();
  expect(element('discard-close')).toBeNull();
});

it('C2: Keep open lets Finish stamp with the same approval without a new request', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  act(() => element('discard-close')!.click());
  act(() => element('discard-close-keep')!.click());
  expect(element('discard-close-warning')).toBeNull();
  expect(element('discard-error')?.textContent).toBe('The store recorded the discard, but this till couldn’t finish it. Press Finish discarding to try again.');
  expect(element('discard-finish')).not.toBeNull();
  await act(async () => { element('discard-finish')!.click(); });
  expect(discardWithApproval).toHaveBeenCalledTimes(2);
  expect(discardWithApproval).toHaveBeenLastCalledWith('draft-1', { sessionId: 'session-b', approvedBy: 'manager-1', approvedByName: 'Mia Manager' });
  expect(requestParkedDiscard).toHaveBeenCalledTimes(1);
  expect(onDiscarded).toHaveBeenCalledTimes(1);
});

it('C3: Close anyway closes and drops the approval', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  act(() => element('discard-close')!.click());
  act(() => element('discard-close-anyway')!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onDiscarded).not.toHaveBeenCalled();
  act(() => render(null));
  act(() => render(target));
  expect(element('discard-confirm')).not.toBeNull();
  expect(element('discard-close-warning')).toBeNull();
});

it('C4: Close on a fresh sheet closes immediately without a warning', () => {
  expect(element('discard-close-warning')).toBeNull();
  act(() => element('discard-close')!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(element('discard-close-warning')).toBeNull();
});

it('C5: Close after stamping another till’s approval reports the discard without a warning', async () => {
  vi.mocked(requestParkedDiscard).mockResolvedValue({ ok: true, discard: stored });
  await submit();
  expectDoneUntilClosed();
  expect(element('discard-close-warning')).toBeNull();
});

it('C6: dismissing the dialog after a failed stamp asks first and a second dismiss does not close', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  act(() => element('dialog-dismiss')!.click());
  expect(element('discard-close-warning')).not.toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  act(() => element('dialog-dismiss')!.click());
  expect(onClose).not.toHaveBeenCalled();
  expect(element('discard-close-warning')).not.toBeNull();
  act(() => element('discard-close-anyway')!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('C7: dismissing a fresh sheet closes immediately without a warning', () => {
  expect(element('discard-close-warning')).toBeNull();
  act(() => element('dialog-dismiss')!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(element('discard-close-warning')).toBeNull();
});

it('C8: a draft going away during Finish clears the close warning', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  let settle!: (value: 'gone') => void;
  vi.mocked(parkedInstance).mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
  await act(async () => { element('discard-finish')!.click(); });
  act(() => element('discard-close')!.click());
  expect(element('discard-close-warning')).not.toBeNull();
  await act(async () => { settle('gone'); });
  expect(element('discard-close-warning')).toBeNull();
  expect(element('discard-notice')?.textContent).toBe('This parked sale is no longer on this till.');
  expect(element('discard-confirm')).not.toBeNull();
  expect(onClose).not.toHaveBeenCalled();
});

it('C9: a successful stamp under the close warning reports the discard', async () => {
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  let stamp!: () => void;
  discardWithApproval.mockReturnValueOnce(new Promise<void>((resolve) => { stamp = resolve; }));
  await act(async () => { element('discard-finish')!.click(); });
  act(() => element('discard-close')!.click());
  expect(element('discard-close-warning')).not.toBeNull();
  await act(async () => { stamp(); });
  expect(onDiscarded).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});

it('C10: a stamp for a discard recorded by another cashier under the close warning hides the warning, and Close reports the discard', async () => {
  vi.mocked(requestParkedDiscard).mockResolvedValueOnce({ ok: true, discard: { ...discard, discardedBy: 'Other@example.com' } });
  discardWithApproval.mockRejectedValueOnce(new Error('write failed'));
  await submit();
  let stamp!: () => void;
  discardWithApproval.mockReturnValueOnce(new Promise<void>((resolve) => { stamp = resolve; }));
  await act(async () => { element('discard-finish')!.click(); });
  act(() => element('discard-close')!.click());
  expect(element('discard-close-warning')).not.toBeNull();
  await act(async () => { stamp(); });
  expect(element('discard-close-warning')).toBeNull();
  expect(element('discard-recorded-by')).not.toBeNull();
  expect(onDiscarded).not.toHaveBeenCalled();
  act(() => element('discard-close')!.click());
  expect(onDiscarded).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});
