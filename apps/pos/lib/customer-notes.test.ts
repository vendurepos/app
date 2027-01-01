// @vitest-environment happy-dom
import type { SyncContext } from '@tallyui/core';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ADD_CUSTOMER_NOTE_MUTATION, addCustomerNote, customerNoteErrorText, CUSTOMER_NOTE_OPTIONS,
  CUSTOMER_NOTES_QUERY, listCustomerNotes, useCustomerNotes,
} from './customer-notes';
import { englishT } from './__fixtures__/app-t-en';
import { CUSTOMER_ACCOUNT_QUERY } from './customer-account';
import { CUSTOMER_FIELD_CONFIG_QUERY } from './customer-fields';
import type { CustomerRow } from './customer-list';
import { CustomerSheet } from './customer-sheet';
import type { Session } from './session';

// The customer sheet's parts, for the last two tests: what the note box and its button were last given. A disabled button does nothing.
let typeNote: (text: string) => void;
let typedNote: string;
let pressAdd: () => void;
vi.mock('react-native', () => ({
  ScrollView: ({ children }: { children: ReactNode }) => children,
  Pressable: ({ children }: { children: ReactNode }) => children,
  TextInput: (props: { testID: string; value: string; onChangeText(text: string): void }) => {
    if (props.testID === 'customer-sheet-note-input') { typeNote = props.onChangeText; typedNote = props.value; }
    return null;
  },
}));
vi.mock('@tallyui/components', () => {
  const Box = ({ children }: { children?: ReactNode }) => children;
  return {
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? children : null,
    DialogContent: Box, DialogHeader: Box, DialogTitle: Box, HStack: Box, VStack: Box, Text: Box,
    Button: (props: { testID: string; disabled?: boolean; onPress(): void }) => {
      if (props.testID === 'customer-sheet-note-add') pressAdd = props.disabled ? () => {} : props.onPress;
      return null;
    },
    CustomerForm: () => null, CustomerOrderHistory: () => null, useT: () => englishT,
  };
});
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));

const context: SyncContext = {
  connectorId: 'vendure', baseUrl: 'https://shop.example.com',
  headers: { Authorization: 'Bearer test-token' }, signal: new AbortController().signal,
};
afterEach(() => vi.unstubAllGlobals());

it('listCustomerNotes POSTs the notes query and options, trims notes, drops blank ones and returns none for an absent customer', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { customer: { id: 'c1', history: { items: [
    { id: 'h2', isPublic: true, data: { note: 'Second' } },
    { id: 'blank', isPublic: false, data: { note: '   ' } },
    { id: 'missing', isPublic: false, data: {} },
    { id: 'h1', isPublic: false, data: { note: ' Prefers oat milk \n' } },
  ] } } } })).mockResolvedValueOnce(Response.json({ data: { customer: null } }));
  vi.stubGlobal('fetch', fetch);
  expect(await listCustomerNotes(context, 'c1')).toEqual([{ id: 'h1', text: 'Prefers oat milk' }, { id: 'h2', text: 'Second' }]);
  expect(CUSTOMER_NOTE_OPTIONS).toEqual({ take: 100, sort: { createdAt: 'DESC' }, filter: { type: { eq: 'CUSTOMER_NOTE' } } });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query: CUSTOMER_NOTES_QUERY, variables: { id: 'c1', options: CUSTOMER_NOTE_OPTIONS } }),
  });
  expect(await listCustomerNotes(context, 'c1')).toEqual([]);
});

it('listCustomerNotes rejects GraphQL errors and HTTP 403', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ errors: [{ message: 'Forbidden' }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 })));
  await expect(listCustomerNotes(context, 'c1')).rejects.toThrow('Forbidden');
  await expect(listCustomerNotes(context, 'c1')).rejects.toThrow('HTTP 403');
});

it('addCustomerNote POSTs the trimmed note as a private note on that customer and answers ok', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { addNoteToCustomer: { id: 'c1' } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await addCustomerNote(context, 'c1', '  Oat milk \n')).toEqual({ ok: true });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query: ADD_CUSTOMER_NOTE_MUTATION, variables: { input: { id: 'c1', note: 'Oat milk', isPublic: false } } }),
  });
  expect(JSON.parse(fetch.mock.calls[0][1].body).variables).toEqual({ input: { id: 'c1', note: 'Oat milk', isPublic: false } });
});

it('addCustomerNote refuses a blank note without a request', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect(await addCustomerNote(context, 'c1', ' \n ')).toEqual({ error: 'failed' });
  expect(fetch).not.toHaveBeenCalled();
});

/** What addCustomerNote returns for one answer from the store; whatever the answer, the note is sent once. */
async function resultFor(answer: Response | Error) {
  const fetch = vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
  vi.stubGlobal('fetch', fetch);
  const result = await addCustomerNote(context, 'c1', 'Oat milk');
  expect(fetch).toHaveBeenCalledOnce();
  return result;
}

it('addCustomerNote maps a FORBIDDEN GraphQL error and HTTP 403 to forbidden', async () => {
  const forbidden = { errors: [{ message: 'You are not currently authorized', extensions: { code: 'FORBIDDEN' } }], data: null };
  expect(await resultFor(Response.json(forbidden))).toEqual({ error: 'forbidden' });
  expect(await resultFor(Response.json({}, { status: 403 }))).toEqual({ error: 'forbidden' });
});

it('addCustomerNote maps any other 4xx to failed, with or without a readable body', async () => {
  expect(await resultFor(new Response('Unauthorized', { status: 401 }))).toEqual({ error: 'failed' });
  expect(await resultFor(Response.json({ message: 'Bad request' }, { status: 400 }))).toEqual({ error: 'failed' });
});

it('addCustomerNote maps any other GraphQL error to failed, whatever the status', async () => {
  const notFound = { errors: [{ message: 'No Customer with the id "9"', extensions: { code: 'ENTITY_NOT_FOUND' } }], data: null };
  expect(await resultFor(Response.json(notFound))).toEqual({ error: 'failed' });
  expect(await resultFor(Response.json(notFound, { status: 500 }))).toEqual({ error: 'failed' });
});

it('addCustomerNote answers ok when the store saved the note, even beside a GraphQL error', async () => {
  const savedWithError = { errors: [{ message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } }], data: { addNoteToCustomer: { id: 'c1' } } };
  expect(await resultFor(Response.json(savedWithError))).toEqual({ ok: true });
});

it('addCustomerNote maps no clear answer to unknown: a 5xx without a GraphQL error, an unreadable 200, a 200 without data, a lost request', async () => {
  expect(await resultFor(new Response('Internal Server Error', { status: 500 }))).toEqual({ error: 'unknown' });
  expect(await resultFor(new Response('<html><body>Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))).toEqual({ error: 'unknown' });
  expect(await resultFor(new Response('not JSON', { status: 200 }))).toEqual({ error: 'unknown' });
  expect(await resultFor(Response.json({ data: null }))).toEqual({ error: 'unknown' });
  expect(await resultFor(new TypeError('Failed to fetch'))).toEqual({ error: 'unknown' });
});

it('customerNoteErrorText words each code in full', () => {
  expect(customerNoteErrorText('forbidden', englishT)).toBe("This till's role can't add notes to the store's customers. Ask the store's admin to add the Update customer permission.");
  expect(customerNoteErrorText('failed', englishT)).toBe("The store didn't save this note. Try again.");
  expect(customerNoteErrorText('unknown', englishT)).toBe("The store didn't answer, so this note may already be saved. Open this customer again to check before you add it again.");
});

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; query?: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void>; lose(): Promise<void> };
let calls: Call[];
let root: { render(node: unknown): void; unmount(): void } | undefined;
let page: HTMLElement;
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const leave = () => step(() => root!.unmount());
/** The requests to that store that are neither answered nor ended. */
const stillOpen = (store: { url: string }) => calls.filter(call => call.url.startsWith(store.url) && !call.answered && !call.signal?.aborted);
function startSilentStore() {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', (url: string, { signal, body }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
    const call: Call = { url, query: typeof body === 'string' ? JSON.parse(body).query : undefined, signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }),
      lose: () => step(() => { call.answered = true; reject(new TypeError('Failed to fetch')); }) };
    calls.push(call);
  }));
  page = document.createElement('div');
  root = createRoot(page);
}
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; vi.useRealTimers(); });
const storeA = { url: 'https://a.test', token: 'a' } as Session, storeB = { url: 'https://b.test', token: 'b' } as Session;
let shown: ReturnType<typeof useCustomerNotes>;
function Probe({ session, id }: { session: Session; id: string | null }) { shown = useCustomerNotes(session, id); return null; }
const show = (session: Session, id: string | null) => step(() => root!.render(createElement(Probe, { session, id })));

it('the notes read ends with its customer, its session, a reload and the sheet', async () => {
  startSilentStore();
  await show(storeA, 'c1');
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(storeA, 'c2');
  expect(calls.map(call => call.signal?.aborted)).toEqual([true, false]);
  await step(() => shown.reload());
  expect(calls.map(call => call.signal?.aborted)).toEqual([true, true, false]);
  await show(storeB, 'c2');
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await show(storeB, null);
  expect(stillOpen(storeB)).toHaveLength(0);
  await show(storeB, 'c2');
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});

const row: CustomerRow = { id: 'c1', firstName: 'Ann', lastName: 'Lee', email: 'ann@example.com', phone: null,
  billingAddress: [], groups: [], createdAt: '2026-12-01T00:00:00Z' };
const showSheet = (open: boolean) => step(() => root!.render(createElement(CustomerSheet, { session: storeA, row, open, onClose() {}, onSaved() {} })));
const sent = (query: string) => calls.filter(call => call.query === query);

it('closing the sheet ends its reads but not the note being saved', async () => {
  startSilentStore();
  await showSheet(true);
  await step(() => typeNote('Oat milk'));
  await step(() => pressAdd());
  const saves = calls.filter(call => call.query === ADD_CUSTOMER_NOTE_MUTATION);
  const reads = calls.filter(call => [CUSTOMER_NOTES_QUERY, CUSTOMER_ACCOUNT_QUERY, CUSTOMER_FIELD_CONFIG_QUERY].includes(call.query!));
  expect(saves).toHaveLength(1);
  expect(reads.map(call => call.signal?.aborted)).toEqual([false, false, false]);
  await showSheet(false);
  expect(reads.map(call => call.signal?.aborted)).toEqual([true, true, true]);
  expect(saves[0].signal?.aborted ?? false).toBe(false);
  await leave();
  expect(saves[0].signal?.aborted ?? false).toBe(false);
  await saves[0].answer({ data: { addNoteToCustomer: { id: 'c1' } } });
});

it('a note whose answer is lost may be saved: the sheet says so, keeps the text and sends nothing more until Add note is pressed again (#1508)', async () => {
  startSilentStore();
  await showSheet(true);
  await step(() => typeNote('Oat milk'));
  await step(() => pressAdd());
  await sent(ADD_CUSTOMER_NOTE_MUTATION)[0].lose();
  expect(page.textContent).toContain("The store didn't answer, so this note may already be saved. Open this customer again to check before you add it again.");
  expect(typedNote).toBe('Oat milk');
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)).toHaveLength(1);
  expect(sent(CUSTOMER_NOTES_QUERY)).toHaveLength(1);
  await step(() => pressAdd());
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)).toHaveLength(2);
  expect(page.textContent).not.toContain('may already be saved');
  // A clear answer does empty the box and read the notes again, so the two checks above can fail.
  await sent(ADD_CUSTOMER_NOTE_MUTATION)[1].answer({ data: { addNoteToCustomer: { id: 'c1' } } });
  expect(typedNote).toBe('');
  expect(page.textContent).not.toContain('may already be saved');
  expect(sent(CUSTOMER_NOTES_QUERY)).toHaveLength(2);
});
