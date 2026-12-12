import { formatMoney, minorUnitDigits } from '@tallyui/core';
import { handoverSlip, type OutboxHealth, type RegisterSession } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { tenderLabel } from './tender-label';
import { closureMoney, closureWords } from './z-report';

/** The hand-over slip (TallyUI `handoverSlip`, the open session's X report naming the cashier) as printed lines, as TallyUI's on-screen `HandoverSlip` shows it. */
export function handoverSlipLines(
  { session, expected, salesCount, blind }: { session: RegisterSession; expected: Record<string, number>; salesCount: number; blind: boolean },
  { store, registerName, currency, timezone, locale, printedAt, cashier, outbox }: {
    store: string; registerName?: string; currency: string; timezone: string; locale: string; printedAt: string; cashier: string; outbox: Pick<OutboxHealth, 'sales' | 'tillUpdates'>;
  },
  t: AppT,
): string[] {
  // The bound register's name (CHECKLIST 6.1e), or the catalogue's default without one.
  const slip = handoverSlip({ session, cashier: { name: cashier }, registerName: registerName ?? t('vendurepos.handover_slip.register'), openedByName: session.opened_by ?? '', salesCount, expected, blind, outbox, context: { store: { name: store }, currency, timezone, locale, printedAt, exponent: minorUnitDigits(currency), formatMoney: closureMoney(currency), i18n: closureWords(t) } });
  return [
    t('vendurepos.handover_slip.title'),
    store,
    [slip.registerName, slip.openedAtTime && t('vendurepos.handover_slip.open_since', { time: slip.openedAtTime }), slip.openedByName].filter(Boolean).join(' · '),
    t('vendurepos.handover_slip.printed', { datetime: slip.document.order.printed.datetime }),
    t('vendurepos.handover_slip.handed_over_by', { name: slip.cashierName }),
    t('vendurepos.handover_slip.sales', { count: slip.salesCount }),
    ...Object.entries(slip.expected ?? {}).map(([method, amount]) =>
      t('vendurepos.handover_slip.expected', { tender: tenderLabel(method, t), amount: formatMoney({ amount, currency }) ?? '' })),
    ...(slip.unsentSales > 0 ? [t('vendurepos.handover_slip.unsent_sales', { count: slip.unsentSales })] : []),
    ...(slip.unsentTillUpdates > 0 ? [t('vendurepos.handover_slip.unsent_till_updates', { count: slip.unsentTillUpdates })] : []),
  ];
}
