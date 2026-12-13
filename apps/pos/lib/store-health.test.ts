import { describe, expect, it, vi } from 'vitest';
import type { SyncContext } from '@tallyui/core';
import type { PosOrder, PosRefund } from '@tallyui/pos';
import { englishT } from './__fixtures__/app-t-en';
import { adminRejected, attentionReason, attentionRows, canSendAgain, cashToHandBackMinor, changesWaiting, confirmRedownload, coveragePercent, formatCollectionSize, formatStorageUsed, readServerTotals, readStorageUsed, readyToSell, recordsOnDevice, redownloadBlocked, redownloadSummary, refusedFields } from './store-health';

it('words storage used in B, KB, MB and GB, in steps of 1024', () => {
  expect(formatStorageUsed(512, englishT)).toBe('512 B');
  expect(formatStorageUsed(699 * 1024, englishT)).toBe('699 KB');
  expect(formatStorageUsed(33 * 1024 ** 2, englishT)).toBe('33 MB');
  expect(formatStorageUsed(1.5 * 1024 ** 3, englishT)).toBe('1.5 GB');
});

it('words a collection size: … while measuring, — when unmeasurable, 0 B when empty, else ≈ its size', () => {
  expect(formatCollectionSize(undefined, englishT)).toBe('…');
  expect(formatCollectionSize(null, englishT)).toBe('—');
  expect(formatCollectionSize(0, englishT)).toBe('0 B');
  expect(formatCollectionSize(697, englishT)).toBe('≈ 697 B');
  expect(formatCollectionSize(1536, englishT)).toBe('≈ 2 KB');
  expect(formatCollectionSize(5 * 1024 ** 2, englishT)).toBe('≈ 5 MB');
});

it('reads storage used from the estimate, and null when it is missing or fails', async () => {
  expect(await readStorageUsed(undefined)).toBeNull();
  expect(await readStorageUsed({})).toBeNull();
  expect(await readStorageUsed({ estimate: async () => ({ usage: 34603008 }) })).toBe(34603008);
  expect(await readStorageUsed({ estimate: async () => ({}) })).toBeNull();
  expect(await readStorageUsed({ estimate: () => Promise.reject(new Error('denied')) })).toBeNull();
  expect(await readStorageUsed({ estimate: () => { throw new Error('denied'); } })).toBeNull();
});

it("words Clear & re-download's confirm for no product, one and several", () => {
  expect(redownloadSummary(0, englishT)).toBe('No products are on this device yet; they download again from your store.');
  expect(redownloadSummary(1, englishT)).toBe('1 product is removed from this device and downloaded again from your store.');
  expect(redownloadSummary(3, englishT)).toBe('3 products are removed from this device and downloaded again from your store.');
});

it.each([
  [true, 5, 'Re-downloading…'],
  [false, null, 'Needs your store to answer, so the products can download again.'],
  [false, 0, null],
  [false, 5, null],
] as const)('blocks Clear & re-download (redownloading %s, server products %s) with %s', (redownloading, serverProducts, reason) => {
  expect(redownloadBlocked(redownloading, serverProducts, englishT)).toBe(reason);
});

describe('readyToSell', () => {
  const ready = { catalogueSynced: true, signedOut: false, settingsReady: true, ordersOpen: true };
  it('is ready when all four facts are good', () => {
    expect(readyToSell(ready, englishT)).toEqual({ ready: true });
  });
  it.each([
    [{ signedOut: true }, 'The store refused this sign-in'],
    [{ catalogueSynced: false }, 'The catalogue has not synced yet'],
    [{ settingsReady: false }, "The store's settings are not read yet"],
    [{ ordersOpen: false }, 'The order store is not open yet'],
  ] as const)('reports the reason for %o', (fact, reason) => {
    expect(readyToSell({ ...ready, ...fact }, englishT)).toEqual({ ready: false, reason });
  });
  it('reports refused sign-in before an unsynced catalogue', () => {
    expect(readyToSell({ ...ready, signedOut: true, catalogueSynced: false }, englishT)).toEqual({ ready: false, reason: 'The store refused this sign-in' });
  });
});

it('counts pending sales and till updates', () => {
  expect(changesWaiting({ pending: 2, sending: false }, { pending: 1, sending: false })).toBe(3);
  expect(changesWaiting({ pending: 0, sending: false }, { pending: 0, sending: false })).toBe(0);
});

it('sums records with unread counts as zero', () => {
  expect(recordsOnDevice([3, null, 2])).toBe(5);
  expect(recordsOnDevice([])).toBe(0);
});

it('gives coverage as on device over on server, capped at 100, and null when a figure is unknown', () => {
  expect([[30, 30], [0, 3], [1, 3], [5, 3], [0, 0]].map(([device, server]) => coveragePercent(device, server))).toEqual([100, 0, 33, 100, 100]);
  expect(coveragePercent(null, 3)).toBeNull();
  expect(coveragePercent(3, null)).toBeNull();
});

it('reads no server totals while offline', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  try {
    expect(await readServerTotals({ connectorId: 'vendure', baseUrl: 'https://store.invalid', headers: {} } as SyncContext))
      .toEqual({ products: null, variants: null, orders: null });
  } finally { vi.unstubAllGlobals(); }
});

describe('readServerTotals variants', () => {
  const context = { connectorId: 'vendure', baseUrl: 'https://store.invalid', headers: {} } as SyncContext;
  const store = (variants: () => Response) => vi.fn(async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    if (query.includes('productVariants(')) return variants();
    if (query.includes('products(')) return Response.json({ data: { products: { totalItems: 30 } } });
    return Response.json({ data: { orders: { items: [], totalItems: 4 } } });
  });
  it("reads the store's variant total", async () => {
    vi.stubGlobal('fetch', store(() => Response.json({ data: { productVariants: { totalItems: 42 } } })));
    try { expect(await readServerTotals(context)).toEqual({ products: 30, variants: 42, orders: 4 }); } finally { vi.unstubAllGlobals(); }
  });
  it('a failed variants read is null and leaves products and orders', async () => {
    vi.stubGlobal('fetch', store(() => new Response('refused', { status: 403 })));
    try { expect(await readServerTotals(context)).toEqual({ products: 30, variants: null, orders: 4 }); } finally { vi.unstubAllGlobals(); }
  });
});

describe('attentionRows', () => {
  const order = {
    id: 'applied', createdAt: '2026-11-17T10:00:00Z', updatedAt: '2026-11-17T10:00:00Z', commandId: 'cmd-applied',
    syncStatus: 'applied', currency: 'EUR', pricesIncludeTax: false,
    subtotalMinor: 1200, discountMinor: 200, taxMinor: 0, totalMinor: 1000, payments: [], customer: null,
    taxRounding: { granularity: 'per_rate_group_items', mode: 'half_up' },
    lines: [
      { id: 'mug', productId: 'mug', name: 'Mug', sku: 'MUG', quantity: 1, unitPriceMinor: 600, discountMinor: 100, netMinor: 500, taxLines: [] },
      { id: 'apron', productId: 'apron', name: 'Apron', sku: 'APRON', quantity: 1, unitPriceMinor: 600, discountMinor: 100, netMinor: 500, taxLines: [] },
    ],
    warnings: [{ code: 'total_mismatch', expectedMinor: 1000, serverMinor: 998, bridgeMinor: 2 }],
  } as PosOrder;

  it('lists a bridge of 2 when the two discounted lines count only once by default', () => {
    expect(attentionRows([order], undefined, englishT)).toEqual([{ order, reason: 'Synced with a warning', retry: false, rescue: false, handle: false }]);
  });

  it('omits a bridge of 2 when both discounts count as taxed rows', () => {
    expect(attentionRows([order], undefined, englishT, true)).toEqual([]);
  });

  it('still lists a bridge of 3 when both discounts count as taxed rows', () => {
    const largerBridge = { ...order, warnings: [{ code: 'total_mismatch', expectedMinor: 1000, serverMinor: 997, bridgeMinor: 3 }] } as PosOrder;
    expect(attentionRows([largerBridge], undefined, englishT, true)).toEqual([{ order: largerBridge, reason: 'Synced with a warning', retry: false, rescue: false, handle: false }]);
  });

  it('offers Retry for a refused sale with a requeueable code', () => {
    const order = { id: 'rejected', saleId: 'rejected', createdAt: '2026-11-17T10:00:00Z', commandId: 'cmd-rejected', lines: [] as PosOrder['lines'],
      syncStatus: 'rejected', payments: [] as PosOrder['payments'], error: { code: 'platform_error' } } as PosOrder;
    expect(attentionRows([order], undefined, englishT)).toEqual([{ order, reason: 'Refused by the store — platform_error', retry: true, rescue: false, handle: false }]);
  });

  it('does not offer Retry for an idempotency mismatch', () => {
    const order = { id: 'rejected', saleId: 'rejected', createdAt: '2026-11-17T10:00:00Z', commandId: 'cmd-rejected', lines: [] as PosOrder['lines'],
      syncStatus: 'rejected', payments: [] as PosOrder['payments'], error: { code: 'idempotency_mismatch' } } as PosOrder;
    expect(attentionRows([order], undefined, englishT)).toEqual([{ order, reason: 'Refused by the store — idempotency_mismatch', retry: false, rescue: false, handle: false }]);
  });

  it('shows the stuck reason for a pending order without Retry', () => {
    const order = { id: 'pending', saleId: 'pending', createdAt: '2026-11-17T11:00:00Z', commandId: 'cmd-pending', lines: [] as PosOrder['lines'],
      syncStatus: 'pending' } as PosOrder;
    const stuck = { commandIds: ['cmd-pending'], since: 1, reason: 'HTTP 500', orders: [{ commandId: 'cmd-pending', since: 1, reason: 'HTTP 500' }] };
    expect(attentionRows([order], stuck, englishT)).toEqual([{ order, reason: "Can't reach the store — HTTP 500", retry: false, rescue: false, handle: false }]);
  });

  it('omits pending orders that are not stuck and applied orders without warnings', () => {
    const pending = { id: 'pending', saleId: 'pending', createdAt: '2026-11-17T11:00:00Z', commandId: 'cmd-pending', lines: [] as PosOrder['lines'],
      syncStatus: 'pending' } as PosOrder;
    const applied = { id: 'applied', saleId: 'applied', createdAt: '2026-11-17T10:00:00Z', commandId: 'cmd-applied', lines: [] as PosOrder['lines'],
      syncStatus: 'applied' } as PosOrder;
    expect(attentionRows([pending, applied], undefined, englishT)).toEqual([]);
  });

  it('shows an applied sale taken after the register closed without Retry', () => {
    const order = { id: 'late', saleId: 'late', createdAt: '2026-11-17T10:00:00Z', commandId: 'cmd-late', lines: [] as PosOrder['lines'],
      syncStatus: 'applied', lateSessionId: 's1' } as PosOrder;
    expect(attentionRows([order], undefined, englishT)).toEqual([{ order, reason: 'Taken after the register closed', retry: false, rescue: false, handle: false }]);
  });

  it('keeps the newest-first order from needsAttention', () => {
    const rejected = { id: 'rejected', saleId: 'rejected', createdAt: '2026-11-17T10:00:00Z', commandId: 'cmd-rejected', lines: [] as PosOrder['lines'],
      syncStatus: 'rejected', payments: [] as PosOrder['payments'] } as PosOrder;
    const pending = { id: 'pending', saleId: 'pending', createdAt: '2026-11-17T11:00:00Z', commandId: 'cmd-pending', lines: [] as PosOrder['lines'],
      syncStatus: 'pending' } as PosOrder;
    const stuck = { commandIds: ['cmd-pending'], since: 1, reason: 'HTTP 500', orders: [{ commandId: 'cmd-pending', since: 1, reason: 'HTTP 500' }] };
    expect(attentionRows([rejected, pending], stuck, englishT).map(row => row.order)).toEqual([pending, rejected]);
  });

  it('offers Send without the address, not Retry, for a tax_zone_mismatch refusal (u6)', () => {
    const order = { id: 'zone', saleId: 'zone', createdAt: '2026-11-17T10:00:00Z', commandId: 'cmd-zone', lines: [] as PosOrder['lines'],
      syncStatus: 'rejected', payments: [] as PosOrder['payments'], error: { code: 'tax_zone_mismatch', message: "The sale's address puts it in tax zone Denmark" } } as PosOrder;
    expect(attentionRows([order], undefined, englishT)).toEqual([{ order, reason: "Refused by the store — the sale's address is in another tax zone. Send it without the address.", retry: false, rescue: true, handle: false }]);
  });

  it('returns no rows for no orders', () => {
    expect(attentionRows([], undefined, englishT)).toEqual([]);
  });
});

// The plugin's clock refusal (command-ledger.ts clientTimeErrors), exactly as it sends it.
describe('#707 admin-rejected sale', () => {
  const cash = { id: 'cash', method: 'cash', amountMinor: 1000 } as const;
  const card = { id: 'card', method: 'external', methodId: 'card', amountMinor: 1000 } as const;
  const order: PosOrder = { id: 'sale', commandId: 'cmd-sale', syncStatus: 'rejected', currency: 'USD', payments: [cash],
    createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z', lines: [], customer: null, pricesIncludeTax: false,
    taxRounding: { granularity: 'per_rate_group_items', mode: 'half_up' }, subtotalMinor: 1000, totalMinor: 1000, discountMinor: 0, taxMinor: 0,
    error: { code: 'platform_error', message: 'TALLY_ADMIN_REJECTED: note', data: { platformCode: 'TALLY_ADMIN_REJECTED', platformMessage: 'note' } } };
  const reason = "Rejected by the store's admin";
  const refund = (byMethod: Record<string, number>, status: PosRefund['status'] = 'applied', clientOrderId = order.id) =>
    ({ envelope: { payload: { clientOrderId } }, orderId: 'store-order', status, result: { byMethod } }) as PosRefund;

  it.each([
    ['cash only', [cash], [], 1000, '$10.00'],
    ['partial cash refund', [cash], [refund({ cash: 300 })], 700, '$7.00'],
    ['full cash refund', [cash], [refund({ cash: 1000 })], 0, ''],
    ['split tender and refund', [{ ...cash, amountMinor: 600 }, { ...card, amountMinor: 400 }], [refund({ cash: 200, card: 400 })], 400, '$4.00'],
    ['card only', [card], [], 0, ''],
    ['cash with change', [{ ...cash, tenderedMinor: 2000, changeMinor: 1000 }], [], 1000, '$10.00'],
    ['rounded cash', [{ ...cash, amountMinor: 995 }], [], 995, '$9.95'],
    ['unapplied refunds', [cash], [refund({ cash: 300 }, 'pending'), refund({ cash: 300 }, 'rejected')], 1000, '$10.00'],
    ['another sale’s refund', [cash], [refund({ cash: 300 }, 'applied', 'other')], 1000, '$10.00'],
    ['store-held cash', [{ ...cash, id: 'earlier', storePaymentId: 'previous' }, { ...cash, amountMinor: 500 }], [], 500, '$5.00'],
    ['cash refund above cash taken', [{ ...cash, amountMinor: 600 }, { ...card, amountMinor: 400 }], [refund({ cash: 1000 })], 0, ''],
  ] as const)('%s', (_, payments, refunds, amount, money) => {
    const sale = { ...order, payments: [...payments] };
    expect(cashToHandBackMinor(sale, refunds)).toBe(amount);
    expect(attentionReason(sale, englishT, undefined, refunds)).toBe(reason + (money ? `. Cash to hand back: ${money}` : ''));
  });

  it.each([
    ['s1 cross-till refund', [cash], [refund({ cash: 300 })], 500, 500, '$5.00'],
    ['s2 store reports zero', [cash], [refund({ cash: 300 })], 0, 1000, '$10.00'],
    ['s3 fully refunded', [cash], [], 1000, 0, ''],
    ['s4 split tender, refund exceeds cash taken', [{ ...cash, amountMinor: 600 }, { ...card, amountMinor: 400 }], [refund({ cash: 200, card: 400 })], 1000, 0, ''],
    ['s5 older plugin', [cash], [refund({ cash: 300 })], undefined, 700, '$7.00'],
    ...['500', -1, 1.5, NaN, null, Number.MAX_SAFE_INTEGER + 1].map(value =>
      [`s6 malformed store count: ${value}`, [cash], [refund({ cash: 300 })], value, 700, '$7.00'] as const),
    ['s7 card only', [card], [], 400, 0, ''],
    ['s8 store-held cash', [{ ...cash, id: 'earlier', storePaymentId: 'previous', amountMinor: 500 }, { ...cash, amountMinor: 500 }], [], 200, 300, '$3.00'],
  ] as const)('%s', (_, payments, refunds, value, amount, money) => {
    const sale = { ...order, payments: [...payments], error: value === undefined ? order.error
      : { ...order.error!, data: { ...order.error!.data, tillCashRefundedMinor: value } } };
    expect(cashToHandBackMinor(sale, refunds)).toBe(amount);
    expect(attentionReason(sale, englishT, undefined, refunds)).toBe(reason + (money ? `. Cash to hand back: ${money}` : ''));
  });

  it('keeps the plain platform_error reason and owes no cash', () => {
    const sale = { ...order, error: { code: 'platform_error', message: 'note' } }, refunds = [refund({ cash: 300 })];
    expect(cashToHandBackMinor(sale, refunds)).toBe(0);
    expect(attentionReason(sale, englishT, undefined, refunds)).toBe('Refused by the store — platform_error');
  });
  it('offers handling instead of Retry, until the command is handled', () => {
    expect(attentionRows([order], undefined, englishT)).toEqual([{ order, reason: `${reason}. Cash to hand back: $10.00`, retry: false, rescue: false, handle: true }]);
    expect(attentionRows([{ ...order, attentionHandledFor: order.commandId }], undefined, englishT)).toEqual([]);
  });
  it.each([undefined, 'TALLY_ADMIN_REJECTED', null])('ignores malformed or missing error data: %s', data => {
    expect(adminRejected({ ...order, error: { ...order.error, data } } as unknown as PosOrder)).toBe(false);
  });
  it('another platform code is not an admin rejection and keeps Retry', () => {
    const sale = { ...order, error: { code: 'platform_error', message: 'other', data: { platformCode: 'SOME_OTHER_CODE' } } };
    expect(adminRejected(sale)).toBe(false);
    expect(cashToHandBackMinor(sale, [])).toBe(0);
    expect(attentionRows([sale], undefined, englishT)).toEqual([{ order: sale, reason: 'Refused by the store — platform_error', retry: true, rescue: false, handle: false }]);
  });
});

const CLOCK = 'createdAt must be an RFC 3339 time with Z or an offset; payload.createdAt must be a time from 2020-01-01T00:00:00Z to 2026-11-23T10:00:00Z';

describe('attentionReason and canSendAgain', () => {
  const sale = { id: 'sale', saleId: 'sale', createdAt: '2026-11-17T10:00:00Z', commandId: 'cmd-sale', payments: [] as PosOrder['payments'] } as PosOrder;
  const cash = { id: 'cash', method: 'cash', amountMinor: 1250 } as const;
  const card = { id: 'card', method: 'external', methodId: 'card', amountMinor: 500 } as const;
  const returnedCash = { ...cash, amountMinor: 0, paidBackMinor: 1250 };
  const cancelledCard = { ...card, amountMinor: 0, holdCancelledMinor: 1250 };
  const releasedCard = { ...card, id: 'released', amountMinor: 0, holdCancelledMinor: 800, holdEndReason: 'released' } as const;
  it.each([
    [[returnedCash, { ...card, amountMinor: 0, paidBackMinor: 500 }], 'Discarded — €17.50 paid back to the customer'],
    [[cancelledCard], 'Discarded — €12.50 card payment cancelled before it was charged'],
    [[{ ...returnedCash, paidBackMinor: 500 }, cancelledCard], 'Discarded — €5.00 paid back to the customer; €12.50 card payment cancelled before it was charged'],
    [[releasedCard], 'Discarded — €8.00 card payment released at the till only; it was not cancelled with the card provider, so check it there'],
    [[{ ...returnedCash, paidBackMinor: 500 }, releasedCard], 'Discarded — €5.00 paid back to the customer; €8.00 card payment released at the till only; it was not cancelled with the card provider, so check it there'],
    [[cancelledCard, releasedCard], 'Discarded — €12.50 card payment cancelled before it was charged; €8.00 card payment released at the till only; it was not cancelled with the card provider, so check it there'],
    [[{ ...returnedCash, paidBackMinor: 500 }, cancelledCard, releasedCard], 'Discarded — €5.00 paid back to the customer; €12.50 card payment cancelled before it was charged; €8.00 card payment released at the till only; it was not cancelled with the card provider, so check it there'],
    [[{ ...cancelledCard, holdEndReason: 'cancelled' }], 'Discarded — €12.50 card payment cancelled before it was charged'],
    [[returnedCash, { ...card, paidBackMinor: 0 }], 'Refused by the store — unknown_variant'],
    [[cash, card], 'Refused by the store — unknown_variant'],
  ] as const)('describes the refused sale with payments %o', (payments, reason) => {
    expect(attentionReason({ ...sale, currency: 'EUR', syncStatus: 'rejected', error: { code: 'unknown_variant', message: 'Variant not found' }, payments: [...payments] }, englishT)).toBe(reason);
  });

  it.each([
    [{ syncStatus: 'rejected', error: { code: 'invalid_payload' } }, 'Refused by the store — invalid_payload', true],
    [{ syncStatus: 'rejected', error: { code: 'idempotency_mismatch' } }, 'Refused by the store — idempotency_mismatch', false],
    [{ syncStatus: 'pending' }, "Can't reach the store", false],
    [{ syncStatus: 'rejected', error: { code: 'tax_zone_mismatch' } }, "Refused by the store — the sale's address is in another tax zone. Send it without the address.", false],
    // Only a refusal offers Send without the address: a pending order that carries the code is still on its way.
    [{ syncStatus: 'pending', error: { code: 'tax_zone_mismatch' } }, "Can't reach the store", false],
  ] as const)('words %o as attentionRows did', (fields, reason, retry) => {
    const order = { ...sale, ...fields } as PosOrder;
    expect([attentionReason(order, englishT), canSendAgain(order)]).toEqual([reason, retry]);
  });

  it.each([
    [{ code: 'invalid_payload', message: 'Invalid id; Invalid version' }, 'Refused by the store — invalid_payload'],
  ] as const)('attentionReason words a refused sale by code and fields', (error, reason) => {
    expect(attentionReason({ ...sale, syncStatus: 'rejected', error }, englishT)).toBe(reason);
  });

  it.each([
    [{ code: 'invalid_payload', message: 'payments[0].methodId: must be a string' }, 'Refused by the store — invalid_payload: payments[0].methodId'],
    [{ code: 'invalid_payload', message: CLOCK }, 'Refused by the store — invalid_payload: createdAt, payload.createdAt'],
    [{ code: 'insufficient_stock', message: 'lines[0].quantity: short' }, 'Refused by the store — insufficient_stock'],
    [undefined, 'Refused by the store'],
  ])('names a refused sale %o by its code and refused fields', (error, reason) => {
    expect(attentionReason({ ...sale, syncStatus: 'rejected', error } as PosOrder, englishT)).toBe(reason);
  });
});

describe('refusedFields', () => {
  const refused = (message?: string, code = 'invalid_payload') => refusedFields({ code, message });
  it('names the paths of an invalid_payload refusal, never its reasons', () => {
    const fields = refused('payments[0].methodId: must be a string; taxAddress: not supported by this server');
    expect(fields).toEqual(['payments[0].methodId', 'taxAddress']);
    expect(fields.join(' ')).not.toMatch(/must|supported|:/);
    expect(refused('customer.billing: x; coupons[0].lines: y')).toEqual(['customer.billing', 'coupons[0].lines']);
  });
  it.each([
    [CLOCK, ['createdAt', 'payload.createdAt']],
    ['payload.lines.0.custom.name: must not contain U+0000', ['payload.lines[0].custom.name']],
    ['payload.note: must not contain U+0000', ['payload.note']],
    ['Invalid id; Invalid version', []],
  ])('names the clock and NUL refusal shapes too: %s', (message, fields) => {
    expect(refused(message)).toEqual(fields);
  });
  it('is empty for another code, no message or nothing that is a path', () => {
    expect(refused('taxAddress: not supported', 'insufficient_stock')).toEqual([]);
    expect(refused(undefined)).toEqual([]);
    expect(refusedFields(undefined)).toEqual([]);
    expect(refused('Expected command object; Invalid id; type of thing: bad; taxAddress: x')).toEqual(['taxAddress']);
  });
  it('collapses duplicates and keeps at most 3', () => {
    expect(refused('a: 1; a: 2; b: 3; c: 4; d: 5')).toEqual(['a', 'b', 'c']);
  });
});

it('refuses to clear on Yes when the store no longer answers', async () => {
  const totals = { products: null, variants: null, orders: null };
  const onTotals = vi.fn();
  const onRedownload = vi.fn(async () => {});
  expect(await confirmRedownload(async () => totals, onTotals, onRedownload, () => true)).toBe('refused');
  expect(onTotals).toHaveBeenCalledWith(totals);
  expect(onRedownload).not.toHaveBeenCalled();
});

it('clears on Yes when the store answers', async () => {
  const onRedownload = vi.fn(async () => {});
  expect(await confirmRedownload(async () => ({ products: 5, variants: 7, orders: 2 }), vi.fn(), onRedownload, () => true)).toBe('cleared');
  expect(onRedownload).toHaveBeenCalledTimes(1);
});

it('keeps the catalogue when Yes is cancelled while the store is checked', async () => {
  const onRedownload = vi.fn(async () => {});
  expect(await confirmRedownload(async () => ({ products: 5, variants: 7, orders: 2 }), vi.fn(), onRedownload, () => false)).toBe('refused');
  expect(onRedownload).not.toHaveBeenCalled();
});
