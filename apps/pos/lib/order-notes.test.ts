// @vitest-environment happy-dom
import type { SyncContext } from '@tallyui/core';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { listOrderNotes, noteLabel, ORDER_NOTES_QUERY, ORDER_NOTE_OPTIONS, toOrderNotes, useOrderNotes } from './order-notes';
import type { Session } from './session';

const context: SyncContext = {
  connectorId: 'vendure', baseUrl: 'https://shop.example.com',
  headers: { Authorization: 'Bearer test-token' }, signal: new AbortController().signal,
};
afterEach(() => vi.unstubAllGlobals());

it('keeps notes through a pending or failed revision and clears them for another order or session', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const session = { url: context.baseUrl, token: 'test' } as Session;
  const response = (note: string) => Response.json({ data: { order: { history: { items: [{ id: 'h1', isPublic: true, data: { note } }] } } } });
  let release!: (value: Response) => void;
  const fetch = vi.fn().mockResolvedValueOnce(response('First')).mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; }))
    .mockRejectedValueOnce(new Error('Offline')).mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce(response('Other')).mockRejectedValue(new Error('Offline'));
  vi.stubGlobal('fetch', fetch);
  const container = document.createElement('div');
  const root = createRoot(container);
  function Notes({ revision, id, store }: { revision: number; id: string; store: Session }) {
    return useOrderNotes(store, id, revision).map(note => note.text).join('');
  }
  const render = (revision: number, id = '1', store = session) => act(async () => root.render(createElement(Notes, { revision, id, store })));
  await render(0);
  expect(container.textContent).toBe('First');
  await render(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('First');
  await act(async () => release(response('Second')));
  expect(container.textContent).toBe('Second');
  await render(2);
  expect(container.textContent).toBe('Second');
  await render(2, '2');
  expect(container.textContent).toBe('');
  await render(3, '2');
  expect(container.textContent).toBe('Other');
  await render(3, '2', { ...session });
  expect(container.textContent).toBe('');
  act(() => root.unmount());
});

it('labels a public note and a staff note from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  expect(noteLabel(false, keyT)).toBe('vendurepos.order_notes.note');
  expect(noteLabel(true, keyT)).toBe('vendurepos.order_notes.staff_note');
  expect(noteLabel(false, englishT)).toBe('Note');
  expect(noteLabel(true, englishT)).toBe('Staff note');
});

it('toOrderNotes keeps order, maps public and staff notes, trims text and drops missing, non-string or blank notes', () => {
  expect(toOrderNotes([
    { id: '2', isPublic: true, data: { note: '  Public note  ' } },
    { id: 'missing', isPublic: true, data: {} },
    { id: 'number', isPublic: true, data: { note: 12 } },
    { id: 'blank', isPublic: false, data: { note: ' \n ' } },
    { id: '1', isPublic: false, data: { note: ' Staff note\n' } },
  ])).toEqual([{ id: '2', text: 'Public note', staff: false }, { id: '1', text: 'Staff note', staff: true }]);
});

it('listOrderNotes POSTs the notes query and options, maps the answer and returns no notes for an absent order', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { order: { id: '2', history: { items: [
    { id: 'h3', isPublic: false, data: { note: ' Staff note ' } },
    { id: 'h2', isPublic: true, data: { note: ' Public note ' } },
  ] } } } })).mockResolvedValueOnce(Response.json({ data: { order: null } }));
  vi.stubGlobal('fetch', fetch);
  expect(await listOrderNotes(context, '2')).toEqual([
    { id: 'h2', text: 'Public note', staff: false }, { id: 'h3', text: 'Staff note', staff: true },
  ]);
  expect(ORDER_NOTE_OPTIONS.filter).toEqual({ type: { eq: 'ORDER_NOTE' } });
  expect(ORDER_NOTE_OPTIONS.sort).toEqual({ createdAt: 'DESC' });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query: ORDER_NOTES_QUERY, variables: { id: '2', options: ORDER_NOTE_OPTIONS } }),
  });
  expect(await listOrderNotes(context, '2')).toEqual([]);
});

it('the order notes read returns the newest 100 of more than 100 notes, oldest first', async () => {
  const all = Array.from({ length: 105 }, (_, i) => ({
    id: `h${i + 1}`, isPublic: true, createdAt: 1000 + i, data: { note: `note ${i + 1}` },
  }));
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const { options } = JSON.parse(init.body).variables;
    const sorted = [...all].sort((a, b) => (options.sort.createdAt === 'DESC' ? b.createdAt - a.createdAt : a.createdAt - b.createdAt));
    return Response.json({ data: { order: { id: '2', history: { items: sorted.slice(0, options.take) } } } });
  }));
  const notes = await listOrderNotes(context, '2');
  expect(notes).toHaveLength(100);
  expect(notes[0].text).toBe('note 6');
  expect(notes[99].text).toBe('note 105');
});

it('listOrderNotes rejects GraphQL errors and HTTP 403', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ errors: [{ message: 'Forbidden' }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 })));
  await expect(listOrderNotes(context, '2')).rejects.toThrow('Forbidden');
  await expect(listOrderNotes(context, '2')).rejects.toThrow('HTTP 403');
});
