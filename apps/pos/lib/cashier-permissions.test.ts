import { expect, it } from 'vitest';
import { cashierHolds, narrowToCashier } from './cashier-permissions';

it.each([
  [undefined, ['A'], undefined],
  [['A', 'B'], null, ['A', 'B']],
  [['A', 'B'], ['SuperAdmin'], ['A', 'B']],
  [['A', 'B', 'C'], ['B', 'D'], ['B']],
  [['A'], [], []],
  [['A'], ['A', 'Z'], ['A']],
] as const)('narrows till %j to cashier %j', (till, cashier, expected) => {
  const permissions = narrowToCashier(till, cashier);
  expect(permissions).toEqual(expected);
  if (till !== undefined) expect(permissions).not.toBe(till);
});

it.each([
  [null, 'ReadCustomer', true],
  [['SuperAdmin'], 'ReadCustomer', true],
  [['ReadCustomer', 'ReadOrder'], 'ReadCustomer', true],
  [['ReadOrder'], 'ReadCustomer', false],
  [[], 'ReadCustomer', false],
] as const)('cashier %j holds %s: %s', (cashier, permission, expected) => {
  expect(cashierHolds(cashier, permission)).toBe(expected);
});
