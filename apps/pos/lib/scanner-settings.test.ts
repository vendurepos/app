import { beforeEach, expect, it, vi } from 'vitest';
import {
  loadScannerKeyGapMs, saveScannerKeyGapMs, SCANNER_KEY_GAP_KEY,
  loadScannerMinLength, saveScannerMinLength, SCANNER_MIN_LENGTH_KEY,
  loadScannerAffixes, saveScannerAffixes, stripScanAffixes, loadScanSounds, saveScanSounds,
  SCANNER_PREFIX_KEY, SCANNER_SUFFIX_KEY, SCAN_SOUNDS_KEY,
  CAMERA_PANEL_HEIGHT_KEY, loadCameraPanelHeight, saveCameraPanelHeight,
} from './scanner-settings';
import type { KeyValueStore } from './session';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));

let store: KeyValueStore;
beforeEach(() => {
  const data = new Map<string, string>();
  store = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
});

it('uses a stored key gap in range and defaults to 24 ms when missing or invalid', () => {
  expect(loadScannerKeyGapMs(store)).toBe(24);
  store.setItem(SCANNER_KEY_GAP_KEY, '40');
  expect(loadScannerKeyGapMs(store)).toBe(40);
  for (const value of ['9', '51', '24.5', 'abc', '']) {
    store.setItem(SCANNER_KEY_GAP_KEY, value);
    expect(loadScannerKeyGapMs(store)).toBe(24);
  }
});

it('stores both key gap limits and leaves the stored gap alone on an invalid save', () => {
  for (const value of [10, 50]) {
    expect(saveScannerKeyGapMs(value, store)).toBe(true);
    expect(store.getItem(SCANNER_KEY_GAP_KEY)).toBe(String(value));
  }
  for (const value of [9, 51, 30.5]) {
    expect(saveScannerKeyGapMs(value, store)).toBe(false);
    expect(store.getItem(SCANNER_KEY_GAP_KEY)).toBe('50');
  }
});

it('nothing stored: the default 8', () => {
  expect(loadScannerMinLength(store)).toBe(8);
});

it('a stored whole number in range is used', () => {
  store.setItem(SCANNER_MIN_LENGTH_KEY, '5');
  expect(loadScannerMinLength(store)).toBe(5);
});

it('out of range, not whole or not a number falls back to 8', () => {
  for (const value of ['3', '33', '5.5', 'abc', '']) {
    store.setItem(SCANNER_MIN_LENGTH_KEY, value);
    expect(loadScannerMinLength(store)).toBe(8);
  }
});

it('save stores a valid value and refuses an invalid one', () => {
  expect(saveScannerMinLength(6, store)).toBe(true);
  expect(loadScannerMinLength(store)).toBe(6);
  expect(saveScannerMinLength(2, store)).toBe(false);
  expect(loadScannerMinLength(store)).toBe(6);
  expect(saveScannerMinLength(4.5, store)).toBe(false);
  expect(loadScannerMinLength(store)).toBe(6);
});

it('strips the stored prefix and suffix from a scan', () => {
  saveScannerAffixes({ prefix: '*', suffix: '#' }, store);
  expect(stripScanAffixes('*2000000000015#', loadScannerAffixes(store))).toBe('2000000000015');
});

it('leaves a scan without the prefix or suffix as it is', () => {
  expect(stripScanAffixes('20*000#0000015', { prefix: '*', suffix: '#' })).toBe('20*000#0000015');
});

it('strips a prefix and suffix of more than one character', () => {
  expect(stripScanAffixes(']C12000000000015%%', { prefix: ']C1', suffix: '%%' })).toBe('2000000000015');
});

it('with no prefix or suffix every scan is unchanged', () => {
  for (const code of ['', '2000000000015', '*2000000000015#', ' AbC ']) {
    expect(stripScanAffixes(code, { prefix: '', suffix: '' })).toBe(code);
  }
});

it('a scan that is only the prefix and suffix strips to nothing', () => {
  expect(stripScanAffixes('*#', { prefix: '*', suffix: '#' })).toBe('');
});

it('no prefix, no suffix and no sounds by default', () => {
  expect(loadScannerAffixes(store)).toEqual({ prefix: '', suffix: '' });
  expect(loadScanSounds(store)).toBe(false);
});

it('saves and loads the prefix and suffix, and an empty one is removed', () => {
  saveScannerAffixes({ prefix: '*', suffix: '#' }, store);
  expect(loadScannerAffixes(store)).toEqual({ prefix: '*', suffix: '#' });
  saveScannerAffixes({ prefix: '', suffix: '#' }, store);
  expect(store.getItem(SCANNER_PREFIX_KEY)).toBeNull();
  expect(loadScannerAffixes(store)).toEqual({ prefix: '', suffix: '#' });
  saveScannerAffixes({ prefix: '*', suffix: '' }, store);
  expect(store.getItem(SCANNER_SUFFIX_KEY)).toBeNull();
  expect(loadScannerAffixes(store)).toEqual({ prefix: '*', suffix: '' });
});

it('saves and loads scan sounds', () => {
  saveScanSounds(true, store);
  expect(store.getItem(SCAN_SOUNDS_KEY)).toBe('1');
  expect(loadScanSounds(store)).toBe(true);
  saveScanSounds(false, store);
  expect(loadScanSounds(store)).toBe(false);
  store.setItem(SCAN_SOUNDS_KEY, 'true');
  expect(loadScanSounds(store)).toBe(false);
});

it('camera panel height: nothing stored, out of range or not a number is undefined; a stored height in range is used', () => {
  expect(loadCameraPanelHeight(store)).toBeUndefined();
  for (const value of ['95', '481', '176.5', 'abc', '', 'NaN', 'Infinity']) {
    store.setItem(CAMERA_PANEL_HEIGHT_KEY, value);
    expect(loadCameraPanelHeight(store)).toBeUndefined();
  }
  for (const height of [96, 176, 480]) {
    store.setItem(CAMERA_PANEL_HEIGHT_KEY, String(height));
    expect(loadCameraPanelHeight(store)).toBe(height);
  }
});

it('camera panel height: save rounds and stores in range, ignores out of range', () => {
  for (const [height, stored] of [[95.6, '96'], [176.5, '177'], [480.4, '480']]) {
    saveCameraPanelHeight(Number(height), store);
    expect(store.getItem(CAMERA_PANEL_HEIGHT_KEY)).toBe(stored);
  }
  for (const height of [95.4, 480.5, NaN, Infinity, -Infinity]) {
    saveCameraPanelHeight(height, store);
    expect(store.getItem(CAMERA_PANEL_HEIGHT_KEY)).toBe('480');
  }
});
