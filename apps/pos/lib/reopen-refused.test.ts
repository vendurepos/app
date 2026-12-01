import { ReopenRefusedOrderError, type PosOrder } from '@tallyui/pos';
import { describe, expect, it, vi } from 'vitest';
import { canReopen, reopenRefusedText, REOPEN_FAILED_TEXT, REOPEN_REPLACED_TEXT, REOPEN_SESSION_CLOSED_TEXT, taxClassLookup } from './reopen-refused';

describe('canReopen', () => {
  it.each(['total_mismatch', 'coupon_invalid'])('offers Reopen for rejected %s', code => {
    expect(canReopen({ syncStatus: 'rejected', error: { code } } as PosOrder)).toBe(true);
  });
  it.each(['tax_zone_mismatch', 'invalid_payload', 'idempotency_mismatch'])('does not offer Reopen for rejected %s', code => {
    expect(canReopen({ syncStatus: 'rejected', error: { code } } as PosOrder)).toBe(false);
  });
  it.each([{ reopenedAt: '2026-12-01T10:00:00Z' }, { storeOrderId: '123' }])('does not reopen with %o', field => {
    expect(canReopen({ syncStatus: 'rejected', error: { code: 'total_mismatch' }, ...field } as PosOrder)).toBe(false);
  });
  it.each(['applied', 'pending'] as const)('does not reopen an order that is %s', syncStatus => {
    expect(canReopen({ syncStatus, error: { code: 'total_mismatch' } } as PosOrder)).toBe(false);
  });
});

describe('reopenRefusedText', () => {
  it.each([
    ['session_closed', REOPEN_SESSION_CLOSED_TEXT],
    ['already_replaced', REOPEN_REPLACED_TEXT],
    ['carried_draft_exists', "This sale can't be reopened here (carried_draft_exists)."],
  ] as const)('explains %s', (reason, sentence) => {
    expect(reopenRefusedText(new ReopenRefusedOrderError('o1', reason))).toBe(sentence);
  });
  it('gives a retry message for other errors', () => {
    expect(reopenRefusedText(new Error('boom'))).toBe(REOPEN_FAILED_TEXT);
  });
});

describe('taxClassLookup', () => {
  const products = [{ id: 'mug', taxClass: 'standard' }, { id: 'book', taxClass: 'reduced' }];
  it('uses the matching product and passes its variant id to the trait', () => {
    const trait = vi.fn(doc => doc.taxClass);
    expect(taxClassLookup(products, trait)('book', 'paperback')).toBe('reduced');
    expect(trait).toHaveBeenCalledWith(products[1], 'paperback');
  });
  it('returns undefined for an unknown product', () => {
    expect(taxClassLookup(products, () => 'standard')('unknown')).toBeUndefined();
  });
  it('returns undefined without a tax class trait', () => {
    expect(taxClassLookup(products, undefined)('mug')).toBeUndefined();
  });
});
