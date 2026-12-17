import { parkedFor, type ParkedOrderSummary } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { readInfoBody, STORE_CODES, type ApprovalFailureCode } from './manager-approval';
import { sessionContext, type Session } from './session';

export type ParkedTriple = { draftId: string; parkedBy: string; parkedAt: string };
export type Takeover = ParkedTriple & { takenBy: string; approvedBy: string; approvedByName: string; takenAt: string };
export type TakeoverRecorded = { takenBy: string; approvedByName: string; takenAt: string };
export type TakeoverResult =
  | { ok: true; takeover: Takeover }
  | { ok: false; code: 'recorded'; recorded: TakeoverRecorded }
  | { ok: false; code: ApprovalFailureCode };
export type RestampOutcome = 'restamped' | 'mismatch' | 'gone' | 'changed';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parkedTakeoverAdvertised(info: unknown): boolean {
  const flag = isObject(info) && info.parkedTakeover;
  return isObject(flag) && typeof flag.v === 'number' && Number.isInteger(flag.v) && flag.v >= 1;
}

export async function readParkedTakeoverAdvertised(session: Session, signal?: AbortSignal): Promise<boolean | null> {
  const body = await readInfoBody(session, signal);
  return body === null ? null : parkedTakeoverAdvertised(body);
}

export function othersParked<T extends { parkedBy?: string }>(parked: readonly T[], cashierRef: string): T[] {
  return parked.filter(draft => !!draft.parkedBy && draft.parkedBy !== cashierRef);
}

export function parkedLists(parked: readonly ParkedOrderSummary[], identity: string, parkedByCashier: boolean, canTakeOver: boolean): { mine: ParkedOrderSummary[]; others: ParkedOrderSummary[] } {
  return parkedByCashier ? { mine: parkedFor(parked, identity), others: canTakeOver ? othersParked(parked, identity) : [] } : { mine: [...parked], others: [] };
}

export async function requestParkedTakeover(session: Session, input: ParkedTriple & { takenBy: string; username: string; password: string }, signal?: AbortSignal): Promise<TakeoverResult> {
  const { draftId, parkedBy, parkedAt, takenBy, username, password } = input;
  const response = await fetch(`${session.url}/tally/v1/register-approvals`, {
    method: 'POST', signal, headers: { ...sessionContext(session).headers, 'content-type': 'application/json' },
    body: JSON.stringify({ parkedSale: { draftId, parkedBy, parkedAt }, takenBy, username, password }),
  }).catch(() => null);
  if (!response) return { ok: false, code: 'store_unreachable' };
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 200) {
    const record = isObject(body) && body.takeover;
    if (isObject(record)) {
      const { draftId, parkedBy, parkedAt, takenBy, approvedBy, approvedByName, takenAt } = record;
      if (typeof draftId === 'string' && typeof parkedBy === 'string' && typeof parkedAt === 'string' && typeof takenBy === 'string'
        && typeof approvedBy === 'string' && typeof approvedByName === 'string' && typeof takenAt === 'string') {
        return { ok: true, takeover: { draftId, parkedBy, parkedAt, takenBy, approvedBy, approvedByName, takenAt } };
      }
    }
    return { ok: false, code: 'failed' };
  }
  const code = isObject(body) && body.code;
  if (response.status === 409 && code === 'takeover_recorded') {
    const data = isObject(body) && isObject(body.data) ? body.data : {};
    return { ok: false, code: 'recorded', recorded: { takenBy: typeof data.takenBy === 'string' ? data.takenBy : '',
      approvedByName: typeof data.approvedByName === 'string' ? data.approvedByName : '', takenAt: typeof data.takenAt === 'string' ? data.takenAt : '' } };
  }
  if (typeof code === 'string' && Object.hasOwn(STORE_CODES, code)) return { ok: false, code: STORE_CODES[code] };
  if (response.status === 401 || response.status === 403) return { ok: false, code: 'session_ended' };
  return { ok: false, code: 'failed' };
}

const changed = new Error('Parked draft changed');

/** Desk addendum 2026-12-16: re-stamp only from a 200 for this cashier and triple, never from a 409.
 * A fresh parkedAt makes the next takeover a new park instance needing a new approval, even in an A→B, B→A, A→B cycle. */
export async function restampTakenOver(drafts: RxCollection, expected: ParkedTriple, takeover: Takeover, cashierRef: string, now: Date = new Date()): Promise<RestampOutcome> {
  if (takeover.takenBy !== cashierRef || takeover.draftId !== expected.draftId || takeover.parkedBy !== expected.parkedBy
    || takeover.parkedAt !== expected.parkedAt) return 'mismatch';
  const doc = await drafts.findOne(expected.draftId).exec();
  if (!doc) return 'gone';
  try {
    await doc.incrementalModify((current: { parkedAt: string; data: string }) => {
      if (current.parkedAt !== expected.parkedAt) throw changed;
      let parsed: unknown;
      try { parsed = JSON.parse(current.data); } catch { throw changed; }
      if (!isObject(parsed) || parsed.parkedBy !== expected.parkedBy) throw changed;
      let fresh = now.toISOString();
      if (fresh <= expected.parkedAt) fresh = new Date(Date.parse(expected.parkedAt) + 1).toISOString();
      return { ...current, data: JSON.stringify({ ...parsed, parkedBy: cashierRef }), parkedAt: fresh };
    });
  } catch (error) {
    if (error === changed) return 'changed';
    throw error;
  }
  return 'restamped';
}
