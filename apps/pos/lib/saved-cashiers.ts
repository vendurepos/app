import type { SyncContext } from '@tallyui/core';
import { defaultStore, type KeyValueStore, type Session } from './session';

/** A cashier who signed in on this device with a password (ADR 0014 §2): never a token or a password. */
export interface SavedCashier { email: string; name?: string; lastSignedInAt: string }
// localStorage key of the saved cashiers, per store and channel; holds emails, names and times only.
export const SAVED_CASHIERS_KEY = 'vendurepos.cashiers';
// localStorage key of the sign-in form's prefill after a hand-over; never a password.
export const HAND_OVER_PREFILL_KEY = 'vendurepos.hand-over';
/** The most cashiers kept per store and channel; the least recently signed in go first. */
export const MAX_SAVED_CASHIERS = 20;

type Place = { url: string; channelToken?: string };
export type HandOverPrefill = Place & { barcodeField?: string; email?: string };
export function cashierStoreKey(place: Place): string {
  return JSON.stringify([place.url, place.channelToken ?? '']);
}
function readPlaces(store: KeyValueStore): Record<string, unknown> {
  try {
    const places = JSON.parse(store.getItem(SAVED_CASHIERS_KEY) ?? 'null');
    return places && typeof places === 'object' && !Array.isArray(places) ? places : {};
  } catch { return {}; }
}
const recentFirst = (left: SavedCashier, right: SavedCashier) => right.lastSignedInAt.localeCompare(left.lastSignedInAt);
function entries(value: unknown): SavedCashier[] {
  if (!Array.isArray(value)) return [];
  return value.filter(entry => typeof entry?.email === 'string' && entry.email.length && typeof entry.lastSignedInAt === 'string' &&
    (entry.name === undefined || typeof entry.name === 'string')).map(({ email, lastSignedInAt, name }) =>
    ({ email, lastSignedInAt, ...(name === undefined ? {} : { name }) }));
}
export function savedCashiers(place: Place, store: KeyValueStore = defaultStore()): SavedCashier[] {
  return entries(readPlaces(store)[cashierStoreKey(place)]).sort(recentFirst);
}
export function recordCashier(session: Session, now: Date, store: KeyValueStore = defaultStore()): void {
  if (session.kind !== 'api-key') recordCheckedCashier(session, session.email, '', now, store);
}
/** ADR 0014 §2: a cashier whose own password a device-key till checked joins this device's list, like a password sign-in. */
export function recordCheckedCashier(place: Place, identifier: string, name: string, now: Date, store: KeyValueStore = defaultStore()): void {
  const email = identifier.trim();
  if (!email) return;
  const places = readPlaces(store), key = cashierStoreKey(place);
  const list = entries(places[key]);
  const matches = (entry: SavedCashier) => entry.email.trim().toLowerCase() === email.toLowerCase();
  const next = { email, name: name.trim() || list.find(matches)?.name, lastSignedInAt: now.toISOString() };
  places[key] = [next, ...list.filter(entry => !matches(entry))].sort(recentFirst).slice(0, MAX_SAVED_CASHIERS);
  try { store.setItem(SAVED_CASHIERS_KEY, JSON.stringify(places)); } catch { return; }
}
export function nameCashier(place: Place, email: string, name: string, store: KeyValueStore = defaultStore()): void {
  if (!name.trim()) return;
  const places = readPlaces(store), key = cashierStoreKey(place);
  const list = entries(places[key]);
  const entry = list.find(cashier => cashier.email.trim().toLowerCase() === email.trim().toLowerCase());
  if (!entry) return;
  entry.name = name.trim();
  places[key] = list;
  try { store.setItem(SAVED_CASHIERS_KEY, JSON.stringify(places)); } catch { return; }
}
/** Forgets a cashier on this device for this store and channel only. */
export function forgetCashier(place: Place, email: string, store: KeyValueStore = defaultStore()): void {
  const places = readPlaces(store), key = cashierStoreKey(place);
  const list = entries(places[key]);
  const remaining = list.filter(entry => entry.email.trim().toLowerCase() !== email.trim().toLowerCase());
  if (remaining.length === list.length) return;
  if (remaining.length) places[key] = remaining;
  else delete places[key];
  try {
    if (Object.keys(places).length) store.setItem(SAVED_CASHIERS_KEY, JSON.stringify(places));
    else store.removeItem(SAVED_CASHIERS_KEY);
  } catch { return; }
}
/** A store reset (#836) forgets every cashier saved for that store and channel. */
export function clearSavedCashiers(place: Place, store: KeyValueStore = defaultStore()): void {
  const places = readPlaces(store), key = cashierStoreKey(place);
  if (!(key in places)) return;
  delete places[key];
  try {
    if (Object.keys(places).length) store.setItem(SAVED_CASHIERS_KEY, JSON.stringify(places));
    else store.removeItem(SAVED_CASHIERS_KEY);
  } catch { return; }
}
export async function administratorName(context: SyncContext): Promise<string | undefined> {
  try {
    const query = 'query TillAdministrator { activeAdministrator { firstName lastName } }';
    const response = await fetch(`${context.baseUrl}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
      signal: context.signal, body: JSON.stringify({ query }) });
    if (!response.ok) return undefined;
    const body = await response.json();
    if (body?.errors?.length || !body?.data?.activeAdministrator) return undefined;
    const { firstName, lastName } = body.data.activeAdministrator;
    return `${typeof firstName === 'string' ? firstName : ''} ${typeof lastName === 'string' ? lastName : ''}`.trim() || undefined;
  } catch { return undefined; }
}
export function saveHandOverPrefill({ url, channelToken, barcodeField, email }: HandOverPrefill, store: KeyValueStore = defaultStore()): void {
  try { store.setItem(HAND_OVER_PREFILL_KEY, JSON.stringify({ url, channelToken, barcodeField, email })); } catch { return; }
}
export function loadHandOverPrefill(store: KeyValueStore = defaultStore()): HandOverPrefill | null {
  try {
    const value = JSON.parse(store.getItem(HAND_OVER_PREFILL_KEY) ?? 'null');
    if (typeof value?.url !== 'string' || !value.url) return null;
    const prefill: HandOverPrefill = { url: value.url };
    for (const key of ['channelToken', 'barcodeField', 'email'] as const) {
      if (typeof value[key] === 'string') prefill[key] = value[key];
    }
    return prefill;
  } catch { return null; }
}
export function clearHandOverPrefill(store: KeyValueStore = defaultStore()): void {
  try { store.removeItem(HAND_OVER_PREFILL_KEY); } catch { return; }
}
