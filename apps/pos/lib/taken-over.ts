import {
  takenOverSessions, type PosOrder, type RegisterCommandCollection, type RegisterSessionCollection, type TakenOverSession, watchFresh,
} from '@tallyui/pos';
import { useEffect, useState } from 'react';
import type { RxCollection } from 'rxdb';
import { combineLatest, map, of, switchMap } from 'rxjs';

export type TakeOverCollections = {
  orders: RxCollection<PosOrder> | null; sessions: RegisterSessionCollection | null; commands: RegisterCommandCollection | null;
};

/**
 * The register sessions of this till that another till took over, with their sales on no closing report. It reads every
 * order, never outbox.recent's newest 50 (the total would be too low), and only while there is such a session.
 */
export function useTakenOverSessions({ orders, sessions, commands, discountsAreTaxedRows }: TakeOverCollections & {
  discountsAreTaxedRows: boolean;
}): TakenOverSession[] {
  const [entries, setEntries] = useState<TakenOverSession[]>([]);
  useEffect(() => {
    setEntries([]);
    if (!orders || !sessions || !commands) return;
    const subscription = watchFresh(sessions, { selector: { status: 'superseded' } }).pipe(
      switchMap(superseded => superseded.length === 0 ? of([]) : combineLatest([
        watchFresh(orders, {}),
        watchFresh(commands, { selector: { syncStatus: 'rejected' } }),
      ]).pipe(map(([rows, registerCommands]) =>
        takenOverSessions({ sessions: superseded, orders: rows, registerCommands, discountsAreTaxedRows })))),
    ).subscribe(setEntries);
    return () => subscription.unsubscribe();
  }, [orders, sessions, commands, discountsAreTaxedRows]);
  return orders && sessions && commands ? entries : [];
}
