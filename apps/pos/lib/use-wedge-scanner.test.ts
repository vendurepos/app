// @vitest-environment happy-dom
import { useEffect } from 'react';
import { useWedgeRule } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  saveScannerKeyGapMs, SCANNER_KEY_GAP_KEY,
  saveScannerMinLength, SCANNER_MIN_LENGTH_KEY, saveScannerAffixes, saveScanSounds,
  SCANNER_PREFIX_KEY, SCANNER_SUFFIX_KEY, SCAN_SOUNDS_KEY,
} from './scanner-settings';
import { playScanSound } from './scan-sound';
import { defaultStore } from './session';
import { afterHeldKeys, useWedgeScanner, WEDGE_KEY_GAP_MS, WEDGE_MIN_LENGTH } from './use-wedge-scanner';

// The hook runs outside a component here: its effects run at once, and each one's cleanup is kept for unmount().
vi.mock('react', async (importActual) => ({
  ...await importActual<typeof import('react')>(),
  useEffect: vi.fn(), useRef: (current: unknown) => ({ current }),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/pos', () => ({ useWedgeRule: vi.fn() }));
vi.mock('./scan-sound', () => ({ playScanSound: vi.fn() }));

// The dev store's mug barcode (dev/vendure-store/README.md).
const CODE = '2000000000015';
// A wedge's keys arrive a few ms apart.
const WEDGE_GAP_MS = 5;
const onScan = vi.fn();
// Enters that got past the listener to the focused element.
const enters = vi.fn();
let cleanups: (() => void)[];

function unmount() {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

beforeEach(() => {
  vi.useFakeTimers();
  onScan.mockClear();
  vi.mocked(useWedgeRule).mockClear();
  vi.mocked(playScanSound).mockClear();
  enters.mockClear();
  cleanups = [];
  vi.mocked(useEffect).mockImplementation((effect) => { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); });
  document.body.addEventListener('keydown', (event) => { if (event.key === 'Enter') enters(); });
  useWedgeScanner(onScan);
});

afterEach(() => {
  unmount();
  defaultStore().removeItem(SCANNER_KEY_GAP_KEY);
  defaultStore().removeItem(SCANNER_MIN_LENGTH_KEY);
  document.body.replaceWith(document.createElement('body'));
  vi.useRealTimers();
});

/** Types `keys` then Enter (unless `enter` is false) at `target`, `gapMs` apart, as a keyboard or a wedge would. */
function type(keys: string, gapMs: number, target: Element = document.body, enter = true) {
  for (const key of enter ? [...keys, 'Enter'] : keys) {
    vi.advanceTimersByTime(gapMs);
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    // happy-dom has no default action: a key not prevented types into an input, at its end, as the browser would.
    if (target.dispatchEvent(event) && key.length === 1 && target instanceof HTMLInputElement) target.value += key;
  }
}

/** Presses one key at `target`; a Backspace not prevented deletes before the caret, as the browser would. */
function press(key: string, target: HTMLInputElement, gapMs = WEDGE_GAP_MS) {
  vi.advanceTimersByTime(gapMs);
  if (!target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) || key !== 'Backspace') return;
  const caret = target.selectionStart ?? target.value.length;
  target.value = target.value.slice(0, caret - 1) + target.value.slice(caret);
}

/** A money field as react-native-web renders TallyUI's amount inputs (keyboardType="decimal-pad"). */
function moneyInput(value: string) {
  const input = document.body.appendChild(document.createElement('input'));
  input.setAttribute('inputmode', 'decimal');
  input.value = value;
  return input;
}

it("gives TallyUI an every-gap rule that reads the till's current gap and shortest scan", () => {
  const rule = vi.mocked(useWedgeRule).mock.calls[0][0];
  expect(rule.gapRule).toBe('every');
  expect(rule.threshold).toBe(WEDGE_KEY_GAP_MS);
  expect(rule.minChars).toBe(WEDGE_MIN_LENGTH);
  saveScannerKeyGapMs(12);
  saveScannerMinLength(5);
  expect(rule.threshold).toBe(12);
  expect(rule.minChars).toBe(5);
});

it("enables TallyUI's rule only while the listener is active", () => {
  expect(vi.mocked(useWedgeRule).mock.calls[0][0].enabled).toBe(true);
  unmount();
  useWedgeScanner(onScan, false);
  expect(vi.mocked(useWedgeRule).mock.calls[1][0].enabled).toBe(false);
});

it('takes a scanner-fast burst ended by Enter as a scan, and its Enter goes no further', () => {
  type(CODE, WEDGE_GAP_MS);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
});

it('takes keys 30 ms apart as typing by default and as a scan after saving 40 ms on the same hook', () => {
  type(CODE, 30);
  expect(onScan).not.toHaveBeenCalled();
  saveScannerKeyGapMs(40);
  type(CODE, 30);
  expect(onScan.mock.calls).toEqual([[CODE]]);
});

it('a slow key after an unfinished burst picks up a gap saved meanwhile', () => {
  type('12', WEDGE_GAP_MS, document.body, false);
  saveScannerKeyGapMs(40);
  vi.advanceTimersByTime(100);
  type(CODE, 30);
  expect(onScan.mock.calls).toEqual([[CODE]]);
});

it.each([[40, 40], [10, 15]])('with a %i ms gap, keys %i ms apart are typing', (gap, interval) => {
  saveScannerKeyGapMs(gap);
  type(CODE, interval);
  expect(onScan).not.toHaveBeenCalled();
  expect(enters).toHaveBeenCalledTimes(1);
});

it('keeps the same gap through a burst even if the setting changes', () => {
  saveScannerKeyGapMs(40);
  type(CODE.slice(0, 4), 30, document.body, false);
  saveScannerKeyGapMs(10);
  type(CODE.slice(4), 30);
  expect(onScan.mock.calls).toEqual([[CODE]]);
});

it('with a 40 ms gap, a scan 30 ms apart never changes a money field', () => {
  saveScannerKeyGapMs(40);
  const counted = moneyInput('100.00');
  const inputs = vi.fn();
  counted.addEventListener('input', inputs);
  type(CODE, 30, counted);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(counted.value).toBe('100.00');
  expect(inputs).not.toHaveBeenCalled();
});

it('holds two keys 30 ms apart in a money field until the 40 ms gap passes', () => {
  saveScannerKeyGapMs(40);
  const counted = moneyInput('');
  type('12', 30, counted, false);
  const last = performance.now();
  vi.advanceTimersByTime(30);
  expect(counted.value).toBe('');
  vi.advanceTimersToNextTimer();
  expect(performance.now() - last).toBe(40);
  vi.runOnlyPendingTimers();
  expect(counted.value).toBe('12');
});

it('leaves typing at the threshold alone, Enter included', () => {
  type(CODE, WEDGE_KEY_GAP_MS);
  expect(onScan).not.toHaveBeenCalled();
  expect(enters).toHaveBeenCalledTimes(1);
});

it('leaves keys typed into an input to the input, however fast: 12 then Enter in a quantity is not a scan', () => {
  const input = document.body.appendChild(document.createElement('input'));
  type('12', WEDGE_GAP_MS, input);
  type(CODE, WEDGE_GAP_MS, input);
  expect(onScan).not.toHaveBeenCalled();
  expect(enters).toHaveBeenCalledTimes(2);
});

it('leaves a fast burst shorter than the minimum alone', () => {
  type(CODE.slice(0, WEDGE_MIN_LENGTH - 1), WEDGE_GAP_MS);
  expect(onScan).not.toHaveBeenCalled();
});

/** A focused role="button", as react-native-web renders a Pressable, and the keys that reached it (bubble). */
function focusedControl() {
  const control = document.body.appendChild(document.createElement('div'));
  control.tabIndex = 0;
  control.setAttribute('role', 'button');
  control.focus();
  const seen: KeyboardEvent[] = [];
  control.addEventListener('keydown', (event) => seen.push(event));
  control.addEventListener('keyup', (event) => seen.push(event));
  return { control, seen };
}

/** Presses and releases each of `keys` at `target`, `gapMs` before each keydown, as a keyboard or a wedge would. */
function keyPresses(keys: string[], gapMs: number, target: Element) {
  for (const key of keys) {
    vi.advanceTimersByTime(gapMs);
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
  }
}

it('a scanned space presses no focused control: only the first key of the burst reaches it, keydown and keyup', () => {
  const { control, seen } = focusedControl();
  keyPresses([...'TALLY 0001'], WEDGE_GAP_MS, control);
  // The scan's Enter as a keydown alone: its keyup is not the scan's to stop.
  type('', WEDGE_GAP_MS, control);
  expect(onScan.mock.calls).toEqual([['TALLY 0001']]);
  expect(seen.map((event) => [event.type, event.key])).toEqual([['keydown', 'T'], ['keyup', 'T']]);
  expect(seen.some((event) => event.key === ' ')).toBe(false);
});

it('a space at human speed still presses the focused control', () => {
  const { control, seen } = focusedControl();
  keyPresses(['a', ' '], 100, control);
  expect(seen.map((event) => [event.type, event.key])).toEqual([
    ['keydown', 'a'], ['keyup', 'a'], ['keydown', ' '], ['keyup', ' '],
  ]);
  expect(seen.some((event) => event.defaultPrevented)).toBe(false);
});

it('an inactive scanner lets every key of a fast burst reach the focused control', () => {
  unmount();
  useWedgeScanner(onScan, false);
  const { control, seen } = focusedControl();
  keyPresses([...'TALLY 0001'], WEDGE_GAP_MS, control);
  expect(seen.filter((event) => event.type === 'keydown')).toHaveLength(10);
  expect(seen.filter((event) => event.type === 'keyup')).toHaveLength(10);
  expect(seen.some((event) => event.defaultPrevented)).toBe(false);
});

it('a held key\'s auto-repeat is not a scan key: a held Space still ends its press with its keyup', () => {
  const { control, seen } = focusedControl();
  vi.advanceTimersByTime(100);
  control.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  for (let i = 0; i < 3; i++) {
    vi.advanceTimersByTime(10);
    control.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true, cancelable: true }));
  }
  control.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true, cancelable: true }));
  expect(seen.map((event) => [event.type, event.key])).toEqual([
    ['keydown', ' '], ['keydown', ' '], ['keydown', ' '], ['keydown', ' '], ['keyup', ' '],
  ]);
  expect(seen.some((event) => event.defaultPrevented)).toBe(false);
});

it('a scan key whose keyup never came does not swallow a later typed key\'s keyup', () => {
  const { control, seen } = focusedControl();
  for (const key of 'TALLY 0001') {
    vi.advanceTimersByTime(WEDGE_GAP_MS);
    control.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }
  vi.advanceTimersByTime(100);
  keyPresses([' '], 100, control);
  const last = seen[seen.length - 1];
  expect([last.type, last.key]).toEqual(['keyup', ' ']);
  expect(last.defaultPrevented).toBe(false);
});

it('keys typed into a text field are not stopped, however fast', () => {
  const input = document.body.appendChild(document.createElement('input'));
  input.focus();
  const seen: KeyboardEvent[] = [];
  input.addEventListener('keydown', (event) => seen.push(event));
  input.addEventListener('keyup', (event) => seen.push(event));
  keyPresses([...'A B'], WEDGE_GAP_MS, input);
  expect(seen.map((event) => [event.type, event.key])).toEqual([
    ['keydown', 'A'], ['keyup', 'A'], ['keydown', ' '], ['keyup', ' '], ['keydown', 'B'], ['keyup', 'B'],
  ]);
  expect(seen.some((event) => event.defaultPrevented)).toBe(false);
});

it("reads the till's shortest scan at each Enter: with 5 stored, a fast 5-key burst is a scan", () => {
  type('12345', WEDGE_GAP_MS);
  expect(onScan).not.toHaveBeenCalled();
  expect(saveScannerMinLength(5)).toBe(true);
  try {
    type('12345', WEDGE_GAP_MS);
    expect(onScan.mock.calls).toEqual([['12345']]);
  } finally {
    defaultStore().removeItem(SCANNER_MIN_LENGTH_KEY);
  }
});

it('stops listening once unmounted', () => {
  unmount();
  type(CODE, WEDGE_GAP_MS);
  expect(onScan).not.toHaveBeenCalled();
  expect(enters).toHaveBeenCalledTimes(1);
});

it('takes a scanner-fast burst into a money field as a scan, and not one of its keys reaches the field', () => {
  const counted = moneyInput('100.00');
  const inputs = vi.fn();
  counted.addEventListener('input', () => inputs(counted.value));
  type('400638133393', WEDGE_GAP_MS, counted);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([['400638133393']]);
  expect(counted.value).toBe('100.00');
  // Not even the first key: the field's onChangeText would have acted on it (a cash payment, the tile counts).
  expect(inputs).not.toHaveBeenCalled();
  expect(enters).not.toHaveBeenCalled();
});

it('a scan in a quantity field leaves the quantity unchanged and prevents Enter', () => {
  const input = moneyInput('8');
  input.setAttribute('inputmode', 'numeric');
  input.focus();
  type(CODE, WEDGE_GAP_MS, input, false);
  vi.advanceTimersByTime(WEDGE_GAP_MS);
  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  input.dispatchEvent(enter);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(input.value).toBe('8');
  expect(enter.defaultPrevented).toBe(true);
});

it('typing 12 at human speed in a quantity field keeps the digits and lets Enter through', () => {
  const input = moneyInput('');
  input.setAttribute('inputmode', 'numeric');
  input.focus();
  type('12', 150, input, false);
  vi.advanceTimersByTime(150);
  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  input.dispatchEvent(enter);
  expect(input.value).toBe('12');
  expect(enter.defaultPrevented).toBe(false);
  expect(onScan).not.toHaveBeenCalled();
});

it('a press in the middle of a scan leaves a money field as it was, and the scan still scans', () => {
  const input = moneyInput('8.00');
  type(CODE.slice(0, 4), WEDGE_GAP_MS, input, false);
  input.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  type(CODE.slice(4), WEDGE_GAP_MS, input);
  expect(input.value).toBe('8.00');
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
});

it('a scan whose focus moves from a money field to a button is still a scan', () => {
  const input = moneyInput('8.00');
  const button = document.body.appendChild(document.createElement('button'));
  const inputs = vi.fn();
  input.addEventListener('input', inputs);
  type('400638', WEDGE_GAP_MS, input, false);
  type('133393', WEDGE_GAP_MS, button);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([['400638133393']]);
  expect(input.value).toBe('8.00');
  expect(inputs).not.toHaveBeenCalled();
  expect(enters).not.toHaveBeenCalled();
});

it('a scan whose focus moves from a button into a money field is still a scan', () => {
  const input = moneyInput('8.00');
  const button = document.body.appendChild(document.createElement('button'));
  const inputs = vi.fn();
  input.addEventListener('input', inputs);
  type('400638', WEDGE_GAP_MS, button, false);
  type('133393', WEDGE_GAP_MS, input);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([['400638133393']]);
  expect(input.value).toBe('8.00');
  expect(inputs).not.toHaveBeenCalled();
  expect(enters).not.toHaveBeenCalled();
});

it('a scan whose focus moves from one money field to another changes neither', () => {
  const first = moneyInput('8.00');
  const second = moneyInput('5.00');
  const inputs = vi.fn();
  first.addEventListener('input', inputs);
  second.addEventListener('input', inputs);
  type('400638', WEDGE_GAP_MS, first, false);
  type('133393', WEDGE_GAP_MS, second);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([['400638133393']]);
  expect(first.value).toBe('8.00');
  expect(second.value).toBe('5.00');
  expect(inputs).not.toHaveBeenCalled();
  expect(enters).not.toHaveBeenCalled();
});

it('a scan whose focus moves from the payment keypad into a money field changes neither', () => {
  const { button, value } = keypad();
  const input = moneyInput('8.00');
  const inputs = vi.fn();
  input.addEventListener('input', inputs);
  type(CODE.slice(0, 6), WEDGE_GAP_MS, button, false);
  type(CODE.slice(6), WEDGE_GAP_MS, input);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(value()).toBe('');
  expect(input.value).toBe('8.00');
  expect(inputs).not.toHaveBeenCalled();
  expect(enters).not.toHaveBeenCalled();
});

it('digits held in a money field still go in when the focus moves and no scan follows', () => {
  const input = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type('12', WEDGE_GAP_MS, input, false);
  type('3', WEDGE_GAP_MS, button, false);
  vi.advanceTimersByTime(100);
  expect(input.value).toBe('12');
  expect(onScan).not.toHaveBeenCalled();
});

it('digits typed quickly into two money fields each go into their own', () => {
  const first = moneyInput('');
  const second = moneyInput('');
  type('12', WEDGE_GAP_MS, first, false);
  type('3', WEDGE_GAP_MS, second, false);
  vi.advanceTimersByTime(100);
  expect(first.value).toBe('12');
  expect(second.value).toBe('3');
  expect(onScan).not.toHaveBeenCalled();
});

it('digits typed quickly into the keypad and then a money field each go into their own', () => {
  const { button, value } = keypad();
  const input = moneyInput('');
  type('12', WEDGE_GAP_MS, button, false);
  type('3', WEDGE_GAP_MS, input, false);
  vi.advanceTimersByTime(100);
  expect(value()).toBe('12');
  expect(input.value).toBe('3');
  expect(onScan).not.toHaveBeenCalled();
});

it('a digit typed right after Tab goes into the next money field', () => {
  const first = moneyInput('');
  const second = moneyInput('');
  type('1', WEDGE_GAP_MS, first, false);
  press('Tab', first);
  type('2', WEDGE_GAP_MS, second, false);
  vi.advanceTimersByTime(100);
  expect(first.value).toBe('1');
  expect(second.value).toBe('2');
  expect(onScan).not.toHaveBeenCalled();
});

it('a scan right after an amount and its Enter is still a scan', () => {
  const input = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type('5', WEDGE_GAP_MS, input);
  type(CODE, WEDGE_GAP_MS, button);
  expect(input.value).toBe('5');
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).toHaveBeenCalledTimes(1);
});

it('a scan within a gap of Tab out of a money field is read with the digits before it, so it is not found', () => {
  const input = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type('12', WEDGE_GAP_MS, input, false);
  press('Tab', input);
  type(CODE, WEDGE_GAP_MS, button);
  expect(input.value).toBe('12');
  expect(onScan.mock.calls).toEqual([['12' + CODE]]);
  expect(enters).not.toHaveBeenCalled();
});

it('a digit typed right after a scan that moved into a money field is kept', () => {
  const input = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type(CODE.slice(0, 6), WEDGE_GAP_MS, button, false);
  type(CODE.slice(6), WEDGE_GAP_MS, input);
  type('1', WEDGE_GAP_MS, input, false);
  vi.advanceTimersByTime(150);
  type('2', WEDGE_GAP_MS, input, false);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(input.value).toBe('12');
  expect(enters).not.toHaveBeenCalled();
});

it('a digit typed right after a too short code that moved into a money field is kept', () => {
  const input = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type('40', WEDGE_GAP_MS, button, false);
  type('06', WEDGE_GAP_MS, input);
  type('1', WEDGE_GAP_MS, input, false);
  vi.advanceTimersByTime(100);
  expect(onScan).not.toHaveBeenCalled();
  expect(input.value).toBe('061');
});

it('Tab inside a scan that has left a money field does not let its Enter through', () => {
  const input = moneyInput('');
  const first = document.body.appendChild(document.createElement('button'));
  const second = document.body.appendChild(document.createElement('button'));
  type(CODE.slice(0, 1), WEDGE_GAP_MS, input, false);
  type(CODE.slice(1, 6), WEDGE_GAP_MS, first, false);
  keyPresses(['Tab'], WEDGE_GAP_MS, first);
  type(CODE.slice(6), WEDGE_GAP_MS, second);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
  expect(input.value).toBe('');
});

it('a stall inside a scan that has left a money field does not let its Enter through', () => {
  const input = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type(CODE.slice(0, 1), WEDGE_GAP_MS, input, false);
  type(CODE.slice(1, 9), WEDGE_GAP_MS, button, false);
  const last = performance.now();
  vi.advanceTimersByTime(WEDGE_KEY_GAP_MS);
  vi.runOnlyPendingTimers();
  queued([...CODE.slice(9), 'Enter'], last + 1, button);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
  expect(input.value).toBe(CODE.slice(0, 1));
});

it('a digit typed right after Tab goes into the next money field after an earlier scan left one', () => {
  const first = moneyInput('');
  const second = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type(CODE.slice(0, 6), WEDGE_GAP_MS, first, false);
  type(CODE.slice(6), WEDGE_GAP_MS, button);
  vi.advanceTimersByTime(150);

  type('1', WEDGE_GAP_MS, first, false);
  keyPresses(['Tab'], WEDGE_GAP_MS, first);
  type('2', WEDGE_GAP_MS, second, false);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(first.value).toBe('1');
  expect(second.value).toBe('2');
});

it('a digit typed just before a scan is read with it, so no amount changes', () => {
  const input = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type('5', WEDGE_GAP_MS, input, false);
  type(CODE, WEDGE_GAP_MS, button);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([['5' + CODE]]);
  expect(input.value).toBe('');
  expect(enters).not.toHaveBeenCalled();
});

it('Tab in a money field in the middle of a scan: the whole code scans and its Enter goes no further', () => {
  const input = moneyInput('');
  const button = document.body.appendChild(document.createElement('button'));
  type(CODE.slice(0, 4), WEDGE_GAP_MS, input, false);
  press('Tab', input);
  type(CODE.slice(4), WEDGE_GAP_MS, button);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(input.value).toBe(CODE.slice(0, 4));
  expect(enters).not.toHaveBeenCalled();
});

it('the digit after a shortcut that opened an amount is kept', () => {
  saveScannerKeyGapMs(50);
  const button = document.body.appendChild(document.createElement('button'));
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', altKey: true, bubbles: true, cancelable: true }));
  const input = moneyInput('');
  type('1', 45, input, false);
  type('5', 115, input, false);
  vi.advanceTimersByTime(100);
  expect(input.value).toBe('15');
  expect(onScan).not.toHaveBeenCalled();
});

it('a digit held for an amount that something else then set is dropped', () => {
  saveScannerKeyGapMs(50);
  const input = moneyInput('90.00');
  const button = document.body.appendChild(document.createElement('button'));
  input.select();
  type('5', WEDGE_GAP_MS, input, false);
  type('6', 35, button, false);
  vi.advanceTimersByTime(25);
  input.value = '150.00';
  vi.advanceTimersByTime(100);
  expect(input.value).toBe('150.00');
});

it("a stray key that completes the prefix does not let a scan's Enter through", () => {
  saveScannerAffixes({ prefix: 'AB', suffix: '' });
  try {
    const button = document.body.appendChild(document.createElement('button'));
    const input = moneyInput('');
    type('A', WEDGE_GAP_MS, button, false);
    type('B1234567', WEDGE_GAP_MS, input);
    vi.advanceTimersByTime(100);
    expect(onScan.mock.calls).toEqual([['1234567']]);
    expect(input.value).toBe('');
    expect(enters).not.toHaveBeenCalled();
  } finally {
    defaultStore().removeItem(SCANNER_PREFIX_KEY);
    defaultStore().removeItem(SCANNER_SUFFIX_KEY);
  }
});

it('an auto-repeated key of a scan that crossed into a money field stays out of it', () => {
  const button = document.body.appendChild(document.createElement('button'));
  const input = moneyInput('');
  type('A', WEDGE_GAP_MS, button, false);
  type('123', WEDGE_GAP_MS, input, false);
  vi.advanceTimersByTime(WEDGE_GAP_MS);
  const repeated = new KeyboardEvent('keydown', { key: '4', repeat: true, bubbles: true, cancelable: true });
  expect(input.dispatchEvent(repeated)).toBe(false);
  type('5678', WEDGE_GAP_MS, input);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([['A12345678']]);
  expect(input.value).toBe('');
});

it('the first key of a scan right after another presses no focused control', () => {
  const { control, seen } = focusedControl();
  keyPresses([...'12345678', 'Enter'], WEDGE_GAP_MS, control);
  keyPresses([...' 87654321', 'Enter'], WEDGE_GAP_MS, control);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([['12345678'], [' 87654321']]);
  expect(seen.some((event) => event.key === ' ')).toBe(false);
});

it.each([true, undefined, null])('a second fast Enter presses no focused control when onScan returns %s', (result) => {
  onScan.mockReturnValueOnce(result);
  const { control, seen } = focusedControl();
  keyPresses([...CODE, 'Enter'], WEDGE_GAP_MS, control);
  expect(seen.filter((event) => event.key === 'Enter').map((event) => event.type)).toEqual(['keyup']);
  keyPresses(['Enter'], WEDGE_GAP_MS, control);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(seen.filter((event) => event.key === 'Enter').map((event) => event.type)).toEqual(['keyup']);
});

it('three fast Enters after a scan press no focused control', () => {
  const { control, seen } = focusedControl();
  type(CODE, WEDGE_GAP_MS, control);
  keyPresses(['Enter', 'Enter', 'Enter'], WEDGE_KEY_GAP_MS - 1, control);
  expect(seen.some((event) => event.key === 'Enter')).toBe(false);
});

it('an Enter exactly one gap after a scan reaches the control on keydown and keyup', () => {
  const { control, seen } = focusedControl();
  type(CODE, WEDGE_GAP_MS, control);
  keyPresses(['Enter'], WEDGE_KEY_GAP_MS, control);
  expect(seen.filter((event) => event.key === 'Enter').map((event) => event.type)).toEqual(['keydown', 'keyup']);
});

it('a second fast Enter with no keyup leaves a later slow Enter alone', () => {
  const { control, seen } = focusedControl();
  type(CODE, WEDGE_GAP_MS, control);
  type('', WEDGE_GAP_MS, control);
  keyPresses(['Enter'], 100, control);
  expect(seen.filter((event) => event.key === 'Enter').map((event) => event.type)).toEqual(['keydown', 'keyup']);
});

it('both fast Enters after typing 12 reach the control', () => {
  const { control, seen } = focusedControl();
  keyPresses([...'12', 'Enter', 'Enter'], WEDGE_GAP_MS, control);
  expect(onScan).not.toHaveBeenCalled();
  expect(seen.filter((event) => event.key === 'Enter').map((event) => event.type)).toEqual([
    'keydown', 'keyup', 'keydown', 'keyup',
  ]);
});

it('both fast Enters after a 5 typed right after a scan reach the control', () => {
  const { control, seen } = focusedControl();
  type(CODE, WEDGE_GAP_MS, control);
  keyPresses(['5', 'Enter', 'Enter'], WEDGE_GAP_MS, control);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(seen.filter((event) => event.key === 'Enter').map((event) => event.type)).toEqual([
    'keydown', 'keyup', 'keydown', 'keyup',
  ]);
});

it('a scan with a second fast Enter in a money field leaves the amount alone and stops both Enters', () => {
  const input = moneyInput('2.00');
  type(CODE, WEDGE_GAP_MS, input);
  type('', WEDGE_GAP_MS, input);
  expect(enters).not.toHaveBeenCalled();
  expect(input.value).toBe('2.00');
});

it('a composing digit in a money field is left to the input method', () => {
  const input = moneyInput('');
  const inputs = vi.fn();
  input.addEventListener('input', inputs);
  const digit = new KeyboardEvent('keydown', { key: '3', bubbles: true, cancelable: true });
  Object.defineProperty(digit, 'keyCode', { value: 229 });
  expect(input.dispatchEvent(digit)).toBe(true);
  vi.advanceTimersByTime(100);
  expect(inputs).not.toHaveBeenCalled();
  expect(input.value).toBe('');
});

it("a composing digit inside a scan still counts, and the scan's Enter goes no further", () => {
  const input = moneyInput('');
  type(CODE.slice(0, 4), WEDGE_GAP_MS, input, false);
  vi.advanceTimersByTime(WEDGE_GAP_MS);
  const digit = new KeyboardEvent('keydown', { key: CODE[4], bubbles: true, cancelable: true });
  Object.defineProperty(digit, 'keyCode', { value: 229 });
  input.dispatchEvent(digit);
  type(CODE.slice(5), WEDGE_GAP_MS, input);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(input.value).toBe('');
  expect(enters).not.toHaveBeenCalled();
});

it('Tab after a scan has left a money field delivers nothing to it', () => {
  const input = moneyInput('');
  const first = document.body.appendChild(document.createElement('button'));
  const second = document.body.appendChild(document.createElement('button'));
  type(CODE.slice(0, 4), WEDGE_GAP_MS, input, false);
  keyPresses(['Tab'], WEDGE_GAP_MS, first);
  type(CODE.slice(4), WEDGE_GAP_MS, second);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(input.value).toBe('');
  expect(enters).not.toHaveBeenCalled();
});

it("Tab in a second money field delivers only that field's keys", () => {
  const first = moneyInput('');
  const second = moneyInput('');
  type(CODE.slice(0, 4), WEDGE_GAP_MS, first, false);
  type(CODE.slice(4, 6), WEDGE_GAP_MS, second, false);
  press('Tab', second);
  type(CODE.slice(6), WEDGE_GAP_MS, second);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(first.value).toBe('');
  expect(second.value).toBe(CODE.slice(4, 6));
  expect(enters).not.toHaveBeenCalled();
});

it('a digit typed well before a scan that a stall queued behind it is kept', () => {
  const input = moneyInput('');
  type('5', WEDGE_GAP_MS, input, false);
  const last = performance.now();
  queued([...CODE, 'Enter'], last + 100, input);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(input.value).toBe('5');
  expect(enters).not.toHaveBeenCalled();
});

it('with a prefix and suffix stored, a fast burst wrapped in them scans the code inside', () => {
  saveScannerAffixes({ prefix: '*', suffix: '#' });
  try {
    type(`*${CODE}#`, WEDGE_GAP_MS);
    expect(onScan.mock.calls).toEqual([[CODE]]);
  } finally {
    defaultStore().removeItem(SCANNER_PREFIX_KEY);
    defaultStore().removeItem(SCANNER_SUFFIX_KEY);
  }
});

it('a code shorter than the shortest scan only without its prefix and suffix is a scan', () => {
  saveScannerAffixes({ prefix: '*', suffix: '#' });
  try {
    const counted = moneyInput('');
    type('*1234567#', WEDGE_GAP_MS, counted);
    expect(onScan.mock.calls).toEqual([['1234567']]);
    expect(counted.value).toBe('');
    expect(enters).not.toHaveBeenCalled();
  } finally {
    defaultStore().removeItem(SCANNER_PREFIX_KEY);
    defaultStore().removeItem(SCANNER_SUFFIX_KEY);
  }
});

it.each([['adds', 'hit', true], ['adds nothing', 'miss', undefined]] as const)(
  'with sounds on, a scan that %s plays the %s sound', (_outcome, sound, added) => {
    saveScanSounds(true);
    try {
      onScan.mockReturnValueOnce(added);
      type(CODE, WEDGE_GAP_MS);
      expect(playScanSound).toHaveBeenCalledExactlyOnceWith(sound);
    } finally {
      defaultStore().removeItem(SCAN_SOUNDS_KEY);
    }
  },
);

it('with sounds off, a scan plays nothing', () => {
  saveScanSounds(false);
  try {
    onScan.mockReturnValueOnce(true);
    type(CODE, WEDGE_GAP_MS);
    expect(onScan).toHaveBeenCalledExactlyOnceWith(CODE);
    expect(playScanSound).not.toHaveBeenCalled();
  } finally {
    defaultStore().removeItem(SCAN_SOUNDS_KEY);
  }
});

it('keeps the Shift a scanner sends for a capital out of a money field too', () => {
  const counted = moneyInput('');
  const inputs = vi.fn();
  counted.addEventListener('input', inputs);
  for (const key of 'ABC12345') {
    press('Shift', counted);
    press(key, counted);
  }
  press('Enter', counted);
  expect(onScan.mock.calls).toEqual([['ABC12345']]);
  expect(inputs).not.toHaveBeenCalled();
});

it('types over a selected amount in a money field at human speed', () => {
  const counted = moneyInput('100.00');
  counted.setSelectionRange(0, counted.value.length);
  type('50', 150, counted, false);
  vi.advanceTimersByTime(100);
  expect(counted.value).toBe('50');
});

it('a scan after an amount typed at human speed and released is still a scan', () => {
  const counted = moneyInput('');
  const inputs = vi.fn();
  counted.addEventListener('input', inputs);
  type('50', 150, counted, false);
  vi.advanceTimersByTime(100);
  expect(counted.value).toBe('50');
  inputs.mockClear();
  type(CODE, WEDGE_GAP_MS, counted);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(counted.value).toBe('50');
  expect(inputs).not.toHaveBeenCalled();
});

it('puts held keys in before a Backspace acts: 1, 2 then a quick Backspace is 1', () => {
  const counted = moneyInput('');
  type('12', 150, counted, false);
  press('Backspace', counted);
  vi.advanceTimersByTime(100);
  expect(counted.value).toBe('1');
  expect(onScan).not.toHaveBeenCalled();
});

it('leaves typing at human speed in a money field alone: 1, 2, 0 then Enter is 120', () => {
  const counted = moneyInput('');
  type('120', 150, counted);
  expect(onScan).not.toHaveBeenCalled();
  expect(counted.value).toBe('120');
  expect(enters).toHaveBeenCalledTimes(1);
});

it('puts two keys rolled together into a money field back in the field once the run ends', () => {
  const counted = moneyInput('');
  type('12', WEDGE_GAP_MS, counted, false);
  vi.advanceTimersByTime(WEDGE_KEY_GAP_MS);
  type('0', 150, counted);
  expect(counted.value).toBe('120');
  expect(onScan).not.toHaveBeenCalled();
});

it('leaves a scanner-fast burst into a text field such as the search to the field', () => {
  const search = document.body.appendChild(document.createElement('input'));
  search.setAttribute('role', 'searchbox');
  type('400638133393', WEDGE_GAP_MS, search);
  expect(onScan).not.toHaveBeenCalled();
  expect(search.value).toBe('400638133393');
  expect(enters).toHaveBeenCalledTimes(1);
});

/**
 * Delivers `keys` to `target` stamped `from` on, `gapMs` apart, without moving the clock: keys a wedge (or, slower, a
 * cashier) sent while the main thread was stalled, queued, and handled only now with the timeStamps they were pressed at.
 */
function queued(keys: string[], from: number, target: Element, gapMs = 2) {
  keys.forEach((key, i) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    Object.defineProperty(event, 'timeStamp', { value: from + i * gapMs });
    target.dispatchEvent(event);
  });
}

// The stall (#88): the scan's first 4 keys are handled, then the thread stalls until the release timer is due, so its
// tick runs first; the rest of the scan, pressed during the stall, is handled next, before the timer's yield completes.
it('flushes nothing when the release timer fires on a stall with a scan still queued', () => {
  const counted = moneyInput('100.00');
  const inputs = vi.fn();
  counted.addEventListener('input', inputs);
  type(CODE.slice(0, 4), WEDGE_GAP_MS, counted, false);
  const last = performance.now();
  vi.advanceTimersToNextTimer();
  expect(performance.now() - last).toBe(WEDGE_KEY_GAP_MS);
  queued([...CODE.slice(4), 'Enter'], last + 1, counted);
  vi.advanceTimersByTime(100);
  expect(inputs).not.toHaveBeenCalled();
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(counted.value).toBe('100.00');
});

it('uses the stored 40 ms gap when the release timer yields to a queued key', () => {
  saveScannerKeyGapMs(40);
  const counted = moneyInput('');
  type('1', 30, counted, false);
  const last = performance.now();
  vi.advanceTimersToNextTimer();
  queued(['2'], last + 10, counted);
  vi.advanceTimersToNextTimer();
  expect(counted.value).toBe('');
});

it('the release does not flush while keys arrived within the gap, even with no Enter', () => {
  const counted = moneyInput('');
  const inputs = vi.fn();
  counted.addEventListener('input', inputs);
  type(CODE.slice(0, 4), WEDGE_GAP_MS, counted, false);
  const last = performance.now();
  vi.advanceTimersToNextTimer();
  expect(performance.now() - last).toBe(WEDGE_KEY_GAP_MS);
  queued([...CODE.slice(4, 6)], last + 1, counted);
  vi.advanceTimersToNextTimer();
  expect(inputs).not.toHaveBeenCalled();
});

// The timer and its yield finish before the queued keys arrive. The digits already delivered stay in the field,
// but the scanner drops the rest and stops Enter.
it('a scan a stall cut in two in a money field still ends as a scan, and its Enter goes no further', () => {
  const counted = moneyInput('');
  type(CODE.slice(0, 4), WEDGE_GAP_MS, counted, false);
  const last = performance.now();
  vi.advanceTimersByTime(WEDGE_KEY_GAP_MS);
  vi.runOnlyPendingTimers();
  expect(counted.value).toBe(CODE.slice(0, 4));
  queued([...CODE.slice(4), 'Enter'], last + 1, counted);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(counted.value).toBe(CODE.slice(0, 4));
  expect(enters).not.toHaveBeenCalled();
});

it('an inactive scanner leaves a scanner-fast burst alone: no scan, no sound, and its Enter goes on', () => {
  unmount();
  useWedgeScanner(onScan, false);
  saveScanSounds(true);
  try {
    type(CODE, WEDGE_GAP_MS);
    expect(onScan).not.toHaveBeenCalled();
    expect(playScanSound).not.toHaveBeenCalled();
    expect(enters).toHaveBeenCalledTimes(1);
  } finally {
    defaultStore().removeItem(SCAN_SOUNDS_KEY);
  }
});

// The react mock's useRef hands each call a new ref, so calling the hook again is a second listener beside the inactive
// one, not the same listener's ref flipped: it shows the inactive listener does not get in the way of an active one.
it('a scanner made active again scans', () => {
  unmount();
  useWedgeScanner(onScan, false);
  type(CODE, WEDGE_GAP_MS);
  expect(onScan).not.toHaveBeenCalled();
  useWedgeScanner(onScan, true);
  type(CODE, WEDGE_GAP_MS);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).toHaveBeenCalledTimes(1);
});

function keypad(testId = 'tender-pane', honourDefaultPrevented = true) {
  const panel = document.body.appendChild(document.createElement('div'));
  panel.setAttribute('data-testid', testId);
  const button = panel.appendChild(document.createElement('button'));
  let digits = '';
  function onKeyDown(event: KeyboardEvent) {
    if (honourDefaultPrevented && event.defaultPrevented) return;
    if (testId === 'tender-pane' && (!(event.target instanceof Node) || !panel.contains(event.target))) return;
    if (/^[0-9]$/.test(event.key)) digits += event.key;
    else if (event.key === 'Backspace') digits = digits.slice(0, -1);
  }
  document.addEventListener('keydown', onKeyDown);
  cleanups.push(() => { document.removeEventListener('keydown', onKeyDown); panel.remove(); });
  return { panel, button, value: () => digits };
}

it('a scan into the payment keypad types nothing into it', () => {
  const { button, value } = keypad();
  type('20', 150, button, false);
  vi.advanceTimersByTime(100);
  type(CODE, WEDGE_GAP_MS, button);
  expect(value()).toBe('20');
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
});

it('digits typed at human speed reach the payment keypad once each', () => {
  const { button, value } = keypad();
  type('120', 150, button, false);
  vi.advanceTimersByTime(100);
  expect(value()).toBe('120');
  expect(onScan).not.toHaveBeenCalled();
});

it('two digits rolled together both reach the payment keypad, in order', () => {
  const { button, value } = keypad();
  type('12', WEDGE_GAP_MS, button, false);
  vi.advanceTimersByTime(100);
  expect(value()).toBe('12');
  expect(onScan).not.toHaveBeenCalled();
});

it('a quick Backspace after a digit deletes that digit from the keypad', () => {
  const { button, value } = keypad();
  type('12', 150, button, false);
  vi.advanceTimersByTime(WEDGE_GAP_MS);
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
  expect(value()).toBe('1');
});

it('a scan the release timer cut in two still ends as a scan, and its Enter goes no further', () => {
  const { button, value } = keypad();
  type(CODE.slice(0, 4), WEDGE_GAP_MS, button, false);
  const last = performance.now();
  vi.advanceTimersByTime(WEDGE_KEY_GAP_MS);
  vi.runOnlyPendingTimers();
  expect(value()).toBe(CODE.slice(0, 4));
  queued([...CODE.slice(4), 'Enter'], last + 1, button);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
  expect(value()).toBe(CODE.slice(0, 4));
});

it('a scan with a quantity popover open types nothing into it, wherever the focus is', () => {
  const { value } = keypad('quantity-popover-panel', false);
  type(CODE, WEDGE_GAP_MS, document.body);
  expect(value()).toBe('');
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
});

it('a scan that starts with a letter is a scan in the payment keypad', () => {
  const { button, value } = keypad();
  type('ABC12345', WEDGE_GAP_MS, button);
  expect(onScan.mock.calls).toEqual([['ABC12345']]);
  expect(value()).toBe('');
});

it('a scan whose focus moves into the payment keypad halfway is still a scan, and its Enter goes no further', () => {
  const { button, value } = keypad();
  type(CODE.slice(0, 6), WEDGE_GAP_MS, document.body, false);
  type(CODE.slice(6), WEDGE_GAP_MS, button);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(value()).toBe('');
  expect(enters).not.toHaveBeenCalled();
});

it("held digits are dropped when their key's target is gone, even if the pane is still there", () => {
  const { button, value } = keypad();
  type('1', WEDGE_GAP_MS, button, false);
  button.remove();
  vi.advanceTimersByTime(100);
  expect(value()).toBe('');
});

it('a scan with a price popover open types nothing into it', () => {
  const { value } = keypad('price-popover-panel', false);
  type(CODE, WEDGE_GAP_MS, document.body);
  expect(value()).toBe('');
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
});

const SHEET_PANELS = ['product-edit-basePrice-panel', 'product-edit-salePrice-panel', 'product-edit-stockOnHand-panel'];

it.each(SHEET_PANELS)('a scan with %s open types nothing into it', (testId) => {
  const { value } = keypad(testId, false);
  type(CODE, WEDGE_GAP_MS, document.body);
  vi.advanceTimersByTime(100);
  expect(value()).toBe('');
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(enters).not.toHaveBeenCalled();
});

it.each(SHEET_PANELS)('two digits rolled together both reach %s, in order', (testId) => {
  const { value } = keypad(testId, false);
  type('12', WEDGE_GAP_MS, document.body, false);
  vi.advanceTimersByTime(100);
  expect(value()).toBe('12');
  expect(onScan).not.toHaveBeenCalled();
});

/** The keys that reach a capture listener added to `window` after the hook's, as an open TallyUI keypad's is. */
function laterWindowKeys(on: 'keydown' | 'keyup' = 'keydown') {
  const keys: string[] = [];
  const listen = (event: KeyboardEvent) => { keys.push(event.key); };
  window.addEventListener(on, listen, true);
  cleanups.push(() => window.removeEventListener(on, listen, true));
  return keys;
}

it('a scan with a quantity popover open shows none of its keys to a later window listener', () => {
  keypad('quantity-popover-panel', false);
  const keys = laterWindowKeys();
  type(CODE, WEDGE_GAP_MS);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(keys).toEqual([]);
});

it('a scan with no keypad open shows a later window listener only its first key', () => {
  const keys = laterWindowKeys();
  type(CODE, WEDGE_GAP_MS);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(keys).toEqual([CODE[0]]);
});

it('the keyup of a stopped key does not reach a later window listener', () => {
  const keys = laterWindowKeys('keyup');
  keyPresses([...CODE], WEDGE_GAP_MS, document.body);
  expect(keys).toEqual([CODE[0]]);
});

it('digits typed at human speed into an open keypad reach a later window listener once each', () => {
  const { value } = keypad('quantity-popover-panel', false);
  const keys = laterWindowKeys();
  type('120', 150, document.body, false);
  vi.advanceTimersByTime(100);
  expect(keys).toEqual(['1', '2', '0']);
  expect(value()).toBe('120');
});

it('digits typed into an open keypad while the page was busy keep the times they were pressed at', () => {
  keypad('price-popover-panel', false);
  const seen: [string, number][] = [];
  const listen = (event: KeyboardEvent) => { seen.push([event.key, event.timeStamp]); };
  window.addEventListener('keydown', listen, true);
  cleanups.push(() => window.removeEventListener('keydown', listen, true));
  const from = performance.now();
  vi.advanceTimersByTime(500);
  queued(['1', '2', '.', '5', 'Enter'], from, document.body, 100);
  expect(seen).toEqual([['1', from], ['2', from + 100], ['.', from + 200], ['5', from + 300], ['Enter', from + 400]]);
  expect(onScan).not.toHaveBeenCalled();
});

it('a digit typed just before the quantity keypad remounts its buttons still goes in', () => {
  const { panel, button, value } = keypad('quantity-popover-panel', false);
  type('3', WEDGE_GAP_MS, button, false);
  button.remove();
  const newButton = panel.appendChild(document.createElement('button'));
  vi.advanceTimersByTime(100);
  vi.advanceTimersByTime(150);
  type('4', WEDGE_GAP_MS, newButton, false);
  vi.advanceTimersByTime(100);
  expect(value()).toBe('34');
});

it("a digit held for one line's quantity never lands in another line's price, its buttons remounted", () => {
  const A = keypad('quantity-popover-panel', false);
  type('3', WEDGE_GAP_MS, A.button, false);
  A.button.remove();
  A.panel.appendChild(document.createElement('button'));
  A.panel.style.pointerEvents = 'none';
  const B = keypad('price-popover-panel', false);
  vi.advanceTimersByTime(100);
  expect(A.value()).toBe('');
  expect(B.value()).toBe('');
});

it("a digit held for one line's quantity never lands in another line's price, its button still there", () => {
  const A = keypad('quantity-popover-panel', false);
  type('3', WEDGE_GAP_MS, A.button, false);
  A.panel.style.pointerEvents = 'none';
  const B = keypad('price-popover-panel', false);
  vi.advanceTimersByTime(100);
  expect(A.value()).toBe('');
  expect(B.value()).toBe('');
});

it('a digit typed into an open quantity keypad goes in after the replay', () => {
  const { button, value } = keypad('quantity-popover-panel', false);
  type('3', WEDGE_GAP_MS, button, false);
  vi.advanceTimersByTime(100);
  expect(value()).toBe('3');
});

it("a digit typed into a line's price while another line's quantity is closing goes into the price", () => {
  const A = keypad('quantity-popover-panel', false);
  A.panel.style.pointerEvents = 'none';
  const B = keypad('price-popover-panel', false);
  type('3', WEDGE_GAP_MS, B.button, false);
  vi.advanceTimersByTime(150);
  type('4', WEDGE_GAP_MS, B.button, false);
  vi.advanceTimersByTime(100);
  expect(B.value()).toBe('34');
});

/** Presses Tab at `target` and returns its event: not prevented, the browser would move the focus. */
function tab(target: Element = document.body, gapMs = WEDGE_GAP_MS, init: KeyboardEventInit = {}) {
  vi.advanceTimersByTime(gapMs);
  const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

it.each(['decimal', 'numeric'])('a scan ended by Tab in a %s field changes nothing there, and a fast Enter after it is stopped (#1244)', (mode) => {
  const input = moneyInput('8');
  input.setAttribute('inputmode', mode);
  type(CODE, WEDGE_GAP_MS, input, false);
  expect(tab(input).defaultPrevented).toBe(true);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  type('', WEDGE_GAP_MS, input);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(input.value).toBe('8');
  expect(enters).not.toHaveBeenCalled();
});

it('a scan ended by Tab on a focused button is a scan, and the focus stays', () => {
  const { control, seen } = focusedControl();
  type(CODE, WEDGE_GAP_MS, control, false);
  expect(tab(control).defaultPrevented).toBe(true);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(seen.some((event) => event.key === 'Tab')).toBe(false);
});

it('a scan ended by Tab with a quantity popover open types nothing into it', () => {
  const { button, value } = keypad('quantity-popover-panel', false);
  type(CODE, WEDGE_GAP_MS, button, false);
  expect(tab(button).defaultPrevented).toBe(true);
  vi.advanceTimersByTime(100);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(value()).toBe('');
});

it.each([['12 typed fast', '12', WEDGE_GAP_MS, {}], ['a code at human speed', CODE, 150, {}], ['a fast code and Shift', CODE, WEDGE_GAP_MS, { shiftKey: true }]] as const)(
  'Tab after %s in a money field is a normal Tab', (_name, keys, gapMs, init) => {
    const input = moneyInput('');
    type(keys, gapMs, input, false);
    expect(tab(input, gapMs, init).defaultPrevented).toBe(false);
    vi.advanceTimersByTime(100);
    expect(input.value).toBe(keys);
    expect(onScan).not.toHaveBeenCalled();
  },
);

it('Tab after a fast code in a text field is a normal Tab', () => {
  const search = document.body.appendChild(document.createElement('input'));
  type(CODE, WEDGE_GAP_MS, search, false);
  expect(tab(search).defaultPrevented).toBe(false);
  expect(search.value).toBe(CODE);
  expect(onScan).not.toHaveBeenCalled();
});

it('with a prefix and suffix stored, a wrapped code ended by Tab scans the code inside', () => {
  saveScannerAffixes({ prefix: '*', suffix: '#' });
  try {
    type(`*${CODE}#`, WEDGE_GAP_MS, document.body, false);
    tab();
    expect(onScan.mock.calls).toEqual([[CODE]]);
  } finally {
    defaultStore().removeItem(SCANNER_PREFIX_KEY);
    defaultStore().removeItem(SCANNER_SUFFIX_KEY);
  }
});

it('an inactive scanner leaves a fast code and its Tab alone', () => {
  unmount();
  useWedgeScanner(onScan, false);
  type(CODE, WEDGE_GAP_MS, document.body, false);
  expect(tab().defaultPrevented).toBe(false);
  expect(onScan).not.toHaveBeenCalled();
});

it('afterHeldKeys runs at once when nothing is held', () => {
  const run = vi.fn();
  afterHeldKeys(run);
  expect(run).toHaveBeenCalledTimes(1);
});

it('afterHeldKeys waits for a digit held in a money field to go in, and runs once', () => {
  const input = moneyInput('1');
  input.setSelectionRange(1, 1);
  const run = vi.fn(() => input.value);
  type('2', WEDGE_GAP_MS, input, false);
  afterHeldKeys(run);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  type('3', 150, input, false);
  vi.advanceTimersByTime(100);
  expect(run.mock.results.map((result) => result.value)).toEqual(['12']);
});

it('afterHeldKeys runs once a scan has dropped the held keys, before the scan is handled', () => {
  const input = moneyInput('8');
  const run = vi.fn(() => input.value);
  type(CODE.slice(0, 6), WEDGE_GAP_MS, input, false);
  afterHeldKeys(run);
  type(CODE.slice(6), WEDGE_GAP_MS, input);
  vi.advanceTimersByTime(100);
  expect(run.mock.results.map((result) => result.value)).toEqual(['8']);
  expect(onScan.mock.calls).toEqual([[CODE]]);
  expect(run.mock.invocationCallOrder[0]).toBeLessThan(onScan.mock.invocationCallOrder[0]);
});

it('afterHeldKeys runs once when the listener holding a digit unmounts', () => {
  const run = vi.fn();
  type('2', WEDGE_GAP_MS, moneyInput('1'), false);
  afterHeldKeys(run);
  expect(run).not.toHaveBeenCalled();
  unmount();
  vi.advanceTimersByTime(100);
  expect(run).toHaveBeenCalledTimes(1);
});
