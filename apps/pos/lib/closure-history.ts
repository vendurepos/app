import { vendureRegisterReadToIso, type VendureMoneyUnits } from '@tallyui/connector-vendure';
import { formatMoney, minorUnitDigits } from '@tallyui/core';
import { clampClosureScope, exportCsv, formatClosureDate, selectClosureRows, varianceText, type Closure } from '@tallyui/pos';
import { useMemo } from 'react';
import type { AppT } from './app-strings';
import { fetchRegisters, registerLabel, type ListedRegister } from './register-choice';
import { sessionContext, type Session } from './session';
import { zReportLines } from './z-report';

export type ClosureHistoryRow = {
  id: string; registerId: string; register: string; number: number; closedAt: string; salesTotal: string; cashAtOpen: string; cashAtClose: string; variance: string;
  expected: string; day: string; dayLabel: string;
};

/** A register with a live session (GET /tally/v1/registers), as the Closures view's open row. */
export type OpenSessionRow = { registerId: string; register: string; status: 'open' | 'counting'; since: string };

/** The Closures view's filters (v2 10b): a period of store days, a register and a cashier (`closed_by`), each null for all. */
export type ClosureFilters = { from: string; to: string; registerId: string | null; cashier: string | null };

/** One closure of the plugin's GET /tally/v1/registers/:id (packages/vendure-plugin/src/api/registers.controller.ts). */
export type TallyClosureRead = {
  closureId: string; sessionId: string; registerId: string; number: number; businessDay: string | null; openedAt: string; closedAt: string;
  closedBy: string | null; approvedBy: string | null; tillExpected?: Record<string, number>; counted: Record<string, number>;
  // 4.3c: the plugin omits tillExpected, expected, variance and paid in/out for a caller without ApproveTallyPosVariance.
  expected?: Record<string, number>; variance?: Record<string, number>; periodSalesTotalMinor: number; periodRefundsTotalMinor: number;
  perpetualSalesTotalMinor: number; perpetualRefundsTotalMinor: number; unsyncedCount: number; unsyncedTotalMinor: number;
  softwareVersion: string; orderIds: string[]; movementIds: string[]; receivedAt: string;
  countedFloatMinor?: number; paidInMinor?: number; paidOutMinor?: number; // an older plugin lacks these
  countNote?: string | null; // Register contract 5: withheld from blind readers and absent from older plugins.
};

/** A server closure as TallyUI's Closure: its float and count note when present, and no print state. */
export function closureFromRead(read: TallyClosureRead, storeKey: string): Closure {
  return {
    id: read.closureId, server_closure_id: read.closureId, session_id: read.sessionId, register_id: read.registerId, store_key: storeKey,
    business_day: read.businessDay ?? '', closed_by: read.closedBy, number: read.number, opened_at: read.openedAt, closed_at: read.closedAt,
    till_expected: read.tillExpected ?? {}, expected: read.expected ?? {}, counted: read.counted, variance: read.variance ?? {},
    period_sales_total_minor: read.periodSalesTotalMinor, period_refunds_total_minor: read.periodRefundsTotalMinor,
    perpetual_sales_total_minor: read.perpetualSalesTotalMinor, perpetual_refunds_total_minor: read.perpetualRefundsTotalMinor,
    unsynced_count: read.unsyncedCount, unsynced_total_minor: read.unsyncedTotalMinor, software_version: read.softwareVersion,
    breakdowns: {
      ...(typeof read.countedFloatMinor === 'number'
        ? { opening_float: { expected_minor: null, counted_minor: read.countedFloatMinor, variance_minor: null } } : {}),
      ...(typeof read.countNote === 'string' && read.countNote.trim() !== '' ? { variance_note: read.countNote } : {}),
    },
    order_ids: read.orderIds, movement_ids: read.movementIds, printed_at: null, print_count: 0, number_retried: false, corrections_count: 0,
  };
}

/** The local closures, then each server closure this till does not hold: the local copy keeps its breakdowns and print state. */
export function mergeClosures(local: readonly Closure[], remote: readonly Closure[]): Closure[] {
  const held = new Set(local.flatMap((row) => [row.id, row.server_closure_id]));
  return [...local, ...remote.filter((row) => !held.has(row.id))];
}

export const closureRegisterNames = (registers: readonly Pick<ListedRegister, 'id' | 'lastDeviceName'>[], t: AppT): Record<string, string> =>
  Object.fromEntries(registers.map(register => [register.id, registerLabel(register, t)]));

/** The registers' names in the till's language: re-worded when `t` changes (a language switch), with no refetch (#852, #992). */
export function useClosureRegisterNames(registers: readonly Pick<ListedRegister, 'id' | 'lastDeviceName'>[], t: AppT): Record<string, string> {
  return useMemo(() => closureRegisterNames(registers, t), [registers, t]);
}

/** Every listed register's closures (one page of 100 each: the 92-day window at one a day) and its live session's float. */
export async function fetchChannelClosures(session: Session, storeKey: string, units: VendureMoneyUnits | null, signal?: AbortSignal): Promise<{
  closures: Closure[]; registers: ListedRegister[]; floats: Record<string, number>; printable: string[];
}> {
  if (!units) throw new Error('The store money has not been read');
  const listed = await fetchRegisters(session, signal);
  const pages = await Promise.all(listed.map(async ({ id }) => {
    const response = await fetch(`${session.url}/tally/v1/registers/${encodeURIComponent(id)}?take=100`, { headers: sessionContext(session).headers, signal });
    if (!response.ok) throw new Error(`GET /tally/v1/registers/${id} answered ${response.status}`);
    const body: { session: { countedFloatMinor?: unknown; status?: unknown; movements?: unknown } | null; closures: { items: TallyClosureRead[] } } = vendureRegisterReadToIso(await response.json(), units);
    const float = body.session?.countedFloatMinor;
    // An open session whose read carries its movements (an older plugin sends none) can print its X report here.
    const printable = body.session?.status === 'open' && Array.isArray(body.session.movements);
    return { id, float: typeof float === 'number' ? float : undefined, printable, closures: body.closures.items.map((read) => closureFromRead(read, storeKey)) };
  }));
  return { closures: pages.flatMap((page) => page.closures),
    registers: listed, floats: Object.fromEntries(pages.flatMap(({ id, float }) => float === undefined ? [] : [[id, float]])),
    printable: pages.flatMap(({ id, printable }) => printable ? [id] : []) };
}

// TallyUI exportCsv's label keys, worded from the app catalogue.
const csvLabels = (t: AppT): Record<string, string> => ({
  'reports.csv_business_day': t('vendurepos.closure_list.csv_business_day'), 'reports.csv_closure': t('vendurepos.closure_list.csv_closure'),
  'reports.csv_register': t('vendurepos.closure_list.csv_register'), 'reports.csv_store': t('vendurepos.closure_list.csv_store'),
  'reports.csv_opened': t('vendurepos.closure_list.csv_opened'), 'reports.csv_closed': t('vendurepos.closure_list.csv_closed'),
  'reports.csv_closer': t('vendurepos.closure_list.csv_closed_by'), 'register.unknown_cashier': t('vendurepos.closure_list.csv_unknown_cashier'),
  'reports.document.expected': t('vendurepos.closure_list.csv_expected'), 'register.counted': t('vendurepos.closure_list.csv_counted'),
  'register.variance': t('vendurepos.closure_list.csv_variance'), 'register.short': t('vendurepos.closure_list.variance_short'),
  'register.over': t('vendurepos.closure_list.variance_over'), 'reports.exact': t('vendurepos.closure_list.variance_exact'),
  'reports.csv_status': t('vendurepos.closure_list.csv_status'), 'register.unsynced': t('vendurepos.closure_list.csv_unsynced'),
  'reports.corrected': t('vendurepos.closure_list.csv_corrected'), 'reports.csv_note': t('vendurepos.closure_list.csv_note'),
});

function listedClosures(rows: readonly Closure[], { storeKey, timezone, today, filters }: {
  storeKey: string; timezone: string; today: string; filters?: ClosureFilters;
}): Closure[] {
  return selectClosureRows(rows, clampClosureScope({
    from: filters?.from ?? '0000-01-01', to: filters?.to ?? today, registerId: filters?.registerId ?? '', storeKey, cashier: filters?.cashier ?? undefined,
  }, today), timezone);
}

export function closureHistoryRows(rows: readonly Closure[], { ownRegisterId, names, storeKey, currency, timezone, locale, today, blind, filters, t }: {
  ownRegisterId: string; names: Record<string, string>; storeKey: string; currency: string; timezone: string; locale: string; today: string; blind: boolean; filters?: ClosureFilters; t: AppT;
}): ClosureHistoryRow[] {
  const exponent = minorUnitDigits(currency);
  const words: Record<string, string> = { 'register.exact': t('vendurepos.closure_list.variance_exact'), 'register.short': t('vendurepos.closure_list.variance_short'), 'register.over': t('vendurepos.closure_list.variance_over') };
  const cash = (amount: unknown) => blind || typeof amount !== 'number' ? '' : formatMoney({ amount, currency }) ?? '';
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return listedClosures(rows, { storeKey, timezone, today, filters })
    .map((row) => ({ row, closed: formatClosureDate(row.closed_at, { timezone, locale }) }))
    .map(({ row, closed }) => ({
      id: row.id,
      registerId: row.register_id,
      register: row.register_id === ownRegisterId ? t('vendurepos.register_choice.this_device') : names[row.register_id] ?? registerLabel({ id: row.register_id, lastDeviceName: null }, t),
      number: row.number,
      closedAt: closed.datetime,
      salesTotal: blind ? '' : formatMoney({ amount: row.period_sales_total_minor, currency }) ?? '',
      cashAtOpen: cash((row.breakdowns.opening_float as { counted_minor?: unknown } | undefined)?.counted_minor),
      cashAtClose: cash(row.counted.cash),
      variance: !blind && typeof row.variance.cash === 'number'
        ? varianceText(row.variance.cash, exponent,
          (major) => formatMoney({ amount: Math.round(major * 10 ** exponent), currency }) ?? '', (key) => words[key]) : '',
      expected: cash(row.expected.cash),
      day: closed.date_ymd,
      dayLabel: closed.date_ymd === today ? t('vendurepos.closure_list.day_today') : closed.date_ymd === yesterday ? t('vendurepos.closure_list.day_yesterday') : closed.date,
    }));
}

/** One row per listed register with a live session, this device's as the own-register label; given `own` (its local session or null), that row comes from it. */
export function openSessionRows(registers: readonly ListedRegister[], { ownRegisterId, timezone, locale, own, t }: {
  ownRegisterId: string; timezone: string; locale: string; own?: { status: string; openedAt: string } | null; t: AppT;
}): OpenSessionRow[] {
  const local: OpenSessionRow[] = own && (own.status === 'open' || own.status === 'counting')
    ? [{ registerId: ownRegisterId, register: t('vendurepos.register_choice.this_device'), status: own.status, since: formatClosureDate(own.openedAt, { timezone, locale }).datetime }] : [];
  return [...local, ...registers.flatMap((listed) => listed.session && !(own !== undefined && listed.id === ownRegisterId) ? [{
    registerId: listed.id, register: listed.id === ownRegisterId ? t('vendurepos.register_choice.this_device') : registerLabel(listed, t), status: listed.session.status,
    since: formatClosureDate(listed.session.openedAt, { timezone, locale }).datetime,
  }] : [])];
}

/**
 * v2's Closures tiles over the listed closures: sessions (open and closed), the summed cash variance, the floats of the open
 * sessions and the listed closures, the listed closures' expected cash less float (signed) and the summed cash counted.
 */
export function closureSummary(closures: readonly Closure[], { open, openFloats = [], storeKey, currency, timezone, today, blind, filters, t }: {
  open: number; openFloats?: readonly (number | undefined)[]; storeKey: string; currency: string; timezone: string; today: string; blind: boolean; filters?: ClosureFilters; t: AppT;
}): { sessions: string; sessionsNote: string; discrepancy: string; cashAtOpen: string; cashActivity: string; cashAtClose: string } {
  const listed = listedClosures(closures, { storeKey, timezone, today, filters });
  const sum = (pick: (row: Closure) => unknown) => blind || listed.length === 0 ? '—'
    : formatMoney({ amount: listed.reduce((total, row) => total + (typeof pick(row) === 'number' ? pick(row) as number : 0), 0), currency }) ?? '—';
  const float = (row: Closure) => (row.breakdowns.opening_float as { counted_minor?: unknown } | undefined)?.counted_minor;
  const floats = [...openFloats, ...listed.map(float)].filter((amount): amount is number => typeof amount === 'number');
  const moved = listed.flatMap((row) => { const cash = row.expected.cash, at = float(row); return typeof cash === 'number' && typeof at === 'number' ? [cash - at] : []; });
  const activity = moved.reduce((total, amount) => total + amount, 0);
  return {
    sessions: String(open + listed.length), sessionsNote: t('vendurepos.closure_list.sessions_note', { open, closed: listed.length }),
    discrepancy: sum((row) => row.variance.cash), cashAtClose: sum((row) => row.counted.cash),
    cashAtOpen: blind || floats.length === 0 ? '—' : formatMoney({ amount: floats.reduce((total, amount) => total + amount, 0), currency }) ?? '—',
    cashActivity: blind || (listed.length > 0 && moved.length === 0) ? '—' : `${activity >= 0 ? '+' : ''}${formatMoney({ amount: activity, currency }) ?? ''}`,
  };
}

/** v2's closures CSV (TallyUI exportCsv, WCPOS's own) of the closures this sheet lists. */
export function closureHistoryCsv(rows: readonly Closure[], options: {
  ownRegisterId: string; names: Record<string, string>; storeKey: string; currency: string; timezone: string; today: string; store: string; filters?: ClosureFilters; t: AppT;
}): string {
  const labels = csvLabels(options.t);
  return exportCsv(listedClosures(rows, options), minorUnitDigits(options.currency), (key) => labels[key] ?? key,
    { ...options.names, [options.ownRegisterId]: options.t('vendurepos.register_choice.this_device') }, options.store);
}

/** The closures CSV's file name: the listed closures' oldest to newest close date in the store's zone; today's when none. */
export function closureCsvFileName(rows: readonly Closure[], options: { storeKey: string; timezone: string; locale: string; today: string; filters?: ClosureFilters }): string {
  const days = listedClosures(rows, options).map((row) => formatClosureDate(row.closed_at, { timezone: options.timezone, locale: options.locale }).date_ymd).sort();
  if (days.length === 0) return `closures-${options.today}.csv`;
  return `closures-${days[0]}-to-${days[days.length - 1]}.csv`;
}

/** The cashiers who closed a closure in the 92-day reach, any register, for the Closures view's cashier filter. */
export function closureCashiers(rows: readonly Closure[], options: { storeKey: string; timezone: string; today: string }): string[] {
  return [...new Set(listedClosures(rows, options).flatMap((row) => row.closed_by ? [row.closed_by] : []))].sort();
}

export function zCopyLines(closure: Closure, context: { store: string; currency: string; timezone: string; locale: string; printedAt: string }, t: AppT): string[] {
  const [title, ...rest] = zReportLines(closure, context, t);
  return [title, t('vendurepos.closure_copy.printed', { datetime: formatClosureDate(context.printedAt, { timezone: context.timezone, locale: context.locale }).datetime }), ...rest];
}
