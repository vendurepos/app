import { isRxdbRemoteVersionMismatch } from '@tallyui/core';
import { isStorageHeldError, isStorageUnavailableError, isStorageWorkerStartError } from '@tallyui/storage-sqlite/web';
import type { AppT } from './app-strings';

/** A local storage start failure's cause (#82 item 3): it travels as a code and is worded at render (9.3av). */
export type StorageStartCause = 'storage_unavailable' | 'storage_held' | 'storage_updated' | 'storage_start';

/** The cause of a local storage start failure; undefined for any other error. */
export function storageStartCause(error: unknown): StorageStartCause | undefined {
  if (isStorageUnavailableError(error)) return 'storage_unavailable';
  if (isStorageHeldError(error)) return 'storage_held';
  if (isRxdbRemoteVersionMismatch(error)) return 'storage_updated';
  if (isStorageWorkerStartError(error)) return 'storage_start';
  return undefined;
}

/** A storage start cause in the till's language. */
export function storageStartText(cause: StorageStartCause, t: AppT): string {
  switch (cause) {
    case 'storage_unavailable': return t('vendurepos.storage_start.unavailable');
    case 'storage_held': return t('vendurepos.storage_start.held');
    case 'storage_updated': return t('vendurepos.storage_start.updated');
    case 'storage_start': return t('vendurepos.storage_start.worker');
  }
}

/** For a failed order-store open: the cause's wording, or the order store's own for an error with no storage cause. */
export function orderStoreFailureMessage(error: unknown, t: AppT): string {
  const cause = storageStartCause(error);
  return cause ? storageStartText(cause, t) : t('vendurepos.storage_start.order_store_failed');
}

/** The error's own text, for the cashier to report: its message when it has one, else String(error). */
export function errorDetail(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : String(error);
}
