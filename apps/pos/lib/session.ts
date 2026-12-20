import { vendureAuth } from '@tallyui/connector-vendure';
import type { StoreSettings, SyncContext } from '@tallyui/core';
import { isFieldName } from './barcode-field';
import type { DeviceCashier } from './device-cashier';

export interface Session {
  /** Absent means password for sessions saved before device keys. */
  kind?: 'password' | 'api-key';
  /** The device key when kind is api-key, stored like the token. */
  apiKey?: string;
  /** The key's name from /tally/v1/info. */
  device?: string;
  /** Server root, as returned by normalizeStoreUrl. */
  url: string;
  /** vendure-token of the channel; absent means the default channel. */
  channelToken?: string;
  barcodeField?: string;
  email: string;
  token: string;
  /** When this cashier signed in (ISO time); absent on sessions saved before it was kept. For display only. */
  signedInAt?: string;
  /** The store's moneyStrategyPrecision at sign-in; absent on sessions saved before A1a. */
  moneyPrecision?: number;
  settings: StoreSettings;
  stock: { trackInventory: boolean; outOfStockThreshold: number };
}

/** The store, channel, barcode field and settings read at sign-in. A new sign-in for the same key keeps the sale and re-reads the capabilities. */
export function sessionKey(session: Session): string {
  return JSON.stringify([session.url, session.channelToken ?? '', session.barcodeField ?? '', session.settings, session.stock]);
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

// localStorage key for the signed-in session; never contains the password.
export const SESSION_KEY = 'vendurepos.session';

const memory = new Map<string, string>();
const memoryStore: KeyValueStore = {
  getItem: (key) => memory.get(key) ?? null,
  setItem: (key, value) => { memory.set(key, value); },
  removeItem: (key) => { memory.delete(key); },
};

export function defaultStore(): KeyValueStore {
  try {
    const store = globalThis.localStorage;
    if (store) {
      store.getItem(SESSION_KEY);
      return store;
    }
  } catch {
    // Native or restricted browser storage uses the shared process-local Map.
  }
  return memoryStore;
}

export function loadSession(store: KeyValueStore = defaultStore()): Session | null {
  try {
    const session = JSON.parse(store.getItem(SESSION_KEY) ?? 'null');
    if (!session || typeof session.url !== 'string' || typeof session.email !== 'string' ||
      typeof session.token !== 'string' ||
      (session.moneyPrecision !== undefined && (!Number.isInteger(session.moneyPrecision) || session.moneyPrecision < 0 || session.moneyPrecision > 8)) ||
      (session.kind !== undefined && session.kind !== 'password' && session.kind !== 'api-key') ||
      (session.kind === 'api-key' && (typeof session.apiKey !== 'string' || !session.apiKey)) ||
      (session.device !== undefined && typeof session.device !== 'string') ||
      (session.barcodeField !== undefined && (typeof session.barcodeField !== 'string' || !isFieldName(session.barcodeField))) ||
      !session.settings || typeof session.settings !== 'object' || Array.isArray(session.settings) ||
      !session.stock || typeof session.stock !== 'object' || Array.isArray(session.stock)) return null;
    return session;
  } catch {
    return null;
  }
}

export function saveSession(session: Session, store: KeyValueStore = defaultStore()): void {
  store.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession(store: KeyValueStore = defaultStore()): void {
  store.removeItem(SESSION_KEY);
}

export function sessionContext(session: Session): SyncContext {
  return {
    connectorId: 'vendure',
    baseUrl: session.url,
    headers: vendureAuth.getHeaders({
      ...(session.kind === 'api-key' ? { kind: 'api-key', api_key: session.apiKey ?? '' } : { kind: 'password', token: session.token }),
      ...(session.channelToken ? { channel_token: session.channelToken } : {}),
    }),
  };
}

/** The identity when the plugin predates device in /tally/v1/info. */
export const DEVICE_KEY_FALLBACK_NAME = 'Device key';

/** Mirrors Vendure's normalizeEmailAddress, but only trims inputs over 1000 characters. */
export function cashierEmailIdentity(email: string): string {
  const trimmed = email.trim();
  return email.length <= 1000 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** A password till uses its signed-in cashier; a device-key till uses its chosen cashier, or the device name. */
export function tillIdentity(session: Session, cashier?: Pick<DeviceCashier, 'identifier'> | null): string {
  if (session.kind !== 'api-key') return cashierEmailIdentity(session.email);
  return cashier ? cashierEmailIdentity(cashier.identifier) : session.device || DEVICE_KEY_FALLBACK_NAME;
}

/** FNV-1a of a store key as 8 hex digits: a stable, filesystem-safe database name part that never holds the key. */
export function storeKeyHash(key: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}
