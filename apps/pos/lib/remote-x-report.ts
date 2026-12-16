import { vendureRegisterReadToIso, type VendureMoneyUnits } from '@tallyui/connector-vendure';
import { recordRegisterFact, type Actor, type CashMovement } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { printLines } from './print-lines';
import { sessionContext, type Session } from './session';
import { xReportLines } from './x-report';

// The X print waits at most this long for the store, then prints without the list.
export const FAILED_REFUNDS_READ_TIMEOUT_MS = 3000;
export type FailedRefund = { refundId: string; method: string; amountMinor: number; observedAt: string; orderCode?: string };

/** One movement of the plugin's live session (packages/vendure-plugin/src/api/registers.controller.ts). */
export type MovementRead = {
  id: string; type: CashMovement['type']; amountMinor: number; reason: string | null; voids: string | null; createdAt: string; createdBy: string | null;
};
/** The plugin's live session on GET /tally/v1/registers/:id; an older plugin sends no movements, and 4.3c omits `expected` for a blind caller. */
type LiveSessionRead = { id: string; deviceId: string | null; status: 'open' | 'counting'; openedAt: string; openedBy: string | null; countedFloatMinor: number;
  expected?: Record<string, number>; salesCount: number; movements?: MovementRead[];
  failedRefunds?: FailedRefund[] };
export type RemoteXReport = { lines: string[]; sessionId: string } | { notice: string | null; retry: boolean; refresh: boolean };

/** Reads the live session's failed card refunds for the X print; never throws and gives up after FAILED_REFUNDS_READ_TIMEOUT_MS.
 * Returns 'unchecked' when the list can't be read or the store's live session isn't this till's.
 * If the ids differ (e.g. a resume, ADR-078), the live session must be open on this device and must not be one
 * this till holds locally (its previous session while that closure waits to be sent).
 */
export async function failedRefundsAtPrint(session: Session, registerId: string, sessionId: string, deviceId: string, units: VendureMoneyUnits | null,
  heldLocally: (id: string) => Promise<boolean>): Promise<FailedRefund[] | 'unchecked'> {
  if (!units) return 'unchecked';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FAILED_REFUNDS_READ_TIMEOUT_MS);
  try {
    const response = await fetch(`${session.url}/tally/v1/registers/${encodeURIComponent(registerId)}?take=1`, {
      headers: sessionContext(session).headers, signal: controller.signal,
    });
    if (!response.ok) return 'unchecked';
    const { session: live }: { session: LiveSessionRead | null } = vendureRegisterReadToIso(await response.json(), units);
    if (!live) return 'unchecked';
    if (live.id !== sessionId && (typeof live.deviceId !== 'string' || live.deviceId !== deviceId ||
      live.status !== 'open' || await heldLocally(live.id))) return 'unchecked';
    return Array.isArray(live.failedRefunds) ? live.failedRefunds : [];
  } catch {
    return 'unchecked';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The plugin's movements as TallyUI's: a plugin void row carries no amount and names its target in `voids`, while the
 * till's void copies its target's amount and reason and the target names its void in `voided_by`.
 */
export function cashMovementsFromRead(sessionId: string, rows: readonly MovementRead[]): CashMovement[] {
  return rows.map((row) => {
    const isVoid = row.type === 'void';
    const source = isVoid ? rows.find((target) => target.id === row.voids) ?? row : row;
    return {
      id: row.id, session_id: sessionId, type: row.type, amountMinor: source.amountMinor, reason: source.reason ?? '',
      created_at_gmt: row.createdAt, created_by: row.createdBy, voids: row.voids,
      voided_by: isVoid ? null : rows.find((other) => other.type === 'void' && other.voids === row.id)?.id ?? null,
    };
  });
}

/** Another register's open session with movements to print; this device prints its own from the drawer card. */
export function xReportOffered(registerId: string, { ownRegisterId, status, printable }: {
  ownRegisterId: string; status: 'open' | 'counting'; printable: readonly string[];
}): boolean {
  return registerId !== ownRegisterId && status === 'open' && printable.includes(registerId);
}

/** Reads the register's live session again and builds its X report, or the notice to show instead. */
export async function remoteXReport(session: Session, registerId: string, { store, currency, timezone, locale, blind, printedAt, t, units }: {
  store: string; currency: string; timezone: string; locale: string; blind: boolean; printedAt: string; t: AppT; units: VendureMoneyUnits | null;
}): Promise<RemoteXReport> {
  const unreachable = { notice: t('vendurepos.x_report_notice.store_unreachable'), retry: true, refresh: false }, closed = { notice: t('vendurepos.x_report_notice.register_closed'), retry: false, refresh: true };
  if (!units) return unreachable;
  const response = await fetch(`${session.url}/tally/v1/registers/${encodeURIComponent(registerId)}?take=1`, { headers: sessionContext(session).headers })
    .catch(() => null);
  if (!response) return unreachable;
  if (response.status === 401 || response.status === 403) return { notice: t('vendurepos.catalogue_notice.session_ended'), retry: false, refresh: false };
  if (response.status === 404) return closed;
  if (!response.ok) return unreachable;
  const body: { session: LiveSessionRead | null } = await response.json();
  let live: LiveSessionRead | null;
  try { live = vendureRegisterReadToIso(body, units).session; }
  catch { return unreachable; }
  if (!live) return closed;
  if (live.status !== 'open' || !Array.isArray(live.movements)) return { notice: null, retry: false, refresh: true };
  const lines = xReportLines({
    session: { id: live.id, register_id: registerId, status: 'open', opened_at_gmt: live.openedAt, opened_by: live.openedBy, counted_float_minor: live.countedFloatMinor },
    expected: live.expected ?? {}, salesCount: live.salesCount, blind, movements: cashMovementsFromRead(live.id, live.movements),
    failedRefunds: Array.isArray(live.failedRefunds) ? live.failedRefunds : [],
  }, { store, currency, timezone, locale, printedAt }, t);
  return { lines, sessionId: live.id };
}

/** Prints another register's X report (from remoteXReport) and records its dispatch, as printXReport does for this till's own.
 * A failed print rethrows and records nothing; without an actor it prints and records nothing. */
export async function printRemoteXReport(report: { lines: string[]; sessionId: string }, registerId: string, actor: Actor | undefined, t: AppT): Promise<void> {
  await printLines(t('vendurepos.print_title.x_report'), report.lines);
  if (actor) recordRegisterFact({ kind: 'x-report-dispatched', sessionId: report.sessionId, registerId, actor });
}
