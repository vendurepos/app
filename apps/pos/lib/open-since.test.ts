import { describe, expect, it } from 'vitest';
import { openSince } from './open-since';

describe('openSince', () => {
  it('shows only the time for today', () => {
    expect(openSince(new Date(2026, 10, 17, 14, 38), new Date(2026, 10, 17, 23, 59), 'en-GB')).toBe('14:38');
  });

  it('pads the hours and minutes', () => {
    expect(openSince(new Date(2026, 10, 17, 3, 5), new Date(2026, 10, 17, 9, 0), 'en-GB')).toBe('03:05');
  });

  it('includes the day for a register left open from yesterday', () => {
    expect(openSince(new Date(2026, 10, 16, 14, 38), new Date(2026, 10, 17, 9, 0), 'en-GB')).toBe('Mon 16 Nov 14:38');
  });

  it('names the other day in US order on an en-US till', () => {
    expect(openSince(new Date(2026, 10, 16, 14, 38), new Date(2026, 10, 17, 9, 0), 'en-US')).toBe('Mon, Nov 16 14:38');
  });

  it('includes the day for the same day and month in another year', () => {
    expect(openSince(new Date(2025, 10, 17, 14, 38), new Date(2026, 10, 17, 9, 0), 'en-GB')).toBe('Mon 17 Nov 14:38');
  });
});
