// @vitest-environment happy-dom
import type { PosOrder } from '@tallyui/pos';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import type { RxCollection } from 'rxdb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { releaseOthersLiveDrafts, setLiveDraftOwner } from './live-draft-owner';
import type { LiveSale, LiveSaleRef } from './live-sale';
import { useOwnedDrafts } from './use-owned-drafts';

vi.mock('./live-draft-owner', () => ({ releaseOthersLiveDrafts: vi.fn(), setLiveDraftOwner: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const drafts = {} as RxCollection;
const orders = {} as RxCollection<PosOrder>;
let root: { render(node: unknown): void; unmount(): void };
let live: LiveSaleRef;
let seen: (RxCollection | null)[];

function Probe({ collection, owner }: { collection: RxCollection; owner: string }) {
  const ready = useOwnedDrafts(collection, orders, owner, live);
  seen.push(ready);
  return null;
}

function render(owner: string, collection = drafts) {
  let finish!: () => void, fail!: (error: Error) => void;
  const pending = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  vi.mocked(releaseOthersLiveDrafts).mockReturnValueOnce(pending);
  act(() => root.render(createElement(Probe, { collection, owner })));
  return async (error?: Error) => {
    await act(async () => { if (error) fail(error); else finish(); });
  };
}

beforeEach(() => {
  root = createRoot(document.createElement('div'));
  live = { current: null };
  seen = [];
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

it('sets the owner and waits for the first release before giving Sale the collection', async () => {
  const settle = render('ann');
  expect(setLiveDraftOwner).toHaveBeenCalledWith(drafts, 'ann');
  expect(releaseOthersLiveDrafts).toHaveBeenCalledWith(drafts, orders, 'ann', { mountedId: undefined });
  expect(seen).toEqual([null]);
  await settle();
  expect(seen.at(-1)).toBe(drafts);
});

it('logs a failed release and still lets the sale autosave', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const settle = render('ann');
  const failure = new Error('release failed');
  await settle(failure);
  expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
  expect(seen.at(-1)).toBe(drafts);
});

it('keeps drafts available throughout a cashier change with a mounted sale', async () => {
  live.current = { order: { id: 'mounted' } } as LiveSale;
  await render('ann')();
  expect(seen[0]).toBeNull();
  seen = [];
  const settle = render('bob');
  expect(setLiveDraftOwner).toHaveBeenLastCalledWith(drafts, 'bob');
  expect(releaseOthersLiveDrafts).toHaveBeenLastCalledWith(drafts, orders, 'bob', { mountedId: 'mounted' });
  expect(seen).toEqual([drafts]);
  await settle();
  expect(seen).not.toContain(null);
});

it('waits for the new cashier when no sale is mounted', async () => {
  await render('ann')();
  const settle = render('bob');
  expect(seen.at(-1)).toBeNull();
  await settle();
  expect(seen.at(-1)).toBe(drafts);
});

it('waits for a different collection even with a sale mounted', async () => {
  await render('ann')();
  live.current = { order: { id: 'mounted' } } as LiveSale;
  const next = {} as RxCollection;
  const settle = render('ann', next);
  expect(seen.at(-1)).toBeNull();
  await settle();
  expect(seen.at(-1)).toBe(next);
});

it('ignores a release that settles after the cashier changed again', async () => {
  const first = render('ann');
  const second = render('bob');
  await first();
  expect(seen).toEqual([null, null]);
  await second();
  expect(seen.at(-1)).toBe(drafts);
});

it('waits for a returning cashier even if the intervening release is still pending', async () => {
  await render('ann')();
  const bob = render('bob');
  const ann = render('ann');
  expect(seen.at(-1)).toBeNull();
  await bob();
  expect(seen.at(-1)).toBeNull();
  await ann();
  expect(seen.at(-1)).toBe(drafts);
});
