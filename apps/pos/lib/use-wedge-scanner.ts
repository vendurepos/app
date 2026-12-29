import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { useWedgeRule } from '@tallyui/pos';
import { loadScannerAffixes, loadScannerKeyGapMs, loadScannerMinLength, loadScanSounds, stripScanAffixes } from './scanner-settings';
import { playScanSound } from './scan-sound';

// The heuristic is WCPOS v2's (monorepo packages/core/src/screens/main/hooks/barcodes/use-barcode-detection.ts and the
// @wcpos/scanner wedge detector it drives), with its scanner registration's stricter burst rule
// (use-scanner-registration.ts:81-89): a gap at or above the threshold ends the burst, so every gap in a scan is fast.
/** The default gap for scanner-fast keys: WCPOS's barcode_scanning_avg_time_input_threshold. */
export const WEDGE_KEY_GAP_MS = 24;
/** A shorter burst is left alone: WCPOS's default barcode_scanning_min_chars. */
export const WEDGE_MIN_LENGTH = 8;

/**
 * A money field: every TallyUI amount input (cash tendered, the counted cash and tenders, the float, a movement amount,
 * a discount value) takes keyboardType="decimal-pad" or inputMode="decimal", which react-native-web renders as
 * inputmode="decimal". Quantity fields (the stock count, a refund quantity) count too. React Native Web renders
 * keyboardType="number-pad" as inputmode="numeric". No text field (search, reason, note, sign-in, customer) uses either.
 */
function moneyField(target: HTMLElement | null) {
  if (!(target instanceof HTMLInputElement)) return null;
  const mode = target.getAttribute('inputmode');
  return mode === 'decimal' || mode === 'numeric' ? target : null;
}

const POPOVER_PANELS = ['quantity-popover', 'price-popover', 'product-edit-basePrice', 'product-edit-salePrice', 'product-edit-stockOnHand']
  .map((id) => `[data-testid="${id}-panel"]`).join(', ');
// TallyUI's keypads set their panel's pointer events to none while they close.
function isOpen(panel: HTMLElement) { return getComputedStyle(panel).pointerEvents !== 'none'; }
/** An open keypad of a cart line or the product edit sheet (not one closing) takes keys wherever the focus is. The payment keypad takes them inside its pane. */
function keypad(target: HTMLElement | null): HTMLElement | null {
  return Array.from(document.querySelectorAll<HTMLElement>(POPOVER_PANELS)).find(isOpen)
    ?? (target instanceof HTMLElement ? target.closest<HTMLElement>('[data-testid="tender-pane"]') : null);
}

/** Sets a controlled input's value as typing does: the native setter, so React sees a change, then an input event. */
function setValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// The mounted listeners holding keys now (each one's own `held` map), and what waits for them to let go.
const holders = new Set<object>();
const waiting: (() => void)[] = [];
/** Runs `run` once no listener holds keys: at once, or when the held ones have gone into their field or been dropped. */
export function afterHeldKeys(run: () => void) {
  if (holders.size) waiting.push(run);
  else run();
}
function letGo(holder: object) {
  holders.delete(holder);
  if (!holders.size) for (const run of waiting.splice(0)) run();
}

/**
 * Calls `onScan(code)` for a keyboard-wedge scan wherever the focus is: a burst of scanner-fast printable keys at least
 * as long as the till's scanner setting (WEDGE_MIN_LENGTH by default) including affixes, ended by a scanner-fast Enter
 * or Tab (without Shift, Ctrl, Alt or Meta). The scan's Enter or Tab stops on keydown, so a Tab moves no focus (#1244), and
 * each consecutive Enter within a gap stops on keydown and keyup. A Tab after fewer keys is a normal Tab.
 * To keep a space or letter from pressing a focused control (#798), stop fast
 * characters there on keydown and keyup, including the first within a gap of Enter. Auto-repeats during a run pass.
 * Composing characters pass but count towards the run.
 * As in WCPOS, a key typed into a text input, textarea or contenteditable belongs to the typist whatever its
 * speed, and drops any burst begun outside it: a field handles its own Enter (the catalogue's search looks the code up).
 * A money field is the exception (Front desk, 2026-09-30: a barcode in an amount is a money error). A money field, the
 * payment keypad, a cart line's quantity and price keypads and the product edit sheet's price and stock keypads each
 * hold their own keys. Focus changes and early delivery keep the run intact. Enter drops any keys still held for a scan
 * or delivers them for typing.
 * No timing rule can tell these cases apart: a digit typed within a gap before a scan is read with it, so the code
 * is not found and the digit is lost. Tab in a money field mid-scan, before the shortest length, or a full stall there
 * leaves the preceding digits in the amount. The whole code still scans and its Enter is stopped.
 * Web only: a native hardware keyboard is out of scope, so on native this does nothing.
 * While `active` is false the listener leaves every key alone: it prevents nothing, scans nothing and plays nothing.
 * An `onScan` that returns null dropped the scan as a duplicate of a direct one (lib/device-scanner.ts): no sound.
 */
export function useWedgeScanner(onScan: (code: string) => boolean | void | null, active = true) {
  // TallyUI's cart keypads tell a scan from typing by this rule. The getters make a change saved in Settings
  // count from the next key.
  useWedgeRule({
    enabled: active, gapRule: 'every',
    get threshold() { return loadScannerKeyGapMs(); },
    get minChars() { return loadScannerMinLength(); },
  });
  const latest = useRef(onScan);
  useEffect(() => { latest.current = onScan; });
  const activeRef = useRef(active);
  useEffect(() => { activeRef.current = active; });
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let state: 'IDLE' | 'RUN' | 'AFTER' = 'IDLE';
    let lastEnterStopped = false;
    let text = '';
    // Keys stopped on both keydown and keyup: a role="button" presses on the keyup (#798).
    const stopped = new Set<string>();
    let lastKeyAt = -Infinity;
    let gapMs = WEDGE_KEY_GAP_MS;
    const held = new Map<HTMLElement, { keys: string; times: number[]; value?: string; target: HTMLElement | null }>();
    let replaying = false;
    let release: ReturnType<typeof setTimeout> | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    function flush(only?: HTMLElement) {
      for (const [field, { keys, times, value, target }] of held) {
        if (only && field !== only) continue;
        held.delete(field);
        if (field instanceof HTMLInputElement) {
          if (!field.isConnected || field.value !== value) continue;
          const start = field.selectionStart ?? field.value.length;
          setValue(field, field.value.slice(0, start) + keys + field.value.slice(field.selectionEnd ?? start));
          field.setSelectionRange(start + keys.length, start + keys.length);
          continue;
        }
        // Every open popover listens on the whole document, so replay digits only into the keypad they were
        // typed in and only while it is open. Its panel stands in for a remounted button. The payment pane never falls back.
        const popover = field.matches(POPOVER_PANELS) ? field : null;
        const open = popover?.isConnected && isOpen(popover);
        const to = popover && !open ? null : target?.isConnected ? target : open ? popover : null;
        if (!to?.isConnected || keypad(to) !== field) continue;
        replaying = true;
        for (const [i, key] of [...keys].entries()) {
          const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
          // TallyUI's keypads tell a scan from typing by key times, so a replayed key keeps the time it was pressed.
          Object.defineProperty(event, 'timeStamp', { value: times[i] });
          to.dispatchEvent(event);
        }
        replaying = false;
      }
      if (held.size) return;
      clearTimeout(release);
      letGo(held);
    }
    // The release timer runs on the wall clock: a main thread stalled mid-scan fires it before the scan's queued keys
    // are handled (#88). So it yields once, letting queued input in first, and flushes only if no key came meanwhile.
    // event.timeStamp and performance.now() share the document's time origin (DOM spec, in every current engine).
    function settleRun() {
      settle = setTimeout(() => { if (performance.now() - lastKeyAt >= gapMs) flush(); }, 0);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (replaying) return;
      if (!activeRef.current) {
        flush();
        state = 'IDLE';
        stopped.clear();
        return;
      }
      if (state !== 'RUN') gapMs = loadScannerKeyGapMs();
      if (state !== 'IDLE' && event.timeStamp - lastKeyAt >= gapMs) {
        if (state === 'RUN') {
          flush();
          gapMs = loadScannerKeyGapMs();
        }
        state = 'IDLE';
      }
      const target = event.target as HTMLElement | null;
      const money = moneyField(target);
      if (!money && (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable)) {
        flush();
        state = 'IDLE';
        return;
      }
      const tab = event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
      const scan = (event.key === 'Enter' || tab) && state === 'RUN' && text.length >= loadScannerMinLength();
      if (event.key === 'Enter' || scan) {
        lastEnterStopped = scan || (state === 'AFTER' && lastEnterStopped);
        state = 'AFTER';
        lastKeyAt = event.timeStamp;
        stopped.delete(event.key);
        if (!lastEnterStopped) {
          flush();
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!scan) {
          stopped.add(event.key);
          return;
        }
        clearTimeout(release);
        held.clear();
        letGo(held);
        const added = latest.current(stripScanAffixes(text, loadScannerAffixes()));
        if (added !== null && loadScanSounds()) playScanSound(added === true ? 'hit' : 'miss');
        return;
      }
      const field = money ?? keypad(target);
      if (event.key.length !== 1 || event.ctrlKey || event.metaKey) {
        if (state === 'RUN' && field && event.key !== 'Shift') flush(field);
        return;
      }
      if (state === 'IDLE') stopped.clear();
      text = state === 'RUN' ? text + event.key : event.key;
      lastKeyAt = event.timeStamp;
      if (!event.isComposing && event.keyCode !== 229) {
        if (field && (money || (/^[0-9.,]$/.test(event.key) && !event.altKey))) {
          event.preventDefault();
          const entry = held.get(field) ?? { keys: '', times: [], value: money?.value, target };
          entry.keys += event.key;
          entry.times.push(event.timeStamp);
          entry.target = target;
          held.set(field, entry);
          holders.add(held);
          if (!money) {
            event.stopImmediatePropagation();
            if (state !== 'IDLE' && !event.repeat) stopped.add(event.key);
          }
        } else if (state === 'AFTER' || (state === 'RUN' && !event.repeat)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          stopped.add(event.key);
        }
      }
      state = 'RUN';
      if (held.size) {
        clearTimeout(release);
        release = setTimeout(settleRun, gapMs);
      }
    }
    function onKeyUp(event: KeyboardEvent) {
      if (!activeRef.current) {
        flush();
        state = 'IDLE';
        stopped.clear();
        return;
      }
      if (!stopped.delete(event.key)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    // Capture on window, so keys can be stopped before a focused control or a keypad's listeners see them. TallyUI's
    // keypads also listen in window's capture phase, added later when one opens: there a scan's keys would close the
    // keypad and be swallowed with its Enter. Only stopImmediatePropagation keeps a key from them on the same target.
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      clearTimeout(release);
      clearTimeout(settle);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      letGo(held);
    };
  }, []);
}
