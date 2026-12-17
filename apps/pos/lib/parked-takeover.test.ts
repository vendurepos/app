import type { RxCollection } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openOrderStore, orderDrafts } from './orders-db';
import { stampDiscarded } from '@tallyui/pos';
import {
  discardMatches, othersParked, parkedDiscardAdvertised, parkedInstance, parkedLists, parkedTakeoverAdvertised, readParkedDiscardAdvertised,
  readParkedTakeoverAdvertised, requestParkedDiscard, requestParkedTakeover, restampTakenOver,
} from './parked-takeover';
import { sessionContext, type Session } from './session';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

const session = { url: 'https://shop.example.com', token: 'till-token', channelToken: 'chan' } as Session;
const expected = { draftId: 'draft-1', parkedBy: 'Ann@Example.com', parkedAt: '2026-12-17T10:00:00.000Z' };
const cashierRef = 'Bob@example.com';
const takeover = { ...expected, takenBy: cashierRef, approvedBy: 'manager-id', approvedByName: 'Manager', takenAt: '2026-12-17T10:55:00.000Z' };
const credentials = { username: ' manager ', password: ' test-password ' };
const input = { ...expected, takenBy: cashierRef, ...credentials };

describe('parkedTakeoverAdvertised', () => {
  it.each([1, 2])('accepts version %s', version => {
    expect(parkedTakeoverAdvertised({ parkedTakeover: { v: version } })).toBe(true);
  });
  it.each([{ v: 0 }, { v: '1' }, { v: 1.5 }, [], true].map(flag => ({ parkedTakeover: flag })))('refuses %j', info => {
    expect(parkedTakeoverAdvertised(info)).toBe(false);
  });
  it('refuses a missing flag or non-object info', () => {
    for (const info of [{}, null, []]) expect(parkedTakeoverAdvertised(info)).toBe(false);
  });
});

it('lists only other stamped drafts, in order and without folding case', () => {
  const parked = [{}, { parkedBy: '' }, { parkedBy: 'ann@example.com' }, { parkedBy: 'bob@example.com' }, { parkedBy: 'Ann@Example.com' }];
  expect(othersParked(parked, 'ann@example.com')).toEqual(parked.slice(3));
});

describe('parkedLists', () => {
  const summary = { parkedAt: expected.parkedAt, source: 'local', itemCount: 1, totalMinor: 500 } as const;
  const own = { ...summary, id: 'own', parkedBy: cashierRef };
  const other = { ...summary, id: 'other', parkedBy: expected.parkedBy };
  const unstamped = { ...summary, id: 'unstamped' };
  const mixedCase = { ...summary, id: 'mixed', parkedBy: 'bob@example.com' };
  const parked = [own, other, unstamped, mixedCase];
  it('splits by exact cashier identity, keeping unstamped sales with mine', () => {
    expect(parkedLists(parked, cashierRef, true, true)).toEqual({ mine: [own, unstamped], others: [other, mixedCase] });
  });
  it('hides other cashiers’ sales without changing mine when take-over is unavailable', () => {
    const lists = parkedLists(parked, cashierRef, true, false);
    expect(lists.others).toEqual([]);
    expect(lists.mine).toEqual(parkedLists(parked, cashierRef, true, true).mine);
  });
  it('returns all sales in order and no others with cashier parking off', () => {
    const lists = parkedLists(parked, cashierRef, false, true);
    expect(lists).toEqual({ mine: parked, others: [] });
    expect(lists.mine).not.toBe(parked);
  });
});

describe('takeover store client', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => { vi.stubGlobal('fetch', fetchMock.mockReset()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    [200, { parkedTakeover: { v: 1 } }, true], [200, {}, false], [500, {}, null],
  ] as const)('reads the flag from %i %j', async (status, body, result) => {
    fetchMock.mockResolvedValue(Response.json(body, { status }));
    expect(await readParkedTakeoverAdvertised(session)).toBe(result);
  });
  it('reports an unreachable info read as unknown', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await readParkedTakeoverAdvertised(session)).toBeNull();
  });
  it('posts the exact parked sale and credentials, and returns the approved takeover', async () => {
    fetchMock.mockResolvedValue(Response.json({ takeover }));
    expect(await requestParkedTakeover(session, input)).toEqual({ ok: true, takeover });
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(`${session.url}/tally/v1/register-approvals`);
    expect(options?.method).toBe('POST');
    expect(options?.headers).toEqual({ ...sessionContext(session).headers, 'content-type': 'application/json' });
    expect(JSON.parse(options?.body as string)).toEqual({ parkedSale: expected, takenBy: cashierRef, ...credentials });
  });
  it('requires all seven fields even when a 200 contains a known error code', async () => {
    fetchMock.mockResolvedValue(Response.json({ takeover: { ...takeover, approvedBy: undefined }, code: 'approval_forbidden' }));
    expect(await requestParkedTakeover(session, input)).toEqual({ ok: false, code: 'failed' });
  });
  it('passes the supplied signal to the approval POST', async () => {
    const { signal } = new AbortController();
    fetchMock.mockResolvedValue(Response.json({ takeover }));
    await requestParkedTakeover(session, input, signal);
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(signal);
  });
  it('drops extra fields on a successful takeover', async () => {
    fetchMock.mockResolvedValue(Response.json({ takeover: { ...takeover, extra: true } }));
    expect(await requestParkedTakeover(session, input)).toEqual({ ok: true, takeover });
  });
  const recorded = { takenBy: 'other', approvedByName: 'Supervisor', takenAt: takeover.takenAt };
  it('does not accept a recorded takeover from a 400', async () => {
    fetchMock.mockResolvedValue(Response.json({ code: 'takeover_recorded', data: recorded }, { status: 400 }));
    expect(await requestParkedTakeover(session, input)).toEqual({ ok: false, code: 'failed' });
  });
  const empty = { takenBy: '', approvedByName: '', takenAt: '' };
  it.each([[recorded, recorded], [undefined, empty], ['invalid', empty], [{ takenBy: 'other', takenAt: 123 }, { ...empty, takenBy: 'other' }]] as const)(
    'reports a conflicting takeover with data %j', async (data, result) => {
      fetchMock.mockResolvedValue(Response.json({ code: 'takeover_recorded', data }, { status: 409 }));
      expect(await requestParkedTakeover(session, input)).toEqual({ ok: false, code: 'recorded', recorded: result });
    });
  it.each([
    [401, 'approval_invalid_credentials', 'invalid_credentials'], [403, 'approval_forbidden', 'forbidden'],
    [429, 'approval_rate_limited', 'rate_limited'], [401, undefined, 'session_ended'], [403, undefined, 'session_ended'],
    [400, 'invalid_payload', 'failed'],
  ] as const)('maps %i %s to %s', async (status, code, result) => {
    fetchMock.mockResolvedValue(Response.json({ code }, { status }));
    expect(await requestParkedTakeover(session, input)).toEqual({ ok: false, code: result });
  });
  it('refuses a non-JSON server error', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 500 }));
    expect(await requestParkedTakeover(session, input)).toEqual({ ok: false, code: 'failed' });
  });
  it('reports an unreachable approval request', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await requestParkedTakeover(session, input)).toEqual({ ok: false, code: 'store_unreachable' });
  });
});

describe('restampTakenOver', () => {
  const now = new Date('2026-12-17T11:00:00.000Z');
  const snapshot = { parkedBy: expected.parkedBy, payments: [{ method: 'cash', amountMinor: 500 }], lineItems: [{ id: 'mug', quantity: 1 }] };
  const draft = { id: expected.draftId, data: JSON.stringify(snapshot), parkedAt: expected.parkedAt, customerName: 'Jane', itemCount: 1, total: 952 };
  let store: Awaited<ReturnType<typeof openOrderStore>>;
  let drafts: RxCollection;
  let index = 0;
  beforeEach(async () => {
    store = await openOrderStore(`parked_takeover_${index++}`, 'web');
    drafts = orderDrafts(store.orders)!;
  });
  afterEach(async () => { await store.close(); });

  it('updates only the cashier and parked time for a matching approval', async () => {
    await drafts.insert(draft);
    expect(await restampTakenOver(drafts, expected, takeover, cashierRef, now)).toBe('restamped');
    const saved = (await drafts.findOne(draft.id).exec())!.toJSON();
    expect({ ...saved, data: JSON.parse(saved.data) }).toEqual({ ...draft, data: { ...snapshot, parkedBy: cashierRef }, parkedAt: now.toISOString() });
  });
  it.each([
    { takenBy: 'bob@example.com' }, { draftId: 'draft-2' }, { parkedBy: 'ann@example.com' }, { parkedAt: now.toISOString() },
  ])('refuses mismatched approval %j before reading the draft', async mismatch => {
    const before = (await drafts.insert(draft)).toJSON(true);
    const find = vi.spyOn(drafts, 'findOne');
    expect(await restampTakenOver(drafts, expected, { ...takeover, ...mismatch }, cashierRef, now)).toBe('mismatch');
    expect(find).not.toHaveBeenCalled();
    find.mockRestore();
    expect((await drafts.findOne(draft.id).exec())!.toJSON(true)).toEqual(before);
  });
  it('reports a missing draft', async () => {
    expect(await restampTakenOver(drafts, expected, takeover, cashierRef, now)).toBe('gone');
  });
  it.each([
    { parkedAt: now.toISOString() }, { data: JSON.stringify({ ...snapshot, parkedBy: 'ann@example.com' }) },
    { data: 'invalid' }, { data: '[]' }, { data: 'null' },
  ])('leaves a changed or unreadable draft untouched: %j', async change => {
    const before = (await drafts.insert({ ...draft, ...change })).toJSON(true);
    expect(await restampTakenOver(drafts, expected, takeover, cashierRef, now)).toBe('changed');
    expect((await drafts.findOne(draft.id).exec())!.toJSON(true)).toEqual(before);
  });
  it.each([expected.parkedAt, '2026-12-17T09:00:00.000Z'])('advances the park instance even when the clock reads %s', async time => {
    await drafts.insert(draft);
    expect(await restampTakenOver(drafts, expected, takeover, cashierRef, new Date(time))).toBe('restamped');
    expect((await drafts.findOne(draft.id).exec())!.get('parkedAt')).toBe('2026-12-17T10:00:00.001Z');
  });
});

describe('parkedDiscardAdvertised', () => {
  it.each([1, 2])('accepts version %s', version => {
    expect(parkedDiscardAdvertised({ parkedDiscard: { v: version } })).toBe(true);
  });
  it.each([{ v: 0 }, { v: '1' }, { v: 1.5 }, [], true].map(flag => ({ parkedDiscard: flag })))('refuses %j', info => {
    expect(parkedDiscardAdvertised(info)).toBe(false);
  });
  it('refuses a missing flag, the take-over flag alone, or non-object info', () => {
    for (const info of [{}, { parkedTakeover: { v: 1 } }, null, []]) expect(parkedDiscardAdvertised(info)).toBe(false);
  });
});

describe('discard store client', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => { vi.stubGlobal('fetch', fetchMock.mockReset()); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const discardInput = { ...expected, sessionId: 'session-b', discardedBy: cashierRef, ...credentials };
  const discard = { ...expected, sessionId: 'session-b', discardedBy: cashierRef, approvedBy: 'manager-id', approvedByName: 'Manager', discardedAt: '2026-12-17T11:00:00.000Z' };

  it.each([
    [200, { parkedDiscard: { v: 1 } }, true], [200, { parkedTakeover: { v: 1 } }, false], [500, {}, null],
  ] as const)('reads the flag from %i %j', async (status, body, result) => {
    fetchMock.mockResolvedValue(Response.json(body, { status }));
    expect(await readParkedDiscardAdvertised(session)).toBe(result);
  });
  it('posts the exact parked sale, session, cashier and credentials, and returns the recorded discard', async () => {
    fetchMock.mockResolvedValue(Response.json({ discard: { ...discard, extra: true } }));
    expect(await requestParkedDiscard(session, discardInput)).toEqual({ ok: true, discard });
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(`${session.url}/tally/v1/register-approvals`);
    expect(options?.method).toBe('POST');
    expect(options?.headers).toEqual({ ...sessionContext(session).headers, 'content-type': 'application/json' });
    expect(JSON.parse(options?.body as string)).toEqual({ parkedDiscard: expected, sessionId: 'session-b', discardedBy: cashierRef, ...credentials });
  });
  it.each(Object.keys({ ...expected, sessionId: '', discardedBy: '', approvedBy: '', approvedByName: '', discardedAt: '' }))(
    'answers failed for a 200 missing %s', async (field) => {
      fetchMock.mockResolvedValue(Response.json({ discard: { ...discard, [field]: undefined } }));
      expect(await requestParkedDiscard(session, discardInput)).toEqual({ ok: false, code: 'failed' });
    });
  it.each([
    [409, 'takeover_recorded', 'taken_over'], [401, 'approval_invalid_credentials', 'invalid_credentials'], [403, 'approval_forbidden', 'forbidden'],
    [429, 'approval_rate_limited', 'rate_limited'], [401, undefined, 'session_ended'], [400, 'takeover_recorded', 'failed'],
  ] as const)('maps %i %s to %s', async (status, code, result) => {
    fetchMock.mockResolvedValue(Response.json({ code }, { status }));
    expect(await requestParkedDiscard(session, discardInput)).toEqual({ ok: false, code: result });
  });
  it('reports an unreachable discard request', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await requestParkedDiscard(session, discardInput)).toEqual({ ok: false, code: 'store_unreachable' });
  });
  it('T-D1: a take-over answered 409 discard_recorded is discarded', async () => {
    fetchMock.mockResolvedValue(Response.json({ code: 'discard_recorded' }, { status: 409 }));
    expect(await requestParkedTakeover(session, input)).toEqual({ ok: false, code: 'discarded' });
  });

  it('matches only the same park instance with an approver and a session', () => {
    expect(discardMatches(expected, discard)).toBe(true);
    for (const change of [{ draftId: 'draft-2' }, { parkedBy: 'ann@example.com' }, { parkedAt: discard.discardedAt }, { approvedBy: '' }, { sessionId: '' }]) {
      expect(discardMatches(expected, { ...discard, ...change })).toBe(false);
    }
  });
});

describe('parkedInstance', () => {
  const snapshot = { parkedBy: expected.parkedBy, payments: [{ method: 'cash', amountMinor: 500, sessionId: 'session-a' }] };
  const draft = { id: expected.draftId, data: JSON.stringify(snapshot), parkedAt: expected.parkedAt, customerName: '', itemCount: 1, total: 500 };
  let store: Awaited<ReturnType<typeof openOrderStore>>;
  let drafts: RxCollection;
  let index = 0;
  beforeEach(async () => {
    store = await openOrderStore(`parked_instance_${index++}`, 'web');
    drafts = orderDrafts(store.orders)!;
  });
  afterEach(async () => { await store.close(); });

  it('reports the same park instance', async () => {
    await drafts.insert(draft);
    expect(await parkedInstance(drafts, expected)).toBe('same');
  });
  it('reports a missing draft', async () => {
    expect(await parkedInstance(drafts, expected)).toBe('gone');
  });
  it('reports a draft already stamped discarded', async () => {
    await drafts.insert({ ...draft, data: stampDiscarded(draft.data, { at: '2026-12-17T11:00:00.000Z', sessionId: 'session-b', approvedBy: 'manager-id' }) });
    expect(await parkedInstance(drafts, expected)).toBe('discarded');
  });
  it.each([
    { parkedAt: '2026-12-17T10:00:00.001Z' }, { data: JSON.stringify({ ...snapshot, parkedBy: 'ann@example.com' }) }, { data: 'invalid' }, { data: 'null' },
  ])('reports a re-parked or unreadable draft as changed: %j', async change => {
    await drafts.insert({ ...draft, ...change });
    expect(await parkedInstance(drafts, expected)).toBe('changed');
  });
});
