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

/** Sets a controlled input's value as typing does: the native setter, so React sees a change, then an input event. */
function setValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Calls `onScan(code)` for a keyboard-wedge scan wherever the focus is: a burst of scanner-fast printable keys at least
 * as long as the till's scanner setting (WEDGE_MIN_LENGTH by default), ended by a scanner-fast Enter.
 * The scan's Enter, and outside a text field every scanner-fast key of the burst (keydown and keyup), go no further,
 * so a scanned space or letter never presses a focused row, switch, tab or button (#798); the burst's first key,
 * typed at any speed, still does.
 * As in WCPOS, a key typed into a text input, textarea or contenteditable belongs to the typist whatever its
 * speed, and drops any burst begun outside it: a field handles its own Enter (the catalogue's search looks the code up).
 * A money field is the exception (Front desk, 2026-09-30: a barcode in an amount is a money error): a burst into it is
 * a scan too, and never reaches the field; typing at human speed stays typing.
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
    // The burst's keys stopped on keydown, whose keyup is stopped too: a role="button" presses on the keyup (#798).
    const stopped = new Set<string>();
    let lastKeyAt = -Infinity;
    let gapMs = WEDGE_KEY_GAP_MS;
    // A run of keys into a money field: the field, and the keys kept out of it until the run proves not to be a scan.
    let field: HTMLInputElement | null = null;
    let held = '';
    let release: ReturnType<typeof setTimeout> | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    // Whether this burst's held keys have gone into the field already.
    let flushed = false;
    // A run that turns out not to be a scan (a slow key follows, or a named key, or nothing) is typing: its held keys go
    // in at the caret, replacing a selection, through the native setter and an input event as a key would.
    function flush() {
      clearTimeout(release);
      if (!field || !held) return;
      const start = field.selectionStart ?? field.value.length;
      setValue(field, field.value.slice(0, start) + held + field.value.slice(field.selectionEnd ?? start));
      field.setSelectionRange(start + held.length, start + held.length);
      held = '';
      flushed = true;
    }
    // The release timer runs on the wall clock: a main thread stalled mid-scan fires it before the scan's queued keys
    // are handled (#88). So it yields once, letting queued input in first, and flushes only if no key came meanwhile.
    // event.timeStamp and performance.now() share the document's time origin (DOM spec, in every current engine).
    function settleRun() {
      settle = setTimeout(() => { if (performance.now() - lastKeyAt >= gapMs) flush(); }, 0);
    }
    function onKeyDown(event: KeyboardEvent) {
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
      if (!burst) gapMs = loadScannerKeyGapMs();
      const fast = event.timeStamp - lastKeyAt < gapMs && money === field;
      if (event.key === 'Enter') {
        const code = stripScanAffixes(burst, loadScannerAffixes());
        burst = '';
        // A burst part flushed into the field anyway is typing to its end, Enter included: a scan can't restore the
        // amount, as a restore never undoes the onChangeText the flush reached, so the field shows what happened.
        if (!fast || code.length < loadScannerMinLength() || flushed) {
          flush();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        // The scan's keys never reached a money field, so it changed nothing: drop them.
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
          field = money;
          flushed = false;
        }
        burst = fast ? burst + event.key : event.key;
        lastKeyAt = event.timeStamp;
        // Every key into a money field, the first included, is held until the run is known: a key that typed would
        // reach the field's onChangeText, whose effects (a cash payment, the tile counts) no later restore undoes.
        if (field) {
          event.preventDefault();
          held += event.key;
          clearTimeout(release);
          release = setTimeout(settleRun, gapMs);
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
    // Capture, so the scan's Enter and the burst's keys, keyup included, are stopped before a focused control sees them.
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
