// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { formatMoney } from '@tallyui/core';
import type { SyncContext } from '@tallyui/core';
import { englishT } from './__fixtures__/app-t-en';
import { blindClosureText, blindFrom, closerBlindOn, registerBlind, tillBlind, useRegisterBlind } from './register-blind';
import type { Session } from './session';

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

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void> };
let calls: Call[];
let root: { render(node: unknown): void; unmount(): void } | undefined;
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const wait = (ms: number) => step(() => {}, ms);
const leave = () => step(() => root!.unmount());
/** The requests to that store that are neither answered nor ended. */
const stillOpen = (store: { url: string }) => calls.filter(call => call.url.startsWith(store.url) && !call.answered && !call.signal?.aborted);
function startSilentStore() {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', (url: string, { signal }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
    const call: Call = { url, signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }) };
    calls.push(call);
  }));
  root = createRoot(document.createElement('div'));
}
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; vi.useRealTimers(); });
const storeA = { url: 'https://a.test', token: 'a' } as Session, storeB = { url: 'https://b.test', token: 'b' } as Session;
let blind: boolean;
function Probe({ session }: { session: Session }) { blind = useRegisterBlind(session); return null; }
const show = (session: Session) => step(() => root!.render(createElement(Probe, { session })));

it('both blind reads end with their session and on unmount', async () => {
  startSilentStore();
  await show(storeA);
  expect(stillOpen(storeA)).toHaveLength(1);
  // An older plugin names no permissions, so the till asks Admin me.
  await calls[0].answer({ contracts: {} });
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(storeB);
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});

it('a slow store does not leave an approver blind: an answer after 11 seconds still counts', async () => {
  startSilentStore();
  await show(storeA);
  await wait(11_000);
  expect(blind).toBe(true);
  await calls[0].answer({ permissions: ['ApproveTallyPosVariance'] });
  expect(blind).toBe(false);
});
