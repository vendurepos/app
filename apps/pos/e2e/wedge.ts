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
 * Real key events for digits, . and Enter only. gapsMs[i] separates key i from key i + 1 regardless of machine load.
 * The page must be older than the sum of the gaps. Enter applies the keypad's last rendered number.
 * React renders between real events but cannot render inside one synchronous loop.
 */
export async function timedKeys(page: Page, keys: string[], gapsMs: number[]) {
  const cdp = await page.context().newCDPSession(page);
  let time = Date.now() - gapsMs.reduce((sum, gap) => sum + gap, 0);
  for (const [i, key] of keys.entries()) {
    const code = key === 'Enter' ? 'Enter' : key === '.' ? 'Period' : `Digit${key}`;
    const windowsVirtualKeyCode = key === 'Enter' ? 13 : key === '.' ? 190 : key.charCodeAt(0);
    const press = { key, code, windowsVirtualKeyCode, timestamp: time / 1000 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: key === 'Enter' ? '\r' : key, ...press });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...press });
    if (i < gapsMs.length) time += gapsMs[i];
  }
  await cdp.detach();
}
