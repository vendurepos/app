import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { checkStoreMoney, StorePrecisionError } from './store-money';

// The restored-till job adds apps/pos/lib/use-sale-settings.ts here.
export const GUARDED = ['apps/pos/lib/sign-in.ts', 'apps/pos/lib/use-sale-settings.ts'];

it('guards sign-in while any A1b money conversion is missing', () => {
  const sites = [
    ['manager-approval.ts', 'vendureRegisterApprovalToStore'],
    ['remote-x-report.ts', 'vendureRegisterReadToIso'],
    ['closure-history.ts', 'vendureRegisterReadToIso'],
    ['sales-report.ts', 'vendureSalesReportToIso'],
    ['use-tender-methods.ts', 'vendurePaymentMethodToIso'],
    ['till-refund.ts', 'expectedRoundingOffGrid'],
    ['order-list.ts', 'toVendureStoreOrder'],
    ['order-detail.ts', 'toVendureStoreOrder'],
    ['order-history.ts', 'toVendureStoreOrder'],
    ['customer-orders.ts', 'toVendureStoreOrder'],
  ];
  const missing = sites.filter(([file, converter]) => !readFileSync(resolve(__dirname, file), 'utf8').includes(converter));
  if (!missing.length) return;
  const message = `Unconverted sites: ${missing.map(([file]) => file).join(', ')}`;
  for (const file of GUARDED) expect(readFileSync(resolve(__dirname, '../../..', file), 'utf8'), message).toContain('readStoreMoney(');
  expect(() => checkStoreMoney(2, 'JPY'), message).toThrow(StorePrecisionError);
  expect(() => checkStoreMoney(0, 'EUR'), message).toThrow(StorePrecisionError);
  expect(checkStoreMoney(2, 'EUR'), message).toEqual({ precision: 2, currency: 'EUR' });
});
