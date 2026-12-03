import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService, type CurrencyCode, type RequestContext } from '@vendure/core';
import { STRIPE_NON_TWO_DECIMAL_CURRENCIES } from '../config/stripe-terminal-handler';
import { PaymentMethodsService } from './payment-methods.service';
import { StripeConfigurationError, StripeRequestError, StripeTerminalClient } from './stripe-terminal-client';

// Stripe caps two-decimal currency amounts at eight digits.
const STRIPE_MAX_AMOUNT_MINOR = 99_999_999;
// Keep tally-collect-<id> within Stripe's 255-character idempotency key limit.
const CLIENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
// Only a Stripe Terminal reader id can identify the device to send to.
const READER_ID = /^tmr_[A-Za-z0-9]{1,255}$/;

const MESSAGES = {
  invalid_payload(body: unknown, fields: string[]) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body: expected an object';
    const keys = Object.keys(body);
    const extra = keys.find(key => !fields.includes(key));
    if (extra !== undefined) return `unexpected key ${extra}`;
    for (const field of fields) {
      if (!keys.includes(field)) return `missing key ${field}`;
      const value = (body as Record<string, unknown>)[field];
      if (field === 'methodId' && (typeof value !== 'string' || !value.length || value.length > 255)) return 'methodId: expected a string of 1–255 characters';
      if (field === 'readerId' && (typeof value !== 'string' || !READER_ID.test(value))) return 'readerId: expected a Stripe Terminal reader id';
      if (field === 'amountMinor' && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > STRIPE_MAX_AMOUNT_MINOR))
        return `amountMinor: expected an integer from 1 to ${STRIPE_MAX_AMOUNT_MINOR}`;
      if (field === 'currency' && (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value))) return 'currency: expected three uppercase letters';
      if ((field === 'clientOrderId' || field === 'clientPaymentId') && (typeof value !== 'string' || !CLIENT_ID.test(value)))
        return `${field}: expected 1–128 letters, digits, underscores or hyphens`;
    }
  },
  unknown_method: 'No Stripe Terminal payment method has this code on this channel',
  method_unusable: 'This Stripe Terminal payment method is disabled, or its code is shared with another enabled method',
  unsupported_currency: 'This channel does not take this currency',
  store_configuration: "The store's Stripe Terminal setup cannot take this payment; check the method's secret key and the currency",
  stripe_uncertain: "Stripe's answer was lost, so the payment may or may not have reached the reader; send the same request again",
  client_payment_id_reused: 'This payment id was already used with other details; start a new payment',
  reader_busy: 'The reader is busy with another payment',
  reader_offline: 'The reader is offline',
  stripe_refused: 'Stripe refused the request',
  payment_cancelled: 'This payment was cancelled; start a new payment',
  already_captured: 'This payment was already captured',
};
type Answer = { status: number; body: Record<string, unknown> };
const refusal = (status: number, code: keyof typeof MESSAGES, message: string, extra: Record<string, unknown> = {}): Answer =>
  ({ status, body: { code, message, ...extra } });

@Injectable()
export class TallyTerminalService {
  constructor(private paymentMethods: PaymentMethodsService, private configService: ConfigService) {}
  /** Replaced in tests. */
  clientFor: (secretKey: string) => StripeTerminalClient = key => new StripeTerminalClient(key);
  /** Replaced in tests. */
  moneyPrecision: () => number = () => this.configService.entityOptions.moneyStrategy.precision ?? 2;

  async resolve(ctx: RequestContext, methodId: string) {
    const methods = await this.paymentMethods.stripeTerminalMethods(ctx);
    if (!methods.some(method => method.code === methodId)) return refusal(404, 'unknown_method', MESSAGES.unknown_method);
    const enabled = methods.find(method => method.code === methodId && method.enabled);
    if (!enabled || methods.shared.has(methodId)) return refusal(409, 'method_unusable', MESSAGES.method_unusable);
    return { secretKey: enabled.handler.args.find(arg => arg.name === 'secretKey')!.value,
      locationId: enabled.handler.args.find(arg => arg.name === 'locationId')!.value };
  }

  stripeFailure(error: unknown, extra: Record<string, unknown> = {}): Answer {
    if (error instanceof StripeConfigurationError) return refusal(409, 'store_configuration', MESSAGES.store_configuration);
    if (!(error instanceof StripeRequestError)) throw error;
    if (error.uncertain) return refusal(503, 'stripe_uncertain', MESSAGES.stripe_uncertain, { retryable: true, ...extra });
    if (error.type === 'idempotency_error') return refusal(409, 'client_payment_id_reused', MESSAGES.client_payment_id_reused);
    if (error.code === 'terminal_reader_busy') return refusal(409, 'reader_busy', MESSAGES.reader_busy);
    if (error.code === 'terminal_reader_offline') return refusal(409, 'reader_offline', MESSAGES.reader_offline);
    return refusal(502, 'stripe_refused', MESSAGES.stripe_refused, { stripeCode: error.code ?? null });
  }

  async readers(ctx: RequestContext, body: unknown): Promise<Answer> {
    const invalid = MESSAGES.invalid_payload(body, ['methodId']);
    if (invalid) return refusal(400, 'invalid_payload', invalid);
    const method = await this.resolve(ctx, (body as { methodId: string }).methodId);
    if ('status' in method) return method;
    try {
      // Do not follow has_more: a location with more than 100 readers is not a till's case.
      const { data } = await this.clientFor(method.secretKey).listReaders(method.locationId);
      return { status: 200, body: { readers: data.map(({ id, label, status, device_type }) => ({ id, label: label ?? null,
        status: status === 'online' || status === 'offline' ? status : null, deviceType: device_type ?? null })) } };
    } catch (error) { return this.stripeFailure(error); }
  }

  async collect(ctx: RequestContext, body: unknown): Promise<Answer> {
    const invalid = MESSAGES.invalid_payload(body, ['methodId', 'readerId', 'amountMinor', 'currency', 'clientOrderId', 'clientPaymentId']);
    if (invalid) return refusal(400, 'invalid_payload', invalid);
    const { methodId, readerId, amountMinor, currency, clientOrderId, clientPaymentId } = body as {
      methodId: string; readerId: string; amountMinor: number; currency: CurrencyCode; clientOrderId: string; clientPaymentId: string };
    const method = await this.resolve(ctx, methodId);
    if ('status' in method) return method;
    if (!ctx.channel.availableCurrencyCodes.includes(currency)) return refusal(422, 'unsupported_currency', MESSAGES.unsupported_currency);
    if (STRIPE_NON_TWO_DECIMAL_CURRENCIES.has(currency) || this.moneyPrecision() !== 2) return refusal(409, 'store_configuration', MESSAGES.store_configuration);
    let paymentIntentId: string | undefined;
    try {
      const client = this.clientFor(method.secretKey);
      const pi = await client.createPaymentIntent({ amount: amountMinor, currency,
        metadata: { tally_client_payment_id: clientPaymentId, tally_client_order_id: clientOrderId } }, `tally-collect-${clientPaymentId}`);
      paymentIntentId = pi.id;
      // The fixed collect key can replay the original create response, not the current authorisation.
      const live = await client.retrievePaymentIntent(pi.id);
      const pending = { status: 200, body: { paymentIntentId, state: 'pending' } };
      if (live.status === 'requires_capture') return { status: 200, body: { paymentIntentId, state: 'authorized' } };
      if (live.status === 'succeeded') return refusal(409, 'already_captured', MESSAGES.already_captured);
      if (live.status === 'canceled') return refusal(409, 'payment_cancelled', MESSAGES.payment_cancelled);
      if (live.status !== 'requires_payment_method') return pending;
      const reader = await client.retrieveReader(readerId);
      if (reader.action?.status === 'in_progress') return reader.action.process_payment_intent?.payment_intent === pi.id
        ? pending : refusal(409, 'reader_busy', MESSAGES.reader_busy);
      // Nothing is in flight: use a fresh attempt key because Stripe stores even a busy or declined attempt's answer for 24 hours.
      await client.processPaymentIntent(readerId, pi.id, `tally-process-${clientPaymentId}-${randomUUID()}`);
      return pending;
    } catch (error) { return this.stripeFailure(error, paymentIntentId === undefined ? {} : { paymentIntentId }); }
  }
}
