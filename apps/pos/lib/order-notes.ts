import { useEffect, useState } from 'react';
import type { SyncContext } from '@tallyui/core';
import type { AppT } from './app-strings';
import { sessionContext, type Session } from './session';
import { readWithTimeout } from './use-sale-settings';

export const ORDER_NOTES_QUERY = `query OrderNotes($id: ID!, $options: HistoryEntryListOptions) {
  order(id: $id) { id history(options: $options) { items { id isPublic data } } }
}`;
// Vendure keeps an order's notes as ORDER_NOTE history entries among its state changes; the sheet reads only the notes: the newest 100, shown oldest first.
export const ORDER_NOTE_OPTIONS = { take: 100, sort: { createdAt: 'DESC' }, filter: { type: { eq: 'ORDER_NOTE' } } };
/** A note's label: a private (isPublic: false) note, which Vendure never shows the customer, is a staff note (Front desk ruling, 2026-11-21). */
export const noteLabel = (staff: boolean, t: AppT): string => staff ? t('vendurepos.order_notes.staff_note') : t('vendurepos.order_notes.note');

export type OrderNote = { id: string; text: string; staff: boolean };

/** History entries as notes: data.note trimmed; an entry without a non-empty string note is dropped; staff = !isPublic. Order kept. */
export function toOrderNotes(items: readonly { id: string; isPublic: boolean; data: unknown }[]): OrderNote[] {
  return items.flatMap(({ id, isPublic, data }) => {
    const note = data && typeof data === 'object' && 'note' in data ? data.note : undefined;
    const text = typeof note === 'string' ? note.trim() : '';
    return text ? [{ id, text, staff: !isPublic }] : [];
  });
}

/** One Admin API read of the order's notes; throws on HTTP or GraphQL errors; [] when the order is not found (order: null). */
export async function listOrderNotes(context: SyncContext, orderId: string): Promise<OrderNote[]> {
  const response = await fetch(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
    signal: context.signal,
    body: JSON.stringify({ query: ORDER_NOTES_QUERY, variables: { id: orderId, options: ORDER_NOTE_OPTIONS } }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) throw new Error(body.errors[0].message);
  return toOrderNotes(body.data.order === null ? [] : [...body.data.order.history.items].reverse());
}

/** A reload keeps the last successful read for this order, even when the new read fails. */
export function useOrderNotes(session: Session, orderId: string | null, revision = 0): OrderNote[] {
  const [notes, setNotes] = useState<OrderNote[]>([]);
  useEffect(() => { setNotes([]); }, [session, orderId]);
  useEffect(() => {
    if (orderId === null) return;
    const unmount = new AbortController();
    void readWithTimeout(signal => listOrderNotes({ ...sessionContext(session), signal }, orderId), unmount.signal).then(found => {
      if (!unmount.signal.aborted) setNotes(found);
    }, () => {});
    return () => unmount.abort();
  }, [session, orderId, revision]);
  return notes;
}
