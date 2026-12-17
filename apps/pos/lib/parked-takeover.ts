import { discardedRecord, parkedFor, type ParkedOrderSummary } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { readInfoBody, STORE_CODES, type ApprovalFailureCode } from './manager-approval';
import { sessionContext, type Session } from './session';

export type ParkedTriple = { draftId: string; parkedBy: string; parkedAt: string };
export type Takeover = ParkedTriple & { takenBy: string; approvedBy: string; approvedByName: string; takenAt: string };
export type TakeoverRecorded = { takenBy: string; approvedByName: string; takenAt: string };
export type TakeoverResult =
  | { ok: true; takeover: Takeover }
  | { ok: false; code: 'recorded'; recorded: TakeoverRecorded }
  | { ok: false; code: 'discarded' }
  | { ok: false; code: ApprovalFailureCode };
export type ParkedDiscard = ParkedTriple & { sessionId: string; discardedBy: string; approvedBy: string; approvedByName: string; discardedAt: string };
export type DiscardResult = { ok: true; discard: ParkedDiscard } | { ok: false; code: 'taken_over' } | { ok: false; code: ApprovalFailureCode };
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

export function parkedDiscardAdvertised(info: unknown): boolean {
  const flag = isObject(info) && info.parkedDiscard;
  return isObject(flag) && typeof flag.v === 'number' && Number.isInteger(flag.v) && flag.v >= 1;
}

export async function readParkedDiscardAdvertised(session: Session, signal?: AbortSignal): Promise<boolean | null> {
  const body = await readInfoBody(session, signal);
  return body === null ? null : parkedDiscardAdvertised(body);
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
  // U11: a manager approved discarding this park instance, so it can no longer be taken over.
  if (response.status === 409 && code === 'discard_recorded') return { ok: false, code: 'discarded' };
  if (typeof code === 'string' && Object.hasOwn(STORE_CODES, code)) return { ok: false, code: STORE_CODES[code] };
  if (response.status === 401 || response.status === 403) return { ok: false, code: 'session_ended' };
  return { ok: false, code: 'failed' };
}

/** U11: the store records a manager's discard of one park instance; a repeat for the same triple answers the stored record. */
export async function requestParkedDiscard(session: Session, input: ParkedTriple & { sessionId: string; discardedBy: string; username: string; password: string }, signal?: AbortSignal): Promise<DiscardResult> {
  const { draftId, parkedBy, parkedAt, sessionId, discardedBy, username, password } = input;
  const response = await fetch(`${session.url}/tally/v1/register-approvals`, {
    method: 'POST', signal, headers: { ...sessionContext(session).headers, 'content-type': 'application/json' },
    body: JSON.stringify({ parkedDiscard: { draftId, parkedBy, parkedAt }, sessionId, discardedBy, username, password }),
  }).catch(() => null);
  if (!response) return { ok: false, code: 'store_unreachable' };
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 200) {
    const record = isObject(body) && body.discard;
    if (isObject(record)) {
      const { draftId, parkedBy, parkedAt, sessionId, discardedBy, approvedBy, approvedByName, discardedAt } = record;
      if (typeof draftId === 'string' && typeof parkedBy === 'string' && typeof parkedAt === 'string' && typeof sessionId === 'string'
        && typeof discardedBy === 'string' && typeof approvedBy === 'string' && typeof approvedByName === 'string' && typeof discardedAt === 'string') {
        return { ok: true, discard: { draftId, parkedBy, parkedAt, sessionId, discardedBy, approvedBy, approvedByName, discardedAt } };
      }
    }
    return { ok: false, code: 'failed' };
  }
  const code = isObject(body) && body.code;
  if (response.status === 409 && code === 'takeover_recorded') return { ok: false, code: 'taken_over' };
  if (typeof code === 'string' && Object.hasOwn(STORE_CODES, code)) return { ok: false, code: STORE_CODES[code] };
  if (response.status === 401 || response.status === 403) return { ok: false, code: 'session_ended' };
  return { ok: false, code: 'failed' };
}

/** The store's record is for this park instance, and names the approver and the session the discard is counted in. */
export function discardMatches(expected: ParkedTriple, discard: ParkedDiscard): boolean {
  return discard.draftId === expected.draftId && discard.parkedBy === expected.parkedBy && discard.parkedAt === expected.parkedAt
    && discard.approvedBy !== '' && discard.sessionId !== '';
}

/** Whether the draft is still the park instance the store answered for. */
export async function parkedInstance(drafts: RxCollection, expected: ParkedTriple): Promise<'same' | 'gone' | 'changed' | 'discarded'> {
  const doc = await drafts.findOne(expected.draftId).exec();
  if (!doc) return 'gone';
  const data: unknown = doc.get('data');
  if (discardedRecord(data)) return 'discarded';
  if (doc.get('parkedAt') !== expected.parkedAt) return 'changed';
  let parsed: unknown;
  try { parsed = JSON.parse(String(data)); } catch { return 'changed'; }
  return isObject(parsed) && parsed.parkedBy === expected.parkedBy ? 'same' : 'changed';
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
