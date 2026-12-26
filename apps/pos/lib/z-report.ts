import { formatMoney, minorUnitDigits } from '@tallyui/core';
import { buildClosureDocument, closureFigures, type Closure } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { tenderLabel } from './tender-label';

/** The words TallyUI's closure documents take as `i18n`: the cash-movement types and the variance words, from the app catalogue. */
export const closureWords = (t: AppT) => ({
  over: t('vendurepos.closure_words.over'),
  short: t('vendurepos.closure_words.short'),
  exact: t('vendurepos.closure_words.exact'),
  paid_in: t('vendurepos.closure_words.paid_in'),
  paid_out: t('vendurepos.closure_words.paid_out'),
  no_sale: t('vendurepos.closure_words.no_sale'),
  void: t('vendurepos.closure_words.void'),
  discarded_parked_sale: t('vendurepos.closure_words.discarded_parked_sale'),
  discarded_unreadable: t('vendurepos.closure_words.discarded_unreadable'),
  late_refund: t('vendurepos.closure_words.late_refund'),
  late_refund_paid_before: t('vendurepos.closure_words.late_refund_paid_before'),
  late_refund_no_cash: t('vendurepos.closure_words.late_refund_no_cash'),
});

// The document carries decimal strings; an absent figure stays blank.
export const closureMoney = (currency: string) => (value: string): string =>
  value === '' ? '' : formatMoney({ amount: Math.round(Number(value) * 10 ** minorUnitDigits(currency)), currency }) ?? '';

// A figure the closure was frozen with prints; one it was frozen without (absent or null) prints no line, never 0.00.
const frozenLine = (minor: unknown, line: string): string[] =>
  typeof minor === 'number' && Number.isFinite(minor) ? [line] : [];

/**
 * The Z report as printed lines, from TallyUI's closure document (`buildClosureDocument`): every figure is the closure's
 * own, frozen by `writeClosure`, and nothing is recomputed here. The period's refunds and the register's perpetual
 * totals print in v2's order, each only when the closure was frozen with it. The mixed tax rounding note is printed
 * when the document carries it (TallyUI #318).
 */
export function zReportLines(closure: Closure, { store, currency, timezone, locale, printedAt }: {
  store: string; currency: string; timezone: string; locale: string; printedAt: string;
}, t: AppT): string[] {
  const exponent = minorUnitDigits(currency);
  const { closure: z } = buildClosureDocument(closure, {
    store: { name: store }, currency, timezone, locale, printedAt, exponent, formatMoney: closureMoney(currency), i18n: closureWords(t),
  });
  const { breakdowns } = z;
  const note = closureFigures(closure).varianceNote;
  const lateRefunds = z.late_refunds ?? [];
  const noted = z.noted_late_refunds ?? [];
  const refundLines = (late: typeof lateRefunds[number]) => [
    t('vendurepos.z_report.late_refund', { name: String(late.name), amount: late.amount_display }),
    ...('cash_display' in late ? [`  ${t('vendurepos.z_report.late_refund_cash', { amount: String(late.cash_display) })}`] : []),
    ...(late.tax_display ? [`  ${t('vendurepos.z_report.late_refund_tax', { amount: late.tax_display })}`] : []),
  ];
  return [
    t('vendurepos.z_report.title', { number: closure.number }),
    store,
    t('vendurepos.z_report.opened', { datetime: z.opened_at.datetime }),
    t('vendurepos.z_report.closed', { datetime: z.closed_at.datetime }),
    ...(typeof breakdowns.transaction_count === 'number' ? [t('vendurepos.z_report.sales', { sales: breakdowns.transaction_count })] : []),
    t('vendurepos.z_report.sales_total', { amount: String(z.period_sales_total_display) }),
    ...frozenLine(closure.period_refunds_total_minor, t('vendurepos.z_report.refunds_total', { amount: String(z.period_refunds_total_display) })),
    ...(typeof breakdowns.opening_float.counted_display === 'string' && breakdowns.opening_float.counted_display !== ''
      ? [t('vendurepos.z_report.opening_float', { amount: breakdowns.opening_float.counted_display })] : []),
    ...breakdowns.payment_methods.map((method) =>
      t('vendurepos.z_report.tender_sales', { tender: tenderLabel(String(method.name), t), amount: String(method.sales_display) })),
    ...breakdowns.tax_rates.map((rate) => t('vendurepos.z_report.tax_rate', {
      rate: String(rate.name), net: String(rate.net_display), tax: String(rate.tax_display), gross: String(rate.gross_display),
    })),
    ...breakdowns.movements.map((movement) => {
      const values = { type: String(movement.type_label), amount: String(movement.amount_display), reason: String(movement.reason) };
      return movement.voided ? t('vendurepos.z_report.movement_voided', values) : t('vendurepos.z_report.movement', values);
    }),
    ...z.tenders.flatMap((tender) => {
      const name = tenderLabel(tender.name, t);
      return [
        t('vendurepos.z_report.tender_expected', { tender: name, amount: String(tender.expected_display) }),
        ...(tender.counted === '' ? [] : [
          t('vendurepos.z_report.tender_counted', { tender: name, amount: String(tender.counted_display) }),
          t('vendurepos.z_report.tender_variance', { tender: name, amount: String(tender.variance_display) }),
        ]),
      ];
    }),
    ...(typeof note === 'string' && note.trim() !== '' ? [t('vendurepos.z_report.count_note', { note: note.trim() })] : []),
    // #595: refunds made in an earlier session and confirmed in this one; TallyUI's own note is English only, so ours prints.
    ...lateRefunds.flatMap(refundLines),
    ...(lateRefunds.length > 0 ? [t('vendurepos.z_report.late_refund_note')] : []),
    ...noted.flatMap((late) => [
      ...refundLines(late),
      ...('closure_number' in late && typeof late.closure_number === 'number'
        ? [`  ${t('vendurepos.z_report.noted_late_refund_closure', { number: late.closure_number })}`] : []),
    ]),
    ...(noted.length > 0 ? [t('vendurepos.z_report.noted_late_refund_note')] : []),
    ...(noted.some((late) => 'cash' in late && Number(late.cash) > 0) ? [t('vendurepos.z_report.noted_late_refund_cash_note')] : []),
    ...frozenLine(closure.perpetual_sales_total_minor, t('vendurepos.z_report.perpetual_sales', { amount: String(z.perpetual_sales_total_display) })),
    ...frozenLine(closure.perpetual_refunds_total_minor, t('vendurepos.z_report.perpetual_refunds', { amount: String(z.perpetual_refunds_total_display) })),
    ...(typeof breakdowns.approved_by_name === 'string' && breakdowns.approved_by_name !== ''
      ? [t('vendurepos.z_report.approved_by', { name: breakdowns.approved_by_name })] : []),
    // U11: each parked sale discarded with a manager's approval, named for information only; its legs are already in the tenders.
    // TallyUI leaves the amount blank when this session only discarded the sale and its legs are in other sessions.
    ...(z.discarded_parked_sales ?? []).flatMap((sale) => [
      sale.amount_display === ''
        ? t('vendurepos.z_report.discarded_parked_sale_no_amount', { name: sale.name, approver: sale.approved_by_name, datetime: sale.discarded_at.datetime })
        : t('vendurepos.z_report.discarded_parked_sale', { name: sale.name, amount: sale.amount_display, approver: sale.approved_by_name, datetime: sale.discarded_at.datetime }),
      ...(sale.note ? [`  ${t('vendurepos.z_report.discarded_note', { note: sale.note })}`] : []),
    ]),
    ...(closure.unsynced_count > 0 ? [unsyncedNote(closure.unsynced_count, t)] : []),
    ...(z.tax_rounding_note ? [z.tax_rounding_note] : []),
  ];
}

/**
 * The closure's orders not yet sent when it was written (its own `unsynced_count`): the closure waits for them
 * (lib/closure-hold.ts), so the store's view of this session lags the Z until they are sent.
 */
export const unsyncedNote = (count: number, t: AppT) => t('vendurepos.z_report.unsynced', { count });
