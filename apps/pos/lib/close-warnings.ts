import { formatMoney } from '@tallyui/core';
import { switchWarnings, type PosRefund } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { openSince } from './open-since';

// Outbox counts are zero because the close already waits for unsent sales (lib/closure-hold.ts).
const ZERO_OUTBOX = { sales: { pending: 0, rejected: 0, stuck: 0 }, tillUpdates: { pending: 0, rejected: 0, stuck: 0 } };

/** Since TallyUI 6.55.0, switching sales can park a partly paid sale. */
export function paidOnOpenSales(livePaidMinor: number, parked: readonly { paidMinor?: number }[]): number {
  return parked.reduce((total, sale) => total + (sale.paidMinor ?? 0), livePaidMinor);
}

/** One thing a close leaves behind: a code (and count) the card words at render (9.3av). */
export type CloseWarningLine = { code: 'parkedSales'; count: number } | { code: 'partlyPaidSale' } | { code: 'waitingRefund'; id: string; orderId: string; amountMinor: number; createdAt: string };

/**
 * What a register close leaves behind on this till (AUDIT §4, v2's close warnings): parked sales and a partly paid
 * sale, as codes the card words. Unsent sales are left out: the close already waits for them (lib/closure-hold.ts).
 * The session's refunds the store has not confirmed come first (#1328): they warn and do not hold the close, because
 * the store can be out of reach for longer than a shift.
 */
export function closeWarningLines(parkedSales: number, paidMinor: number, refunds: readonly PosRefund[], sessionId: string | undefined): CloseWarningLine[] {
  const waiting = refunds.filter((refund) => refund.status === 'pending' && refund.sessionId === sessionId)
    .map(({ id, envelope: { payload } }) => ({ code: 'waitingRefund' as const, id, orderId: payload.orderId, amountMinor: payload.totalMinor, createdAt: payload.createdAt }))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const left = switchWarnings({ kind: 'register', outbox: ZERO_OUTBOX, parkedSales, paidMinor, sessionStatus: null }).warnings
    .filter((warning) => warning.code === 'parkedSales' || warning.code === 'partlyPaidSale')
    .map((warning) => warning.code === 'parkedSales'
      ? { code: warning.code, count: warning.count }
      : { code: warning.code });
  return [...waiting, ...left];
}

/** One close warning in the till's language: parked sales as a plural pair, never an English "s". */
export function closeWarningText(line: CloseWarningLine, t: AppT, { currency, locale, now }: { currency: string; locale: string; now: Date }): string {
  if (line.code === 'waitingRefund') {
    return t('vendurepos.close_warnings.waiting_refund', {
      amount: formatMoney({ amount: line.amountMinor, currency }) ?? '', time: openSince(new Date(line.createdAt), now, locale),
    });
  }
  return line.code === 'parkedSales'
    ? t('vendurepos.close_warnings.parked_sales', { count: line.count })
    : t('vendurepos.close_warnings.partly_paid');
}
