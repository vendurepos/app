// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { RegisterSwitchRows } from './register-switch';
import type { Session } from './session';

vi.mock('@tallyui/components', () => {
  const box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return {
    Button: box, DialogContent: box, DialogHeader: box, DialogTitle: box, HStack: box, Text: box, VStack: box,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? children : null,
    useT: () => englishT,
  };
});
vi.mock('./register-choice-settings', () => ({ RegisterChoiceSettings: () => null }));
// The till is bound to another register than its own, so the row shows that register's name from the list.
vi.mock('./till-ids', () => ({ boundRegisterId: () => 'r1', ownRegisterId: () => 'own' }));

type Call = { signal: AbortSignal; answer(name: string): Promise<void> };
let calls: Call[], container: HTMLDivElement, root: ReturnType<typeof createRoot>;
const oldSession = { url: 'https://a.test', token: 'a' } as Session, newSession = { url: 'https://b.test', token: 'b' } as Session;
/** Runs everything an answer or an ended request sets off, so "nothing changed" is checked after it could have. */
const settle = () => act(async () => { await new Promise(done => setTimeout(done)); });
const show = (session: Session) =>
  act(async () => root.render(createElement(RegisterSwitchRows, { session, store: 'Store', held: false, onSwitched: () => {} })));
const registerName = () => container.querySelector('[data-testid="cashier-register-name"]')?.textContent;
const ended = () => calls.map(call => call.signal.aborted);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls = [];
  // An ended request still gets its answer here, as one already on its way would: these tests are about late answers.
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise(resolve => {
    calls.push({ signal: init.signal!, answer: name => { resolve({ ok: true, json: async () => ({ items: [{ id: 'r1', lastDeviceName: name, session: null }] }) }); return settle(); } });
  }));
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it('a new session ends the read of the old one, whose late answer sets nothing', async () => {
  await show(oldSession);
  expect(ended()).toEqual([false]);
  await show(newSession);
  expect(ended()).toEqual([true, false]);
  await calls[1].answer('New store');
  expect(registerName()).toBe('New store');
  await calls[0].answer('Old store');
  expect(registerName()).toBe('New store');
});

it('closing the sheet ends its read', async () => {
  await show(oldSession);
  await act(async () => root.unmount());
  expect(ended()).toEqual([true]);
});
