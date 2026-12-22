import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';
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
 * inputmode="decimal"; no text field (search, reason, note, sign-in, customer) does.
 */
function moneyField(target: HTMLElement | null) {
  return target instanceof HTMLInputElement && target.getAttribute('inputmode') === 'decimal' ? target : null;
}

const POPOVER_PANELS = '[data-testid="quantity-popover-panel"], [data-testid="price-popover-panel"]';
// TallyUI's line popover sets its panel's pointer events to none while it closes.
function isOpen(panel: HTMLElement) { return getComputedStyle(panel).pointerEvents !== 'none'; }
/** The open quantity or price keypad (not one closing) takes keys wherever the focus is. The payment keypad takes them inside its pane. */
function keypad(target: HTMLElement | null): HTMLElement | null {
  return Array.from(document.querySelectorAll<HTMLElement>(POPOVER_PANELS)).find(isOpen)
    ?? (target instanceof HTMLElement ? target.closest<HTMLElement>('[data-testid="tender-pane"]') : null);
}

/** Sets a controlled input's value as typing does: the native setter, so React sees a change, then an input event. */
function setValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Calls `onScan(code)` for a keyboard-wedge scan wherever the focus is: a burst of scanner-fast printable keys at least
 * as long as the till's scanner setting (WEDGE_MIN_LENGTH by default), ended by a scanner-fast Enter.
 * The scan's Enter, and outside a field or keypad every scanner-fast key of the burst (keydown and keyup), go no further,
 * so a scanned space or letter never presses a focused row, switch, tab or button (#798); the burst's first key,
 * typed at any speed, still does.
 * As in WCPOS, a key typed into a text input, textarea or contenteditable belongs to the typist whatever its
 * speed, and drops any burst begun outside it: a field handles its own Enter (the catalogue's search looks the code up).
 * A money field is the exception (Front desk, 2026-09-30: a barcode in an amount is a money error). A money field and
 * the payment, quantity and price keypads hold their keys back until the run proves to be typing or a scan.
 * Web only: a native hardware keyboard is out of scope, so on native this does nothing.
 * While `active` is false the listener leaves every key alone: it prevents nothing, scans nothing and plays nothing.
 * An `onScan` that returns null dropped the scan as a duplicate of a direct one (lib/device-scanner.ts): no sound.
 */
export function useWedgeScanner(onScan: (code: string) => boolean | void | null, active = true) {
  const latest = useRef(onScan);
  useEffect(() => { latest.current = onScan; });
  const activeRef = useRef(active);
  useEffect(() => { activeRef.current = active; });
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let burst = '';
    // Keys stopped on both keydown and keyup: a role="button" presses on the keyup (#798).
    const stopped = new Set<string>();
    let lastKeyAt = -Infinity;
    let gapMs = WEDGE_KEY_GAP_MS;
    // The money field or keypad, and the keys kept out of it until the run proves not to be a scan.
    let field: HTMLElement | null = null;
    let replayTarget: HTMLElement | null = null;
    let replayPanel: HTMLElement | null = null;
    let replaying = false;
    let held = '';
    let release: ReturnType<typeof setTimeout> | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    // Whether this burst's held keys have gone into the field already.
    let flushed = false;
    // A burst that has already left its money field continues when its held keys go in.
    let left = false;
    // Typing reaches a keypad through its document listener, or a money field at the caret, replacing a selection.
    function flush() {
      clearTimeout(release);
      if (!field || !held) return;
      if (!(field instanceof HTMLInputElement)) {
        const keys = held;
        held = '';
        flushed = true;
        // Every open popover listens on the whole document, so replay digits only into the line popover they were
        // typed in and only while it is open. Its panel stands in for a remounted button. The payment pane never falls back.
        const popover = replayPanel?.matches(POPOVER_PANELS) ? replayPanel : null;
        const open = popover?.isConnected && isOpen(popover);
        const to = popover && !open ? null : replayTarget?.isConnected ? replayTarget : open ? popover : null;
        if (!to?.isConnected || keypad(to) !== field) return;
        replaying = true;
        for (const key of keys) {
          to.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        }
        replaying = false;
        return;
      }
      const start = field.selectionStart ?? field.value.length;
      setValue(field, field.value.slice(0, start) + held + field.value.slice(field.selectionEnd ?? start));
      field.setSelectionRange(start + held.length, start + held.length);
      held = '';
      flushed = !left;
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
        burst = '';
        stopped.clear();
        return;
      }
      const target = event.target as HTMLElement | null;
      const money = moneyField(target);
      if (!money && (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable)) {
        burst = '';
        return;
      }
      const into = money ?? keypad(target);
      if (!burst) gapMs = loadScannerKeyGapMs();
      // Once keys have gone into a money field, a key elsewhere starts a new burst.
      const fast = event.timeStamp - lastKeyAt < gapMs && !(flushed && field instanceof HTMLInputElement && money !== field);
      if (event.key === 'Enter') {
        const code = stripScanAffixes(burst, loadScannerAffixes());
        burst = '';
        lastKeyAt = -Infinity;
        // A flush into a money input makes the burst typing: no restore undoes its onChangeText. A stall can put part
        // of a scan into a keypad, but the scan's Enter is still stopped.
        if (!fast || code.length < loadScannerMinLength() || (flushed && field instanceof HTMLInputElement)) {
          flush();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        // Drop the scan's held keys.
        clearTimeout(release);
        held = '';
        const added = latest.current(code);
        if (added !== null && loadScanSounds()) playScanSound(added === true ? 'hit' : 'miss');
      } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
        if (!fast) {
          flush();
          if (burst) gapMs = loadScannerKeyGapMs();
          // A new burst: a key stopped in an earlier one whose keyup never came no longer swallows a keyup.
          stopped.clear();
          field = into;
          flushed = false;
          left = false;
        }
        if (field instanceof HTMLInputElement && money !== field) left = true;
        burst = fast ? burst + event.key : event.key;
        lastKeyAt = event.timeStamp;
        // Hold the starting money field's keys or the starting keypad's digits until the run is known:
        // a key that typed would change an amount or a quantity, which no later restore undoes. Any key of the run, a letter
        // too, keeps the held ones waiting.
        if (field) {
          clearTimeout(release);
          release = setTimeout(settleRun, gapMs);
        }
        if (field && (field instanceof HTMLInputElement
          ? money === field
          : !money && /^[0-9.,]$/.test(event.key) && !event.altKey && !event.isComposing && event.keyCode !== 229)) {
          event.preventDefault();
          held += event.key;
          if (!money) {
            event.stopPropagation();
            replayTarget = target;
            replayPanel = field;
            if (fast && !event.repeat) stopped.add(event.key);
          }
        } else if (fast && !event.repeat) {
          // A held key's auto-repeat is not a scan key: stopping it would swallow the keyup that ends its press.
          // Outside a text field, a scanner-fast key would press the focused control (a row, a switch, a tab) (#798).
          event.preventDefault();
          event.stopPropagation();
          stopped.add(event.key);
        }
      } else if (event.key !== 'Shift') {
        // The named keys and shortcuts (Backspace, Delete, the arrows, Cmd+A) neither extend nor end a burst, but act on
        // what the field shows, so the held keys go in first. Shift, which a scanner sends for a capital, changes nothing.
        flush();
      }
    }
    function onKeyUp(event: KeyboardEvent) {
      if (!activeRef.current) {
        stopped.clear();
        return;
      }
      if (!stopped.delete(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
    }
    // Capture, so keys can be stopped before a focused control or a keypad's document listener sees them.
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    return () => {
      clearTimeout(release);
      clearTimeout(settle);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp, true);
    };
  }, []);
}
