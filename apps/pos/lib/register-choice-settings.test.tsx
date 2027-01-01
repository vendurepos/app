// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { ListedRegister } from './register-choice';
import { RegisterChoiceSettings } from './register-choice-settings';
import type { Session } from './session';

vi.mock('react-native', () => {
  const box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return { Pressable: box, View: box };
});
vi.mock('@tallyui/components', () => {
  const box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return { Card: box, CardContent: box, CardHeader: box, CardTitle: box, Text: box, VStack: box, useT: () => englishT };
});
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));

type Call = { url: string; signal: AbortSignal; answer(name: string): Promise<void> };
let calls: Call[], container: HTMLDivElement, root: ReturnType<typeof createRoot>;
/** Runs everything an answer or an ended request sets off, so "nothing changed" is checked after it could have. */
const settle = () => act(async () => { await new Promise(done => setTimeout(done)); });
/** A store that answers only when told to. With `late`, an ended request still gets its answer, as one already on its way would. */
function silentStore({ late = false } = {}) {
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => new Promise((resolve, reject) => {
    const signal = init.signal!;
    if (!late) signal.addEventListener('abort', () => reject(signal.reason));
    const register: ListedRegister = { id: 'r1', receivedAt: '2027-01-01T00:00:00Z', lastDeviceName: null, session: null };
    calls.push({ url, signal, answer: name => { resolve({ ok: true, json: async () => ({ items: [{ ...register, lastDeviceName: name }] }) }); return settle(); } });
  }));
}
const session = { url: 'https://a.test', token: 'a' } as Session, otherSession = { url: 'https://b.test', token: 'b' } as Session;
const show = async (tillUpdatesPending: number, signedIn = session) => {
  await act(async () => root.render(createElement(RegisterChoiceSettings, { session: signedIn, tillUpdatesPending })));
  await settle();
};
const text = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.textContent;
const ended = () => calls.map(call => call.signal.aborted);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls = [];
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it('keeps the newer list when the older read answers after it', async () => {
  silentStore({ late: true });
  await show(1);
  await show(0);
  expect(calls).toHaveLength(2);
  await calls[1].answer('Newer');
  expect(text('register-choice-r1')).toBe('Newer');
  await calls[0].answer('Older');
  expect(text('register-choice-r1')).toBe('Newer');
});

it('ends the read before it, and an ended read shows no failure line', async () => {
  silentStore();
  await show(1);
  await show(0);
  expect(ended()).toEqual([true, false]);
  expect(text('register-choices-error')).toBeUndefined();
  await calls[1].answer('Front till');
  expect(text('register-choice-r1')).toBe('Front till');
});

it('a new session ends the read of the old one, whose late answer sets nothing', async () => {
  silentStore({ late: true });
  await show(0);
  await show(0, otherSession);
  expect(ended()).toEqual([true, false]);
  await calls[0].answer('Old store');
  expect(text('register-choice-r1')).toBeUndefined();
  await calls[1].answer('New store');
  expect(text('register-choice-r1')).toBe('New store');
});

it('closing the settings ends the last read', async () => {
  silentStore();
  await show(1);
  await show(0);
  await act(async () => root.unmount());
  expect(ended()).toEqual([true, true]);
});
