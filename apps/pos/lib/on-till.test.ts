import { describe, expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { onTillSince, onTillText } from './on-till';

const since = new Date(2026, 10, 17, 14, 38);
const signedInAt = since.toISOString();

describe('onTillSince', () => {
  it('uses the password sign-in time', () => {
    expect(onTillSince({ kind: 'password', signedInAt }, null)).toEqual(since);
  });

  it('uses the sign-in time when the session has no kind', () => {
    expect(onTillSince({ signedInAt }, null)).toEqual(since);
  });

  it('returns null for a password session without a sign-in time', () => {
    expect(onTillSince({ kind: 'password' }, null)).toBeNull();
  });

  it("uses the chosen cashier's time on a device-key till", () => {
    const chosenAt = new Date(2026, 10, 17, 15, 0);
    expect(onTillSince({ kind: 'api-key', signedInAt }, { since: chosenAt.toISOString() })).toEqual(chosenAt);
  });

  it('returns null on a device-key till without a chosen cashier', () => {
    expect(onTillSince({ kind: 'api-key', signedInAt }, null)).toBeNull();
  });

  it.each(['invalid', 123 as unknown as string])('ignores a damaged sign-in time %s', (value) => {
    expect(onTillSince({ kind: 'password', signedInAt: value }, null)).toBeNull();
  });
});

describe('onTillText', () => {
  it('shows only the store without a time', () => {
    expect(onTillText('Store', null, since, 'en-GB', englishT)).toBe('Store');
  });

  it.each([
    [new Date(2026, 10, 17, 14, 38), '0 m'],
    [new Date(2026, 10, 17, 14, 43, 59), '5 m'],
    [new Date(2026, 10, 17, 15, 37), '59 m'],
    [new Date(2026, 10, 17, 15, 38), '1 h 0 m'],
    [new Date(2026, 10, 17, 15, 43), '1 h 5 m'],
    [new Date(2026, 10, 17, 14, 37), '0 m'],
  ] as const)('at %s shows the time and %s', (now, age) => {
    expect(onTillText('Store', since, now, 'en-GB', englishT)).toBe(`Store · since 14:38 · ${age}`);
  });

  it('includes the day for a cashier who signed in yesterday', () => {
    const yesterday = new Date(2026, 10, 16, 14, 38);
    expect(onTillText('Store', yesterday, since, 'en-GB', englishT)).toBe('Store · since Mon 16 Nov 14:38 · 24 h 0 m');
  });
});
