import { describe, expect, it } from 'vitest';
import { inferredRoundingEvents } from '../src/service/report.service';

describe('inferredRoundingEvents', () => {
  const t0 = new Date(0);
  const t1 = new Date(1000);
  const t2 = new Date(2000);
  const t3 = new Date(3000);
  const first = { id: '1', createdAt: t0, total: 1005, keyed: false, observedAt: null };
  const second = { ...first, id: '2', createdAt: t1 };

  it('returns no events for an empty history', () => {
    expect(inferredRoundingEvents([], 1000)).toEqual([]);
  });

  it('returns no events for zero or negative settled payments', () => {
    const history = [{ ...first, total: 1000 }];
    expect(inferredRoundingEvents(history, 0)).toEqual([]);
    expect(inferredRoundingEvents(history, -5)).toEqual([]);
  });

  it('rules out inference even when the keyed refund follows full repayment', () => {
    expect(inferredRoundingEvents([
      { ...first, total: 1000 }, { ...second, total: 100, keyed: true },
    ], 1000)).toEqual([]);
  });

  it('orders refunds by creation time before accumulating totals', () => {
    expect(inferredRoundingEvents([
      { ...first, createdAt: t1, total: 400 }, { ...second, createdAt: t0, total: 600 },
    ], 1000)).toEqual([{ id: '1', at: 'made' }]);
  });

  it('breaks creation-time ties by numeric id', () => {
    expect(inferredRoundingEvents([
      { ...first, id: '10', total: 500 }, { ...first, id: '9', total: 500 },
    ], 1000)).toEqual([{ id: '10', at: 'made' }]);
  });

  it('counts an exact repayment but not one minor unit less', () => {
    const refund = { ...first, total: 1000 };
    expect(inferredRoundingEvents([refund], 1000)).toEqual([{ id: '1', at: 'made' }]);
    expect(inferredRoundingEvents([{ ...refund, total: 999 }], 1000)).toEqual([]);
  });

  it('returns the refund that takes the total past the settled amount', () => {
    expect(inferredRoundingEvents([
      { ...first, total: 400 }, { ...second, total: 700 },
    ], 1000)).toEqual([{ id: '2', at: 'made' }]);
  });

  it('leaves the input array in its original order', () => {
    const history = [
      { ...first, createdAt: t1, total: 400 }, { ...second, createdAt: t0, total: 600 },
    ];
    inferredRoundingEvents(history, 1000);
    expect(history.map(refund => refund.id)).toEqual(['1', '2']);
  });

  it('u4: debits a full refund when its failure is observed', () => {
    expect(inferredRoundingEvents([{ ...first, observedAt: t1 }], 1005)).toEqual([
      { id: '1', at: 'made' }, { id: '1', at: 'observed' },
    ]);
  });

  it('u5: credits the full retry after the observation', () => {
    expect(inferredRoundingEvents([{ ...first, observedAt: t1 }, { ...second, createdAt: t2 }], 1005)).toEqual([
      { id: '1', at: 'made' }, { id: '1', at: 'observed' }, { id: '2', at: 'made' },
    ]);
  });

  it('u6: debits the failed partial refund even though the other refund crossed', () => {
    expect(inferredRoundingEvents([{ ...first, total: 600, observedAt: t2 }, { ...second, total: 405 }], 1005)).toEqual([
      { id: '2', at: 'made' }, { id: '1', at: 'observed' },
    ]);
  });

  it('u7: credits a partial retry that restores full repayment', () => {
    expect(inferredRoundingEvents([
      { ...first, total: 600, observedAt: t2 }, { ...second, total: 405 }, { ...first, id: '3', createdAt: t3, total: 600 },
    ], 1005)).toEqual([{ id: '2', at: 'made' }, { id: '1', at: 'observed' }, { id: '3', at: 'made' }]);
  });

  it('u8: does not credit a retry short of full repayment', () => {
    expect(inferredRoundingEvents([{ ...first, observedAt: t1 }, { ...second, createdAt: t2, total: 600 }], 1005)).toEqual([
      { id: '1', at: 'made' }, { id: '1', at: 'observed' },
    ]);
  });

  it('u9: does not debit when an earlier retry keeps the total at the settled sum', () => {
    expect(inferredRoundingEvents([{ ...first, observedAt: t2 }, second], 1005)).toEqual([{ id: '1', at: 'made' }]);
  });

  it('u10: orders tied events by made before observed, then by numeric id', () => {
    expect(inferredRoundingEvents([
      { ...first, id: '10', observedAt: t1 }, { ...first, id: '9', observedAt: t1 }, { ...second, id: '11', total: 1 },
    ], 1005)).toEqual([{ id: '9', at: 'made' }, { id: '10', at: 'observed' }]);
    expect(inferredRoundingEvents([{ ...first, observedAt: t1 }, second], 1005)).toEqual([{ id: '1', at: 'made' }]);
  });
});
