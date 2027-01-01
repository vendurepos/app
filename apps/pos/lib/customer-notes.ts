import { useCallback, useEffect, useState } from 'react';
import type { SyncContext } from '@tallyui/core';
import { toOrderNotes } from './order-notes';
import type { AppT } from './app-strings';
import { sessionContext, type Session } from './session';

export const CUSTOMER_NOTES_QUERY = `query CustomerNotes($id: ID!, $options: HistoryEntryListOptions) {
  customer(id: $id) { id history(options: $options) { items { id isPublic data } } }
}`;
// Vendure keeps a customer's notes as CUSTOMER_NOTE history entries among its other events; the sheet reads only the newest 100 notes and shows them oldest first.
export const CUSTOMER_NOTE_OPTIONS = { take: 100, sort: { createdAt: 'DESC' }, filter: { type: { eq: 'CUSTOMER_NOTE' } } };
export const ADD_CUSTOMER_NOTE_MUTATION = `mutation AddCustomerNote($input: AddNoteToCustomerInput!) {
  addNoteToCustomer(input: $input) { id }
}`;
// A hung request must end. The note may be saved by then, so it ends as 'unknown', never as a retry (#1513).
export const CUSTOMER_NOTE_TIMEOUT_MS = 20_000;
/** Why a note is not known to be saved: the till's role lacks the permission, the store refused it, or ('unknown') no clear answer came, so it may be saved (#1508). Worded at render by customerNoteErrorText (9.3by). */
export type CustomerNoteFailure = 'forbidden' | 'failed' | 'unknown';

export function customerNoteErrorText(code: CustomerNoteFailure, t: AppT): string {
  if (code === 'unknown') return t('vendurepos.customer_notes.unknown');
  return code === 'forbidden' ? t('vendurepos.customer_notes.forbidden') : t('vendurepos.customer_notes.failed');
}

/** What the sheet says above the note box while the notes are being read, and when they couldn't be. */
export function customerNotesReadText(read: 'reading' | 'failed', t: AppT): string {
  return read === 'failed' ? t('vendurepos.customer_notes.unread') : t('vendurepos.customer_notes.reading');
}

export type CustomerNote = { id: string; text: string };

/** One Admin API read of the customer's notes; throws on HTTP or GraphQL errors; [] when the customer is not found (customer: null). */
export async function listCustomerNotes(context: SyncContext, customerId: string): Promise<CustomerNote[]> {
  const response = await fetch(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
    signal: context.signal,
    body: JSON.stringify({ query: CUSTOMER_NOTES_QUERY, variables: { id: customerId, options: CUSTOMER_NOTE_OPTIONS } }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) throw new Error(body.errors[0].message);
  if (body.data.customer === null) return [];
  return toOrderNotes([...body.data.customer.history.items].reverse()).map(({ id, text }) => ({ id, text }));
}

/** Adds one note to the customer; never throws. A blank note is refused without a request. */
export async function addCustomerNote(context: SyncContext, customerId: string, note: string): Promise<{ ok: true } | { error: CustomerNoteFailure }> {
  const trimmed = note.trim();
  if (!trimmed) return { error: 'failed' };
  // One timer covers the request and the reading of the body.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CUSTOMER_NOTE_TIMEOUT_MS);
  try {
    const response = await fetch(`${context.baseUrl}/admin-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
      signal: abort.signal,
      // Vendure shows customer notes only in the Admin API, so every one is a private staff note.
      body: JSON.stringify({ query: ADD_CUSTOMER_NOTE_MUTATION, variables: { input: { id: customerId, note: trimmed, isPublic: false } } }),
    });
    if (response.status === 403) return { error: 'forbidden' };
    const body = await response.json().catch(() => null);
    if (body?.errors?.some?.((error?: { extensions?: { code?: string } }) => error?.extensions?.code === 'FORBIDDEN')) return { error: 'forbidden' };
    if (response.ok && body?.data?.addNoteToCustomer) return { ok: true }; // Saved, even beside another error: a second try would save it twice.
    if (body?.errors?.length || (response.status >= 400 && response.status < 500 && response.status !== 408)) return { error: 'failed' }; // The store answered with an error.
    return { error: 'unknown' };
  } catch {
    return { error: 'unknown' };
  } finally { clearTimeout(timer); abort.abort(); }
}

const noteSends = new WeakMap<Session, Map<string, number>>();

/** Count each send until the store refuses it or confirms the note is saved. */
export async function sendCustomerNote(session: Session, customerId: string, note: string): Promise<{ ok: true } | { error: CustomerNoteFailure }> {
  const sends = noteSends.get(session) ?? new Map<string, number>();
  noteSends.set(session, sends);
  const key = JSON.stringify([customerId, note.trim()]);
  sends.set(key, (sends.get(key) ?? 0) + 1);
  const result = await addCustomerNote(sessionContext(session), customerId, note);
  const count = sends.get(key) ?? 0;
  if ('ok' in result) sends.delete(key);
  else if (result.error === 'unknown') sends.set(key, Math.max(1, count));
  else if (count > 1) sends.set(key, count - 1);
  else sends.delete(key);
  return result;
}

/** Check if the store may already have this note for this customer. */
export function noteMayBeSaved(session: Session, customerId: string, note: string): boolean {
  return !!note.trim() && (noteSends.get(session)?.get(JSON.stringify([customerId, note.trim()])) ?? 0) > 0;
}

/** The customer's notes: [] until the read answers, when customerId is null, and when the read fails or is refused; `read` tells an empty list from one not read yet or not readable; reload() reads again. */
export function useCustomerNotes(session: Session, customerId: string | null): { notes: CustomerNote[]; read: 'reading' | 'done' | 'failed'; reload(): void } {
  const [notes, setNotes] = useState<CustomerNote[]>([]);
  const [read, setRead] = useState<'reading' | 'done' | 'failed'>('reading');
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    setNotes([]); setRead('reading');
    if (customerId === null) return;
    let cancelled = false;
    const controller = new AbortController();
    void listCustomerNotes({ ...sessionContext(session), signal: controller.signal }, customerId).then(found => {
      if (!cancelled) { setNotes(found); setRead('done'); }
    }, () => { if (!cancelled) setRead('failed'); });
    return () => { cancelled = true; controller.abort(); };
  }, [session, customerId, generation]);
  const reload = useCallback(() => setGeneration(current => current + 1), []);
  return { notes, read, reload };
}
