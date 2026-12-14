import { expect, it } from 'vitest';
import { narrowToCashier } from './cashier-permissions';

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
