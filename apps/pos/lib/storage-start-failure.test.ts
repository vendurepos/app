import { describe, expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { errorDetail, orderStoreFailureMessage, storageStartCause, storageStartText } from './storage-start-failure';

describe('storage start failures', () => {
  it('a StorageUnavailableError, by name or by message, gets the private-window wording, not the other-tab one', () => {
    const error = new Error('no OPFS');
    error.name = 'StorageUnavailableError';
    const message = "This browser window can't keep VendurePOS's data, as in a private window. Open VendurePOS in a normal window.";
    const wrapped = new Error('could not create instance … StorageUnavailableError: no OPFS');
    expect(storageStartCause(error)).toBe('storage_unavailable');
    expect(orderStoreFailureMessage(error, englishT)).toBe(message);
    expect(storageStartCause(wrapped)).toBe('storage_unavailable');
    expect(orderStoreFailureMessage(wrapped, englishT)).toBe(message);
  });

  it('the held start error gets the other-tab wording', () => {
    const error = new Error('StorageWorkerStartError: another tab holds the database');
    expect(storageStartCause(error)).toBe('storage_held');
    expect(orderStoreFailureMessage(error, englishT))
      .toBe('VendurePOS is open in another tab. Close it, then reload this page.');
  });

  it('RM1 gets the reload wording', () => {
    const error = { code: 'RM1', rxdb: true, message: 'RM1' };
    expect(storageStartCause(error)).toBe('storage_updated');
    expect(orderStoreFailureMessage(error, englishT))
      .toBe('VendurePOS was updated while this page was open. Reload this page.');
  });

  it('any other start failure gets the generic storage wording', () => {
    const error = new Error('StorageWorkerStartError: boom');
    expect(storageStartCause(error)).toBe('storage_start');
    expect(orderStoreFailureMessage(error, englishT))
      .toBe("Local storage didn't start. Reload this page.");
  });

  it('an unrelated error has no storage cause, and the order store gets its own wording', () => {
    const error = new Error('Failed to fetch');
    expect(storageStartCause(error)).toBeUndefined();
    expect(orderStoreFailureMessage(error, englishT)).toBe("The till's order storage didn't open. Reload this page. If it happens again, report the details shown.");
    expect(errorDetail(error)).toBe('Failed to fetch');
  });

  it('words each storage start cause in the till language', () => {
    expect(storageStartText('storage_unavailable', englishT)).toBe("This browser window can't keep VendurePOS's data, as in a private window. Open VendurePOS in a normal window.");
    expect(storageStartText('storage_held', englishT)).toBe('VendurePOS is open in another tab. Close it, then reload this page.');
    expect(storageStartText('storage_updated', englishT)).toBe('VendurePOS was updated while this page was open. Reload this page.');
    expect(storageStartText('storage_start', englishT)).toBe("Local storage didn't start. Reload this page.");
  });

  it('errorDetail falls back to String() for a non-Error', () => {
    expect(errorDetail('boom')).toBe('boom');
    expect(errorDetail({ code: 'RM1' })).toBe(String({ code: 'RM1' }));
  });
});
