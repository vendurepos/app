// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { discardedRecord, PARKED_DISCARD_NEEDS_APPROVAL, useParkedSales } from '@tallyui/pos';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { expect, it, vi } from 'vitest';
import { openOrderStore, orderDrafts } from './orders-db';
import { withCloserBlind } from './register-blind';
import { withSessionEpoch } from './session-epochs';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

it('g1: both register wrappers preserve the four cash actions', () => {
  const actions = {
    openSession: async () => ({ id: 'open' }), closeSession: async () => undefined,
    returnEarlierCash: vi.fn(), earlierCashReturned: vi.fn(), sessionsOff: vi.fn(), holdClose: vi.fn(),
  };
  const register = { session: null, actions };
  const wrapped = withCloserBlind(withSessionEpoch(register, { url: 'https://shop.example.com' }), { close: (_, run) => run() });
  expect(wrapped.actions.returnEarlierCash).toBe(actions.returnEarlierCash);
  expect(wrapped.actions.earlierCashReturned).toBe(actions.earlierCashReturned);
  expect(wrapped.actions.sessionsOff).toBe(actions.sessionsOff);
  expect(wrapped.actions.holdClose).toBe(actions.holdClose);
});

it('g2: discarding cash from a closed session records the return and stamps the draft', async () => {
  const store = await openOrderStore('tallyui_6570_host', 'web');
  const drafts = orderDrafts(store.orders)!;
  const earlierCash = {
    returnEarlierCash: vi.fn(async () => 'recorded' as const),
    earlierCashReturned: async () => false, sessionsOff: () => false,
    holdClose: <T,>(run: () => Promise<T>) => run(),
  };
  let parked!: ReturnType<typeof useParkedSales>;
  function Host() {
    parked = useParkedSales(drafts, { cash: { earlierCash, orders: store.orders, currency: 'EUR' } });
    return null;
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  try {
    const id = 'draft-1';
    const payment = { id: 'cash-1', method: 'cash', amountMinor: 500, tenderedMinor: 500, status: 'captured',
      sessionId: 'closed', takenAt: '2026-12-17T10:00:00.000Z' };
    const data = JSON.stringify({ id, currency: 'EUR', parkedBy: 'cashier', totalMinor: 952, payments: [payment] });
    await drafts.insert({ id, data, customerName: '', itemCount: 1, total: 952, parkedAt: '2026-12-17T10:01:00.000Z' });
    await act(async () => root.render(createElement(Host)));
    expect(await parked.discardCash(id)).toEqual({ amountMinor: 500, alreadyGivenBackMinor: 0 });
    const approval = { sessionId: 'open', approvedBy: 'manager' };
    await act(async () => parked.discardWithApproval(id, { ...approval, cash: { answer: 'given_back', amountMinor: 500 } }));
    expect(earlierCash.returnEarlierCash).toHaveBeenCalledTimes(1);
    expect(earlierCash.returnEarlierCash).toHaveBeenCalledWith(expect.objectContaining({
      saleId: id, paymentId: payment.id, takenIn: payment.sessionId, takenAt: payment.takenAt, amountMinor: 500,
    }));
    const draft = await drafts.findOne(id).exec();
    expect(discardedRecord(draft?.get('data'))).toMatchObject({ ...approval, cash: { givenBackMinor: 500, keptMinor: 0 } });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    await store.close();
  }
});

it('g3: cash taken with no session needs approval, asks no cash question and records no cash', async () => {
  const store = await openOrderStore('tallyui_6620_host', 'web');
  const drafts = orderDrafts(store.orders)!;
  const earlierCash = {
    returnEarlierCash: vi.fn(async () => 'recorded' as const),
    earlierCashReturned: async () => false, sessionsOff: () => false,
    holdClose: <T,>(run: () => Promise<T>) => run(),
  };
  let parked!: ReturnType<typeof useParkedSales>;
  function Host() {
    parked = useParkedSales(drafts, { cash: { earlierCash, orders: store.orders, currency: 'EUR' } });
    return null;
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  try {
    const id = 'draft-1';
    const payment = { id: 'cash-1', method: 'cash', amountMinor: 500, tenderedMinor: 500, status: 'captured',
      noSessionRegisterId: 'register-1', takenAt: '2026-12-17T10:00:00.000Z' };
    const data = JSON.stringify({ id, currency: 'EUR', parkedBy: 'cashier', totalMinor: 952, payments: [payment] });
    await drafts.insert({ id, data, customerName: '', itemCount: 1, total: 952, parkedAt: '2026-12-17T10:01:00.000Z' });
    await act(async () => root.render(createElement(Host)));
    await expect(parked.discard(id)).rejects.toThrow(new Error(PARKED_DISCARD_NEEDS_APPROVAL));
    expect((await drafts.findOne(id).exec())?.get('data')).toBe(data);
    expect(await parked.discardCash(id)).toBeNull();
    const approval = { sessionId: 'open', approvedBy: 'manager' };
    await act(async () => parked.discardWithApproval(id, approval));
    expect(earlierCash.returnEarlierCash).not.toHaveBeenCalled();
    const record = discardedRecord((await drafts.findOne(id).exec())?.get('data'));
    expect(record).toMatchObject(approval);
    expect(record).not.toHaveProperty('cash');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    await store.close();
  }
});

it('g4: kept cash taken with no session is asked about through both register wrappers, and recorded as kept', async () => {
  const store = await openOrderStore('tallyui_1493_host', 'web');
  const drafts = orderDrafts(store.orders)!;
  const actions = {
    openSession: async () => ({ id: 'open' }), closeSession: async () => undefined,
    returnEarlierCash: vi.fn(async () => 'recorded' as const),
    earlierCashReturned: async () => false, sessionsOff: () => false,
    holdClose: <T,>(run: () => Promise<T>) => run(),
    noSessionCash: vi.fn(async () => 'named' as const),
  };
  // Wrapped as the till does: a wrapper that drops noSessionCash silently removes the question.
  const { actions: earlierCash } = withCloserBlind(withSessionEpoch({ session: null, actions }, { url: 'https://shop.example.com' }), { close: (_, run) => run() });
  let parked!: ReturnType<typeof useParkedSales>;
  function Host() {
    parked = useParkedSales(drafts, { cash: { earlierCash, orders: store.orders, currency: 'EUR' } });
    return null;
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  try {
    const id = 'draft-1';
    const payment = { id: 'cash-1', method: 'cash', amountMinor: 500, tenderedMinor: 500, status: 'captured',
      noSessionRegisterId: 'register-1', takenAt: '2026-12-17T10:00:00.000Z' };
    const data = JSON.stringify({ id, currency: 'EUR', parkedBy: 'cashier', totalMinor: 952, payments: [payment] });
    await drafts.insert({ id, data, customerName: '', itemCount: 1, total: 952, parkedAt: '2026-12-17T10:01:00.000Z' });
    await act(async () => root.render(createElement(Host)));
    expect(await parked.discardCash(id)).toEqual({ amountMinor: 500, alreadyGivenBackMinor: 0 });
    const approval = { sessionId: 'open', approvedBy: 'manager' };
    await act(async () => parked.discardWithApproval(id, { ...approval, cash: { answer: 'kept', amountMinor: 500 } }));
    expect(actions.returnEarlierCash).not.toHaveBeenCalled();
    const draft = await drafts.findOne(id).exec();
    expect(discardedRecord(draft?.get('data'))).toMatchObject({ ...approval, cash: { givenBackMinor: 0, keptMinor: 500 } });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    await store.close();
  }
});
