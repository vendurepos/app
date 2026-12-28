import type { Page } from '@playwright/test';

/**
 * A keyboard-wedge scan at scanner speed: each key's keydown and keyup, then Enter's, dispatched to the focus in one
 * synchronous loop, so every gap is well under WEDGE_KEY_GAP_MS however loaded the machine (Playwright's per-key round
 * trips can exceed it on a CI runner). Each key does what a real one would: an uncancelled printable keydown in a text
 * input inserts its character, an uncancelled Enter clicks a focused <button> (react-native-web leaves a native button's
 * press to that click), and the keyup always follows (it presses any other control), so a key the listener fails to
 * hold still reaches the field or presses the control.
 * `end` is the keys sent after the code; an uncancelled Tab blurs the focused element, as the browser would.
 */
export async function wedgeScan(page: Page, code: string, end: string[] = ['Enter']) {
  await page.evaluate((keys) => {
    for (const key of keys) {
      const target = document.activeElement ?? document.body;
      const init = { key, bubbles: true, cancelable: true };
      const typed = target.dispatchEvent(new KeyboardEvent('keydown', init));
      if (typed && key.length === 1 && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
        document.execCommand('insertText', false, key);
      } else if (typed && key === 'Enter' && target instanceof HTMLButtonElement) {
        target.click();
      } else if (typed && key === 'Tab' && target instanceof HTMLElement) {
        target.blur();
      }
      target.dispatchEvent(new KeyboardEvent('keyup', init));
    }
  }, [...code, ...end]);
}

/**
 * Keys with set times between them, however loaded the machine: gapsMs[i] separates key i from key i + 1.
 * For keypads only, this types into no input field.
 */
export async function timedKeys(page: Page, keys: string[], gapsMs: number[]) {
  await page.evaluate(({ keys, gapsMs }) => {
    let value = performance.now() - gapsMs.reduce((sum, gap) => sum + gap, 0);
    for (const [i, key] of keys.entries()) {
      const target = document.activeElement ?? document.body;
      const init = { key, bubbles: true, cancelable: true };
      const event = new KeyboardEvent('keydown', init);
      Object.defineProperty(event, 'timeStamp', { value });
      target.dispatchEvent(event);
      target.dispatchEvent(new KeyboardEvent('keyup', init));
      if (i < gapsMs.length) value += gapsMs[i];
    }
  }, { keys, gapsMs });
}
