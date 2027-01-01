// @vitest-environment happy-dom
import type { SyncContext } from '@tallyui/core';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ADD_CUSTOMER_NOTE_MUTATION, addCustomerNote, customerNoteErrorText, CUSTOMER_NOTE_OPTIONS,
  CUSTOMER_NOTE_TIMEOUT_MS, CUSTOMER_NOTES_QUERY, listCustomerNotes, useCustomerNotes,
} from './customer-notes';
import { englishT } from './__fixtures__/app-t-en';
import { CUSTOMER_ACCOUNT_QUERY } from './customer-account';
import { CUSTOMER_FIELD_CONFIG_QUERY } from './customer-fields';
import type { CustomerRow } from './customer-list';
import { CustomerSheet } from './customer-sheet';
import type { Session } from './session';

// The customer sheet's parts, for the tests that render the customer sheet: what the note box and its button were last given. A disabled button does nothing.
let typeNote: (text: string) => void;
let typedNote: string;
let editable: boolean | undefined;
let pressAdd: () => void;
vi.mock('react-native', () => ({
  ScrollView: ({ children }: { children: ReactNode }) => children,
  Pressable: ({ children }: { children: ReactNode }) => children,
  TextInput: (props: { testID: string; value: string; editable?: boolean; onChangeText(text: string): void }) => {
    if (props.testID === 'customer-sheet-note-input') { typeNote = props.onChangeText; typedNote = props.value; editable = props.editable; }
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
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: expect.any(AbortSignal),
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

it('addCustomerNote maps a 408, and a 500 that carries the note without an error, to unknown (#1508)', async () => {
  expect(await resultFor(new Response('Request Timeout', { status: 408 }))).toEqual({ error: 'unknown' });
  expect(await resultFor(Response.json({ data: { addNoteToCustomer: { id: 'c1' } } }, { status: 500 }))).toEqual({ error: 'unknown' });
});

it('customerNoteErrorText words each code in full', () => {
  expect(customerNoteErrorText('forbidden', englishT)).toBe("This till's role can't add notes to the store's customers. Ask the store's admin to add the Update customer permission.");
  expect(customerNoteErrorText('failed', englishT)).toBe("The store didn't save this note. Try again.");
  expect(customerNoteErrorText('unknown', englishT)).toBe("The store didn't answer, so this note may already be saved. Close this customer and open it again to check before you add the note again.");
});

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; query?: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void>; lose(): Promise<void>; stall(status: number): Promise<void> };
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
      lose: () => step(() => { call.answered = true; reject(new TypeError('Failed to fetch')); }),
      // The status arrives and the body never ends: reading it stays open until the signal aborts, then rejects, as a browser's does.
      stall: status => step(() => resolve({ ok: status < 300, status, json: () => new Promise((_, cut) => signal?.addEventListener('abort', () => cut(signal?.reason))) })) };
    calls.push(call);
  }));
  page = document.createElement('div');
  root = createRoot(page);
}
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; vi.useRealTimers(); });
let storeA: Session;
beforeEach(() => { storeA = { url: 'https://a.test', token: 'a' } as Session; });
const storeB = { url: 'https://b.test', token: 'b' } as Session;
let shown: ReturnType<typeof useCustomerNotes>;
function Probe({ session, id }: { session: Session; id: string | null }) { shown = useCustomerNotes(session, id); return null; }
const show = (session: Session, id: string | null) => step(() => root!.render(createElement(Probe, { session, id })));

it('the notes read ends with its customer, its session, a reload and the sheet', async () => {
  startSilentStore();
  await show(storeA, 'c1');
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(storeA, 'c2');
  expect(calls.map(call => call.signal?.aborted)).toEqual([true, false]);
  expect(shown.read).toBe('reading');
  await step(() => shown.reload());
  expect(calls.map(call => call.signal?.aborted)).toEqual([true, true, false]);
  expect(shown.read).toBe('reading');
  await show(storeB, 'c2');
  expect(shown.read).toBe('reading');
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
const showSheet = (open: boolean, shownRow: CustomerRow | null = row) => step(() => root!.render(createElement(CustomerSheet, { session: storeA, row: shownRow, open, onClose() {}, onSaved() {} })));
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
  expect(page.textContent).toContain("The store didn't answer, so this note may already be saved. Close this customer and open it again to check before you add the note again.");
  expect(typedNote).toBe('Oat milk');
  await step(() => {}, 60_000);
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

const UNREAD = "This customer's notes couldn't be read, so there may be notes that aren't shown here. Check the connection. Then close this customer and open it again.";
const READING = "Reading this customer's notes…";
const UNKNOWN = "The store didn't answer, so this note may already be saved. Close this customer and open it again to check before you add the note again.";
const FAILED = "The store didn't save this note. Try again.";
const FORBIDDEN = "This till's role can't add notes to the store's customers. Ask the store's admin to add the Update customer permission.";
const notesAnswer = (...texts: string[]) => ({ data: { customer: { id: 'c1', history: { items: texts.map((note, index) => ({ id: `h${index}`, isPublic: false, data: { note } })) } } } });
const savedAnswer = { data: { addNoteToCustomer: { id: 'c1' } } };
const failedAnswer = { errors: [{ message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } }], data: null };
const forbiddenAnswer = { errors: [{ message: 'You are not currently authorized', extensions: { code: 'FORBIDDEN' } }], data: null };
/** Types the note, presses Add note and gives back that one request. */
async function sendNote(text: string): Promise<Call> {
  const before = sent(ADD_CUSTOMER_NOTE_MUTATION).length;
  await step(() => typeNote(text));
  await step(() => pressAdd());
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)).toHaveLength(before + 1);
  return sent(ADD_CUSTOMER_NOTE_MUTATION)[before];
}
async function openSheetAndLoseNote() {
  startSilentStore();
  await showSheet(true);
  await (await sendNote('Oat milk')).lose();
  expect(page.textContent).toContain(UNKNOWN);
}

it('the sheet says it is reading the notes, and says nothing once the read answers, also with no notes (#1508)', async () => {
  startSilentStore();
  await showSheet(true);
  expect(page.textContent).toContain(READING);
  expect(page.textContent).not.toContain(UNREAD);
  await sent(CUSTOMER_NOTES_QUERY)[0].answer(notesAnswer());
  expect(page.textContent).not.toContain(READING);
  expect(page.textContent).not.toContain(UNREAD);
});

it('the sheet says the notes could not be read when the read is lost or refused (#1508)', async () => {
  startSilentStore();
  await showSheet(true);
  await sent(CUSTOMER_NOTES_QUERY)[0].lose();
  expect(page.textContent).toContain(UNREAD);
  expect(page.textContent).not.toContain(READING);
  await showSheet(false);
  await showSheet(true);
  expect(page.textContent).not.toContain(UNREAD);
  await sent(CUSTOMER_NOTES_QUERY)[1].answer(forbiddenAnswer);
  expect(page.textContent).toContain(UNREAD);
  expect(page.textContent).not.toContain(READING);
});

it('after a lost note, opening the customer again reads the notes again and says so when that read is lost too (#1508)', async () => {
  await openSheetAndLoseNote();
  await showSheet(false);
  await showSheet(true);
  expect(sent(CUSTOMER_NOTES_QUERY)).toHaveLength(2);
  await sent(CUSTOMER_NOTES_QUERY)[1].lose();
  expect(page.textContent).toContain(UNREAD);
});

it('after a lost note, opening the customer again shows the note when the store saved it (#1508)', async () => {
  await openSheetAndLoseNote();
  await showSheet(false);
  await showSheet(true);
  await sent(CUSTOMER_NOTES_QUERY)[1].answer(notesAnswer('Oat milk'));
  expect(page.textContent).toContain('Oat milk');
  expect(page.textContent).not.toContain(UNREAD);
  expect(page.textContent).not.toContain(READING);
});

it('a refused second try of a lost note still says the note may be saved (#1508)', async () => {
  await openSheetAndLoseNote();
  await step(() => pressAdd());
  await sent(ADD_CUSTOMER_NOTE_MUTATION)[1].answer(failedAnswer);
  expect(page.textContent).toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
  await step(() => pressAdd());
  expect(page.textContent).not.toContain(UNKNOWN);
  await sent(ADD_CUSTOMER_NOTE_MUTATION)[2].answer(forbiddenAnswer);
  expect(page.textContent).toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FORBIDDEN);
});

it('after a lost note, another text shows its own error, and the lost text typed again is still in doubt (#1508)', async () => {
  await openSheetAndLoseNote();
  await (await sendNote('Soy milk')).answer(failedAnswer);
  expect(page.textContent).toContain(FAILED);
  expect(page.textContent).not.toContain(UNKNOWN);
  await (await sendNote('  Oat milk ')).answer(failedAnswer);
  expect(page.textContent).toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
});

it('a saved second try ends the doubt: the same text refused later is not saved (#1508)', async () => {
  await openSheetAndLoseNote();
  await (await sendNote('Oat milk')).answer(savedAnswer);
  await (await sendNote('Oat milk')).answer(failedAnswer);
  expect(page.textContent).toContain(FAILED);
  expect(page.textContent).not.toContain(UNKNOWN);
});

it('after reopening, only the lost text shows a warning before Add note and after a refusal (#1513)', async () => {
  await openSheetAndLoseNote();
  await showSheet(false);
  await showSheet(true);
  expect(typedNote).toBe('');
  expect(page.textContent).not.toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
  expect(page.textContent).not.toContain(FORBIDDEN);
  await step(() => typeNote('Oat milk'));
  expect(page.textContent).toContain(UNKNOWN);
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)).toHaveLength(1);
  await step(() => typeNote('Soy milk'));
  expect(page.textContent).not.toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
  expect(page.textContent).not.toContain(FORBIDDEN);
  await (await sendNote('Oat milk')).answer(failedAnswer);
  expect(page.textContent).toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
});

it('the hook: a reload after a failed read is reading again, then gives what the new read gives (#1508)', async () => {
  startSilentStore();
  await show(storeA, 'c1');
  await calls[0].lose();
  expect(shown.read).toBe('failed');
  await step(() => shown.reload());
  expect(shown.read).toBe('reading');
  await calls[1].answer(notesAnswer('Oat milk'));
  expect(shown.read).toBe('done');
  expect(shown.notes).toEqual([{ id: 'h0', text: 'Oat milk' }]);
  await step(() => shown.reload());
  await calls[2].lose();
  expect(shown.read).toBe('failed');
  expect(shown.notes).toEqual([]);
});

it('a note the store never answers ends after 20 seconds as maybe saved, keeps the text and gives Add note back (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const first = await sendNote('Oat milk');
  await step(() => {}, 19_999);
  expect(page.textContent).not.toContain(UNKNOWN);
  expect(first.signal?.aborted).toBe(false);
  await step(() => pressAdd());
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)).toHaveLength(1);
  await step(() => {}, 1);
  expect(page.textContent).toContain(UNKNOWN);
  expect(typedNote).toBe('Oat milk');
  expect(first.signal?.aborted).toBe(true);
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)).toHaveLength(1);
  await step(() => pressAdd());
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)).toHaveLength(2);
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)[1].signal?.aborted).toBe(false);
});

it('a 200 whose body never ends is maybe saved after the same 20 seconds (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const save = await sendNote('Oat milk');
  await step(() => {}, 5_000);
  await save.stall(200);
  await step(() => {}, 14_999);
  expect(page.textContent).not.toContain(UNKNOWN);
  await step(() => {}, 1);
  expect(page.textContent).toContain(UNKNOWN);
  expect(typedNote).toBe('Oat milk');
});

it('a 401 whose body never ends is failed after the limit, since the status says the note was refused (#1513)', async () => {
  startSilentStore();
  let result: unknown;
  void addCustomerNote(context, 'c1', 'Oat milk').then(answer => { result = answer; });
  await calls[0].stall(401);
  await step(() => {}, 19_999);
  expect(result).toBeUndefined();
  await step(() => {}, 1);
  expect(result).toEqual({ error: 'failed' });
});

it('every answer in time ends the request and clears the timer, even a 403 whose body never ends (#1513)', async () => {
  startSilentStore();
  const answers: [(call: Call) => Promise<void>, unknown][] = [
    [call => call.answer(savedAnswer), { ok: true }],
    [call => call.answer(failedAnswer), { error: 'failed' }],
    [call => call.stall(403), { error: 'forbidden' }],
    [call => call.lose(), { error: 'unknown' }],
  ];
  for (const [index, [end, expected]] of answers.entries()) {
    const result = addCustomerNote(context, 'c1', 'Oat milk');
    expect(vi.getTimerCount()).toBe(1);
    await end(calls[index]);
    expect(await result).toEqual(expected);
    expect(vi.getTimerCount()).toBe(0);
    expect(calls[index].signal?.aborted).toBe(true);
  }
});

it('a saved note ends only its own doubt: another lost note refused later may still be saved (#1513)', async () => {
  await openSheetAndLoseNote();
  await (await sendNote('Soy milk')).answer(savedAnswer);
  await (await sendNote('Oat milk')).answer(failedAnswer);
  expect(page.textContent).toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
});

it('two lost notes are both in doubt when each is typed again and refused (#1513)', async () => {
  await openSheetAndLoseNote();
  await (await sendNote('Soy milk')).lose();
  for (const text of ['Oat milk', 'Soy milk']) {
    await (await sendNote(text)).answer(failedAnswer);
    expect(page.textContent).toContain(UNKNOWN);
    expect(page.textContent).not.toContain(FAILED);
  }
});

it('a note lost with a space at its end is in doubt when typed again without it (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  await (await sendNote('Oat milk ')).lose();
  await (await sendNote('Oat milk')).answer(failedAnswer);
  expect(page.textContent).toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
});

it('a lost note saved on a second try typed with a space at its end is no longer in doubt (#1513)', async () => {
  await openSheetAndLoseNote();
  await (await sendNote('Oat milk ')).answer(savedAnswer);
  await (await sendNote('Oat milk')).answer(failedAnswer);
  expect(page.textContent).toContain(FAILED);
  expect(page.textContent).not.toContain(UNKNOWN);
});

it('after reopening, the same text shows a warning while the first send is pending and after it is lost (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const late = await sendNote('Oat milk');
  await showSheet(false);
  await showSheet(true);
  await step(() => typeNote('Oat milk'));
  expect(page.textContent).toContain(UNKNOWN);
  await late.lose();
  expect(page.textContent).toContain(UNKNOWN);
});

it('a late refusal clears the warning after reopening and a second refusal shows the failure (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const late = await sendNote('Oat milk');
  await showSheet(false);
  await showSheet(true);
  await step(() => typeNote('Oat milk'));
  expect(page.textContent).toContain(UNKNOWN);
  await late.answer(failedAnswer);
  expect(page.textContent).not.toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
  await (await sendNote('Oat milk')).answer(failedAnswer);
  expect(page.textContent).toContain(FAILED);
  expect(page.textContent).not.toContain(UNKNOWN);
});

it('a late success clears the warning after reopening and leaves the typed text alone (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const late = await sendNote('Oat milk');
  await showSheet(false);
  await showSheet(true);
  await sent(CUSTOMER_NOTES_QUERY)[1].answer(notesAnswer());
  await step(() => typeNote('Oat milk'));
  expect(page.textContent).toContain(UNKNOWN);
  expect(page.textContent).not.toContain('Oat milk');
  expect(sent(CUSTOMER_NOTES_QUERY)).toHaveLength(2);
  await late.answer(savedAnswer);
  expect(typedNote).toBe('Oat milk');
  expect(page.textContent).not.toContain(UNKNOWN);
  expect(sent(CUSTOMER_NOTES_QUERY)).toHaveLength(3);
  await sent(CUSTOMER_NOTES_QUERY)[2].answer(notesAnswer('Oat milk'));
  expect(page.textContent).toContain('Oat milk');
});

it('a late answer while the sheet is closed sends no notes query (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const late = await sendNote('Oat milk');
  await showSheet(false);
  expect(sent(CUSTOMER_NOTES_QUERY)).toHaveLength(1);
  await late.answer(savedAnswer);
  expect(sent(CUSTOMER_NOTES_QUERY)).toHaveLength(1);
});

it('when two sends overlap, a refusal of the first leaves the lost second send in doubt (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const first = await sendNote('Oat milk');
  await showSheet(false);
  await showSheet(true);
  const second = await sendNote('Oat milk');
  await first.answer(failedAnswer);
  expect(page.textContent).not.toContain(UNKNOWN);
  await second.lose();
  expect(page.textContent).toContain(UNKNOWN);
  expect(page.textContent).not.toContain(FAILED);
});

it('when the second send is saved before the first is lost, typing the text again shows the warning (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const first = await sendNote('Oat milk');
  await showSheet(false);
  await showSheet(true);
  const second = await sendNote('Oat milk');
  await second.answer(savedAnswer);
  expect(typedNote).toBe('');
  await first.lose();
  await step(() => typeNote('Oat milk'));
  expect(page.textContent).toContain(UNKNOWN);
});

it('the warning survives a remount only for the same customer and session (#1513)', async () => {
  await openSheetAndLoseNote();
  await step(() => root!.render(null));
  await showSheet(true, { ...row, id: 'c2' });
  await step(() => typeNote('Oat milk'));
  expect(page.textContent).not.toContain(UNKNOWN);
  await showSheet(true);
  await step(() => typeNote('Oat milk'));
  expect(page.textContent).toContain(UNKNOWN);
  await showSheet(false);
  storeA = { ...storeA };
  await showSheet(true);
  await step(() => typeNote('Oat milk'));
  expect(page.textContent).not.toContain(UNKNOWN);
});

it.each(['saved', 'refused', 'lost'])('the box is locked during a send and editable again when the note is %s (#1513)', async outcome => {
  startSilentStore();
  await showSheet(true);
  expect(editable).toBe(true);
  const send = await sendNote('Oat milk');
  expect(editable).toBe(false);
  if (outcome === 'lost') await send.lose();
  else await send.answer(outcome === 'saved' ? savedAnswer : failedAnswer);
  expect(editable).toBe(true);
});

it('the first send reaching its limit does not enable Add note while a second send is pending (#1513)', async () => {
  startSilentStore();
  await showSheet(true);
  const first = await sendNote('Oat milk');
  await showSheet(false);
  await showSheet(true);
  await step(() => {}, 1_000);
  const second = await sendNote('Oat milk');
  await step(() => {}, CUSTOMER_NOTE_TIMEOUT_MS - 1_000);
  expect(first.signal?.aborted).toBe(true);
  expect(second.signal?.aborted).toBe(false);
  expect(page.textContent).not.toContain(UNKNOWN);
  await step(() => pressAdd());
  expect(sent(ADD_CUSTOMER_NOTE_MUTATION)).toHaveLength(2);
  await second.answer(failedAnswer);
  expect(page.textContent).toContain(UNKNOWN);
});

it('the sheet for a new customer reads no notes and says nothing about them (#1513)', async () => {
  startSilentStore();
  await showSheet(true, null);
  expect(page.textContent).toContain('New customer');
  expect(sent(CUSTOMER_NOTES_QUERY)).toHaveLength(0);
  expect(page.textContent).not.toContain(READING);
  expect(page.textContent).not.toContain(UNREAD);
});
