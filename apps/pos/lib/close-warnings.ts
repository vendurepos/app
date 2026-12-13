import { switchWarnings } from '@tallyui/pos';
import type { AppT } from './app-strings';

// Outbox counts are zero because the close already waits for unsent sales (lib/closure-hold.ts).
const ZERO_OUTBOX = { sales: { pending: 0, rejected: 0, stuck: 0 }, tillUpdates: { pending: 0, rejected: 0, stuck: 0 } };

/** One thing a close leaves behind: a code (and count) the card words at render (9.3av). */
export type CloseWarningLine = { code: 'parkedSales'; count: number } | { code: 'partlyPaidSale' };

/**
 * What a register close leaves behind on this till (AUDIT §4, v2's close warnings): parked sales and a partly paid
 * sale, as codes the card words. Unsent sales are left out: the close already waits for them (lib/closure-hold.ts).
 */
export function closeWarningLines(parkedSales: number, paidMinor: number): CloseWarningLine[] {
  return switchWarnings({ kind: 'register', outbox: ZERO_OUTBOX, parkedSales, paidMinor, sessionStatus: null }).warnings
    .filter((warning) => warning.code === 'parkedSales' || warning.code === 'partlyPaidSale')
    .map((warning) => warning.code === 'parkedSales'
      ? { code: warning.code, count: warning.count }
      : { code: warning.code });
}

/** One close warning in the till's language: parked sales as a plural pair, never an English "s". */
export function closeWarningText(line: CloseWarningLine, t: AppT): string {
  return line.code === 'parkedSales'
    ? t('vendurepos.close_warnings.parked_sales', { count: line.count })
    : t('vendurepos.close_warnings.partly_paid');
}
