export const STRIPE_API_BASE = 'https://api.stripe.com/v1';
// Pinned, so a merchant account's default API version cannot change the fields read here.
export const STRIPE_API_VERSION = '2024-06-20';
export type StripeCardPresent = { brand?: string | null; last4?: string | null };
export type StripePaymentIntent = {
  id: string; status: string; amount: number; amount_capturable: number; amount_received: number; currency: string;
  metadata: Record<string, string>;
  latest_charge?: string | { payment_method_details?: { card_present?: StripeCardPresent } | null } | null;
};
export type StripeRefund = { id: string; status: string; amount: number };
export type FetchLike = (url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }) =>
  Promise<{ status: number; json(): Promise<unknown> }>;

export class StripeRequestError extends Error {
  constructor(message: string, readonly status: number | undefined, readonly code: string | undefined, readonly uncertain: boolean) {
    super(message);
  }
}

export class StripeTerminalClient {
  constructor(private readonly secretKey: string, private readonly fetchImpl: FetchLike = globalThis.fetch) {}

  retrievePaymentIntent(id: string): Promise<StripePaymentIntent> {
    return this.request('GET', `/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge`);
  }

  capturePaymentIntent(id: string, amountToCapture: number, idempotencyKey: string): Promise<StripePaymentIntent> {
    return this.request('POST', `/payment_intents/${encodeURIComponent(id)}/capture?expand[]=latest_charge`, idempotencyKey, { amount_to_capture: String(amountToCapture) });
  }

  cancelPaymentIntent(id: string, idempotencyKey: string): Promise<StripePaymentIntent> {
    return this.request('POST', `/payment_intents/${encodeURIComponent(id)}/cancel`, idempotencyKey);
  }

  createRefund(paymentIntentId: string, amount: number, idempotencyKey?: string): Promise<StripeRefund> {
    return this.request('POST', '/refunds', idempotencyKey, { payment_intent: paymentIntentId, amount: String(amount) });
  }

  private async request<T>(method: 'GET' | 'POST', path: string, key?: string, fields?: Record<string, string>): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.secretKey}`, 'Stripe-Version': STRIPE_API_VERSION };
    if (key !== undefined) headers['Idempotency-Key'] = key;
    if (method === 'POST') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const redact = (text: string) => text.replaceAll(this.secretKey, '[redacted]');
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      const body = method === 'POST' ? new URLSearchParams(fields).toString() : undefined;
      response = await this.fetchImpl(STRIPE_API_BASE + path, { method, headers, body });
    } catch (error) {
      throw new StripeRequestError(redact(error instanceof Error ? error.message : String(error)), undefined, undefined, true);
    }
    const { status } = response;
    if (status >= 200 && status < 300) {
      try { return await response.json() as T; }
      catch (error) {
        throw new StripeRequestError(redact(error instanceof Error ? error.message : String(error)), status, undefined, true);
      }
    }
    const body = await response.json().catch(() => undefined) as { error?: { message?: string; code?: string } } | undefined;
    throw new StripeRequestError(redact(body?.error?.message ?? `Stripe answered ${status}`), status,
      body?.error?.code && redact(body.error.code), status === 409 || status === 429 || status >= 500);
  }
}
