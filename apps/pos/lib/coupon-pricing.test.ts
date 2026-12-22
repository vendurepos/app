import { couponPricingBasis, createOrderBuilder, createTaxContext, saleLogger, type Order, type StorePricedAccepted } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { COUPON_PRICING_TIMEOUT_MS, createTillDiscountCodes, type CouponPricingInputs } from './coupon-pricing';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const context = { connectorId: 'vendure', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' } };
const inputs = (currency = 'EUR', precision = 2): CouponPricingInputs => ({
  context, units: { currency, precision, capabilities: { moneyUnits: 'store' } }, t: englishT,
});
const transient = { refusal: 'Coupons need a connection to the store', transient: true };
const unsupported = { refusal: "This store can't price a coupon for this sale" };
const amountRefusal = (code: string) => ({
  refusal: `Coupon ${code} gives an amount smaller than the currency's smallest coin, which the till can't apply`,
});
const coupon = (amountMinor: number) => ({ couponId: 'promo', lines: [{ lineId: 'a', amountMinor }] });
const answer = (amount: number) => ({ priced: { welcome10: coupon(amount) } });

function respond(body: unknown, status = 200) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function cart(currency = 'EUR', amount = 1000) {
  const taxContext = createTaxContext({ pricesIncludeTax: false, ratesPpm: { default: 250_000, reduced: 70_000 } });
  const builder = createOrderBuilder({ currency, taxContext });
  builder.addLine({ id: 'a', productId: 'cup', name: 'Cup', unitPrice: { amount, currency } });
  return builder;
}

const sale = (order: Order = cart().getSnapshot()) => ({
  order, accepted: new Map<string, StorePricedAccepted>(), categories: new Map(), settings: {},
});
const client = createTillDiscountCodes(inputs);

it.each([null, '1', 'x'.repeat(64), '', 'x'.repeat(65)])('posts the exact sale with customer id %j', async id => {
  const builder = cart();
  builder.addLine({
    id: 'b', productId: 'mug', variantId: 'blue', name: 'Mug', sku: 'blue', quantity: 2,
    unitPrice: { amount: 1250, currency: 'EUR', taxInclusive: true }, taxRates: [{ ratePpm: 200_000 }, { ratePpm: 50_000 }],
  });
  builder.addLine({
    id: 'c', custom: true, productId: 'custom', name: 'Print', sku: 'PR', taxClass: 'reduced',
    virtual: true, downloadable: true, unitPrice: { amount: 500, currency: 'EUR' },
  });
  builder.addLine({
    id: 'd', custom: true, productId: 'custom', name: 'Extra', taxStatus: 'none', unitPrice: { amount: 200, currency: 'EUR' },
  });
  builder.addShipping({ name: 'Delivery', amountMinor: 10 });
  builder.applyLineDiscount('a', { type: 'fixed', value: 75 });
  builder.applyLineDiscount('b', { type: 'percentage', value: 10 });
  const priced = new Map([['first', { couponId: 'old', lines: [{ lineId: 'b', amountMinor: 50 }] }]]);
  const basis = couponPricingBasis(builder.getSnapshot());
  builder.setCoupons(['first'], { kind: 'store-priced', priced, basis });
  const state = sale({ ...builder.getSnapshot(), customer: id === null ? null : { id, name: 'Anna', email: 'a@b.co' } });
  state.accepted.set('first', { coupon: priced.get('first')!, pricing: { codes: ['first'], priced, basis } });
  const first = { couponId: 'updated', lines: [{ lineId: 'b', amountMinor: 60 }, { lineId: 'a', amountMinor: 0 }] };
  const fetch = respond({ priced: { first, welcome10: coupon(100) } });
  const result = await client.find('welcome10', state);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('https://store.test/tally/v1/coupons/price');
  expect(init.method).toBe('POST');
  expect(init.headers).toStrictEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer t' });
  expect(JSON.parse(String(init.body))).toStrictEqual({
    currency: 'EUR', pricesIncludeTax: false, codes: ['first', 'welcome10'],
    ...(id && id.length <= 64 ? { customer: { customerId: id } } : {}),
    lines: [
      { clientLineId: 'a', variantId: 'cup', quantity: 1, unitPriceMinor: 1000, taxInclusive: false, discountMinor: 75 },
      { clientLineId: 'b', variantId: 'blue', quantity: 2, unitPriceMinor: 1250, taxInclusive: true, discountMinor: 200 },
      { clientLineId: 'c', custom: { name: 'Print', sku: 'PR', taxStatus: 'taxable', taxClass: 'reduced' },
        quantity: 1, unitPriceMinor: 500, taxInclusive: false },
      { clientLineId: 'd', custom: { name: 'Extra', taxStatus: 'none' }, quantity: 1, unitPriceMinor: 200, taxInclusive: false },
    ],
  });
  expect(result).toStrictEqual({ found: { coupon: coupon(100), pricing: {
    codes: ['first', 'welcome10'], priced: new Map([['first', first], ['welcome10', coupon(100)]]), basis: couponPricingBasis(state.order),
  } } });
});

it.each([inputs().units, null])('refuses a coupon beside a fee without posting with units %j', async units => {
  const builder = cart();
  builder.addFee({ name: 'Fee', amountMinor: 5 });
  const fetch = respond(answer(100));
  const codes = createTillDiscountCodes(() => ({ ...inputs(), units }));
  expect(await codes.find('welcome10', sale(builder.getSnapshot()))).toStrictEqual({
    refusal: 'Remove the fee from this sale to use a coupon',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('checks for a fee added while the store is pricing the coupon', async () => {
  const builder = cart();
  const before = sale(builder.getSnapshot());
  respond(answer(100));
  const pending = client.find('welcome10', before);
  builder.addFee({ name: 'Fee', amountMinor: 5 });
  const result = await pending;
  if (!('found' in result)) throw new Error(result.refusal);
  expect(client.check('welcome10', result.found, sale(builder.getSnapshot()))).toBe('Remove the fee from this sale to use a coupon');
  expect(client.check('welcome10', result.found, before)).toBeNull();
});

it('needs a connection while store units are unknown, without posting', async () => {
  const fetch = respond(answer(100));
  const codes = createTillDiscountCodes(() => ({ ...inputs(), units: null }));
  expect(await codes.find('welcome10', sale())).toStrictEqual(transient);
  expect(fetch).not.toHaveBeenCalled();
});

it('treats a network error as transient and clears the timer without retrying', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValue(new TypeError('offline'));
  vi.stubGlobal('fetch', fetch);
  expect(await client.find('welcome10', sale())).toStrictEqual(transient);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the connection refusal when the body fails to arrive', async () => {
  const warn = vi.spyOn(saleLogger, 'warn');
  vi.stubGlobal('fetch', async () => Object.assign(new Response(), {
    text: vi.fn().mockRejectedValue(new TypeError('offline')),
  }));
  expect(await client.find('welcome10', sale())).toStrictEqual(transient);
  expect(warn).not.toHaveBeenCalled();
});

it.each([201, 202, 400, 401, 403, 404, 408, 429, 500, 502, 503, 504])('handles HTTP %i', async status => {
  vi.useFakeTimers();
  const warn = vi.spyOn(saleLogger, 'warn');
  const fetch = respond({ refusal: 'ignored' }, status);
  expect(await client.find('welcome10', sale())).toStrictEqual(status === 400 ? unsupported : transient);
  expect(warn).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the store refusal verbatim and final', async () => {
  const refusal = '  Welcome10 expired.  ';
  respond({ refusal });
  expect(await client.find('welcome10', sale())).toStrictEqual({ refusal });
});

const withLines = (lines: unknown) => ({ priced: { welcome10: { couponId: 'promo', lines } } });
const line = { lineId: 'a', amountMinor: 100 };
it.each<[string, unknown]>([
  ['non-JSON', '<html>'],
  ['null body', null],
  ['no result', {}],
  ['empty refusal', { refusal: '' }],
  ['non-string refusal', { refusal: 1 }],
  ['null prices', { priced: null }],
  ['string prices', { priced: 'bad' }],
  ['missing code', { priced: {} }],
  ['wrong case', { priced: { WELCOME10: coupon(100) } }],
  ['null coupon', { priced: { welcome10: null } }],
  ['missing id', { priced: { welcome10: { lines: [] } } }],
  ['empty id', { priced: { welcome10: { couponId: '', lines: [] } } }],
  ['numeric id', { priced: { welcome10: { couponId: 1, lines: [] } } }],
  ['missing lines', { priced: { welcome10: { couponId: 'promo' } } }],
  ['non-array lines', withLines({})],
  ['null line', withLines([null])],
  ['missing line id', withLines([{ amountMinor: 100 }])],
  ['unknown line id', withLines([{ ...line, lineId: 'other' }])],
  ['repeated line id', withLines([line, line])],
  ['missing amount', withLines([{ lineId: 'a' }])],
  ['string amount', withLines([{ ...line, amountMinor: '100' }])],
  ['negative amount', answer(-1)],
  ['fractional amount', answer(0.5)],
  ['unsafe amount', answer(Number.MAX_SAFE_INTEGER + 1)],
])('treats %s as a transient bad answer', async (kind, body) => {
  const warn = vi.spyOn(saleLogger, 'warn');
  const state = sale();
  respond(body);
  expect(await client.find('welcome10', state)).toStrictEqual({
    refusal: "The store couldn't price coupon welcome10", transient: true,
  });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith('unreadable coupon price answer', {
    orderId: state.order.id, error: kind === 'non-JSON' ? 'Not JSON' : expect.stringMatching(/.+/),
  });
});

it.each([
  ['0', [coupon(100)]],
  ['constructor', {}],
] as const)('rejects %s unless priced by an own key of a plain object', async (code, priced) => {
  respond({ priced });
  expect(await client.find(code, sale())).toStrictEqual({
    refusal: `The store couldn't price coupon ${code}`, transient: true,
  });
});

it('names the second code when its answer is unreadable after accepting the first', async () => {
  const state = sale();
  respond(answer(100));
  const result = await client.find('welcome10', state);
  if (!('found' in result)) throw new Error(result.refusal);
  state.accepted.set('welcome10', result.found);
  respond(answer(100));
  expect(await client.find('second', state)).toStrictEqual({
    refusal: "The store couldn't price coupon second", transient: true,
  });
});

it.each(['request', 'body'])('aborts a stalled %s at the original deadline', async stage => {
  vi.useFakeTimers();
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const stalled = () => new Promise<Response>((_, reject) =>
      init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    if (stage === 'request') return stalled();
    await new Promise(resolve => setTimeout(resolve, 500));
    return Object.assign(new Response(), { text: stalled });
  });
  vi.stubGlobal('fetch', fetch);
  const result = client.find('welcome10', sale());
  await vi.advanceTimersByTimeAsync(COUPON_PRICING_TIMEOUT_MS - 1);
  expect(fetch.mock.calls[0][1].signal!.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch.mock.calls[0][1].signal!.aborted).toBe(true);
  expect(await result).toStrictEqual(transient);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each<[string, number, number, number]>([
  ['JPY', 2, 100000, 10000],
  ['EUR', 3, 10000, 1000],
])('converts %s prices, discounts and coupon amounts exactly at precision %i', async (currency, precision, price, discount) => {
  const builder = cart(currency);
  builder.applyLineDiscount('a', { type: 'fixed', value: 100 });
  const fetch = respond(answer(discount));
  const codes = createTillDiscountCodes(() => inputs(currency, precision));
  const result = await codes.find('welcome10', sale(builder.getSnapshot()));
  expect(JSON.parse(String(fetch.mock.calls[0][1].body)).lines[0]).toMatchObject({ unitPriceMinor: price, discountMinor: discount });
  expect(result).toMatchObject({ found: { coupon: coupon(100) } });
});

it.each<[string, number, number]>([
  ['JPY', 2, 10050],
  ['EUR', 3, 1001],
])('names the inexact %s coupon at precision %i even when adding another code', async (currency, precision, amount) => {
  const state = sale(cart(currency).getSnapshot());
  const codes = createTillDiscountCodes(() => inputs(currency, precision));
  respond(answer(0));
  const result = await codes.find('welcome10', state);
  if (!('found' in result)) throw new Error(result.refusal);
  state.accepted.set('welcome10', result.found);
  respond({ priced: { welcome10: coupon(amount), second: coupon(0) } });
  expect(await codes.find('second', state)).toStrictEqual(amountRefusal('welcome10'));
});

it.each([[1050, 0], [1000, 50]])('refuses EUR price %i and discount %i at precision zero without posting', async (price, discount) => {
  const builder = cart('EUR', price);
  if (discount) builder.applyLineDiscount('a', { type: 'fixed', value: discount });
  const fetch = respond(answer(0));
  const codes = createTillDiscountCodes(() => inputs('EUR', 0));
  expect(await codes.find('welcome10', sale(builder.getSnapshot()))).toStrictEqual(unsupported);
  expect(fetch).not.toHaveBeenCalled();
});

it('reads the current sign-in, money and translator once per call', async () => {
  let current = inputs();
  const read = vi.fn(() => current);
  const codes = createTillDiscountCodes(read);
  const fetch = respond(answer(101));
  expect(await codes.find('welcome10', sale())).toMatchObject({ found: { coupon: coupon(101) } });
  current = { ...inputs('EUR', 3), context: { ...context, baseUrl: 'https://new.test', headers: { Authorization: 'new' } },
    t: () => 'Translated refusal' };
  expect(await codes.find('welcome10', sale())).toStrictEqual({ refusal: 'Translated refusal' });
  expect(read).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][0]).toBe('https://new.test/tally/v1/coupons/price');
  expect(fetch.mock.calls[1][1].headers).toMatchObject({ Authorization: 'new' });
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).lines[0].unitPriceMinor).toBe(10000);
});
