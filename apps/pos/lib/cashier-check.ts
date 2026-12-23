import type { SyncContext } from '@tallyui/core';

// One timer covers the request and body read, as for receipt email.
export const CASHIER_CHECK_TIMEOUT_MS = 20_000;
export interface CheckedCashier { id: string; identifier: string; name: string; permissions: string[]; checkId?: string }
export type CashierCheckFailure = 'refused' | 'rate_limited' | 'unavailable' | 'device_only' | 'session_ended' | 'unreachable' | 'failed';
export type CashierCheck = { ok: true; cashier: CheckedCashier } | { ok: false; code: CashierCheckFailure };

/** The id of a password check, or undefined for one that is not clean. An unclean id (empty, too long, a NUL, a lone surrogate)
 *  would make TallyUI or the store refuse a paid sale, so it is dropped. The plugin's ids are UUIDs. */
export function cleanCheckId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\x21-\x7e]{1,255}$/.test(value) ? value : undefined;
}

export function cashierCheckAdvertised(info: unknown): boolean {
  try {
    if (!info || typeof info !== 'object' || !('cashierCheck' in info)) return false;
    const check = info.cashierCheck;
    if (!check || typeof check !== 'object' || Array.isArray(check) || !('v' in check)) return false;
    const version = check.v;
    return typeof version === 'number' && Number.isFinite(version) && version >= 1;
  } catch { return false; }
}

const STORE_CODES: Record<string, CashierCheckFailure> = {
  cashier_check_refused: 'refused', cashier_check_rate_limited: 'rate_limited',
  cashier_check_unavailable: 'unavailable', cashier_check_device_only: 'device_only',
};

export async function checkCashier(context: SyncContext, username: string, password: string): Promise<CashierCheck> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (context.signal?.aborted) abort();
  else context.signal?.addEventListener('abort', abort);
  const timer = setTimeout(abort, CASHIER_CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(`${context.baseUrl}/tally/v1/cashier-checks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
      body: JSON.stringify({ username: username.trim(), password }), signal: controller.signal,
    });
    const body = await response.json().catch(() => null);
    if (controller.signal.aborted) return { ok: false, code: 'unreachable' };
    if (response.status === 200) {
      const { id, identifier, name, permissions } = body ?? {};
      if (typeof id === 'string' && typeof identifier === 'string' && identifier.length && typeof name === 'string' &&
        Array.isArray(permissions) && permissions.every(permission => typeof permission === 'string')) {
        // A store with an older plugin sends no id: the cashier is still checked.
        const checkId = cleanCheckId(body.checkId);
        return { ok: true, cashier: { id, identifier, name, permissions, ...(checkId ? { checkId } : {}) } };
      }
      return { ok: false, code: 'failed' };
    }
    const code = body?.code;
    if (typeof code === 'string' && Object.hasOwn(STORE_CODES, code)) return { ok: false, code: STORE_CODES[code] };
    return { ok: false, code: response.status === 401 || response.status === 403 ? 'session_ended' : 'failed' };
  } catch { return { ok: false, code: 'unreachable' }; }
  finally {
    clearTimeout(timer);
    context.signal?.removeEventListener('abort', abort);
  }
}
