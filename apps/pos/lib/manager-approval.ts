import { vendureRecountCountedToStore, vendureRegisterApprovalToStore, type VendureMoneyUnits } from '@tallyui/connector-vendure';
import { minorUnitDigits, type RegisterHeldPayment, type ServerCapabilities } from '@tallyui/core';
import { closureVariance, type ApprovalNeeded, type DrawerTerms } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { sessionContext, type Session } from './session';

// #1012: the count screen waits on the info read before any sheet opens, so a stalled store is given up on after this long
// (the same bound as READ_TIMEOUT_MS in use-sale-settings.ts).
export const APPROVAL_INFO_TIMEOUT_MS = 10_000;

/** The store checks a manager's sign-in (#332): contract 3, the store's registerApproval, and a session the store holds. */
export function usesStoreApproval(capabilities: ServerCapabilities | undefined, liveAtStore: boolean): boolean {
  return (capabilities?.register ?? 0) >= 3 && capabilities?.registerApproval !== undefined && liveAtStore;
}

/** The variance the route and closeSession both bind to: closureVariance(counted, expected), keeping only cash and external. */
export function approvalVariance(counted: Record<string, number>, expected: Record<string, number>): Record<string, number> {
  // The route takes only cash and external, and the close's closureVariance must equal what it approved. The plugin's
  // strict shape refuses any other counted or tillExpected key on a closure, so on a real close nothing is dropped.
  return approvalTenders(closureVariance(counted, expected));
}
function approvalTenders(values: Record<string, number>) {
  return Object.fromEntries(Object.entries(values).filter(([key]) => key === 'cash' || key === 'external'));
}

/** #1012: /tally/v1/info advertises the counted approval form (`registerApprovalCounted: { v }`, v an integer of at least 1). */
export function approvalCountedAdvertised(info: unknown): boolean {
  const flag = info && typeof info === 'object' && 'registerApprovalCounted' in info && info.registerApprovalCounted;
  return !!flag && typeof flag === 'object' && !Array.isArray(flag) && 'v' in flag && typeof flag.v === 'number' && Number.isInteger(flag.v) && flag.v >= 1;
}
/** One GET /tally/v1/info: true or false only from a 2xx JSON object, null otherwise. */
export async function readApprovalCountedAdvertised(session: Session, signal?: AbortSignal): Promise<boolean | null> {
  const body = await readInfoBody(session, signal);
  return body === null ? null : approvalCountedAdvertised(body);
}
export async function readInfoBody(session: Session, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const aborted = new Promise<null>((resolve) => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
  signal?.addEventListener('abort', abort);
  if (signal?.aborted) abort();
  const timer = setTimeout(abort, APPROVAL_INFO_TIMEOUT_MS);
  try {
    const read = fetch(`${session.url}/tally/v1/info`, { headers: sessionContext(session).headers, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return null;
        const body = await response.json().catch(() => undefined);
        return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : null;
      });
    return await Promise.race([aborted, read]);
  } catch { return null; }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
/** The store keeps money in units other than its currency's, or cannot name its currency. */
export function storeScalesMoney(units: VendureMoneyUnits | null): boolean {
  return units?.capabilities?.moneyUnits === 'store' && (typeof units.currency !== 'string' || !/^[A-Z]{3}$/.test(units.currency) || units.currency === 'XXX' || units.precision !== minorUnitDigits(units.currency));
}
/**
 * #595: the late refunds in a session's drawer figures: made in an earlier session, confirmed in this one. ISO minor units.
 * TallyUI has no figure for the part that is not cash. In its `deriveDrawerTerms` (@tallyui/pos) `otherTenders` is less those
 * parts and `sessionSalesMinor` has them added back, so they are what the terms leave over.
 */
export function lateRefunds(terms: DrawerTerms | null | undefined): { cash: number; external: number } {
  if (!terms) return { cash: 0, external: 0 };
  const tenders = [...Object.values(terms.otherTenders), ...Object.values(terms.pageTenders ?? {})];
  return {
    cash: terms.lateCashRefunds.amountMinor,
    external: terms.sessionSalesMinor - terms.cashSales.amountMinor + terms.cashRefunds.amountMinor
      - tenders.reduce((sum, { amountMinor }) => sum + amountMinor, 0),
  };
}
export type ApprovalFigure = { variance: Record<string, number> } | { counted: Record<string, number>; refundIds?: string[]; heldPayments?: RegisterHeldPayment[] };
export type ApprovalOpening = { kind: 'typed' } | { kind: 'refused' } | { kind: 'unreachable' } | { kind: 'manager'; sessionId: string; variance: Record<string, number>; figure: ApprovalFigure };
/** #1012: Advertised, either scale: send counted in store units.
 * Absent or unreadable, same scale: send variance.
 * Different scale: refuse when absent; report the store as unreachable when unreadable.
 * #595: a plugin without the counted form never counts a late refund in the later session, so its expected is higher by it:
 * the variance sent there is against expected plus the late refunds. When the form is unreadable and there are late refunds,
 * old and new plugins need different figures, so the store is unreachable. `variance` is always the till's own. */
export async function approvalOpening({ session, capabilities, liveAtStore, sessionId, units, counted, expected, late = { cash: 0, external: 0 } }: {
  session: Session; capabilities: ServerCapabilities | undefined; liveAtStore: boolean; sessionId: string | undefined;
  units: VendureMoneyUnits | null; counted: Record<string, number>; expected: Record<string, number>;
  late?: { cash: number; external: number };
}, read: (session: Session) => Promise<boolean | null> = readApprovalCountedAdvertised): Promise<ApprovalOpening> {
  if (!usesStoreApproval(capabilities, liveAtStore) || !sessionId) return { kind: 'typed' };
  const variance = approvalVariance(counted, expected);
  const advertised = await read(session);
  if (advertised === true) return { kind: 'manager', sessionId, variance, figure: { counted: approvalTenders(counted) } };
  if (storeScalesMoney(units)) return { kind: advertised === null ? 'unreachable' : 'refused' };
  if (late.cash === 0 && late.external === 0) return { kind: 'manager', sessionId, variance, figure: { variance } };
  if (advertised === null) return { kind: 'unreachable' };
  const storeExpected = { ...expected };
  for (const key of ['cash', 'external'] as const) if (late[key] !== 0) storeExpected[key] = (expected[key] ?? 0) + late[key];
  return { kind: 'manager', sessionId, variance, figure: { variance: approvalVariance(counted, storeExpected) } };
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

export const STORE_CODES: Record<string, ApprovalFailureCode> = {
  approval_invalid_credentials: 'invalid_credentials',
  approval_forbidden: 'forbidden',
  approval_rate_limited: 'rate_limited',
  approval_session_unknown: 'session_gone',
  approval_session_closed: 'session_gone',
  approval_request_unknown: 'request_unknown',
};

type Credentials = { sessionId: string; username: string; password: string };
/** A first close posts counted or variance; a refused closure posts its id, so a blind till sends no figure. */
export type ApprovalInput = Credentials & (ApprovalFigure | { closureId: string });

/** POST /tally/v1/register-approvals. The password goes only into this request's body; nothing here logs or keeps it. */
export async function requestManagerApproval(session: Session, input: ApprovalInput, units: VendureMoneyUnits | null): Promise<ManagerApproval> {
  return (await postApproval(session, input, units)).result;
}

/**
 * Ask by closure id first. A plugin before 4.3d answers 400 invalid_payload, so ask once more with the variance.
 * #1338: also try the till's variance for an unknown invalid-proof refusal from before the store kept its variance.
 * The store may refuse the second proof, in which case that refusal holds the store's variance for the next approval.
 */
export async function requestReapproval(session: Session, input: Credentials & { closureId: string; variance: Record<string, number>; code: ApprovalNeeded['code'] }, units: VendureMoneyUnits | null): Promise<ManagerApproval> {
  const { closureId, variance, code, ...credentials } = input;
  const first = await postApproval(session, { ...credentials, closureId }, units);
  const unknown = code === 'register_approval_invalid' && !first.result.ok && first.result.code === 'request_unknown';
  return first.legacy || unknown ? requestManagerApproval(session, { ...credentials, variance }, units) : first.result;
}

async function postApproval(session: Session, input: ApprovalInput, units: VendureMoneyUnits | null): Promise<{ result: ManagerApproval; legacy?: boolean }> {
  if (!units) return { result: { ok: false, code: 'failed' } };
  const { sessionId, username, password } = input;
  let payload: ApprovalInput;
  try {
    payload = 'counted' in input ? vendureRegisterApprovalToStore({
      sessionId, counted: vendureRecountCountedToStore(approvalTenders(input.counted), units),
      refundIds: input.refundIds, heldPayments: input.heldPayments, username, password,
    }, units)
      : vendureRegisterApprovalToStore({ sessionId, ...('closureId' in input ? { closureId: input.closureId } : { variance: input.variance }), username, password }, units);
  }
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
