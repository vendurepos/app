import { useEffect, useRef, useState } from 'react';
import type { ServerCapabilities, StoreSettings, TallyConnector } from '@tallyui/core';
import { sessionContext, sessionKey, type Session } from './session';
import { checkStoreMoney, readStoreMoney, sessionMoneyPrecision, StorePrecisionError, type StoreMoney } from './store-money';
import { storeCapabilities } from './store-wire';

export type SaleSettings = { settings: StoreSettings; capabilities?: ServerCapabilities };
export type MoneyRecheck = () => Promise<boolean>;
/** Holds a ready till as `store_money` (`precision`) when a later capabilities read fails the store-units guard. */
export type MoneyHold = (error: StorePrecisionError) => void;
export type SaleSettingsState =
  | { status: 'resolving' | 'retrying' | 'plugin'; attempt: number; lastError?: unknown; capabilities?: ServerCapabilities }
  | { status: 'store_money'; reason: 'precision' | 'changed'; attempt: number; money?: StoreMoney; lastError?: unknown; capabilities?: ServerCapabilities }
  | ({ status: 'ready'; money: StoreMoney } & SaleSettings);

// A read that has not settled by then is a failed read, so a hung request is retried rather than waited on forever.
export const READ_TIMEOUT_MS = 10_000;
// The first retry waits this long, and each one after doubles it…
const FIRST_RETRY_MS = 1_000;
// …up to this cap; retries go on for as long as the screen is mounted.
const MAX_RETRY_MS = 30_000;
// The plugin this app ships with advertises order.create 4, and v4 carries the net-discount rule. A store below it (no
// plugin, or an older one: a 404 /info reads as 1) would take a discounted sale at 3 and apply it without that rule.
export const MIN_ORDER_CREATE = 4;
// The plugin takes fee and shipping charges from order.create 5 (docs/adr/0005-order-create-v5.md), so the cart
// offers them only from it.
export const MIN_ORDER_CREATE_CHARGES = 5;
/** order.create 7 (ADR-083) carries the sale's customer note; Order details offers the note only when the store accepts it. */
export const MIN_ORDER_CREATE_NOTE = 7;
// A sale is taken only inside an open register session, synced as the plugin's register commands (vendurepos #79):
// a store without them has no server record of the drawer, so it waits as `plugin` too.
export const MIN_REGISTER = 1;

export function retryDelayMs(attempt: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** (attempt - 1), MAX_RETRY_MS);
}

/** Runs `read` with a signal that aborts at unmount or after READ_TIMEOUT_MS, and rejects then even if `read` hangs. */
export function readWithTimeout<T>(read: (signal: AbortSignal) => Promise<T>, unmount: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(unmount.reason);
  unmount.addEventListener('abort', abort);
  const timer = setTimeout(() => controller.abort(new Error(`No answer within ${READ_TIMEOUT_MS} ms`)), READ_TIMEOUT_MS);
  const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason)));
  return Promise.race([Promise.resolve().then(() => read(controller.signal)), aborted])
    .finally(() => { clearTimeout(timer); unmount.removeEventListener('abort', abort); });
}

/** One read of the store's capabilities, rejected after READ_TIMEOUT_MS or at `unmount`. The connector must have the read. */
export function readCapabilities(session: Session, connector: TallyConnector, unmount = new AbortController().signal) {
  return readWithTimeout((signal) => connector.capabilities!({ ...sessionContext(session), signal }), unmount);
}

export async function refreshSaleCapabilities({ recheck, hold, read, money, capabilities, startedKey, currentKey }: {
  recheck: MoneyRecheck | undefined;
  hold?: { current: MoneyHold | undefined };
  read: () => Promise<ServerCapabilities | undefined>;
  money: { current: StoreMoney | undefined };
  capabilities: { current: ServerCapabilities | undefined };
  /** The session key the refresh started under; with `currentKey`, an answer read under another session is dropped. */
  startedKey?: string;
  currentKey?: () => string;
}): Promise<void> {
  if (recheck && !await recheck()) { money.current = undefined; return; }
  const answer = await read();
  // A store switch during /info must not write the old store's answer; the next refresh reads again.
  if (startedKey !== undefined && currentKey && currentKey() !== startedKey) return;
  // Never below MIN_ORDER_CREATE: the outbox would re-send a refused order lower, without the net-discount rule;
  // kept at 4, such an order stays rejected and needs attention instead.
  if (answer && answer.orderCreate >= MIN_ORDER_CREATE) {
    if (!money.current) { capabilities.current = answer; return; }
    // At k ≠ 0 the register wire converts only while the store advertises store units (step D).
    try { checkStoreMoney(money.current, answer); } catch (error) {
      if (!(error instanceof StorePrecisionError)) throw error;
      money.current = undefined;
      hold?.current?.(error);
      return;
    }
    capabilities.current = storeCapabilities(answer, money.current);
  }
}

/**
 * The sale's settings: the session's store settings (read at sign-in, the same copy the connector's traits use, with the
 * rate names the connector reads beside the rates), with the store's `taxRounding` from its capabilities as
 * `useStoreSettings` adds it (TallyUI #324). A failed read is not an absent value: a read that throws, times out or
 * comes back inconclusive (`undefined` from `connector.capabilities`) keeps the sale waiting and is retried with
 * backoff, so no sale runs on guessed rounding. A store whose plugin is below MIN_ORDER_CREATE or MIN_REGISTER waits the
 * same way, as `plugin`. Only a connector with no `capabilities` read gets default rounding. Once ready, each sign-in to the same store, and each new catalogue connector for it (a changed Product search, 1.11), swaps capabilities in place only after a successful re-read.
 * Each attempt also checks that the live precision matches the currency's digits and neither value has changed since sign-in.
 * A refresh whose read fails the store-units guard holds the till through `hold` the same way, and the read is retried until it passes.
 */
export function useSaleSettings(session: Session, connector: TallyConnector, recheck?: { current: MoneyRecheck | undefined }, hold?: { current: MoneyHold | undefined }): SaleSettingsState {
  const [state, setState] = useState<SaleSettingsState>({ status: 'resolving', attempt: 1 });
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // Whether the current read reached ready: a new sign-in then keeps the sale; while waiting, a new sign-in retries at once.
  const readyRef = useRef(false);
  const keyRef = useRef<string | undefined>(undefined);
  const key = sessionKey(session);
  useEffect(() => {
    const keep = readyRef.current && keyRef.current === key;
    keyRef.current = key;
    if (!keep) { readyRef.current = false; setState({ status: 'resolving', attempt: 1 }); }
    const unmount = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cadence: ReturnType<typeof setTimeout> | undefined;
    let nextCount = 1;
    let refused = false;
    let generation = 0;
    const readMoney = async (count: number): Promise<StoreMoney | Extract<SaleSettingsState, { status: 'store_money' }>> => {
      const money = await readWithTimeout((signal) => readStoreMoney({ ...sessionContext(sessionRef.current), signal }), unmount.signal);
      if (sessionMoneyPrecision(sessionRef.current) !== money.precision ||
        sessionRef.current.settings.currency !== money.currency) return { status: 'store_money', reason: 'changed', attempt: count, money };
      return money;
    };
    const schedule = () => {
      clearTimeout(cadence);
      cadence = setTimeout(() => void checkMoney(), retryDelayMs(nextCount));
    };
    const checkMoney: MoneyRecheck = async () => {
      if (refused) return false;
      if (!readyRef.current || unmount.signal.aborted) return true;
      clearTimeout(cadence);
      try {
        const money = await readMoney(nextCount++);
        if (unmount.signal.aborted) return !refused;
        if ('status' in money) {
          refused = true;
          readyRef.current = false;
          setState(money);
          unmount.abort();
          clearTimeout(timer);
          clearTimeout(cadence);
          return false;
        }
      } catch (error) {
        if (unmount.signal.aborted) return !refused;
        console.warn("Could not re-check the store's money", error);
      }
      if (readyRef.current) schedule();
      return !refused;
    };
    if (recheck) recheck.current = checkMoney;
    const attempt = async (count: number) => {
      const started = generation;
      let waiting: Extract<SaleSettingsState, { attempt: number }>;
      try {
        const [money, read] = await Promise.all([
          readMoney(count),
          connector.capabilities ? readCapabilities(sessionRef.current, connector, unmount.signal) : undefined,
        ]);
        if (unmount.signal.aborted || started !== generation) return;
        if (connector.capabilities && read === undefined) throw new Error("The store's capabilities read was inconclusive");
        if ('status' in money) {
          waiting = money;
        } else {
          checkStoreMoney(money, read);
          const capabilities = read && storeCapabilities(read, money);
          // Written so a missing or non-numeric orderCreate or register waits too.
          if (capabilities && (!(capabilities.orderCreate >= MIN_ORDER_CREATE) || !((capabilities.register ?? 0) >= MIN_REGISTER))) {
            waiting = { status: 'plugin', attempt: count, capabilities };
          } else {
            const taxRounding = capabilities?.taxRounding;
            const next = taxRounding ? { ...sessionRef.current.settings, taxRounding } : sessionRef.current.settings;
            refused = false;
            readyRef.current = true;
            setState((previous) => ({ status: 'ready', money,
              settings: previous.status === 'ready' && JSON.stringify(previous.settings) === JSON.stringify(next) ? previous.settings : next, capabilities }));
            nextCount = 1;
            schedule();
            return;
          }
        }
      } catch (error) {
        if (error instanceof StorePrecisionError) {
          const { precision, currency } = error;
          waiting = { status: 'store_money', reason: 'precision', attempt: count, money: { precision, currency }, lastError: error };
        } else waiting = { status: 'retrying', attempt: count, lastError: error };
      }
      if (unmount.signal.aborted || started !== generation) return;
      console.warn("Could not read the store's sale settings; retrying", waiting.status === 'plugin' ? waiting.capabilities : waiting.lastError ?? waiting);
      if (waiting.status === 'store_money') {
        refused = true;
        readyRef.current = false;
      }
      if (!keep || waiting.status === 'store_money') setState(waiting);
      timer = setTimeout(() => void attempt(count + 1), retryDelayMs(count));
    };
    // The hold belongs to the effect run that is current when the refusal happens. Only that run's `holdMoney` sets it.
    // Only an attempt started after the hold, by that same run, clears it, by reaching ready. An attempt started before
    // the hold may change nothing: it cannot set state, `refused`, `readyRef` or `timer`. The refresh looks the hold up
    // when it refuses, not when it starts.
    // An in-flight checkMoney can still refuse as 'changed', which only strengthens the refusal; it never re-arms
    // the cadence because readyRef is false after a hold.
    const holdMoney: MoneyHold = (error) => {
      if (unmount.signal.aborted || refused) return;
      refused = true;
      generation += 1;
      readyRef.current = false;
      clearTimeout(cadence); clearTimeout(timer);
      const { precision, currency } = error;
      setState({ status: 'store_money', reason: 'precision', attempt: 1, money: { precision, currency }, lastError: error });
      timer = setTimeout(() => void attempt(2), retryDelayMs(1));
    };
    if (hold) hold.current = holdMoney;
    void attempt(1);
    return () => { unmount.abort(); clearTimeout(timer); clearTimeout(cadence); if (recheck) recheck.current = undefined; if (hold) hold.current = undefined; };
  }, [key, connector, session, recheck, hold]);
  return state;
}
