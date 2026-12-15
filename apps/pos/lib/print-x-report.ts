import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { recordRegisterFact, type Actor, type RegisterSessionCollection, type useRegisterSession } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { printLines } from './print-lines';
import { failedRefundsAtPrint } from './remote-x-report';
import type { Session } from './session';
import { xReportLines } from './x-report';

let inFlight: { sessionId: string; run: Promise<void> } | null = null;

/**
 * Reads the open session's failed card refunds from the store, prints its X report and records the dispatch. v2 prints the X report
 * from the register panel's footer (parity 6.2), so this is the panel's `onPrintXReport`: a failed print rethrows and
 * records nothing, and the panel shows its "Printing failed" line. Without an open session it does nothing.
 * A second call while a print of the same session is running joins it.
 */
export function printXReport(register: ReturnType<typeof useRegisterSession>, { store, storeSession, units, currency, timezone, locale, actor, deviceId, sessions, t }: {
  store: string; storeSession: Session; units: VendureMoneyUnits | null; currency: string; timezone: string; locale: string; actor: Actor; deviceId: string; sessions: RegisterSessionCollection | null; t: AppT;
}): Promise<void> {
  const { session } = register;
  if (session?.status !== 'open') return Promise.resolve();
  if (inFlight?.sessionId === session.id) return inFlight.run;
  const run = (async () => {
    const failedRefunds = await failedRefundsAtPrint(storeSession, session.register_id, session.id, deviceId, units,
      async (id) => sessions === null || (await sessions.findOne(id).exec()) !== null);
    const lines = xReportLines({
      session, expected: register.expected, movements: register.movements, salesCount: register.salesCount, blind: register.blind,
      ...(failedRefunds === 'unchecked' ? {} : { failedRefunds }),
    }, { store, currency, timezone, locale, printedAt: new Date().toISOString() }, t);
    if (failedRefunds === 'unchecked') lines.push(t('vendurepos.x_report_notice.failed_refunds_unchecked'));
    await printLines(t('vendurepos.print_title.x_report'), lines);
    recordRegisterFact({ kind: 'x-report-dispatched', sessionId: session.id, registerId: session.register_id, actor });
  })().finally(() => {
    if (inFlight?.run === run) inFlight = null;
  });
  inFlight = { sessionId: session.id, run };
  return run;
}
