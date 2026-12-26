import { vendureSalesReportToIso } from '@tallyui/connector-vendure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { fetchSalesReport, fetchSalesReportV2, type SalesReportV2, type SalesReportV3, type SalesReportV4, type SalesReportV5, type SalesReportV6, type SalesReportV7 } from './sales-report';
import { cardPanel } from './reports-card-panels';
import type { Session } from './session';
import { NO_MARGIN, reportsView, storeAnswer, storeSalesFigures } from './store-sales';

// Every key and value given to TallyUI's report converter, taken at the call; the converter still does its real work.
const given = vi.hoisted((): unknown[] => []);
vi.mock('@tallyui/connector-vendure', async (importActual) => {
  const actual = await importActual<typeof import('@tallyui/connector-vendure')>();
  return { ...actual, vendureSalesReportToIso: (...args: Parameters<typeof actual.vendureSalesReportToIso>) => {
    JSON.stringify(args, (key, value: unknown) => { given.push(key, value); return value; });
    return actual.vendureSalesReportToIso(...args);
  } };
});

const session: Session = {
  url: 'https://shop.example.com', email: 'till@example.com', token: 'session-token', channelToken: 'channel-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 0 } },
  stock: { trackInventory: false, outOfStockThreshold: 0 },
};
const EUR_P2 = { precision: 2, currency: 'EUR', capabilities: undefined };
const JPY_P2 = { precision: 2, currency: 'JPY', capabilities: { moneyUnits: 'store' } } as const;
const query = { from: '2026-11-17T00:00:00+01:00', to: '2026-11-18T00:00:00+01:00', timezone: 'Europe/Berlin' };
const report: SalesReportV2 = {
  version: 2, ...query, currencyCode: 'EUR', registerId: null, cashierId: null,
  orders: { count: 1, salesMinor: 1000, taxMinor: 200, discountsMinor: 0, itemCount: 2 },
  refunds: { count: 0, totalMinor: 0, orderCount: 0 },
  byMethod: [{ method: 'cash', salesMinor: 1000, refundsMinor: 0, orderCount: 1, refundCount: 0 }],
  byDay: [{ day: '2026-11-17', orderCount: 1, salesMinor: 1000, refundsMinor: 0 }],
  byHour: [{ hour: '2026-11-17T10', orderCount: 1, salesMinor: 1000, refundsMinor: 0 }],
  products: [{ productVariantId: 'T_1', sku: 'mug', name: 'Mug', quantity: 2, salesMinor: 1000 }],
  productsTruncated: false,
  taxes: [{ description: 'Standard', ratePercent: 25, baseMinor: 800, taxMinor: 200 }],
};
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchSalesReportV2', () => {
  it('reads the v2 route with the session headers and only the given filters', async () => {
    fetchMock.mockResolvedValue(Response.json(report));
    expect(await fetchSalesReportV2(session, query, EUR_P2)).toEqual({ status: 'ok', report });
    const [url, init] = fetchMock.mock.calls[0];
    const parsed = new URL(String(url));
    expect(parsed.origin + parsed.pathname).toBe('https://shop.example.com/tally/v1/reports/sales/v2');
    expect(Object.fromEntries(parsed.searchParams)).toEqual(query);
    expect(init).toEqual({ headers: { Authorization: 'Bearer session-token', 'vendure-token': 'channel-token' }, signal: undefined });
  });

  it('passes registerId, cashierId and the signal through, and a device key as its own header', async () => {
    fetchMock.mockResolvedValue(Response.json(report));
    const signal = new AbortController().signal;
    await fetchSalesReportV2({ ...session, kind: 'api-key', apiKey: 'device-key', channelToken: undefined },
      { ...query, registerId: 'register-1', cashierId: 'cashier-1' }, EUR_P2, { signal });
    const [url, init] = fetchMock.mock.calls[0];
    expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({ ...query, registerId: 'register-1', cashierId: 'cashier-1' });
    expect(init).toEqual({ headers: { 'vendure-api-key': 'device-key' }, signal });
  });

  it('answers unsupported for an older plugin (404)', async () => {
    fetchMock.mockResolvedValue(new Response('Not Found', { status: 404 }));
    expect(await fetchSalesReportV2(session, query, EUR_P2)).toEqual({ status: 'unsupported' });
  });

  it('answers forbidden without TallyPosSell and ReadOrder (403)', async () => {
    fetchMock.mockResolvedValue(Response.json({ code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' }, { status: 403 }));
    expect(await fetchSalesReportV2(session, query, EUR_P2)).toEqual({ status: 'forbidden' });
  });

  it('answers error with the server message, or the status when there is none', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'invalid_query', message: 'cashierId must be 1 to 64 characters' }, { status: 400 }));
    expect(await fetchSalesReportV2(session, query, EUR_P2)).toEqual({ status: 'error', message: 'cashierId must be 1 to 64 characters' });
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 500 }));
    expect(await fetchSalesReportV2(session, query, EUR_P2)).toEqual({ status: 'error', message: 'Sales report failed (HTTP 500)' });
  });

  it('answers error when the request fails, and rethrows an abort', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    expect(await fetchSalesReportV2(session, query, EUR_P2)).toEqual({ status: 'error', message: 'Network request failed' });
    fetchMock.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    await expect(fetchSalesReportV2(session, query, EUR_P2)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('fetchSalesReport', () => {
  const day = { from: '2026-11-17', to: '2026-11-17' };
  // v2's figures plus 8.1q's: two orders (400 and 600) and a mug in two collections, counted in each.
  const v3: SalesReportV3 = {
    ...report, version: 3, orders: { ...report.orders, count: 2, medianMinor: 500, largestMinor: 600 },
    categories: [
      { collectionId: 'T_2', name: 'Gifts', quantity: 2, salesMinor: 1000 },
      { collectionId: 'T_1', name: 'Drinkware', quantity: 2, salesMinor: 1000 },
    ],
  };
  const path = (call: number) => new URL(String(fetchMock.mock.calls[call][0])).pathname;
  const params = (call: number) => Object.fromEntries(new URL(String(fetchMock.mock.calls[call][0])).searchParams);
  const neverTill = () => { throw new Error('the store view never reads the till'); };

  // v3's figures plus the cash roundings: tax rows of 100 and a sales rounding of −2 inside the 1000 gross.
  const v4: SalesReportV4 = {
    ...v3, version: 4, taxes: [{ description: 'Standard', ratePercent: 10, baseMinor: 900, taxMinor: 100 }],
    orders: { ...v3.orders, itemCount: 3 },
    cashRounding: { salesMinor: -2, orderCount: 1, unexplainedOrderCount: 0, refundedMinor: 0, refundCount: 0, netMinor: -2 },
  };
  const notFound = () => new Response('Not Found', { status: 404 });

  // v4's figures plus the sales by till cashier: a null cashier (two orders) and two others, 500 each over a 1500 gross.
  // The three tie, so TallyUI's code-unit order decides: '' before 'a@x' before 'b@x'.
  const v5: SalesReportV5 = {
    ...v4, version: 5, orders: { ...v4.orders, count: 4, salesMinor: 1500 },
    cashiers: [
      { cashierId: 'b@x', orderCount: 1, salesMinor: 500 },
      { cashierId: 'a@x', orderCount: 1, salesMinor: 500 },
      { cashierId: null, orderCount: 2, salesMinor: 500 },
    ],
    brands: [
      { facetValueId: '7', name: 'House', quantity: 2, salesMinor: 900 },
      { facetValueId: '6', name: 'Tally', quantity: 1, salesMinor: 600 },
    ],
  };

  it.each([2, 6])('converts the v%i route once, and leaves identity figures alone', async (version) => {
    const base = version === 2 ? report : { ...v5, version: 6, online: null };
    const body = { ...base, orders: { ...base.orders, salesMinor: 1234500 }, byMethod: [{ ...base.byMethod[0], salesMinor: 56700 }] };
    fetchMock.mockImplementation(async url => new URL(String(url)).pathname.endsWith(`/v${version}`) ? Response.json(body) : notFound());
    expect(await fetchSalesReport(session, query, JPY_P2)).toMatchObject({ status: 'ok', report: { orders: { salesMinor: 12345 }, byMethod: [{ salesMinor: 567 }] } });
    expect(await fetchSalesReport(session, query, EUR_P2)).toEqual({ status: 'ok', report: body });
  });

  it('converts cancelled orders individually in store order and keeps the rest of the report', async () => {
    const orders = [{ code: 'T-2', amountMinor: 120000 }, { code: 'T-1', amountMinor: 50 }];
    const base = { ...v5, version: 6, online: null, notPaid: { orderCount: 2, salesMinor: 120050, note: 'cancelled' } };
    const body = { ...base, notPaid: { ...base.notPaid, orders } };
    fetchMock.mockImplementation(async () => Response.json(body));
    const converted = vendureSalesReportToIso(base, JPY_P2);
    const half = vendureSalesReportToIso({ notPaid: { salesMinor: 50 } }, JPY_P2).notPaid.salesMinor;
    expect(await fetchSalesReport(session, query, JPY_P2)).toStrictEqual({
      status: 'ok', report: { ...converted, notPaid: { ...converted.notPaid, orders: [
        { code: 'T-2', amountMinor: 1200 }, { code: 'T-1', amountMinor: half },
      ] } },
    });
    expect(await fetchSalesReport(session, query, EUR_P2)).toStrictEqual({ status: 'ok', report: body });
  });

  it('keeps older reports without a notPaid.orders key', async () => {
    const v6 = { ...v5, version: 6, online: null };
    for (const body of [report, v6, { ...v6, notPaid: { orderCount: 1, salesMinor: 120000 } }]) {
      fetchMock.mockImplementation(async url => new URL(String(url)).pathname.endsWith(`/v${body.version}`) ? Response.json(body) : notFound());
      expect(await fetchSalesReport(session, query, EUR_P2)).toStrictEqual({ status: 'ok', report: body });
      const yen = await fetchSalesReport(session, query, JPY_P2);
      expect(yen).toStrictEqual({ status: 'ok', report: vendureSalesReportToIso(body, JPY_P2) });
      expect(yen).not.toHaveProperty('report.notPaid.orders');
    }
  });

  it('refuses a sales report without units before querying any version', async () => {
    expect(await fetchSalesReport(session, query, null)).toEqual({ status: 'error', message: 'The store money has not been read' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const v6: SalesReportV6 = { ...v5, version: 6, online: { orderCount: 2, salesMinor: 3000 } };
  const row = (id: string, amountMinor: number): NonNullable<SalesReportV7['refundRows']>[number] =>
    ({ kind: 'refund', id, orderId: `o${id}`, orderCode: `T-${id}`, reason: null, amountMinor, at: `2026-11-17T1${id}:00:00.000Z` });
  // v6's figures plus two refunds, raw 1200.00 and 50.00.
  const v7: SalesReportV7 = { ...v6, version: 7, refunds: { count: 2, totalMinor: 125000, orderCount: 2 }, refundRows: [row('1', 120000), row('2', 5000)] };

  it('asks v7 first, and returns its answer as is', async () => {
    fetchMock.mockResolvedValue(Response.json(v7));
    expect(await fetchSalesReport(session, query, EUR_P2)).toEqual({ status: 'ok', report: v7 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(path(0)).toBe('/tally/v1/reports/sales/v7');
  });

  it.each([
    ['not an array', { 0: row('1', 125000) }], ['a null row', [null, row('1', 120000), row('2', 5000)]],
    ['a fraction', [row('1', 119999.5), row('2', 5000.5)]], ['an amount as text', [row('1', 120000), { ...row('2', 5000), amountMinor: '5000' }]],
    ['no amount', [row('1', 125000), { ...row('2', 0), amountMinor: undefined }]],
  ])('(s10) from the raw answer: %s opens Orders and the figures still show', async (_name, refundRows) => {
    for (const units of [EUR_P2, JPY_P2]) {
      fetchMock.mockImplementation(async () => Response.json({ ...v7, refundRows }));
      const outcome = await fetchSalesReport(session, query, units);
      fetchMock.mockImplementation(async () => Response.json({ ...v7, refundRows: null }));
      const whole = await fetchSalesReport(session, query, units);
      const answer = storeAnswer(outcome, outcome, day, day, true);
      if (answer.status !== 'ok') throw new Error(answer.status);
      expect(answer).toEqual(storeAnswer(whole, whole, day, day, true));
      expect(answer.figures.refunds).toStrictEqual({ count: 2, amountMinor: units === JPY_P2 ? 1250 : 125000, orders: 2 });
      expect(cardPanel('refunds', answer.figures)).toBeNull();
    }
  });

  it('(s12) yen kept at 2 decimals: the rows and the total are both in ISO yen, and they add up', async () => {
    fetchMock.mockResolvedValue(Response.json(v7));
    const outcome = await fetchSalesReport(session, query, JPY_P2);
    if (outcome.status !== 'ok') throw new Error(outcome.status);
    const { refunds } = storeSalesFigures(outcome.report, null, day, day);
    expect(refunds.amountMinor).toBe(1250);
    expect(refunds.rows?.map(({ id, amountMinor }) => [id, amountMinor])).toEqual([['2', 50], ['1', 1200]]);
  });

  const correction = { ...row('2', -4400), kind: 'correction' as const };
  it.each([
    ['(r13) a refund and a correction', [row('1', 70100), correction], true], ['(r13) only a correction', [correction], true],
    ['(r13) two refunds', [row('1', 70100), row('2', 33300)], true],
    ['(r14) a correction above zero', [{ ...correction, amountMinor: 4400 }], false], ['(r14) a refund of -1', [row('1', -1)], false],
    ['(r14) an unknown kind', [{ ...row('2', 4400), kind: 'void' }], false],
  ])('%s: rows of a fitting kind and sign are converted one by one, others are null, and the report converter never gets the list', async (_name, refundRows, converts) => {
    for (const units of [JPY_P2, EUR_P2]) {
      fetchMock.mockImplementation(async () => Response.json({ ...v7, refundRows: null }));
      const whole = await fetchSalesReport(session, query, units);
      if (whole.status !== 'ok') throw new Error(whole.status);
      fetchMock.mockImplementation(async () => Response.json({ ...v7, refundRows }));
      given.length = 0;
      const outcome = await fetchSalesReport(session, query, units);
      expect(given).toContain('byMethod');
      expect(given).not.toContain('refundRows');
      if (!converts) for (const { amountMinor } of refundRows) expect(given).not.toContain(amountMinor);
      const rows = converts ? refundRows.map((each) => ({ ...each, amountMinor: units === JPY_P2 ? each.amountMinor / 100 : each.amountMinor })) : null;
      expect(outcome).toStrictEqual({ status: 'ok', report: { ...whole.report, refundRows: rows } });
    }
  });

  it('(r15) yen kept at 2 decimals: a refund and its own correction round alike, and add up to 0', async () => {
    const refundRows = [row('1', 125050), { ...row('1', -125050), kind: 'correction' }];
    fetchMock.mockResolvedValue(Response.json({ ...v7, refunds: { count: 1, totalMinor: 0, orderCount: 1 }, refundRows }));
    const outcome = await fetchSalesReport(session, query, JPY_P2);
    if (outcome.status !== 'ok') throw new Error(outcome.status);
    const { refunds } = storeSalesFigures(outcome.report, null, day, day);
    expect(refunds).toMatchObject({ count: 1, amountMinor: 0 });
    expect(refunds.rows?.map(({ id, amountMinor }) => [id, amountMinor])).toEqual([['correction-1', -1251], ['1', 1251]]);
  });

  it('(s13) P0v6: falls back to v6 on a v7 404 with its answer as is, and Refunds opens Orders', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValue(Response.json(v6));
    expect(await fetchSalesReport(session, query, EUR_P2)).toEqual({ status: 'ok', report: v6 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect([path(0), path(1)]).toEqual(['/tally/v1/reports/sales/v7', '/tally/v1/reports/sales/v6']);
    const figures = storeSalesFigures(v6, null, day, day);
    expect(figures.refunds).toStrictEqual({ count: 0, amountMinor: 0, orders: 0 });
    expect(cardPanel('refunds', figures)).toBeNull();
    expect(storeSalesFigures({ ...v6, version: 7, refundRows: null }, null, day, day)).toStrictEqual(figures);
  });

  it.each([[403, 'forbidden'], [500, 'error']] as const)('(s14) a %i on v7 shows this till\'s figures, and v6 is not asked', async (status, expected) => {
    fetchMock.mockImplementation(async () => Response.json({ message: 'no' }, { status }));
    const outcome = await fetchSalesReport(session, query, EUR_P2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(path(0)).toBe('/tally/v1/reports/sales/v7');
    const answer = storeAnswer(outcome, outcome, day, day, true);
    expect(answer).toEqual({ status: expected });
    const till = { figures: storeSalesFigures(report, null, day, day), hourly: null, spread: { current: { medianMinor: 0, largestMinor: 0 }, comparison: undefined } };
    expect(reportsView(answer, () => till, [], englishT)).toMatchObject({ storeWide: false, figures: till.figures });
  });

  it('P0: falls back to v5 on a v7 and v6 404, and maps its cashiers as TallyUI keys and sorts them, with no cashier as ""', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValue(Response.json(v5));
    const outcome = await fetchSalesReport(session, query, EUR_P2);
    expect(outcome).toEqual({ status: 'ok', report: v5 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect([path(1), path(2)]).toEqual(['/tally/v1/reports/sales/v6', '/tally/v1/reports/sales/v5']);
    expect(storeSalesFigures(v5, null, day, day).cashiers).toEqual([
      { key: '', amountMinor: 500, orders: 2, share: 500 / 1500 },
      { key: 'a@x', amountMinor: 500, orders: 1, share: 500 / 1500 },
      { key: 'b@x', amountMinor: 500, orders: 1, share: 500 / 1500 },
    ]);
  });

  it('P0b: merges a null and an empty cashier into one "" row', () => {
    const merged: SalesReportV5 = {
      ...v5, orders: { ...v5.orders, count: 2, salesMinor: 500 },
      cashiers: [{ cashierId: null, orderCount: 1, salesMinor: 300 }, { cashierId: '', orderCount: 1, salesMinor: 200 }],
    };
    expect(storeSalesFigures(merged, null, day, day).cashiers).toEqual([{ key: '', amountMinor: 500, orders: 2, share: 1 }]);
  });

  it('P0c: maps a v5 rounding into net, as v4', () => {
    const figures = storeSalesFigures(v5, null, day, day);
    expect(figures.totals.roundingMinor).toBe(v5.cashRounding.salesMinor);
    expect(figures.totals).toMatchObject({ grossMinor: 1500, taxMinor: 100, roundingMinor: -2, netMinor: 1500 - 100 + 2 });
  });

  it("P0d: maps v5's brands as group rows, keyed by facet value id", () => {
    expect(storeSalesFigures(v5, null, day, day).brands).toEqual([
      { key: '7', name: 'House', quantity: 2, netMinor: 900, margin: NO_MARGIN },
      { key: '6', name: 'Tally', quantity: 1, netMinor: 600, margin: NO_MARGIN },
    ]);
    expect(storeSalesFigures(v4, null, day, day).brands).toEqual([]);
  });

  it('P0d: never falls back from a v6 refusal (403): no v5, v4, v3 or v2 request', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValue(Response.json({ code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' }, { status: 403 }));
    expect(await fetchSalesReport(session, query, EUR_P2)).toEqual({ status: 'forbidden' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(path(1)).toBe('/tally/v1/reports/sales/v6');
  });

  it('P1: falls back to v4 on a v7, v6 and v5 404, and maps its rounding into net, with median, largest and categories as for v3', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValue(Response.json(v4));
    const outcome = await fetchSalesReport(session, query, EUR_P2);
    expect(outcome).toEqual({ status: 'ok', report: v4 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect([path(1), path(2), path(3)]).toEqual(['/tally/v1/reports/sales/v6', '/tally/v1/reports/sales/v5', '/tally/v1/reports/sales/v4']);
    const figures = storeSalesFigures(v4, null, day, day);
    expect(figures.totals.items).toBe(3);
    expect(figures.whereSold.channel).toEqual([{ key: 'store', amountMinor: 1000, orders: 2, share: 1 }]);
    expect(figures.totals).toMatchObject({ grossMinor: 1000, taxMinor: 100, roundingMinor: -2, netMinor: 902, medianMinor: 500, largestMinor: 600 });
    expect(figures.categories).toEqual(storeSalesFigures(v3, null, day, day).categories);
    expect(figures.categories).toHaveLength(2);
    // Before v5 the report has no cashier figure.
    expect(figures.cashiers).toEqual([]);
    expect(reportsView(storeAnswer(outcome, outcome, day, day, true), neverTill, [], englishT).hide).toEqual(['brands', 'cashiers']);
  });

  it('P2: falls back to v3 on a v7, v6, v5 and v4 404, and maps its median, largest and categories as products map, with no rounding', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValue(Response.json(v3));
    const outcome = await fetchSalesReport(session, query, EUR_P2);
    expect(outcome).toEqual({ status: 'ok', report: v3 });
    expect([path(1), path(2), path(3), path(4)]).toEqual(['/tally/v1/reports/sales/v6', '/tally/v1/reports/sales/v5', '/tally/v1/reports/sales/v4', '/tally/v1/reports/sales/v3']);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    const figures = storeSalesFigures(v3, null, day, day);
    expect(figures.totals).toMatchObject({ medianMinor: 500, largestMinor: 600, roundingMinor: 0, grossMinor: 1000, netMinor: 1000 - 200 });
    // Equal sales and quantity fall back to the name, as products do.
    expect(figures.categories).toEqual([
      { key: 'T_1', name: 'Drinkware', quantity: 2, netMinor: 1000, margin: NO_MARGIN },
      { key: 'T_2', name: 'Gifts', quantity: 2, netMinor: 1000, margin: NO_MARGIN },
    ]);
    expect(figures.products).toEqual([{ key: 'T_1', name: 'Mug', quantity: 2, netMinor: 1000, margin: NO_MARGIN }]);
    // A v3 answer shows the Categories card in the store's view.
    expect(reportsView(storeAnswer(outcome, outcome, day, day, true), neverTill, [], englishT).hide).toEqual(['brands', 'cashiers']);
  });

  it('P3: falls back to v2 on a v7, v6, v5, v4 and v3 404, without median, largest or categories', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(Response.json(report));
    const signal = new AbortController().signal;
    const outcome = await fetchSalesReport(session, { ...query, cashierId: 'cashier-1' }, EUR_P2, { signal });
    expect(outcome).toEqual({ status: 'ok', report });
    expect([path(1), path(2), path(3), path(4), path(5)]).toEqual(['/tally/v1/reports/sales/v6', '/tally/v1/reports/sales/v5',
      '/tally/v1/reports/sales/v4', '/tally/v1/reports/sales/v3', '/tally/v1/reports/sales/v2']);
    expect(params(0)).toEqual({ ...query, cashierId: 'cashier-1' });
    expect(params(5)).toEqual({ ...query, cashierId: 'cashier-1' });
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ signal });
    expect(fetchMock.mock.calls[5][1]).toMatchObject({ signal });
    const figures = storeSalesFigures(report, null, day, day);
    expect(figures.totals.medianMinor).toBeUndefined();
    expect(figures.totals.largestMinor).toBeUndefined();
    expect(figures.totals).toMatchObject({ roundingMinor: 0, netMinor: 800 });
    expect(figures.categories).toEqual([]);
    expect(reportsView(storeAnswer(outcome, outcome, day, day, true), neverTill, [], englishT).hide).toEqual(['brands', 'cashiers', 'categories']);
  });

  it('P4: answers unsupported when v7, v6, v5, v4, v3 and v2 are all missing', async () => {
    fetchMock.mockImplementation(async () => notFound());
    expect(await fetchSalesReport(session, query, EUR_P2)).toEqual({ status: 'unsupported' });
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('P5: never falls back from a v4 refusal (403): no v3 or v2 request', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValue(Response.json({ code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' }, { status: 403 }));
    expect(await fetchSalesReport(session, query, EUR_P2)).toEqual({ status: 'forbidden' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(path(3)).toBe('/tally/v1/reports/sales/v4');
  });

  it('P6: a v4 body without cashRounding is a failed answer', async () => {
    const { cashRounding: _missing, ...broken } = v4;
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValue(Response.json(broken));
    const outcome = await fetchSalesReport(session, query, EUR_P2);
    expect(outcome).toEqual({ status: 'ok', report: broken });
    expect(storeAnswer(outcome, outcome, day, day, true)).toEqual({ status: 'error' });
    expect(storeAnswer({ status: 'ok', report: v4 }, outcome, day, day, true)).toEqual({ status: 'error' });
  });
});
