// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useOrderFields } from './order-fields';
import { useOrderNotes } from './order-notes';
import type { Session } from './session';

// app#1473: an opened order's notes and custom fields are read with the till's 10-second limit, and a read nobody waits for is ended.
const session = { url: 'https://shop.example.com', token: 'test' } as Session;
const FIELD_LIST = { globalSettings: { serverConfig: { entityCustomFields: [
  { entityName: 'Order', customFields: [{ name: 'poNumber', type: 'string', list: false }] },
] } } };
type Hook = {
  name: string;
  use(id: string | null, revision: number): string;
  /** What the store answers before the request that carries the text. */
  before: unknown[];
  answer(text: string): unknown;
};
const NOTES: Hook = {
  name: 'useOrderNotes', before: [],
  use: (id, revision) => useOrderNotes(session, id, revision).map(note => note.text).join(),
  answer: text => ({ order: { history: { items: [{ id: 'h1', isPublic: true, data: { note: text } }] } } }),
};
const FIELDS: Hook = {
  name: 'useOrderFields', before: [FIELD_LIST],
  use: (id, revision) => useOrderFields(session, id, 'en-GB', revision).map(field => field.value).join(),
  answer: text => ({ order: { customFields: { poNumber: text } } }),
};
const hooks = [NOTES, FIELDS];

type Call = { signal: AbortSignal | undefined; answer(data: unknown): void };
let calls: Call[];
/** True: requests ignore their signal, so an answer can still arrive after the abort. */
let deaf: boolean;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Probe({ hook, id, revision }: { hook: Hook; id: string | null; revision: number }) {
  return hook.use(id, revision);
}
/** Runs `run`, then lets `ms` pass; at 0 ms only what is already due happens. */
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const wait = (ms: number) => step(() => {}, ms);
const show = (hook: Hook, id: string | null, revision = 0) => step(() => root.render(createElement(Probe, { hook, id, revision })));
const last = () => calls[calls.length - 1];
const reply = (data: unknown) => step(() => last().answer(data));
const replyBefore = async (hook: Hook) => { for (const data of hook.before) await reply(data); };
const land = async (hook: Hook, text: string) => { await replyBefore(hook); await reply(hook.answer(text)); };

beforeEach(() => {
  // Only the limit's timer: React's act and the rejection check in n1 need the real setImmediate.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls = [];
  deaf = false;
  vi.stubGlobal('fetch', (_url: string, { signal }: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (!deaf && signal?.aborted) stop();
    else if (!deaf) signal?.addEventListener('abort', stop);
    calls.push({ signal, answer: data => resolve({ ok: true, json: async () => ({ data }) }) });
  }));
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(hooks)('n1 $name: a read the store never answers ends at 10 seconds, not before', async hook => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    await show(hook, '1');
    expect(calls).toHaveLength(1);
    await wait(9_999);
    expect(calls[0].signal?.aborted).toBe(false);
    await wait(1);
    expect(calls[0].signal?.aborted).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  } finally { process.off('unhandledRejection', unhandled); }
});

it.each(hooks)('n2 $name: a newer read ends the one before it, so only the last stays open', async hook => {
  for (const revision of [0, 1, 2, 3]) await show(hook, '1', revision);
  expect(calls.map(call => call.signal?.aborted)).toEqual([true, true, true, false]);
});

it.each(hooks)('n3 $name: a read that runs out leaves the last answer on screen', async hook => {
  await show(hook, '1');
  await land(hook, 'First');
  expect(container.textContent).toBe('First');
  const landed = calls.length;
  await show(hook, '1', 1);
  expect(calls).toHaveLength(landed + 1);
  await wait(10_000);
  expect(last().signal?.aborted).toBe(true);
  expect(container.textContent).toBe('First');
});

it.each(hooks)('n4 $name: closing the order ends its read at once', async hook => {
  await show(hook, '1');
  expect(calls[0].signal?.aborted).toBe(false);
  await show(hook, null);
  expect(calls.map(call => call.signal?.aborted)).toEqual([true]);
});

it.each(hooks)('n4 $name: leaving the screen ends the read at once', async hook => {
  await show(hook, '1');
  expect(calls[0].signal?.aborted).toBe(false);
  await step(() => root.unmount());
  expect(calls.map(call => call.signal?.aborted)).toEqual([true]);
});

it.each(hooks)("n5 $name: another order's late answer is never shown", async hook => {
  deaf = true;
  await show(hook, '1');
  await replyBefore(hook);
  const first = last();
  await show(hook, '2');
  expect(last()).not.toBe(first);
  await step(() => first.answer(hook.answer('First')));
  expect(container.textContent).toBe('');
  await land(hook, 'Second');
  expect(container.textContent).toBe('Second');
});

it.each(hooks)('n6 $name: an answer after 9 seconds is shown and stays', async hook => {
  await show(hook, '1');
  await wait(9_000);
  await land(hook, 'Slow');
  expect(container.textContent).toBe('Slow');
  await wait(10_000);
  expect(container.textContent).toBe('Slow');
});

it.each([FIELDS])('n7 $name: one limit covers the field list and the fields', async hook => {
  await show(hook, '1');
  await wait(6_000);
  await replyBefore(hook);
  expect(calls).toHaveLength(2);
  await wait(3_999);
  expect(calls[1].signal?.aborted).toBe(false);
  await wait(1);
  expect(calls[1].signal?.aborted).toBe(true);
});
