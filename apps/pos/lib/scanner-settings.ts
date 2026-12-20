import { defaultStore, type KeyValueStore } from './session';
import { WEDGE_KEY_GAP_MS, WEDGE_MIN_LENGTH } from './use-wedge-scanner';

export const SCANNER_KEY_GAP_KEY = 'vendurepos.scanner.keyGapMs';
/** The key-timing setting's allowed range, in ms. Above 50 a fast typist's amount could pass for a scan. */
export const SCANNER_KEY_GAP_RANGE = { min: 10, max: 50 } as const;

/** The stored key timing for this till, or WEDGE_KEY_GAP_MS when none or invalid. */
export function loadScannerKeyGapMs(store: KeyValueStore = defaultStore()): number {
  const value = Number(store.getItem(SCANNER_KEY_GAP_KEY));
  return Number.isInteger(value) && value >= SCANNER_KEY_GAP_RANGE.min && value <= SCANNER_KEY_GAP_RANGE.max
    ? value : WEDGE_KEY_GAP_MS;
}

/** Stores it if valid and returns true; returns false and stores nothing otherwise. */
export function saveScannerKeyGapMs(value: number, store: KeyValueStore = defaultStore()): boolean {
  if (!Number.isInteger(value) || value < SCANNER_KEY_GAP_RANGE.min || value > SCANNER_KEY_GAP_RANGE.max) return false;
  store.setItem(SCANNER_KEY_GAP_KEY, String(value));
  return true;
}

export const SCANNER_MIN_LENGTH_KEY = 'vendurepos.scanner.minLength';
/** The shortest-barcode setting's allowed range, in characters. */
export const SCANNER_MIN_LENGTH_RANGE = { min: 4, max: 32 } as const;

/** The stored shortest scan for this till, or WEDGE_MIN_LENGTH when none or invalid (not a whole number in range). */
export function loadScannerMinLength(store: KeyValueStore = defaultStore()): number {
  const value = Number(store.getItem(SCANNER_MIN_LENGTH_KEY));
  return Number.isInteger(value) && value >= SCANNER_MIN_LENGTH_RANGE.min && value <= SCANNER_MIN_LENGTH_RANGE.max
    ? value : WEDGE_MIN_LENGTH;
}

/** Stores it if valid and returns true; returns false and stores nothing otherwise. */
export function saveScannerMinLength(value: number, store: KeyValueStore = defaultStore()): boolean {
  if (!Number.isInteger(value) || value < SCANNER_MIN_LENGTH_RANGE.min || value > SCANNER_MIN_LENGTH_RANGE.max) return false;
  store.setItem(SCANNER_MIN_LENGTH_KEY, String(value));
  return true;
}

export const SCANNER_PREFIX_KEY = 'vendurepos.scanner.prefix';
export const SCANNER_SUFFIX_KEY = 'vendurepos.scanner.suffix';
export const SCAN_SOUNDS_KEY = 'vendurepos.scanner.sounds';
export interface ScanAffixes { prefix: string; suffix: string }

/** The stored prefix and suffix, each '' when none. */
export function loadScannerAffixes(store: KeyValueStore = defaultStore()): ScanAffixes {
  return { prefix: store.getItem(SCANNER_PREFIX_KEY) ?? '', suffix: store.getItem(SCANNER_SUFFIX_KEY) ?? '' };
}
/** Stores each; an empty one is removed. */
export function saveScannerAffixes({ prefix, suffix }: ScanAffixes, store: KeyValueStore = defaultStore()): void {
  for (const [key, value] of [[SCANNER_PREFIX_KEY, prefix], [SCANNER_SUFFIX_KEY, suffix]]) {
    if (value) store.setItem(key, value); else store.removeItem(key);
  }
}
/** Off unless stored on ('1'). */
export function loadScanSounds(store: KeyValueStore = defaultStore()): boolean {
  return store.getItem(SCAN_SOUNDS_KEY) === '1';
}
export function saveScanSounds(on: boolean, store: KeyValueStore = defaultStore()): void {
  store.setItem(SCAN_SOUNDS_KEY, on ? '1' : '0');
}

export const CAMERA_PANEL_HEIGHT_KEY = 'vendurepos.scanner.cameraHeight';
/** The camera panel height setting's allowed range. */
const CAMERA_PANEL_HEIGHT_RANGE = { min: 96, max: 480 } as const;
/** The camera panel's last height (v2 keeps it): a stored whole number in 96..480, else undefined (the panel's default). */
export function loadCameraPanelHeight(store: KeyValueStore = defaultStore()): number | undefined {
  const value = Number(store.getItem(CAMERA_PANEL_HEIGHT_KEY));
  return Number.isInteger(value) && value >= CAMERA_PANEL_HEIGHT_RANGE.min && value <= CAMERA_PANEL_HEIGHT_RANGE.max ? value : undefined;
}
/** Stores Math.round(height) when that is in 96..480; anything else is ignored. */
export function saveCameraPanelHeight(height: number, store: KeyValueStore = defaultStore()): void {
  const rounded = Math.round(height);
  if (rounded >= CAMERA_PANEL_HEIGHT_RANGE.min && rounded <= CAMERA_PANEL_HEIGHT_RANGE.max) store.setItem(CAMERA_PANEL_HEIGHT_KEY, String(rounded));
}

/** Takes the prefix off the start and the suffix off what is left's end, each only when it matches exactly. */
export function stripScanAffixes(code: string, { prefix, suffix }: ScanAffixes): string {
  if (prefix && code.startsWith(prefix)) code = code.slice(prefix.length);
  if (suffix && code.endsWith(suffix)) code = code.slice(0, -suffix.length);
  return code;
}
