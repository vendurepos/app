import type { Page, TestInfo } from '@playwright/test';

declare global {
  interface Window { pressLog: string[] }
}

/**
 * #928: a tap focused the tile but added no cart line. CI keeps no traces, so record where each press landed.
 * Each reload starts an empty log. The log prints only on failure.
 */
export async function installPressLog(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.pressLog = [];
    const t0 = performance.now();
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'focusin']) {
      window.addEventListener(type, (event) => {
        if (window.pressLog.length >= 300) return;
        const target = event.target instanceof Element ? event.target : null;
        const tag = target?.tagName ?? '?';
        const testId = target?.closest('[data-testid]')?.getAttribute('data-testid') ?? '-';
        const x = event instanceof MouseEvent ? Math.round(event.clientX) : '';
        const y = event instanceof MouseEvent ? Math.round(event.clientY) : '';
        const path = event.composedPath()
          .filter((node): node is Element => node instanceof Element && node.hasAttribute('data-testid'))
          .slice(0, 4)
          .map((node) => node.getAttribute('data-testid'))
          .join('>');
        window.pressLog.push(`${Math.round(performance.now() - t0)} ${event.type} ${tag}@${testId} xy=${x},${y} path=${path}`);
      }, { capture: true, passive: true });
    }
  });
}

/**
 * #928: a tap focused the tile but added no cart line. CI keeps no traces, so attach and print the log only on failure.
 */
export async function reportPressLog(page: Page, testInfo: TestInfo): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus) return;
  try {
    const log = await page.evaluate(() => window.pressLog ?? ['(no log)']).catch(() => ['(page closed)']);
    const body = log.join('\n');
    await testInfo.attach('press-log', { body, contentType: 'text/plain' });
    console.log(`[press-log] ${testInfo.title}\n${body}`);
  } catch {
    return;
  }
}
