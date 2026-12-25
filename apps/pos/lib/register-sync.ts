import { useEffect, useState } from 'react';
import { REGISTER_COMMAND_DROPPED, watchFresh, type OutboxState, type RegisterCommand } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import type { AppT } from './app-strings';

// holdClosuresForOrders' retry reason (lib/closure-hold.ts): the register outbox starts a stuck clock on it like on any
// answered failure, but a held closure is waiting, not failing; the Closing — waiting for n orders line covers it.
const ORDERS_PENDING = 'orders_pending';

/**
 * The one line the header shows about till updates (register commands), the most pressing first; undefined while they
 * are only pending or held behind orders. `rejected` counts the commands the store refused one by one: the register
 * outbox's state never carries them, yet each halts its register's later commands (the #81 review). The words follow
 * TallyUI's SyncStatus for till updates; a 403 asks to sign in again like a 401.
 */
export function registerSyncNotice({ authRequired, refused, stuck, pending }: OutboxState, rejected: number, t: AppT,
  approval: 'here' | 'panel' | null): string | undefined {
  if (authRequired || refused?.status === 403) return t('vendurepos.register_sync.sign_in');
  if (approval !== null && rejected === 1) {
    return approval === 'here' ? t('vendurepos.register_sync.approval_here') : t('vendurepos.register_sync.approval_panel');
  }
  if (rejected) return t('vendurepos.register_sync.rejected', { count: rejected });
  if (refused) return t('vendurepos.register_sync.refused', { count: pending });
  if (stuck?.orders.some(({ reason }) => reason !== ORDERS_PENDING)) {
    return t('vendurepos.register_sync.not_reaching');
  }
}

export function countRejected(rows: readonly Pick<RegisterCommand, 'error'>[]): number {
  return rows.filter(row => row.error?.code !== REGISTER_COMMAND_DROPPED).length;
}

/** The number of register commands the store rejected; 0 while there is no collection. A till update a manager dropped (#1102) no longer counts. */
export function useRejectedRegisterCommands(commands: RxCollection<RegisterCommand> | null) {
  const [rejected, setRejected] = useState(0);
  useEffect(() => {
    setRejected(0);
    if (!commands) return;
    const subscription = watchFresh(commands, { selector: { syncStatus: 'rejected' } }).subscribe((found) => setRejected(countRejected(found)));
    return () => subscription.unsubscribe();
  }, [commands]);
  return rejected;
}
