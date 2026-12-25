import { mintUuid, type LogSink } from '@tallyui/pos';

export const MANAGER_RECORD_PREFIX = 'vendurepos.manager_record.';

// The app never deletes these entries. The native app has no localStorage, so a manager there
// cannot release a refund or card payment until the app has storage of its own.
export function managerRecordSink(): LogSink {
  return {
    id: 'vendurepos-manager-records',
    levels: ['warn'],
    write({ timestamp, message, data }) {
      const type = (data?.context as { type?: unknown } | undefined)?.type;
      if (type !== 'register.refund-released' && type !== 'register.payment-released') return;

      const storage = globalThis.localStorage;
      if (!storage) throw new Error('No local storage for the manager record.');
      const key = `${MANAGER_RECORD_PREFIX}${timestamp}.${mintUuid()}`;
      // These facts stay on this till and hold ids, amounts, the reason the manager typed
      // and the manager's name, never a password or a customer's name.
      const value = JSON.stringify({ at: new Date(timestamp).toISOString(), message, ...data });
      storage.setItem(key, value);
      if (storage.getItem(key) !== value) throw new Error('Could not verify the manager record.');
    },
  };
}
