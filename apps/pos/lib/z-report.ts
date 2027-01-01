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
  discarded_cash_given_back: t('vendurepos.closure_words.discarded_cash_given_back'),
  discarded_cash_kept: t('vendurepos.closure_words.discarded_cash_kept'),
  late_refund: t('vendurepos.closure_words.late_refund'),
  late_refund_paid_before: t('vendurepos.closure_words.late_refund_paid_before'),
  late_refund_no_cash: t('vendurepos.closure_words.late_refund_no_cash'),
  cards_to_check: t('vendurepos.closure_words.cards_to_check'),
  late_card_payments: t('vendurepos.closure_words.late_card_payments'),
  late_card_confirmed: t('vendurepos.closure_words.late_card_confirmed'),
  late_card_not_taken: t('vendurepos.closure_words.late_card_not_taken'),
  late_card_hold_open: t('vendurepos.closure_words.late_card_hold_open'),
  outside_session_cash: t('vendurepos.closure_words.outside_session_cash'),
  outside_session_payment: t('vendurepos.closure_words.outside_session_payment'),
  outside_session_counted: t('vendurepos.closure_words.outside_session_counted'),
  outside_session_not_counted: t('vendurepos.closure_words.outside_session_not_counted'),
  outside_session_in_sales: t('vendurepos.closure_words.outside_session_in_sales'),
  outside_session_discarded: t('vendurepos.closure_words.outside_session_discarded'),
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
  // Noted refunds paid in cash; one without a closure number may come from another till's session.
  const notedCash = noted.filter((late) => 'cash' in late && Number(late.cash) > 0);
  const { cards_to_check: toCheck, late_card_payments: lateCards } = z;
  const lateCardLine = (card: { name: string; amount_display: string; closure_number: number; closed_at: Record<string, string> }) =>
    `  ${t('vendurepos.z_report.late_card', { name: card.name, amount: card.amount_display, number: card.closure_number, datetime: card.closed_at.datetime })}`;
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
    // Card payments still to check at the close, then each one carried over from an earlier session.
    ...(toCheck ? [
      t('vendurepos.z_report.cards_to_check', { name: toCheck.name, count: toCheck.count, amount: toCheck.amount_display }),
      ...(toCheck.carried ?? []).map((card) => `  ${card.closure_number === null
        ? t('vendurepos.z_report.cards_to_check_carried_earlier', { amount: card.amount_display })
        : t('vendurepos.z_report.cards_to_check_carried', { number: card.closure_number, datetime: card.closed_at.datetime, amount: card.amount_display })}`),
    ] : []),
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
    ...(notedCash.length > 0 ? [notedCash.some((late) => !('closure_number' in late && typeof late.closure_number === 'number'))
      ? t('vendurepos.z_report.noted_late_refund_cash_note_earlier') : t('vendurepos.z_report.noted_late_refund_cash_note')] : []),
    // Card payments of earlier sessions decided since; their totals are their own and in no other figure of this Z.
    ...(lateCards ? [
      lateCards.name,
      ...lateCards.lines.flatMap((card) => [
        lateCardLine(card),
        ...(card.sale_count === undefined ? [] : [`    ${card.sale_count > 0
          ? t('vendurepos.z_report.late_card_add_sale') : t('vendurepos.z_report.late_card_remove_sale')}`]),
      ]),
      ...(lateCards.lines.length > 0 ? [
        ...(Number(lateCards.in) > 0 ? [`  ${t('vendurepos.z_report.late_card_in', { amount: String(lateCards.in_display) })}`] : []),
        ...(Number(lateCards.out) > 0 ? [`  ${t('vendurepos.z_report.late_card_out', { amount: String(lateCards.out_display) })}`] : []),
        ...(lateCards.net_display === undefined ? [] : [`  ${t('vendurepos.z_report.late_card_net', { amount: lateCards.net_display })}`]),
        ...(lateCards.sale_count === undefined ? []
          : [`  ${t('vendurepos.z_report.late_card_sales', { count: `${lateCards.sale_count > 0 ? '+' : ''}${lateCards.sale_count}` })}`]),
        ...lateCards.tax_rates.map(({ rate, code, net_display: net, tax_display: tax }) => `  ${code
          ? t('vendurepos.z_report.late_card_tax_code', { rate, code, net, tax }) : t('vendurepos.z_report.late_card_tax', { rate, net, tax })}`),
      ] : []),
      ...lateCards.unknown.flatMap((card) => [lateCardLine(card), `    ${t('vendurepos.z_report.late_card_unknown', { number: card.closure_number })}`]),
      t('vendurepos.z_report.late_card_note'),
    ] : []),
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
    // Each payment taken with no register session known, named for information only; no figure is recomputed from it.
    ...(z.taken_outside_session ?? []).flatMap((entry) => [
      t('vendurepos.z_report.outside_session', {
        name: entry.name, tender: tenderLabel(String(entry.method), t), amount: entry.amount_display, datetime: entry.taken_at.datetime,
      }),
      `  ${t('vendurepos.z_report.outside_session_note', { note: entry.note })}`,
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
