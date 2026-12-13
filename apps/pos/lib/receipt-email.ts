import type { ServerCapabilities, SyncContext } from '@tallyui/core';
import type { AppT } from './app-strings';

/**
 * Why a receipt email was not queued, worded at render by `receiptEmailFailureText`:
 * - invalid: the address was refused (400 invalid_payload) or the order has no usable one (422 no_recipient).
 * - disabled: the store's plugin has receipt email off, or predates the route (a 404 with no code).
 * - forbidden: the plugin's own 403 `forbidden`: the role reaches the route but lacks ReadOrder.
 * - unauthorized: a 401, or a 403 without the plugin's `forbidden` code: Vendure's AuthGuard refusal, which ADR 0023 reads as sign in again.
 * - order_gone: the order code is no longer in the store's channel (404 order_not_found).
 * - not_till_order: the order was not made on a till (409 not_till_order).
 * - rate_limited: the per-user per-minute cap was hit (429 rate_limited).
 * - order_limit: the order's own send cap was hit (429 order_send_limit).
 * - daily_limit: a user or channel daily cap was hit (429 user_daily_limit or channel_daily_limit); `retryAt` (epoch ms) when the store said when.
 * - unknown: the request threw (network, timeout) or a timeout or gateway status answered (408, 502, 503, 504, 524), so the send may or may not have happened.
 * - failed: any other answer: another 5xx, an unknown code, a non-JSON body or a 2xx that is not the route's.
 */
export type ReceiptEmailFailureCode = 'invalid' | 'disabled' | 'forbidden' | 'unauthorized' | 'order_gone' | 'not_till_order'
  | 'rate_limited' | 'order_limit' | 'daily_limit' | 'unknown' | 'failed';
export type ReceiptEmailFailure = { code: ReceiptEmailFailureCode; retryAt?: number };

// A hung send must end. The route is not idempotent, so a timeout reads as unknown (unknown), never as a retry.
export const RECEIPT_EMAIL_TIMEOUT_MS = 20_000;
// Answers that may come after the store sent the email: a request timeout (408), a gateway's error (502, 503, 504) or Cloudflare's timeout (524).
const UNKNOWN_STATUSES = new Set([408, 502, 503, 504, 524]);

// The failure code for each `status code` refusal the plugin's receipt-email route writes (packages/vendure-plugin/README.md, "Receipt email").
const REFUSALS: Record<string, ReceiptEmailFailureCode> = {
  '400 invalid_payload': 'invalid', '422 no_recipient': 'invalid',
  '404 receipt_email_disabled': 'disabled', '404 order_not_found': 'order_gone',
  '409 not_till_order': 'not_till_order', '429 rate_limited': 'rate_limited',
  '429 order_send_limit': 'order_limit', '429 user_daily_limit': 'daily_limit',
  '429 channel_daily_limit': 'daily_limit',
};

/** Whether the store advertises the receipt-email route (`receiptEmail: { v }` with v of at least 1 on /tally/v1/info). */
export function canEmailReceipt(capabilities: ServerCapabilities | undefined): boolean {
  const version = capabilities?.receiptEmail;
  return typeof version === 'number' && version >= 1;
}

/**
 * Asks the store to email the receipt of order `orderCode` to `address`: null when queued, else why not (a `ReceiptEmailFailure`).
 * The route is not idempotent (each accepted call sends one email), so this never retries; it never logs the address or the body.
 */
export async function sendReceiptEmail(context: SyncContext, orderCode: string, address: string): Promise<ReceiptEmailFailure | null> {
  // One timer covers the request and the body read; an abort rejects either, as a network failure would. A body read
  // cut off by it is unknown whatever the status (a 202 may have sent); a body read in full that isn't the route's stays FAILED.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), RECEIPT_EMAIL_TIMEOUT_MS);
  let response: Response;
  let body: { queued?: unknown; code?: unknown; retryAt?: unknown } | null;
  try {
    try {
      response = await fetch(`${context.baseUrl}/tally/v1/orders/${encodeURIComponent(orderCode)}/receipt-email`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', ...context.headers }, body: JSON.stringify({ emailAddress: address.trim() }),
        signal: abort.signal });
    } catch { return { code: 'unknown' }; }
    body = await response.json().catch(() => null);
  } finally { clearTimeout(timer); }
  if (abort.signal.aborted) return { code: 'unknown' };
  // Queued only on the route's own answer: a 2xx from anything else (a proxy's page) sent nothing.
  if (response.status === 202 && body?.queued === true) return null;
  if (UNKNOWN_STATUSES.has(response.status)) return { code: 'unknown' };
  const code = typeof body?.code === 'string' ? body.code : undefined;
  if (response.status === 401 || response.status === 403) return { code: code === 'forbidden' ? 'forbidden' : 'unauthorized' };
  if (response.status === 404 && !code) return { code: 'disabled' };
  const failure = (code !== undefined && REFUSALS[`${response.status} ${code}`]) || 'failed';
  const retryAt = failure === 'daily_limit' && typeof body?.retryAt === 'string' ? Date.parse(body.retryAt) : NaN;
  return Number.isNaN(retryAt) ? { code: failure } : { code: failure, retryAt };
}

/** A failure's words in the till's language; a daily limit with a retry time adds it in the device's date format (#897). */
export function receiptEmailFailureText(failure: ReceiptEmailFailure, t: AppT, locale: string): string {
  switch (failure.code) {
    case 'invalid': return t('vendurepos.receipt_email.invalid');
    case 'disabled': return t('vendurepos.receipt_email.disabled');
    case 'forbidden': return t('vendurepos.receipt_email.forbidden');
    case 'unauthorized': return t('vendurepos.receipt_email.unauthorized');
    case 'order_gone': return t('vendurepos.receipt_email.order_gone');
    case 'not_till_order': return t('vendurepos.receipt_email.not_till_order');
    case 'rate_limited': return t('vendurepos.receipt_email.rate_limited');
    case 'order_limit': return t('vendurepos.receipt_email.order_limit');
    case 'daily_limit': return failure.retryAt === undefined ? t('vendurepos.receipt_email.daily_limit')
      : t('vendurepos.receipt_email.daily_limit_retry', { when: new Date(failure.retryAt).toLocaleString(locale) });
    case 'unknown': return t('vendurepos.receipt_email.unknown');
    default: return t('vendurepos.receipt_email.failed');
  }
}
