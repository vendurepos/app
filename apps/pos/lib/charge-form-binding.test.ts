import { expect, it, vi } from 'vitest';
import { applyToBoundSale, chargeFormOnSaleChange } from './charge-form-binding';

it('a charge filled on a sale with lines is not applied after the cashier switches to another sale', () => {
  const apply = vi.fn();
  expect(chargeFormOnSaleChange({ saleId: 'A', empty: false }, { saleId: 'B', empty: false })).toBe('close');
  expect(applyToBoundSale('B', 'A', apply)).toBeNull();
  expect(apply).not.toHaveBeenCalled();
});

it('an empty sale reset to a new empty sale keeps the charge form, and apply goes to the live sale', () => {
  const apply = vi.fn(() => 'applied');
  expect(chargeFormOnSaleChange({ saleId: 'A', empty: true }, { saleId: 'C', empty: true })).toBe('rebind');
  expect(applyToBoundSale('C', 'C', apply)).toBe('applied');
  expect(apply).toHaveBeenCalledTimes(1);
});

it('a sale with lines switching away closes the charge form', () => {
  expect(chargeFormOnSaleChange({ saleId: 'A', empty: false }, { saleId: 'B', empty: true })).toBe('close');
  expect(chargeFormOnSaleChange({ saleId: 'A', empty: true }, { saleId: 'B', empty: false })).toBe('close');
  expect(chargeFormOnSaleChange({ saleId: 'A', empty: false }, { saleId: 'A', empty: true })).toBe('keep');
});
