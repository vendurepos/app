import { afterEach, expect, it } from 'vitest';
import { TallyPosPlugin, type TallyPosPluginOptions } from '../src/plugin';
import { STRIPE_READ_LIMIT_MS } from '../src/service/stripe-read-budget';

const before = TallyPosPlugin.options;
afterEach(() => { TallyPosPlugin.options = before; });

it.each([0, 5000, 1.5, NaN, '3000'])('(#1302, 15) init refuses stripeReadLimitMs %s and keeps the options it had', value => {
  expect(() => TallyPosPlugin.init({ stripeReadLimitMs: value } as TallyPosPluginOptions))
    .toThrow(`TallyPosPlugin.init: stripeReadLimitMs must be a whole number of milliseconds from 1 to 4999, not ${value}`);
  expect(TallyPosPlugin.options).toBe(before);
});

it.each([1, 3000, 4999])('(#1302, 15) init takes stripeReadLimitMs %s', stripeReadLimitMs => {
  TallyPosPlugin.init({ stripeReadLimitMs });
  expect(TallyPosPlugin.options).toEqual({ stripeReadLimitMs });
});

// Row 10 of order-create-stripe.e2e.ts sells at this default.
it('(#1302, 15) init works without the option, whose default is 3,000 ms', () => {
  expect(TallyPosPlugin.init({}).options).toEqual({});
  expect(STRIPE_READ_LIMIT_MS).toBe(3_000);
});
