import { vendureRegisterApprovalToStore, type VendureMoneyUnits } from '@tallyui/connector-vendure';
import type { ServerCapabilities } from '@tallyui/core';
import { closureVariance } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { sessionContext, type Session } from './session';

/** The store checks a manager's sign-in (#332): contract 3, the store's registerApproval, and a session the store holds. */
export function usesStoreApproval(capabilities: ServerCapabilities | undefined, liveAtStore: boolean): boolean {
  return (capabilities?.register ?? 0) >= 3 && capabilities?.registerApproval !== undefined && liveAtStore;
}

/** The variance the route and closeSession both bind to: closureVariance(counted, expected), keeping only cash and external. */
export function approvalVariance(counted: Record<string, number>, expected: Record<string, number>): Record<string, number> {
  // The route takes only cash and external, and the close's closureVariance must equal what it approved. The plugin's
  // strict shape refuses any other counted or tillExpected key on a closure, so on a real close nothing is dropped.
  return Object.fromEntries(Object.entries(closureVariance(counted, expected)).filter(([key]) => key === 'cash' || key === 'external'));
}

export type ApprovalFailureCode = 'invalid_credentials' | 'forbidden' | 'rate_limited' | 'session_gone' | 'request_unknown'
  | 'session_ended' | 'store_unreachable' | 'failed';

export type ManagerApproval = { ok: true; approval: string; approvedBy: string; approvedByName: string } | { ok: false; code: ApprovalFailureCode };

/** A failure's words in the till's language; an unknown code reads as the generic try-again line. */
export function approvalFailureText(code: ApprovalFailureCode, t: AppT): string {
  switch (code) {
    case 'invalid_credentials': return t('vendurepos.manager_approval.invalid_credentials');
    case 'forbidden': return t('vendurepos.manager_approval.forbidden');
    case 'rate_limited': return t('vendurepos.manager_approval.rate_limited');
    case 'session_gone': return t('vendurepos.manager_approval.session_gone');
    case 'request_unknown': return t('vendurepos.manager_approval.request_unknown');
    case 'session_ended': return t('vendurepos.catalogue_notice.session_ended');
    case 'store_unreachable': return t('vendurepos.manager_approval.store_unreachable');
    default: return t('vendurepos.manager_approval.failed');
  }
}

const STORE_CODES: Record<string, ApprovalFailureCode> = {
  approval_invalid_credentials: 'invalid_credentials',
  approval_forbidden: 'forbidden',
  approval_rate_limited: 'rate_limited',
  approval_session_unknown: 'session_gone',
  approval_session_closed: 'session_gone',
  approval_request_unknown: 'request_unknown',
};

type Credentials = { sessionId: string; username: string; password: string };
/** 4.3d: a first close posts the variance the till computed; a refused closure posts its id, so a blind till sends no figure. */
export type ApprovalInput = Credentials & ({ variance: Record<string, number> } | { closureId: string });

/** POST /tally/v1/register-approvals. The password goes only into this request's body; nothing here logs or keeps it. */
export async function requestManagerApproval(session: Session, input: ApprovalInput, units: VendureMoneyUnits | null): Promise<ManagerApproval> {
  return (await postApproval(session, input, units)).result;
}

/**
 * A refused closure's approval: by closure id, else (a plugin from before 4.3d, which answers 400 invalid_payload to a
 * closureId and still sends the refusal's variance) once more with the variance TallyUI read from the refusal.
 */
export async function requestReapproval(session: Session, input: Credentials & { closureId: string; variance: Record<string, number> }, units: VendureMoneyUnits | null): Promise<ManagerApproval> {
  const { closureId, variance, ...credentials } = input;
  const first = await postApproval(session, { ...credentials, closureId }, units);
  return first.legacy ? requestManagerApproval(session, { ...credentials, variance }, units) : first.result;
}

async function postApproval(session: Session, input: ApprovalInput, units: VendureMoneyUnits | null): Promise<{ result: ManagerApproval; legacy?: boolean }> {
  if (!units) return { result: { ok: false, code: 'failed' } };
  const { sessionId, username, password } = input;
  const figure = 'closureId' in input ? { closureId: input.closureId } : { variance: input.variance };
  let payload: ApprovalInput;
  try { payload = vendureRegisterApprovalToStore({ sessionId, ...figure, username, password }, units); }
  catch { return { result: { ok: false, code: 'failed' } }; }
  const response = await fetch(`${session.url}/tally/v1/register-approvals`, {
    method: 'POST',
    headers: { ...sessionContext(session).headers, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => null);
  if (!response) return { result: { ok: false, code: 'store_unreachable' } };
  const body: unknown = await response.json().catch(() => null);
  const field = (name: string) => (typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[name] : undefined);
  if (response.status === 200 && typeof field('approval') === 'string') {
    return { result: { ok: true, approval: field('approval') as string, approvedBy: String(field('approvedBy') ?? ''),
      approvedByName: String(field('approvedByName') ?? '') } };
  }
  // By the body's code first: the route's own 401 and 403 are about the manager, not the till.
  const code = field('code');
  const legacy = response.status === 400 && code === 'invalid_payload';
  if (typeof code === 'string' && Object.hasOwn(STORE_CODES, code)) return { result: { ok: false, code: STORE_CODES[code] } };
  if (response.status === 401 || response.status === 403) return { result: { ok: false, code: 'session_ended' } };
  return { result: { ok: false, code: 'failed' }, legacy };
}
