import type { PaymentDriverRegistry } from '@tallyui/pos';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { AppT } from './app-strings';
import { STRIPE_TERMINAL_PROVIDER } from './payment-drivers';
import { defaultStore, sessionContext, type KeyValueStore, type Session } from './session';

export const CARD_READER_KEY = 'vendurepos.till.cardReader';
/** One timer covers the request and the body read. */
export const CARD_READERS_TIMEOUT_MS = 15_000;

/** This till's remembered reader. */
export interface ChosenCardReader { id: string; label: string }
/** One of the store's readers, as the plugin lists them. */
export interface ListedCardReader { id: string; label: string | null; status: 'online' | 'offline' | null }

type StoreSession = Pick<Session, 'url' | 'channelToken'>;
const readerKey = (session: StoreSession) => `${CARD_READER_KEY}:${session.url}|${session.channelToken ?? ''}`;
const listeners = new Set<() => void>();

function parseReader(raw: string | null): ChosenCardReader | null {
  if (raw === null) return null;
  try {
    const reader = JSON.parse(raw);
    return typeof reader?.id === 'string' && reader.id.length > 0 && typeof reader.label === 'string'
      ? { id: reader.id, label: reader.label } : null;
  } catch { return null; }
}

export function loadCardReader(session: StoreSession, store: KeyValueStore = defaultStore()): ChosenCardReader | null {
  return parseReader(store.getItem(readerKey(session)));
}

export function saveCardReader(session: StoreSession, reader: ChosenCardReader | null, store: KeyValueStore = defaultStore()): void {
  const key = readerKey(session);
  if (reader === null) store.removeItem(key);
  else store.setItem(key, JSON.stringify({ id: reader.id, label: reader.label }));
  listeners.forEach((listener) => listener());
}

export function subscribeCardReader(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The remembered reader, re-read when saveCardReader runs (useSyncExternalStore). */
export function useCardReader(session: Session): ChosenCardReader | null {
  const raw = useSyncExternalStore(subscribeCardReader, () => defaultStore().getItem(readerKey(session)));
  return useMemo(() => parseReader(raw), [raw]);
}

export type CardReadersAnswer = { ok: true; readers: ListedCardReader[] } | { ok: false; message: string | null };
/** Every server method's readers, in method order, deduped by id (first wins). */
export async function fetchCardReaders(session: Session, methodIds: readonly string[]): Promise<CardReadersAnswer> {
  const readers = new Map<string, ListedCardReader>();
  for (const methodId of methodIds) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CARD_READERS_TIMEOUT_MS);
    try {
      const response = await fetch(`${session.url}/tally/v1/terminal/readers`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sessionContext(session).headers }, body: JSON.stringify({ methodId }), signal: controller.signal });
      const body = await response.json();
      if (!response.ok) return { ok: false, message: typeof body?.message === 'string' ? body.message : null };
      if (response.status !== 200 || !Array.isArray(body?.readers)) return { ok: false, message: null };
      for (const reader of body.readers) {
        if (typeof reader?.id !== 'string' || !reader.id.length || readers.has(reader.id)) continue;
        readers.set(reader.id, { id: reader.id, label: typeof reader.label === 'string' && reader.label.length ? reader.label : null,
          status: reader.status === 'online' || reader.status === 'offline' ? reader.status : null });
      }
    } catch { return { ok: false, message: null }; }
    finally { clearTimeout(timer); }
  }
  return { ok: true, readers: [...readers.values()] };
}

export interface CardReaderChoice { id: string | null; label: string; status: string | null }
/** The radio rows: the no-reader row first, then the listed readers, then the remembered one if the store did not list it. */
export function readerChoices(listed: readonly ListedCardReader[] | null, chosen: ChosenCardReader | null, t: AppT): CardReaderChoice[] {
  const rows: CardReaderChoice[] = [{ id: null, label: t('vendurepos.card_readers.none'), status: null }];
  for (const reader of listed ?? []) rows.push({ id: reader.id, label: reader.label ?? reader.id,
    status: reader.status === 'online' ? t('vendurepos.card_readers.online') : reader.status === 'offline' ? t('vendurepos.card_readers.offline') : null });
  if (chosen && !listed?.some((reader) => reader.id === chosen.id)) rows.push({ ...chosen, status: listed === null ? null : t('vendurepos.card_readers.not_listed') });
  return rows;
}

/** Makes the Stripe driver hold exactly `chosen`. */
export function syncCardReader(drivers: PaymentDriverRegistry, chosen: ChosenCardReader | null): void {
  const driver = drivers.get(STRIPE_TERMINAL_PROVIDER);
  if (!driver) return;
  const held = driver.status$.get();
  if (chosen) {
    if (held.connection === 'connected' && held.reader?.id === chosen.id) return;
    void driver.connect?.({ id: chosen.id, label: chosen.label, transport: 'network' }, null);
  } else if (held.connection !== 'disconnected') void driver.disconnect?.();
}

/** Runs syncCardReader on mount and whenever the registry or the remembered reader changes. */
export function useCardReaderConnection(drivers: PaymentDriverRegistry, session: Session): void {
  const chosen = useCardReader(session);
  const latest = useRef(chosen); latest.current = chosen;
  useEffect(() => syncCardReader(drivers, latest.current), [drivers, chosen?.id, chosen?.label]);
}
