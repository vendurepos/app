import { formatMoney, minorUnitDigits } from '@tallyui/core';
import { buildXReportDocument, formatClosureDate, minorToDecimal, type CashMovement, type RegisterSession } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { tenderLabel } from './tender-label';
import { closureMoney, closureWords } from './z-report';

export function xReportLines(
  { session, expected, movements, salesCount, blind, failedRefunds = [] }: {
    session: RegisterSession; expected: Record<string, number>; movements: readonly CashMovement[]; salesCount: number; blind: boolean;
    failedRefunds?: readonly { method: string; amountMinor: number; observedAt: string; orderCode?: string }[];
  },
  { store, currency, timezone, locale, printedAt }: { store: string; currency: string; timezone: string; locale: string; printedAt: string },
  t: AppT,
): string[] {
  const exponent = minorUnitDigits(currency);
  const { closure, order } = buildXReportDocument(session, {
    store: { name: store }, currency, timezone, locale, printedAt, exponent, formatMoney: closureMoney(currency), i18n: closureWords(t),
    expected: blind ? {} : expected,
    breakdowns: {
      movements: movements.map((m) => ({ ...m, amount: minorToDecimal(m.amountMinor, exponent) })),
      transaction_count: salesCount,
    },
  });
  const { breakdowns } = closure;
  return [
    t('vendurepos.x_report.title'),
    store,
    t('vendurepos.x_report.opened', { datetime: closure.opened_at.datetime }),
    t('vendurepos.x_report.printed', { datetime: order.printed.datetime }),
    t('vendurepos.x_report.sales', { sales: salesCount }),
    t('vendurepos.x_report.opening_float', { amount: breakdowns.opening_float.counted_display }),
    ...breakdowns.movements.map((movement) => {
      const values = { type: String(movement.type_label), amount: String(movement.amount_display), reason: String(movement.reason) };
      return movement.voided ? t('vendurepos.x_report.movement_voided', values) : t('vendurepos.x_report.movement', values);
    }),
    ...closure.tenders.map((tender) => t('vendurepos.x_report.tender_expected', { tender: tenderLabel(tender.name, t), amount: String(tender.expected_display) })),
    ...failedRefunds.map(({ method, amountMinor, observedAt, orderCode }) => {
      const money = formatMoney({ amount: amountMinor, currency }) ?? '';
      const time = formatClosureDate(observedAt, { timezone, locale }).datetime;
      const order = typeof orderCode === 'string' ? orderCode.trim() : '';
      if (order.length > 0) {
        if (method === 'cash') return t('vendurepos.x_report.failed_refund_cash_order', { amount: money, order, time });
        return t('vendurepos.x_report.failed_refund_order', { amount: money, order, time });
      }
      if (method === 'cash') return t('vendurepos.x_report.failed_refund_cash', { amount: money, time });
      return t('vendurepos.x_report.failed_refund', { amount: money, time });
    }),
  ];
}
