import { useEffect, useRef, useState } from 'react';
import { formatMoney, type SyncContext } from '@tallyui/core';
import { narrowToCashier } from './cashier-permissions';
import { channelPermissions } from './channel-permissions';
import type { AppT } from './app-strings';
import { defaultStore, sessionContext, type KeyValueStore, type Session } from './session';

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
/** Prefix for this device's record, per register, that the last cashier to press Close was blind. */
export const BLIND_CLOSE_KEY_PREFIX = 'vendurepos.register.blindClose.';

/** #1209: keep the first value from the press, while closed or while the sheet is shown.
 * After a reload, wait for the register to load before deciding the close is over. */
export function closerBlindOn(kept: boolean | null, status: string | undefined, liveBlind: boolean, closureShown: boolean, pressed = false, loaded = true): boolean | null {
  if (status === 'closed' || closureShown || pressed) return kept ?? liveBlind;
  return loaded ? null : kept;
}
/** #1191: the till's blind state: never less blind than the live identity; a blind closer's kept state adds the restriction until Done, so ending their cashier cannot unblind their Z, and nobody checked in after them inherits a closer's figures. */
export function tillBlind(kept: boolean | null, liveBlind: boolean): boolean {
  return liveBlind || kept === true;
}

export type CloserBlind = {
  /** The till's blind state: tillBlind(kept, liveBlind). */
  blind: boolean;
  /** True from a press on Close until that close fails, Done, or a session is open again. */
  pressed: boolean;
  close<T>(status: string | undefined, run: () => Promise<T>): Promise<T>;
  follow(status: string | undefined, closureShown: boolean, loaded: boolean): void;
  done(): void;
};

export function useCloserBlind(registerId: string, liveBlind: boolean, store: KeyValueStore = defaultStore()): CloserBlind {
  const key = BLIND_CLOSE_KEY_PREFIX + registerId;
  const [kept, setKept] = useState<boolean | null>(() => {
    try { return store.getItem(key) === '1' ? true : null; }
    catch { return null; }
  });
  const [pressed, setPressed] = useState(false);
  const inFlight = useRef(false);
  return {
    blind: tillBlind(kept, liveBlind), pressed,
    async close(status, run) {
      if (inFlight.current) return run();
      inFlight.current = true;
      // A cashier finishing an interrupted close must keep the original closer's record.
      if (status !== 'closed') {
        try {
          if (liveBlind) store.setItem(key, '1');
          else store.removeItem(key);
        } catch { /* Device storage must never block a close. */ }
      }
      setKept(value => value ?? liveBlind);
      setPressed(true);
      try { return await run(); }
      catch (error) {
        setPressed(false);
        throw error;
      } finally { inFlight.current = false; }
    },
    follow(status, closureShown, loaded) {
      if (status === 'open') setPressed(false);
      setKept(value => status === 'open' ? null : closerBlindOn(value, status, liveBlind, closureShown, pressed, loaded));
    },
    done() { setPressed(false); },
  };
}

export function withCloserBlind<R extends { session: { status: string } | null; actions: { closeSession: (input: never) => Promise<unknown> } }>(register: R, closer: Pick<CloserBlind, 'close'>): R {
  return { ...register, actions: { ...register.actions, closeSession: (input: never) =>
    closer.close(register.session?.status, () => register.actions.closeSession(input)) } };
}

/** The blind cashier's closure line, worded with t (9.3bt); the amount is formatted exactly as before. */
export function blindClosureText(countedCashMinor: number, currency: string, t: AppT): string {
  return t('vendurepos.register_blind.counted', { amount: String(formatMoney({ amount: countedCashMinor, currency })) });
}
