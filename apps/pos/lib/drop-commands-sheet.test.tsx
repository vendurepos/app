// @vitest-environment happy-dom
import { previewRegisterDrop, type RegisterCommandCollection, type RegisterSessionCollection } from '@tallyui/pos';
import { act, createElement, Fragment, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { DropCommandsSheet } from './drop-commands-sheet';
import { dropBytes, dropRefusedCommands, type DroppableCommand } from './dropped-commands';
import { readInfoBody } from './manager-approval';
import type { Session } from './session';

const fields: Record<string, (value: string) => void> = {};
vi.mock('react-native', () => ({
  Platform: { OS: 'web' },
  ScrollView: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('div', { 'data-testid': testID }, children),
  View: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('div', { 'data-testid': testID }, children),
}));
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
}));
vi.mock('./manager-approval', async (importOriginal) => ({
  ...await importOriginal<typeof import('./manager-approval')>(), readInfoBody: vi.fn(),
}));
vi.mock('./dropped-commands', async (importOriginal) => ({
  ...await importOriginal<typeof import('./dropped-commands')>(), dropRefusedCommands: vi.fn(),
}));
vi.mock('@tallyui/pos', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tallyui/pos')>(), previewRegisterDrop: vi.fn(),
}));

const session = { url: 'https://shop.example.com' } as Session;
const commands = {} as RegisterCommandCollection;
const sessions = {} as RegisterSessionCollection;
const cashierRef = 'Current@example.com';
const createdAt = '2026-12-17T10:00:00.000Z';
const rows: DroppableCommand[] = [
  { commandId: 'movement', registerId: 'r1', type: 'register.movement.record', seq: 1, createdAt, code: 'invalid_payload', payload: { amountMinor: 1050 } },
  { commandId: 'closure', registerId: 'r1', type: 'register.closure.submit', seq: 2, createdAt, code: null,
    payload: { counted: { cash: 4000 }, tillExpected: { cash: 9999 } } },
];
const limits = { maxCommands: 50, maxBytes: 65536 };
const onClose = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  vi.mocked(readInfoBody).mockResolvedValue({ droppedCommands: { v: 1, ...limits } });
  vi.mocked(previewRegisterDrop).mockResolvedValue({ risks: [
    { commandId: 'movement', kind: 'expected_cash', dependants: [] },
    { commandId: 'closure', kind: 'session_state', dependants: [] },
  ] });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const element = (id: string) => container.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
async function render(reviewRows = rows) {
  await act(async () => {
    root.render(createElement(DropCommandsSheet, {
      session, commands, sessions, open: true, rows: reviewRows, cashierRef, currency: 'EUR', registerName: id => id === 'r1' ? 'Front till' : id, onClose,
    }));
  });
}
async function submit() {
  act(() => {
    fields['drop-username'](' manager ');
    fields['drop-password']('pw-secret');
  });
  await act(async () => { element('drop-confirm')!.click(); });
}

it('explains that the plugin needs updating and offers no drop without advertised limits', async () => {
  vi.mocked(readInfoBody).mockResolvedValueOnce({});
  await render();
  expect(element('drop-error')?.textContent).toBe('The store’s VendurePOS plugin needs updating before a manager can drop refused till updates.');
  expect(element('drop-confirm')).toBeNull();
  expect(dropRefusedCommands).not.toHaveBeenCalled();
});

it('shows refused updates, amounts and risks without revealing the expected cash', async () => {
  await render();
  const movement = element('drop-row-movement')?.textContent;
  expect(movement).toContain('Front till · Cash paid in or out · invalid_payload');
  expect(movement).toContain('Amount €10.50');
  const closure = element('drop-row-closure')?.textContent;
  expect(closure).toContain('no reason given');
  expect(closure).toContain('Amount €40.00');
  expect(container.textContent).not.toContain('99.99');
  expect(container.textContent).not.toContain('9,999');
  expect(element('drop-risk-movement-expected_cash')).not.toBeNull();
  expect(element('drop-risk-closure-session_state')).not.toBeNull();
  expect(container.textContent).toContain('will never reach the online store');
});

it('submits the reviewed rows once and shows the approving manager', async () => {
  const commandIds = ['movement', 'closure'];
  const drop = { id: 'drop-1', commandIds, droppedBy: cashierRef, approvedBy: 'manager-1', approvedByName: 'Mia', droppedAt: '2026-12-17T11:00:00.000Z' };
  vi.mocked(dropRefusedCommands).mockResolvedValueOnce({ ok: true, drop, dropped: commandIds, refused: [] });
  await render();
  await submit();
  expect(dropRefusedCommands).toHaveBeenCalledTimes(1);
  expect(dropRefusedCommands).toHaveBeenCalledWith({
    session, commands, sessions, selected: rows, limits, droppedBy: cashierRef, username: 'manager', password: 'pw-secret',
  });
  expect(element('drop-done')?.textContent).toContain('2 till updates dropped · Approved by Mia.');
  expect(element('drop-confirm')).toBeNull();
});

it('clears the password and keeps confirmation available after a forbidden approval', async () => {
  vi.mocked(dropRefusedCommands).mockResolvedValueOnce({ ok: false, code: 'forbidden' });
  await render();
  await submit();
  expect(element('drop-error')?.textContent).toBe("This user can't approve dropping till updates.");
  expect(element('drop-password')?.value).toBe('');
  expect(element('drop-confirm')).not.toBeNull();
});

it('lists and submits only the first row when the store allows one command', async () => {
  vi.mocked(readInfoBody).mockResolvedValueOnce({ droppedCommands: { v: 1, ...limits, maxCommands: 1 } });
  vi.mocked(dropRefusedCommands).mockResolvedValueOnce({ ok: false, code: 'forbidden' });
  await render();
  expect(element('drop-row-movement')).not.toBeNull();
  expect(element('drop-row-closure')).toBeNull();
  expect(element('drop-more')?.textContent).toContain('1 more');
  await submit();
  expect(dropRefusedCommands).toHaveBeenCalledWith(expect.objectContaining({ selected: [rows[0]] }));
});

it('lists an oversized row and its held register after the one-command limit, with no more count', async () => {
  const big = { ...rows[0], commandId: 'big', registerId: 'r2', seq: 1, payload: { ...rows[0].payload, note: 'x'.repeat(1000) } };
  const later = { ...rows[1], commandId: 'later', registerId: 'r2', seq: 2 };
  const maxBytes = dropBytes([rows[0], later]);
  vi.mocked(readInfoBody).mockResolvedValueOnce({ droppedCommands: { v: 1, ...limits, maxCommands: 1, maxBytes } });
  vi.mocked(dropRefusedCommands).mockResolvedValueOnce({ ok: false, code: 'forbidden' });
  await render([rows[0], big, later]);
  expect(element(`drop-row-${rows[0].commandId}`)).not.toBeNull();
  expect(element('drop-oversized-big')).not.toBeNull();
  expect(container.querySelectorAll('[data-testid="drop-held-r2"]')).toHaveLength(1);
  expect(element('drop-held-r2')?.textContent).toContain('An earlier update on');
  expect(element('drop-row-later')).toBeNull();
  expect(element('drop-more')).toBeNull();
  await submit();
  expect(dropRefusedCommands).toHaveBeenCalledWith(expect.objectContaining({ selected: [rows[0]] }));
});

it('sends only the rows that fit maxBytes and counts the rest as more', async () => {
  const maxBytes = Math.max(dropBytes([rows[0]]), dropBytes([rows[1]]));
  vi.mocked(readInfoBody).mockResolvedValueOnce({ droppedCommands: { v: 1, ...limits, maxBytes } });
  vi.mocked(dropRefusedCommands).mockResolvedValueOnce({ ok: false, code: 'forbidden' });
  await render();
  expect(element('drop-row-movement')).not.toBeNull();
  expect(element('drop-row-closure')).toBeNull();
  expect(element('drop-oversized-closure')).toBeNull();
  expect(element('drop-more')?.textContent).toContain('1 more');
  await submit();
  expect(dropRefusedCommands).toHaveBeenCalledWith(expect.objectContaining({ selected: [rows[0]] }));
});

it('names a row too large to drop and offers no confirm when nothing fits', async () => {
  vi.mocked(readInfoBody).mockResolvedValueOnce({ droppedCommands: { v: 1, ...limits, maxBytes: 2 } });
  await render();
  expect(element('drop-oversized-movement')?.textContent).toContain('is too large for the online store to record');
  expect(element('drop-oversized-closure')).toBeNull();
  expect(element('drop-held-r1')?.textContent).toContain('An earlier update on');
  expect(element('drop-confirm')).toBeNull();
  expect(element('drop-username')).toBeNull();
  expect(element('drop-password')).toBeNull();
  expect(element('drop-more')).toBeNull();
  expect(previewRegisterDrop).not.toHaveBeenCalled();
});

it("names the store's commands body limit for a row over maxRowBytes", async () => {
  vi.mocked(readInfoBody).mockResolvedValueOnce({ droppedCommands: { v: 1, ...limits, maxBytes: 2, maxRowBytes: 3 } });
  await render();
  const message = element('drop-oversized-movement')?.textContent;
  expect(message).toContain('commands body limit');
  expect(message).not.toContain('too large for the online store to record');
});

it('drops a row over the batch limit alone', async () => {
  const movement = { ...rows[0], payload: { ...rows[0].payload, note: 'x'.repeat(1000) } };
  const closure = rows[1];
  const maxBytes = dropBytes([closure]) + 1;
  const maxRowBytes = dropBytes([movement]) + 1;
  vi.mocked(readInfoBody).mockResolvedValueOnce({ droppedCommands: { v: 1, ...limits, maxBytes, maxRowBytes } });
  vi.mocked(dropRefusedCommands).mockResolvedValueOnce({ ok: false, code: 'forbidden' });
  await render([movement, closure]);
  expect(element('drop-row-movement')).not.toBeNull();
  expect(element('drop-row-closure')).toBeNull();
  expect(element('drop-more')?.textContent).toContain('1 more');
  await submit();
  expect(dropRefusedCommands).toHaveBeenCalledWith(expect.objectContaining({ selected: [movement] }));
});

it("says once why a register's later updates stay behind its oversized one", async () => {
  const movement = { ...rows[0], payload: { ...rows[0].payload, note: 'x'.repeat(1000) } };
  const closure = rows[1];
  const closure2 = { ...closure, commandId: 'closure2', seq: closure.seq + 1 };
  const other = { ...rows[0], commandId: 'other', registerId: 'r2' };
  const maxBytes = dropBytes([closure, other]);
  vi.mocked(readInfoBody).mockResolvedValueOnce({ droppedCommands: { v: 1, ...limits, maxBytes } });
  vi.mocked(dropRefusedCommands).mockResolvedValueOnce({ ok: false, code: 'forbidden' });
  await render([movement, closure, closure2, other]);
  expect(element('drop-oversized-movement')).not.toBeNull();
  expect(container.querySelectorAll('[data-testid="drop-held-r1"]')).toHaveLength(1);
  expect(element('drop-held-r1')?.textContent).toContain('An earlier update on');
  expect(element('drop-row-closure')).toBeNull();
  expect(element('drop-row-closure2')).toBeNull();
  expect(element('drop-oversized-closure')).toBeNull();
  expect(element('drop-row-other')).not.toBeNull();
  expect(element('drop-more')).toBeNull();
  await submit();
  expect(dropRefusedCommands).toHaveBeenCalledWith(expect.objectContaining({ selected: [other] }));
});

it('closes without dropping anything', async () => {
  await render();
  act(() => element('drop-close')!.click());
  expect(dropRefusedCommands).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);
});
