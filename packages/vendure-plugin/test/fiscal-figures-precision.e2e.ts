import { expect, it } from 'vitest';
import { withoutCashRounding } from '../src/service/cash-rounding';
import { fiscalFiguresErrors } from '../src/vendored/fiscal-figures';
import { displayAtIso, orderCommand } from './payloads';

const totalError = 'display.totalMinor: expected payload.totalMinor';
const taxError = 'display.taxMinor: expected payload.taxMinor';
const suffix = " at the store's precision";

function sale(unitPriceMinor: number, currency = 'EUR', ratePpm = 0) {
  const { payload } = orderCommand([{ variantId: '1', quantity: 1, unitPriceMinor, ratePpm }]);
  payload.currency = currency;
  Object.assign(payload.display!, { currency, exponent: currency === 'JPY' ? 0 : 2 });
  return payload;
}
function taxable(precision: number, currency: string, price: number) {
  const payload = sale(price, currency, 250000);
  displayAtIso(payload, precision);
  return payload;
}
function cash(currency: string, total: number, displayTotal: number, minor: number) {
  const payload = sale(total - minor, currency);
  payload.totalMinor = payload.payments[0].amountMinor = total;
  payload.display!.totalMinor = displayTotal;
  return { ...payload, cashRoundings: [{ paymentId: payload.payments[0].clientPaymentId, minor }] };
}

it('F1', () => {
  const payload = sale(12);
  payload.display!.totalMinor++;
  expect(fiscalFiguresErrors(payload)).toEqual([totalError]);
});
it('F2', () => {
  const payload = sale(12);
  payload.display!.totalMinor++;
  expect(fiscalFiguresErrors(payload, { precision: 2 })).toEqual([totalError]);
});
it('F3', () => {
  const payload = taxable(3, 'EUR', 12360);
  expect(payload.display).toMatchObject({ totalMinor: 1545, taxMinor: 309 });
  expect(fiscalFiguresErrors(payload, { precision: 3 })).toEqual([]);
});
it('F4', () => {
  const payload = taxable(3, 'EUR', 12360);
  payload.totalMinor = 15451;
  expect(fiscalFiguresErrors(payload, { precision: 3 })).toEqual([totalError + suffix]);
});
it('F5', () => {
  const payload = taxable(3, 'EUR', 12360);
  payload.taxMinor = payload.taxByRate![0].taxMinor = 3091;
  payload.taxByRate![0].grossMinor++;
  expect(fiscalFiguresErrors(payload, { precision: 3 })).toContain(taxError + suffix);
});
it('F6', () => {
  const payload = taxable(2, 'JPY', 120000);
  expect(payload.display).toMatchObject({ totalMinor: 1500, taxMinor: 300 });
  expect(fiscalFiguresErrors(payload, { precision: 2 })).toEqual([]);
});
it('F7', () => {
  const errors = fiscalFiguresErrors(sale(120000, 'JPY', 250000), { precision: 2 });
  expect(errors).toContain(totalError + suffix);
  expect(errors).toContain(taxError + suffix);
});
it('F8', () => {
  const payload = sale(12);
  displayAtIso(payload, 0);
  expect(payload.display!.totalMinor).toBe(1200);
  expect(fiscalFiguresErrors(payload, { precision: 0 })).toEqual([]);
  payload.display!.totalMinor = 1234;
  expect(fiscalFiguresErrors(payload, { precision: 0 })).toContain(totalError + suffix);
});
it('F9', () => {
  const payload = sale(12, 'JPY');
  expect(fiscalFiguresErrors(payload, { precision: 0 })).toEqual([]);
  payload.display!.totalMinor++;
  expect(fiscalFiguresErrors(payload, { precision: 0 })).toContain(totalError);
});
it('F10', () => {
  const payload = cash('JPY', 123000, 1230, -400);
  expect(fiscalFiguresErrors(withoutCashRounding(payload, 2), { precision: 2 })).toEqual([]);
});
it('F11', () => {
  const payload = cash('JPY', 122995, 1234, -405);
  expect(fiscalFiguresErrors(withoutCashRounding(payload, 2), { precision: 2 }))
    .toContain("cashRoundings[0].minor: expected a whole ISO minor unit at the store's precision");
});
it('F12', () => {
  const payload = cash('EUR', 1230, 123000, -5);
  expect(fiscalFiguresErrors(withoutCashRounding(payload, 0), { precision: 0 })).toEqual([]);
});
it('F13', () => {
  expect(fiscalFiguresErrors(sale(12, 'XXX'), { precision: 3 })).toEqual([]);
});
it('F13b', () => {
  expect(fiscalFiguresErrors(sale(12, 'ZZ'), { precision: 3 })).toEqual([]);
});
it('F14', () => {
  for (const precision of [-1, 1.5]) expect(() => fiscalFiguresErrors(sale(12), { precision })).toThrow(TypeError);
});

it('W1', () => {
  expect(withoutCashRounding(cash('JPY', 123000, 1230, -400), 2))
    .toMatchObject({ totalMinor: 123400, display: { totalMinor: 1234 } });
});
it('W2', () => {
  expect(withoutCashRounding(cash('EUR', 1005, 1005, 2), 2))
    .toMatchObject({ totalMinor: 1003, display: { totalMinor: 1003 } });
});
it('W3', () => {
  expect(withoutCashRounding(cash('EUR', 1230, 123000, -5), 0))
    .toMatchObject({ totalMinor: 1235, display: { totalMinor: 123500 } });
});
it('W4', () => {
  expect(withoutCashRounding(cash('JPY', 123000, 1230, -405), 2))
    .toMatchObject({ totalMinor: 123405, display: { totalMinor: 1230 } });
});
it('W5', () => {
  expect(withoutCashRounding(cash('JPY', 1230, 1230, -4)))
    .toMatchObject({ totalMinor: 1234, display: { totalMinor: 1234 } });
});
