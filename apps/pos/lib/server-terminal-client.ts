import type { ServerTerminalAnswer, ServerTerminalClient, ServerTerminalRef, SyncContext } from '@tallyui/core';
import type { TerminalLegStore } from './terminal-legs';

/** One timer covers the request and body read; expiry leaves the payment state unknown. */
export const SERVER_TERMINAL_TIMEOUT_MS = 30_000;
/** The codes the plugin's terminal routes answer (packages/vendure-plugin/src/service/terminal.service.ts MESSAGES, plus
 * invalid_payload). Any other code on a non-2xx came from something in front of the store, so the outcome is unknown
 * and the call throws: TallyUI 6.40.0 reads stripe_refused without an id as no hold only when no call threw (tallyui#2476).
 * A code the plugin adds later is treated as unknown until it is listed here, which is the safe direction. */
const PLUGIN_REFUSAL_CODES: ReadonlySet<string> = new Set(['invalid_payload', 'unknown_payment', 'unknown_reader',
  'unknown_method', 'method_unusable', 'unsupported_currency', 'store_configuration', 'stripe_uncertain',
  'client_payment_id_reused', 'reader_busy', 'reader_offline', 'stripe_refused', 'payment_cancelled', 'already_captured',
  'payment_recorded', 'payment_busy']);
/** A reader id that names no reader. The plugin's cancel reads the named reader and stops it only when it is showing this
 * PaymentIntent; a reader it cannot read never blocks the PaymentIntent cancel (plugin terminal.service.ts cancel). So a
 * Void with this id cancels the payment and sends no command to any reader. It matches the plugin's READER_ID pattern. */
export const UNKNOWN_READER_ID = 'tmr_unknown';
export type VendureTerminalClient = ServerTerminalClient & { readerKnown(clientPaymentId: string): boolean };

export interface ServerTerminalClientOptions {
  context: () => SyncContext;
  methodOf: (clientPaymentId: string) => string | undefined;
  orderId: () => string | undefined;
  legs?: TerminalLegStore;
  /** True only when /info advertises terminalFind. */
  find?: boolean;
}

export function createServerTerminalClient(options: ServerTerminalClientOptions): VendureTerminalClient {
  const methods = new Map<string, string>();
  const readers = new Map<string, string>();
  const methodOf = (id: string, record = options.legs?.load(id)) => methods.get(id) ?? record?.methodId ?? options.methodOf(id);
  const missing = (field: string) => ({ ok: false as const, code: 'invalid_payload', message: `${field} unknown for this payment` });

  async function post(route: keyof ServerTerminalClient, payload: object): Promise<ServerTerminalAnswer> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), SERVER_TERMINAL_TIMEOUT_MS);
    const unknown = new Error(`Unknown terminal ${route} outcome`);
    let response: Response;
    let body: Record<string, unknown> | null;
    try {
      const { baseUrl, headers } = options.context();
      response = await fetch(`${baseUrl}/tally/v1/terminal/${route}`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload), signal: abort.signal });
      const text = await response.text();
      body = text ? JSON.parse(text) : null;
    } catch { throw unknown; } finally { clearTimeout(timer); }
    if (abort.signal.aborted) throw unknown;
    const { state, paymentIntentId, failureReason, code, message, retryable, amountMinor } = body ?? {};
    if (response.status === 200 && typeof paymentIntentId === 'string' && paymentIntentId &&
        (state === 'pending' || state === 'authorized' || state === 'declined' || state === 'cancelled')) {
      return { ok: true, paymentIntentId, state, failureReason: typeof failureReason === 'string' ? failureReason : null,
        ...(typeof amountMinor === 'number' && Number.isSafeInteger(amountMinor) && amountMinor >= 0 && { amountMinor }) };
    }
    if (response.ok) throw unknown;
    if (typeof code === 'string' && PLUGIN_REFUSAL_CODES.has(code)) {
      return { ok: false, code: ['unknown_method', 'method_unusable', 'unsupported_currency'].includes(code) ? 'store_configuration' : code,
        ...(typeof message === 'string' && { message }), ...(retryable === true && { retryable }),
        ...(typeof paymentIntentId === 'string' && paymentIntentId && { paymentIntentId }) };
    }
    if (response.status === 401 || response.status === 403) return { ok: false, code: 'unauthorized' };
    throw unknown;
  }

  async function sendRef(route: 'status' | 'cancel', { clientPaymentId, paymentIntentId }: ServerTerminalRef) {
    const record = options.legs?.load(clientPaymentId);
    const methodId = methodOf(clientPaymentId, record);
    if (!methodId) return missing('methodId');
    const readerId = readers.get(clientPaymentId) ?? record?.readerId;
    if (!readerId && route === 'status') return { ok: false as const, code: 'reader_unknown' };
    return post(route, { methodId, readerId: readerId || UNKNOWN_READER_ID, paymentIntentId, clientPaymentId });
  }

  return {
    readerKnown: id => readers.has(id) || Boolean(options.legs?.load(id)?.readerId),
    async collect({ clientPaymentId, readerId, amountMinor, currency, paymentIntentId }) {
      const methodId = methods.get(clientPaymentId) ?? options.methodOf(clientPaymentId);
      if (!methodId) return missing('methodId');
      methods.set(clientPaymentId, methodId);
      readers.set(clientPaymentId, readerId);
      options.legs?.save(clientPaymentId, { methodId, readerId });
      const orderId = options.orderId();
      const clientOrderId = orderId && /^[A-Za-z0-9_-]{1,128}$/.test(orderId) ? orderId : clientPaymentId;
      return post('collect', { methodId, readerId, amountMinor, currency, clientOrderId, clientPaymentId, paymentIntentId });
    },
    status: (ref) => sendRef('status', ref),
    ...(options.find === true && { find: (clientPaymentId: string) => post('find', { clientPaymentId }) }),
    cancel: (ref) => sendRef('cancel', ref),
  };
}
