import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { tenderLabel } from './tender-label';

const keyT = ((key: string) => key) as AppT;

it('reads cash and the card terminal from the catalogue and shows any other method as its id', () => {
  expect(tenderLabel('cash', keyT)).toBe('vendurepos.tender.cash');
  expect(tenderLabel('external', keyT)).toBe('vendurepos.tender.card');
  expect(tenderLabel('stripe-terminal', keyT)).toBe('stripe-terminal');
  expect(tenderLabel('', keyT)).toBe('');
});

it('says each tender in the English the screens had', () => {
  for (const method of ['stripe-terminal', 'card-terminal', 'voucher', '']) {
    expect(tenderLabel(method, englishT)).toBe(method);
  }
  expect(tenderLabel('cash', englishT)).toBe('Cash');
  expect(tenderLabel('external', englishT)).toBe('Card');
});
