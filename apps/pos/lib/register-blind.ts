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
    const controller = new AbortController();
    registerBlind({ ...sessionContext(session), signal: controller.signal }, cashier).then(result => { if (!cancelled) setBlind(result); });
    return () => { cancelled = true; controller.abort(); };
  }, [session, cashier]);
  return blind;
}
/** Prefix for this device's record, per store and register, that the last cashier to press Close was blind. */
export const BLIND_CLOSE_KEY_PREFIX = 'vendurepos.register.blindClose.';
export function blindCloseKey(storeKey: string, registerId: string): string { return BLIND_CLOSE_KEY_PREFIX + storeKey + '.' + registerId; }

/** #1209: keep the first value from the press, while closed or while the sheet is shown.
 * After a reload, wait for the register to load before deciding the close is over. */
export function closerBlindOn(kept: boolean | null, status: string | undefined, liveBlind: boolean, closureShown: boolean, pressed = false, loaded = true): boolean | null {
  if (status === 'closed' || closureShown || pressed) return kept ?? liveBlind;
  return loaded ? null : kept;
}
/** #1209: true once the register's first read has answered. TallyUI ends `loading` when that read fails too, and then has neither a session nor a last closed one.
 * A register with a blind record has had a session, so finding neither keeps the till blind until a session opens. */
export function registerWasRead(register: { enabled: boolean; loading: boolean; session: unknown; lastClosed: unknown }): boolean {
  return register.enabled && !register.loading && (register.session !== null || register.lastClosed !== null);
}
/** #1191: the till's blind state: never less blind than the live identity; a blind closer's kept state adds the restriction until Done, so ending their cashier cannot unblind their Z, and nobody checked in after them inherits a closer's figures. */
export function tillBlind(kept: boolean | null, liveBlind: boolean): boolean {
  return liveBlind || kept === true;
}

export type CloserBlind = {
  /** The till's blind state: tillBlind(kept, liveBlind). */
  blind: boolean;
  /** True from a press on Close until a refusal, Done, or a session is open again. */
  pressed: boolean;
  close<T>(status: string | undefined, run: () => Promise<T>): Promise<T>;
  follow(status: string | undefined, closureShown: boolean, loaded: boolean): void;
  done(): void;
};

// TallyUI throws these before it stores the session closed. After any other error the session may already be closed.
const CLOSE_REFUSALS = [
  'RegisterApprovalRequiredError',
  'RegisterTenderInProgressError',
  'RegisterSaleSavingError',
  'RegisterSessionRequiredError',
];

export function useCloserBlind(storeKey: string, registerId: string, liveBlind: boolean, store: KeyValueStore = defaultStore()): CloserBlind {
  const key = blindCloseKey(storeKey, registerId);
  function readRecord() {
    try { return store.getItem(key) === '1' ? true : null; }
    catch { return null; }
  }
  const [keptKey, setKeptKey] = useState(key);
  const [storedKept, setKept] = useState<boolean | null>(readRecord);
  const [wasPressed, setPressed] = useState(false);
  const inFlight = useRef(false);
  const switched = keptKey !== key;
  const kept = switched ? readRecord() : storedKept;
  const pressed = !switched && wasPressed;
  if (switched) {
    setKeptKey(key);
    setKept(kept);
    setPressed(false);
  }
  return {
    blind: tillBlind(kept, liveBlind), pressed,
    async close(status, run) {
      if (inFlight.current) return run();
      inFlight.current = true;
      const closerIsBlind = tillBlind(kept, liveBlind);
      // A blind cashier always adds the restriction. An approver finishing an interrupted close never removes it.
      if (closerIsBlind || status !== 'closed') {
        try {
          if (closerIsBlind) store.setItem(key, '1');
          else store.removeItem(key);
        } catch { /* Device storage must never block a close. */ }
      }
      setKept(closerIsBlind);
      setPressed(true);
      try { return await run(); }
      catch (error) {
        const name = (error as { name?: string } | null)?.name;
        if (name && CLOSE_REFUSALS.includes(name)) setPressed(false);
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
