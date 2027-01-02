import { createOrderBuilder, REOPEN_LINE_UNAVAILABLE, REOPEN_LINE_UNAVAILABLE_DISCARD, REOPEN_LINE_UNAVAILABLE_CANCEL,
  PARTIAL_UNRESOLVED, SALE_FINISHED_ELSEWHERE_PAID, SALE_FINISHED_ELSEWHERE_READER, SALE_FINISHED_ELSEWHERE_IN_MOTION,
  PAYMENT_IN_MOTION, REGISTER_CLOSING, ReopenRefusedOrderError, SALE_IN_TENDER, SALE_PARTLY_PAID, SALE_SAVING, type PosOrder } from '@tallyui/pos';
import { describe, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import {
  goneLineText, openSaleRefusalText,
  canReopen, reopenRefusedText, saleVariantGone, taxClassLookup, variantGoneLookup,
} from './reopen-refused';

describe('goneLineText', () => {
  const taxContext = { getTaxRatePpm: () => 190_000, pricesIncludeTax: false };
  it.each([
    { row: 'one unavailable line', mugUnavailable: false, paid: false, expected: REOPEN_LINE_UNAVAILABLE },
    { row: 'every line unavailable', mugUnavailable: true, paid: false, expected: REOPEN_LINE_UNAVAILABLE_DISCARD },
    { row: 'one unavailable line with a new cash payment', mugUnavailable: false, paid: true, expected: REOPEN_LINE_UNAVAILABLE_CANCEL },
  ])('uses the note for $row', ({ mugUnavailable, paid, expected }) => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext, reopenedFor: 'unknown_variant' });
    builder.addLine({ productId: 'tee', variantId: '21', name: 'Tee', unitPrice: { amount: 1200, currency: 'EUR' }, unavailable: true });
    builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', unitPrice: { amount: 800, currency: 'EUR' }, ...(mugUnavailable && { unavailable: true }) });
    if (paid) builder.addPayment({ method: 'cash', amountMinor: 100, tenderedMinor: 100 });
    expect(goneLineText(builder.getSnapshot())).toBe(expected);
  });
});

describe('openSaleRefusalText', () => {
  it.each([PARTIAL_UNRESOLVED, 'Finish or cancel the payment before parking the sale'])('r1 keeps the parked sentence after %s', refusal => {
    expect(openSaleRefusalText(refusal, englishT, r => r)).toBe(refusal.replace(/\.?$/, '.') + ' The sale is waiting in Parked.');
  });
  it.each([SALE_FINISHED_ELSEWHERE_PAID, SALE_FINISHED_ELSEWHERE_READER, SALE_FINISHED_ELSEWHERE_IN_MOTION])('r2 shows only %s', refusal => {
    expect(openSaleRefusalText(refusal, englishT, r => r)).toBe(refusal);
  });
  it.each([SALE_SAVING, REGISTER_CLOSING, SALE_PARTLY_PAID, PAYMENT_IN_MOTION, SALE_IN_TENDER])('explains that the sale is parked for %s', refusal => {
    const text = openSaleRefusalText(refusal, englishT, (r) => r);
    expect(text.endsWith(' The sale is waiting in Parked.')).toBe(true);
    expect(text).not.toMatch(/[^.!?] The sale is waiting/);
  });
  it('does not say a missing sale is parked', () => {
    expect(openSaleRefusalText('That parked sale is no longer there', englishT, (r) => r)).toBe('That parked sale is no longer there.');
  });
  it('does not double an existing period', () => {
    expect(openSaleRefusalText(SALE_PARTLY_PAID, englishT, (r) => r)).not.toContain('..');
  });
  it('puts the store\'s refusal before the parked sentence', () => {
    const sentence = SALE_PARTLY_PAID.endsWith('.') ? SALE_PARTLY_PAID : `${SALE_PARTLY_PAID}.`;
    expect(openSaleRefusalText(SALE_PARTLY_PAID, englishT, (r) => r)).toBe(sentence + ' The sale is waiting in Parked.');
  });
  it('keeps the parked sentence after a translated refusal', () => {
    const saleText = (r: string) => r === SALE_PARTLY_PAID ? 'Teilweise bezahlt' : r;
    expect(openSaleRefusalText(SALE_PARTLY_PAID, englishT, saleText)).toBe('Teilweise bezahlt. The sale is waiting in Parked.');
  });
});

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
    ['session_closed', "This sale's register session has closed, so it can't be reopened here."],
    ['already_replaced', 'This sale has already been sold again.'],
    ['carried_draft_exists', 'This sale is already open in the cart or waiting in Parked.'],
    ['open_in_cart', 'This sale is already open in the cart. Finish it there.'],
    ['coupon_carry_inexact', "This sale's coupon no longer applies. Reopen it from Orders › This till to sell it without the coupon."],
    ['paid_back', "This sale already paid money back to the customer or cancelled a card payment, so it can't be reopened again. Ask a manager to settle it in the store."],
    ['not_found', 'This sale is no longer on this till.'],
    ['store_order', "This sale's status has changed, so it can't be reopened."],
    ['not_rejected', "This sale's status has changed, so it can't be reopened."],
    ['code_not_reopenable', "This sale's status has changed, so it can't be reopened."],
    // R1 (U11): the draft was discarded with a manager's approval.
    ['discarded_draft', "This sale was parked and then discarded with a manager's approval, so it can't be reopened."],
    ['returned_line', "This sale holds a returned item, so it can't be reopened here."],
  ] as const)('explains %s', (reason, sentence) => {
    const text = reopenRefusedText(new ReopenRefusedOrderError('o1', reason), englishT);
    expect(text).toBe(sentence);
    expect(text).not.toContain(reason);
  });
  it('gives a retry message for an unknown reason', () => {
    const text = reopenRefusedText(new ReopenRefusedOrderError('o1', 'something_new' as any), englishT);
    expect(text).toBe("The sale couldn't be reopened. Try again.");
    expect(text).not.toContain('something_new');
  });
  it('gives a retry message for other errors', () => {
    expect(reopenRefusedText(new Error('boom'), englishT)).toBe("The sale couldn't be reopened. Try again.");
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

describe('variantGoneLookup', () => {
  it('treats a variant as gone when its loaded product has no variants', () => {
    expect(variantGoneLookup([{ id: 'bare' }], true)('bare', '1')).toBe(true);
  });
  const products = [{ id: 'mug', variants: [{ id: '11', enabled: true }, { id: '12', enabled: false }] },
    { id: 'old', enabled: false, variants: [{ id: '21', enabled: true }] }];
  it.each([
    ['mug', '11', false], ['mug', '12', true], ['mug', '13', true],
    ['old', '21', true], ['gone', '31', true], ['mug', undefined, false],
  ] as const)('checks %s / %s only after sync', (productId, variantId, gone) => {
    expect(variantGoneLookup(products, true)(productId, variantId)).toBe(gone);
    expect(variantGoneLookup(products, false)(productId, variantId)).toBe(false);
  });
});

describe('saleVariantGone', () => {
  const products = [{ id: 'mug', variants: [{ id: '11', enabled: true }, { id: '12', enabled: false }] },
    { id: 'old', enabled: false, variants: [{ id: '21', enabled: true }] }];
  it('is undefined until the catalogue loads', () => {
    expect(saleVariantGone(null)).toBeUndefined();
  });
  it.each([
    ['mug', '11', false], ['mug', undefined, false], ['mug', '12', true],
    ['mug', '13', true], ['old', '21', true], ['gone', '31', true],
  ] as const)('checks %s / %s against the loaded catalogue', (productId, variantId, gone) => {
    expect(saleVariantGone(products)?.(productId, variantId)).toBe(gone);
  });
  it('treats a variant as gone when the loaded catalogue is empty', () => {
    expect(saleVariantGone([])?.('mug', '11')).toBe(true);
  });
});
