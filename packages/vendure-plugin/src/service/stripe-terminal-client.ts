export const STRIPE_API_BASE = 'https://api.stripe.com/v1';
// Pinned, so a merchant account's default API version cannot change the fields read here.
export const STRIPE_API_VERSION = '2024-06-20';
// #621: a refund list read or refund POST that Stripe has not answered by then is treated as uncertain (it may have landed);
// the handler answers refund_uncertain and a retry with the same key adopts or repeats it exactly once.
export const STRIPE_REFUND_DEADLINE_MS = 15_000;
export type StripeCardPresent = { brand?: string | null; last4?: string | null };
export type StripePaymentIntent = {
  object: 'payment_intent';
  id: string; status: string; amount: number; amount_capturable: number; amount_received: number; currency: string;
  capture_method?: string;
  metadata: Record<string, string>;
  last_payment_error?: { code?: string | null; decline_code?: string | null; message?: string | null } | null;
  latest_charge?: string | { payment_method_details?: { card_present?: StripeCardPresent } | null } | null;
};
export type StripeReaderAction = {
  type: string; status: string; failure_code?: string | null; failure_message?: string | null;
  process_payment_intent?: { payment_intent?: string | null } | null;
};
export type StripeReader = {
  object: 'terminal.reader'; id: string; label?: string | null; status?: string | null; device_type?: string | null;
  location?: string | null; action?: StripeReaderAction | null;
};
export type StripeRefund = { object: 'refund'; payment_intent: string; id: string; status: string; failure_reason?: string | null; amount: number;
  currency?: string; /** Unix seconds. */ created?: number; metadata?: Record<string, string> };
/** A refund from the account's whole list, which also has refunds of charges that never had a PaymentIntent. */
export type ListedStripeRefund = Omit<StripeRefund, 'payment_intent'> & { payment_intent?: string | null };
export type StripeDispute = { object: 'dispute'; id: string; status: string; amount: number; currency: string; payment_intent?: string | null };
export type FetchLike = (url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
  Promise<{ status: number; headers?: { get(name: string): string | null }; json(): Promise<unknown> }>;

export class StripeRequestError extends Error {
  constructor(message: string, readonly status: number | undefined, readonly code: string | undefined, readonly uncertain: boolean, readonly type?: string, readonly requestId?: string) {
    super(message);
  }
}

/** The store's Stripe setup cannot work (a bad secret key, an unsupported database isolation); retrying will not help. */
export class StripeConfigurationError extends Error {}

export class StripeTerminalClient {
  constructor(private readonly secretKey: string, private readonly fetchImpl: FetchLike = globalThis.fetch, private readonly refundDeadlineMs = STRIPE_REFUND_DEADLINE_MS) {
    if (!/^(sk|rk)_\S+$/.test(secretKey)) throw new StripeConfigurationError('Stripe secret key must start with sk_ or rk_');
  }

  retrievePaymentIntent(id: string, deadlineMs?: number): Promise<StripePaymentIntent> {
    return this.request('GET', `/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge`, body => body?.object === 'payment_intent' && body.id === id, undefined, undefined, deadlineMs);
  }

  capturePaymentIntent(id: string, amountToCapture: number, idempotencyKey: string): Promise<StripePaymentIntent> {
    return this.request('POST', `/payment_intents/${encodeURIComponent(id)}/capture?expand[]=latest_charge`, body => body?.object === 'payment_intent' && body.id === id, idempotencyKey, { amount_to_capture: String(amountToCapture) });
  }

  cancelPaymentIntent(id: string, idempotencyKey: string): Promise<StripePaymentIntent> {
    return this.request('POST', `/payment_intents/${encodeURIComponent(id)}/cancel`, body => body?.object === 'payment_intent' && body.id === id, idempotencyKey);
  }

  listRefunds(paymentIntentId: string, deadlineMs = this.refundDeadlineMs): Promise<{ object: 'list'; data: StripeRefund[]; has_more: boolean }> {
    return this.request('GET', `/refunds?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`, body =>
      body?.object === 'list' && Array.isArray(body.data) && typeof body.has_more === 'boolean' &&
      body.data.every(refund => refund?.object === 'refund' && refund.payment_intent === paymentIntentId &&
        typeof refund.id === 'string' && typeof refund.status === 'string' && Number.isInteger(refund.amount)), undefined, undefined, deadlineMs);
  }

  /** One page of the account's refunds made since `createdGte` (Unix seconds), newest first; `startingAfter` is the last id of the page before. */
  listRefundsSince(createdGte: number, startingAfter?: string, deadlineMs = this.refundDeadlineMs): Promise<{ object: 'list'; data: ListedStripeRefund[]; has_more: boolean }> {
    const after = startingAfter === undefined ? '' : `&starting_after=${encodeURIComponent(startingAfter)}`;
    return this.request('GET', `/refunds?created[gte]=${createdGte}&limit=100${after}`, body =>
      body?.object === 'list' && Array.isArray(body.data) && typeof body.has_more === 'boolean' &&
      body.data.every(refund => refund?.object === 'refund' && (refund.payment_intent == null || typeof refund.payment_intent === 'string') &&
        typeof refund.id === 'string' && typeof refund.status === 'string' && Number.isInteger(refund.amount)), undefined, undefined, deadlineMs);
  }

  listDisputes(paymentIntentId: string, deadlineMs = this.refundDeadlineMs): Promise<{ object: 'list'; data: StripeDispute[]; has_more: boolean }> {
    return this.request('GET', `/disputes?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`, body =>
      body?.object === 'list' && Array.isArray(body.data) && typeof body.has_more === 'boolean' &&
      body.data.every(dispute => dispute?.object === 'dispute' && dispute.payment_intent === paymentIntentId && typeof dispute.id === 'string' &&
        typeof dispute.status === 'string' && typeof dispute.currency === 'string' && Number.isInteger(dispute.amount)), undefined, undefined, deadlineMs);
  }

  createRefund(paymentIntentId: string, amount: number, idempotencyKey?: string): Promise<StripeRefund> {
    const fields: Record<string, string> = { payment_intent: paymentIntentId, amount: String(amount) };
    if (idempotencyKey !== undefined) fields['metadata[tally_refund_key]'] = idempotencyKey;
    return this.request('POST', '/refunds', body => body?.object === 'refund' && body.payment_intent === paymentIntentId, idempotencyKey, fields, this.refundDeadlineMs);
  }

  listReaders(locationId: string): Promise<{ object: 'list'; data: StripeReader[]; has_more: boolean }> {
    return this.request('GET', `/terminal/readers?location=${encodeURIComponent(locationId)}&limit=100`, body =>
      body?.object === 'list' && Array.isArray(body.data) && typeof body.has_more === 'boolean' &&
      body.data.every(reader => reader?.object === 'terminal.reader' && typeof reader.id === 'string' && reader.location === locationId));
  }

  retrieveReader(id: string): Promise<StripeReader> {
    return this.request('GET', `/terminal/readers/${encodeURIComponent(id)}`, body => body?.object === 'terminal.reader' && body.id === id);
  }

  createPaymentIntent(input: { amount: number; currency: string; metadata: Record<string, string> }, idempotencyKey: string): Promise<StripePaymentIntent> {
    const currency = input.currency.toLowerCase();
    const fields: Record<string, string> = { amount: String(input.amount), currency,
      capture_method: 'manual', 'payment_method_types[0]': 'card_present' };
    const entries = Object.entries(input.metadata);
    for (const [key, value] of entries) fields[`metadata[${key}]`] = value;
    return this.request('POST', '/payment_intents', body => body?.object === 'payment_intent' && typeof body.id === 'string' &&
      body.amount === input.amount && body.currency === currency && body.capture_method === 'manual' &&
      entries.every(([key, value]) => body.metadata?.[key] === value), idempotencyKey, fields);
  }

  processPaymentIntent(readerId: string, paymentIntentId: string, idempotencyKey: string): Promise<StripeReader> {
    return this.request('POST', `/terminal/readers/${encodeURIComponent(readerId)}/process_payment_intent`, body =>
      body?.object === 'terminal.reader' && body.id === readerId, idempotencyKey, { payment_intent: paymentIntentId });
  }

  cancelReaderAction(readerId: string): Promise<StripeReader> {
    return this.request('POST', `/terminal/readers/${encodeURIComponent(readerId)}/cancel_action`, body => body?.object === 'terminal.reader' && body.id === readerId);
  }

  private async request<T>(method: 'GET' | 'POST', path: string, matches?: (body: T) => boolean, key?: string, fields?: Record<string, string>, deadlineMs?: number): Promise<T> {
    if (deadlineMs === undefined) return this.sendRequest(method, path, matches, key, fields);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new StripeRequestError(`Stripe did not answer within ${deadlineMs} ms`, undefined, undefined, true));
      }, deadlineMs);
    });
    try { return await Promise.race([this.sendRequest(method, path, matches, key, fields, controller.signal), deadline]); }
    finally { clearTimeout(timer); }
  }

  private async sendRequest<T>(method: 'GET' | 'POST', path: string, matches?: (body: T) => boolean, key?: string, fields?: Record<string, string>, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.secretKey}`, 'Stripe-Version': STRIPE_API_VERSION };
    if (key !== undefined) headers['Idempotency-Key'] = key;
    if (method === 'POST') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const redact = (text: string) => text.replaceAll(this.secretKey, '[redacted]');
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      const body = method === 'POST' ? new URLSearchParams(fields).toString() : undefined;
      response = await this.fetchImpl(STRIPE_API_BASE + path, { method, headers, body, ...(signal && { signal }) });
    } catch (error) {
      throw new StripeRequestError(redact(error instanceof Error ? error.message : String(error)), undefined, undefined, true);
    }
    const { status } = response;
    if (status >= 200 && status < 300) {
      try { const body = await response.json() as T; if (!matches || matches(body)) return body; }
      catch (error) {
        throw new StripeRequestError(redact(error instanceof Error ? error.message : String(error)), status, undefined, true);
      }
      throw new StripeRequestError(`Stripe answered ${status} with an unexpected body`, status, undefined, true);
    }
    const body = await response.json().catch(() => undefined) as { error?: { message?: string; code?: string; type?: string } } | undefined;
    throw new StripeRequestError(typeof body?.error?.message === 'string' ? redact(body.error.message) : `Stripe answered ${status}`, status,
      typeof body?.error?.code === 'string' ? redact(body.error.code) : undefined, status === 409 || status === 429 || status >= 500 || body?.error?.code === 'terminal_reader_timeout',
      typeof body?.error?.type === 'string' ? body.error.type : undefined, response.headers?.get('request-id') ?? undefined);
  }
}
