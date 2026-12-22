import { afterEach, expect, it, vi } from 'vitest';
import { formatMoney } from '@tallyui/core';
import type { SyncContext } from '@tallyui/core';
import { englishT } from './__fixtures__/app-t-en';
import { blindClosureText, blindFrom, closerBlindOn, registerBlind, tillBlind } from './register-blind';

afterEach(() => vi.unstubAllGlobals());
const context = { baseUrl: 'https://store.test', headers: {} } as SyncContext;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const answer = (permissions: string[], activeId = '2') =>
  ({ data: { me: { channels: [{ id: '1', permissions: ['ApproveTallyPosVariance'] }, { id: '2', permissions }] }, activeChannel: { id: activeId } } });
const refused = { data: { me: null, activeChannel: { id: '2' } }, errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }] };

it('unblinds only permissions that hold the approve permission; unknown permissions count blind', () => {
  expect(blindFrom(['ReadOrder', 'ApproveTallyPosVariance'])).toBe(false);
  expect(blindFrom(['ReadOrder'])).toBe(true);
  expect(blindFrom([])).toBe(true);
  expect(blindFrom(undefined)).toBe(true);
});

it('keeps the closer\'s blind state from the close until Done, and nothing while counting (#1191)', () => {
  // Counting: nothing kept, the till uses the live value in the same render.
  expect(closerBlindOn(null, 'counting', true, false)).toBeNull();
  expect(closerBlindOn(false, 'counting', true, false)).toBeNull();
  // Closed: the first value seen is kept when the live value flips.
  expect(closerBlindOn(null, 'closed', true, false)).toBe(true);
  expect(closerBlindOn(true, 'closed', false, false)).toBe(true);
  expect(closerBlindOn(null, 'closed', false, false)).toBe(false);
  // Closure written: the register has no session, the sheet is shown, the counted value stays.
  expect(closerBlindOn(true, undefined, false, true)).toBe(true);
  // Done: no sheet, no session.
  expect(closerBlindOn(true, undefined, false, false)).toBeNull();
  // Back to selling.
  expect(closerBlindOn(true, 'open', false, false)).toBeNull();
});

it('keeps the first value after the press and waits for the register to load before dropping it', () => {
  expect(closerBlindOn(true, 'counting', false, false, true)).toBe(true);
  expect(closerBlindOn(false, 'counting', true, false, true)).toBe(false);
  expect(closerBlindOn(true, undefined, false, false, false, false)).toBe(true);
  expect(closerBlindOn(null, undefined, true, false, false, false)).toBeNull();
  expect(closerBlindOn(true, undefined, false, false, false, true)).toBeNull();
});

it('is never less blind than the live identity; a blind closer adds the restriction (#1191)', () => {
  // A blind closer, the till key may approve: stays blind until Done.
  expect(tillBlind(true, false)).toBe(true);
  // An approver closed, a blind cashier checks in during Finish closing: blind.
  expect(tillBlind(false, true)).toBe(true);
  expect(tillBlind(false, false)).toBe(false);
  expect(tillBlind(null, true)).toBe(true);
  expect(tillBlind(null, false)).toBe(false);
});

it("reads the approver from /tally/v1/info's permissions, and counts blind without it", async () => {
  const fetch = vi.fn(async () => json({ permissions: ['TallyPosSell', 'ApproveTallyPosVariance'] }));
  vi.stubGlobal('fetch', fetch);
  expect(await registerBlind(context)).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe('https://store.test/tally/v1/info');
  // A key till: /info answers its role's permissions, and Admin me is never asked.
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ permissions: ['TallyPosSell'] })).mockResolvedValue(json(answer(['ApproveTallyPosVariance']))));
  expect(await registerBlind(context)).toBe(true);
});

it('counts blind when the chosen cashier lacks the till’s variance approval permission', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ permissions: ['ApproveTallyPosVariance', 'TallyPosSell'] })));
  expect(await registerBlind(context, ['TallyPosSell'])).toBe(true);
  expect(await registerBlind(context, ['SuperAdmin'])).toBe(false);
  expect(await registerBlind(context, null)).toBe(false);
});

it("on a plugin older than #487 reads the approver from Admin me's active channel, and counts blind when me is refused", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({ contracts: {} })).mockResolvedValueOnce(json(answer(['ReadOrder', 'ApproveTallyPosVariance'])));
  vi.stubGlobal('fetch', fetch);
  expect(await registerBlind(context)).toBe(false);
  const [url, init] = fetch.mock.calls[1] as unknown as [string, RequestInit];
  expect(url).toBe('https://store.test/admin-api');
  expect(JSON.parse(init.body as string).query).toContain('TillPermissions');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ contracts: {} })).mockResolvedValueOnce(json(answer(['ReadOrder'], '1'))));
  expect(await registerBlind(context)).toBe(false);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ contracts: {} })).mockResolvedValueOnce(json(answer(['ReadOrder']))));
  expect(await registerBlind(context)).toBe(true);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ contracts: {} })).mockResolvedValueOnce(json(refused)));
  expect(await registerBlind(context)).toBe(true);
});

it('fails closed when /info answers 500 or the fetch fails, and Admin me fails too', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ permissions: ['ApproveTallyPosVariance'], ...answer(['ApproveTallyPosVariance']) }, 500)));
  expect(await registerBlind(context)).toBe(true);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  expect(await registerBlind(context)).toBe(true);
});

it('shows a blind cashier the cash they counted and nothing expected', () => {
  const text = blindClosureText(11904, 'EUR', englishT);
  expect(text).toBe('Cash counted €119.04 · sent for review');
  expect(text).not.toMatch(/Expected|variance/i);
});

it.each([
  [11904, 'EUR'], [0, 'EUR'], [5, 'USD'], [100000, 'GBP'], [1234, 'JPY'], [987654321, 'USD'],
])('words the blind closure line byte-identically to before 9.3bt (%i %s)', (minor, currency) => {
  expect(blindClosureText(minor, currency, englishT)).toBe(`Cash counted ${formatMoney({ amount: minor, currency })} · sent for review`);
});
