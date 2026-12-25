// @vitest-environment happy-dom
import type { ApprovalNeeded, useRegisterSession } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { RefusedCloseCard } from './refused-close-card';

vi.mock('@tallyui/components', () => ({
  VStack: ({ testID, children }: { testID: string; children: ReactNode }) => createElement('div', { 'data-testid': testID }, children),
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  Button: ({ testID, onPress, disabled, children }: { testID: string; onPress(): void; disabled: boolean; children: ReactNode }) =>
    createElement('button', { 'data-testid': testID, onClick: onPress, disabled }, children),
  useT: () => englishT,
}));

const needed: ApprovalNeeded = {
  closureId: 'close-A', sessionId: 'A', variance: { cash: 952 }, liveAtStore: true,
  code: 'register_approval_required', reason: 'Store reason',
};
const signed = { approval: 'proof', approvedBy: 'manager' };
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

function render(approvalNeeded: ApprovalNeeded | null = needed) {
  const reapprove = vi.fn().mockResolvedValue(signed);
  const reapproveClosure = vi.fn();
  const register = { approvalNeeded, actions: { reapproveClosure } } as unknown as ReturnType<typeof useRegisterSession>;
  act(() => root.render(createElement(RefusedCloseCard, { register, reapprove })));
  const button = container.querySelector<HTMLButtonElement>('[data-testid="refused-close-approve"]')!;
  const error = () => container.querySelector('[data-testid="refused-close-error"]');
  return { button, error, reapprove, reapproveClosure };
}

it('renders nothing without a refused close', () => {
  render(null);
  expect(container.childNodes).toHaveLength(0);
});

it('asks for approval of the refused close and sends the signed result with its id', async () => {
  const { button, reapprove, reapproveClosure } = render();
  await act(async () => button.click());
  expect(reapprove).toHaveBeenCalledExactlyOnceWith(needed);
  expect(reapproveClosure).toHaveBeenCalledExactlyOnceWith({ closureId: needed.closureId, ...signed });
});

it('sends nothing on cancellation and allows another press', async () => {
  const { button, error, reapprove, reapproveClosure } = render();
  reapprove.mockResolvedValueOnce(null);
  await act(async () => button.click());
  expect(reapproveClosure).not.toHaveBeenCalled();
  expect(error()).toBeNull();
  await act(async () => button.click());
  expect(reapproveClosure).toHaveBeenCalledOnce();
});

it('shows a refusal and clears it while the next approval is pending', async () => {
  const { button, error, reapprove, reapproveClosure } = render();
  reapproveClosure.mockRejectedValueOnce(new Error('Already approved'));
  await act(async () => button.click());
  expect(error()?.textContent).toBe('Already approved');
  let cancel!: () => void;
  reapprove.mockReturnValueOnce(new Promise<null>(resolve => { cancel = () => resolve(null); }));
  act(() => button.click());
  expect(error()).toBeNull();
  expect(button.disabled).toBe(true);
  await act(async () => cancel());
  expect(button.disabled).toBe(false);
});

it('shows no figure or store reason even with a cash variance', () => {
  render();
  expect(container.textContent).toContain('Approval needed');
  expect(container.textContent).not.toMatch(/\d|Store reason/);
});
