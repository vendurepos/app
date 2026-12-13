import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { closeWarningLines, closeWarningText } from './close-warnings';

it('has no warnings when nothing is left', () => {
  expect(closeWarningLines(0, 0)).toEqual([]);
});

it('warns about one parked sale', () => {
  expect(closeWarningLines(1, 0)).toEqual([{ code: 'parkedSales', count: 1 }]);
});

it('warns about several parked sales', () => {
  expect(closeWarningLines(3, 0)).toEqual([{ code: 'parkedSales', count: 3 }]);
});

it('warns about a partly paid sale', () => {
  expect(closeWarningLines(0, 500)).toEqual([{ code: 'partlyPaidSale' }]);
});

it('lists parked sales before a partly paid sale', () => {
  expect(closeWarningLines(2, 500)).toEqual([
    { code: 'parkedSales', count: 2 },
    { code: 'partlyPaidSale' },
  ]);
});

it('words parked sales in the singular and plural', () => {
  expect(closeWarningText({ code: 'parkedSales', count: 1 }, englishT)).toBe('1 parked sale');
  expect(closeWarningText({ code: 'parkedSales', count: 3 }, englishT)).toBe('3 parked sales');
});

it('words the partly paid sale warning', () => {
  expect(closeWarningText({ code: 'partlyPaidSale' }, englishT)).toBe('A sale is partly paid');
});
