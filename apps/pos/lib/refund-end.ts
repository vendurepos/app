import type { PosRefund } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { approvalFailureText, readInfoBody, STORE_CODES, type ApprovalFailureCode } from './manager-approval';
import { sessionContext, type Session } from './session';

export type RefundEndFailure = ApprovalFailureCode | 'refund_mismatch' | 'refund_recorded' | 'refund_paid' | 'refund_unreadable' | 'refund_busy';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function refundReleaseAdvertised(info: unknown): boolean {
  const flag = isObject(info) && info.refundRelease;
  return isObject(flag) && typeof flag.v === 'number' && Number.isInteger(flag.v) && flag.v >= 1;
}

export async function readRefundReleaseAdvertised(session: Session, signal?: AbortSignal): Promise<boolean | null> {
  const body = await readInfoBody(session, signal);
  return body === null ? null : refundReleaseAdvertised(body);
}

export async function requestRefundRelease(session: Session, input: {
  envelope: PosRefund['envelope']; releasedBy: string; username: string; password: string;
}, signal?: AbortSignal): Promise<{ ok: true; approvedBy: string; approvedByName: string } | { ok: false; code: RefundEndFailure }> {
  const { envelope, releasedBy, username, password } = input;
  const { wire, ...bare } = envelope;
  const refundRelease = wire === undefined ? bare : { ...bare, payload: wire };
  const response = await fetch(`${session.url}/tally/v1/register-approvals`, {
    method: 'POST', signal, headers: { ...sessionContext(session).headers, 'content-type': 'application/json' },
    body: JSON.stringify({ refundRelease, releasedBy, username, password }),
  }).catch(() => null);
  if (!response) return { ok: false, code: 'store_unreachable' };
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 200) {
    const release = isObject(body) && body.release;
    if (isObject(release)) {
      const { commandId, clientRefundId, approvedBy, approvedByName, releasedAt } = release;
      if (commandId === envelope.id && clientRefundId === envelope.payload.clientRefundId
        && typeof approvedBy === 'string' && approvedBy.trim() && typeof approvedByName === 'string'
        && typeof release.releasedBy === 'string' && typeof releasedAt === 'string') {
        return { ok: true, approvedBy, approvedByName };
      }
    }
    return { ok: false, code: 'failed' };
  }
  const code = isObject(body) && body.code;
  if (response.status === 409 && (code === 'refund_mismatch' || code === 'refund_recorded'
    || code === 'refund_paid' || code === 'refund_unreadable')) return { ok: false, code };
  if (response.status === 503 && code === 'refund_busy') return { ok: false, code };
  if (typeof code === 'string' && Object.hasOwn(STORE_CODES, code)) return { ok: false, code: STORE_CODES[code] };
  if (response.status === 401 || response.status === 403) return { ok: false, code: 'session_ended' };
  return { ok: false, code: 'failed' };
}

export function refundEndFailureText(code: RefundEndFailure, t: AppT): string {
  switch (code) {
    case 'refund_mismatch': return t('vendurepos.refund_end.mismatch');
    case 'refund_recorded': return t('vendurepos.refund_end.recorded');
    case 'refund_paid': return t('vendurepos.refund_end.paid');
    case 'refund_unreadable': return t('vendurepos.refund_end.unreadable');
    case 'refund_busy': return t('vendurepos.refund_end.busy');
    case 'forbidden': return t('vendurepos.refund_end.forbidden');
    case 'failed':
    case 'request_unknown': return t('vendurepos.refund_end.failed');
    default: return approvalFailureText(code, t);
  }
}
