import { describe, expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { countDescription } from './count-heading';

describe('countDescription', () => {
  const now = new Date(2026, 10, 17, 12, 0);

  it('shows the opening time for today', () => {
    const openedAt = new Date(2026, 10, 17, 9, 5).toISOString();
    expect(countDescription('Shop', openedAt, 'ana', now, englishT, 'en-GB')).toBe('Shop · Open since 09:05 · ana');
  });

  it('reads its sentence from the catalogue', () => {
    const openedAt = new Date(2026, 10, 17, 9, 5).toISOString();
    const t = (key: string, params?: Record<string, string | number>) => key + JSON.stringify(params);
    expect(countDescription('Shop', openedAt, 'ana', now, t, 'en-GB')).toBe(
      'vendurepos.count_heading.open_since' + JSON.stringify({ store: 'Shop', since: '09:05', cashier: 'ana' }),
    );
  });

  it('includes the opening day for a previous date', () => {
    const openedAt = new Date(2026, 10, 16, 14, 38).toISOString();
    expect(countDescription('Shop', openedAt, 'ana', now, englishT, 'en-GB')).toBe('Shop · Open since Mon 16 Nov 14:38 · ana');
  });

  it('formats a previous opening day in the locale it is given', () => {
    const openedAt = new Date(2026, 10, 16, 14, 38).toISOString();
    expect(countDescription('Shop', openedAt, 'ana', now, englishT, 'en-US')).toBe('Shop · Open since Mon, Nov 16 14:38 · ana');
  });

  it('omits the description when the opening date is missing', () => {
    expect(countDescription('Shop', undefined, 'ana', now, englishT, 'en-GB')).toBeUndefined();
  });

  it('omits the description when the opening date is invalid', () => {
    expect(countDescription('Shop', 'not a date', 'ana', now, englishT, 'en-GB')).toBeUndefined();
  });
});
