import { useEffect, useState } from 'react';
import { formatMoney, type SyncContext } from '@tallyui/core';
import { narrowToCashier } from './cashier-permissions';
import { channelPermissions } from './channel-permissions';
import type { AppT } from './app-strings';
import { sessionContext, type Session } from './session';

// Front desk ruling, 2026-11-21: the variance approver counts with the figures; everyone else counts blind. The plugin now withholds them from GET /registers/:id and the register command replies for the same callers (4.3c).
export const UNBLIND_PERMISSION = 'ApproveTallyPosVariance';
/** Blind unless the active channel's permissions hold the approve permission; unknown permissions count blind. */
export function blindFrom(permissions: readonly string[] | undefined): boolean { return !permissions?.includes(UNBLIND_PERMISSION); }
export async function registerBlind(context: SyncContext, cashier: readonly string[] | null = null): Promise<boolean> { return blindFrom(narrowToCashier(await channelPermissions(context), cashier)); }
/** Blind until the permission has loaded, and again from each new session until it has; a late answer is dropped. */
export function useRegisterBlind(session: Session, cashier: readonly string[] | null = null): boolean {
  const [blind, setBlind] = useState(true);
  useEffect(() => {
    setBlind(true);
    let cancelled = false;
    registerBlind(sessionContext(session), cashier).then(result => { if (!cancelled) setBlind(result); });
    return () => { cancelled = true; };
  }, [session, cashier]);
  return blind;
}
/** #1191: the blind state the till keeps for the closer. Nothing while counting, so the till uses the live value in the same render; once the session is closed, and while its closure sheet is shown (the written closure's session is no longer the register's session), it keeps the value it first saw until Done. The first value is the counter's: the effect that calls this runs before the one that ends the checked cashier, and the live value changes only on a later render. Anything else drops it. */
export function closerBlindOn(kept: boolean | null, status: string | undefined, liveBlind: boolean, closureShown: boolean): boolean | null {
  if (status === 'closed' || closureShown) return kept ?? liveBlind;
  return null;
}
/** #1191: the till's blind state: never less blind than the live identity; a blind closer's kept state adds the restriction until Done, so ending their cashier cannot unblind their Z, and nobody checked in after them inherits a closer's figures. */
export function tillBlind(kept: boolean | null, liveBlind: boolean): boolean {
  return liveBlind || kept === true;
}
/** The blind cashier's closure line, worded with t (9.3bt); the amount is formatted exactly as before. */
export function blindClosureText(countedCashMinor: number, currency: string, t: AppT): string {
  return t('vendurepos.register_blind.counted', { amount: String(formatMoney({ amount: countedCashMinor, currency })) });
}
