import type { Page } from '@playwright/test';

declare global {
  interface Window { printJobs: number; printCalls: number; printsWithSheet: number; pagePrints: number; printedHtml: string[]; printedPages: string[]; printedModes: string[]; printedCellFontSizes: string[] }
}

/**
 * Playwright can't drive the OS print dialog, so every dialog print is recorded instead (ADR 0012): a receipt prints
 * from TallyUI's hidden print frame (#tallyui-print-frame), whose print() becomes a recorder that settles the transport
 * with the frame's afterprint. printJobs counts the receipts handed to that frame, as it is appended (the same moment as
 * the hand-over); printCalls counts the frame prints, 500 ms later. A later job removes an earlier frame before it prints,
 * but the superseded frame's print() still runs under the recorder, so printCalls counts it too, with an empty
 * printedHtml entry. A check that nothing went to the dialog reads printJobs; a poll for a print may read either.
 * printedHtml keeps each frame's body HTML at print time, printedPages keeps the whole document, with the style
 * TallyUI's frame adds, printedModes its document.compatMode ('CSS1Compat' is standards
 * mode) and printedCellFontSizes its first td's computed font-size (TallyUI removes the frame 1 s after the print, so
 * these are read as it prints); printsWithSheet counts the prints whose job was handed over, or printed, while the print
 * sheet was in the document.
 * window.print() (the page itself) only counts into pagePrints, which stays 0 for any receipt.
 * Installed on the current page, so a reload needs it again.
 */
export async function recordPrints(page: Page): Promise<void> {
  await page.evaluate(() => {
    const sheetShown = () => document.querySelector('[data-testid="receipt-dialog"]') !== null;
    window.printJobs = 0;
    window.printCalls = 0;
    window.printsWithSheet = 0;
    window.pagePrints = 0;
    window.printedHtml = [];
    window.printedPages = [];
    window.printedModes = [];
    window.printedCellFontSizes = [];
    window.print = () => { window.pagePrints++; };
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof HTMLIFrameElement) || node.id !== 'tallyui-print-frame') continue;
          // A job counts even if its frame never gets to print.
          window.printJobs++;
          if (node.contentWindow === null) continue;
          const frame = node;
          const frameWindow = node.contentWindow;
          // The transport writes the receipt into the frame as it appends it, and prints 500 ms later.
          const sheetAtJob = sheetShown();
          frameWindow.print = () => {
            window.printCalls++;
            if (sheetAtJob || sheetShown()) window.printsWithSheet++;
            const frameDoc = frame.contentDocument;
            window.printedHtml.push(frameDoc?.body.innerHTML ?? '');
            window.printedPages.push(frameDoc?.documentElement.outerHTML ?? '');
            window.printedModes.push(frameDoc?.compatMode ?? '');
            const cell = frameDoc?.querySelector('td');
            window.printedCellFontSizes.push(cell ? frameWindow.getComputedStyle(cell).fontSize : '');
            frameWindow.dispatchEvent(new Event('afterprint'));
          };
        }
      }
    }).observe(document.body, { childList: true });
  });
}
