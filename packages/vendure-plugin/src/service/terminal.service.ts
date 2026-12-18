import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService, type CurrencyCode, Logger, Payment, type RequestContext, TransactionalConnection } from '@vendure/core';
import { In, IsNull } from 'typeorm';
import { lockStripePaymentIntent, STRIPE_NON_TWO_DECIMAL_CURRENCIES, stripePaymentIntentRecorded } from '../config/stripe-terminal-handler';
import { TallyTerminalLeg } from '../entities/terminal-leg.entity';
import { STRIPE_TERMINAL_SETUP_REFUSAL } from './constants';
import { loggerCtx, transientKind } from './errors';
import { PaymentMethodsService } from './payment-methods.service';
import { StripeConfigurationError, StripeRequestError, StripeTerminalClient } from './stripe-terminal-client';
import type { StripePaymentIntent, StripeReader } from './stripe-terminal-client';

// Stripe caps two-decimal currency amounts at eight digits.
const STRIPE_MAX_AMOUNT_MINOR = 99_999_999;
// Keep tally-collect-<id> within Stripe's 255-character idempotency key limit.
const CLIENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
// Only a Stripe Terminal reader id can identify the device to send to.
const READER_ID = /^tmr_[A-Za-z0-9]{1,255}$/;
// The same pattern the handler accepts as a tender reference.
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9]{1,255}$/;
// Stripe answers busy while a card authorises; five one-second reads cover a typical authorisation before retry.
const CANCEL_POLL_ATTEMPTS = 5;

function invalidPayload(body: unknown, fields: string[], optional: string[] = []): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body: expected an object';
  const keys = Object.keys(body);
  const extra = keys.find(key => !fields.includes(key) && !optional.includes(key));
  if (extra !== undefined) return `unexpected key ${extra}`;
  for (const field of [...fields, ...optional.filter(key => keys.includes(key))]) {
    if (!keys.includes(field)) return `missing key ${field}`;
    const value = (body as Record<string, unknown>)[field];
    if (field === 'methodId' && (typeof value !== 'string' || !value.length || value.length > 255)) return 'methodId: expected a string of 1–255 characters';
    if (field === 'readerId' && (typeof value !== 'string' || !READER_ID.test(value))) return 'readerId: expected a Stripe Terminal reader id';
    if (field === 'paymentIntentId' && (typeof value !== 'string' || !PAYMENT_INTENT_ID.test(value))) return 'paymentIntentId: expected a Stripe PaymentIntent id';
    if (field === 'amountMinor' && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > STRIPE_MAX_AMOUNT_MINOR))
      return `amountMinor: expected an integer from 1 to ${STRIPE_MAX_AMOUNT_MINOR}`;
    if (field === 'currency' && (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value))) return 'currency: expected three uppercase letters';
    if ((field === 'clientOrderId' || field === 'clientPaymentId') && (typeof value !== 'string' || !CLIENT_ID.test(value)))
      return `${field}: expected 1–128 letters, digits, underscores or hyphens`;
  }
}
const thisLeg = (reader: StripeReader, pi: StripePaymentIntent) => reader.action?.process_payment_intent?.payment_intent === pi.id ? reader.action : undefined;
const MESSAGES = {
  unknown_payment: 'No payment with this id belongs to this leg',
  unknown_reader: "This reader is not at the payment method's Stripe location",
  unknown_method: 'No Stripe Terminal payment method has this code on this channel',
  method_unusable: 'This Stripe Terminal payment method is disabled, or its code is shared with another enabled method',
  unsupported_currency: 'This channel does not take this currency',
  store_configuration: STRIPE_TERMINAL_SETUP_REFUSAL,
  stripe_uncertain: "Stripe's answer was lost, so the payment may or may not have reached the reader; send the same request again",
  client_payment_id_reused: 'This payment id was already used with other details; start a new payment',
  reader_busy: 'The reader is busy with another payment',
  reader_offline: 'The reader is offline',
  stripe_refused: 'Stripe refused the request',
  payment_cancelled: 'This payment was cancelled; start a new payment',
  already_captured: 'This payment was already captured',
  payment_recorded: 'A sale has recorded this payment; it cannot be collected or cancelled here',
  payment_busy: 'A sale is recording this payment; ask again shortly',
};
type Answer = { status: number; body: Record<string, unknown> };
const refusal = (status: number, code: keyof typeof MESSAGES | 'invalid_payload', message: string, extra: Record<string, unknown> = {}): Answer =>
  ({ status, body: { code, message, ...extra } });

@Injectable()
export class TallyTerminalService {
  constructor(private paymentMethods: PaymentMethodsService, private configService: ConfigService, private connection: TransactionalConnection) {}
  /** Replaced in tests. */
  clientFor: (secretKey: string) => StripeTerminalClient = key => new StripeTerminalClient(key);
  /** Replaced in tests. */
  moneyPrecision: () => number = () => this.configService.entityOptions.moneyStrategy.precision ?? 2;
  /** Replaced in tests. */
  pollDelayMs = 1000;
  /** How long a cancel waits for a sale recording this PaymentIntent. Replaced in tests. */
  lockTimeout = '5s';

  async resolve(ctx: RequestContext, methodId: string) {
    const methods = await this.paymentMethods.stripeTerminalMethods(ctx);
    if (!methods.some(method => method.code === methodId)) return refusal(404, 'unknown_method', MESSAGES.unknown_method);
    const enabled = methods.find(method => method.code === methodId && method.enabled);
    if (!enabled || methods.shared.has(methodId)) return refusal(409, 'method_unusable', MESSAGES.method_unusable);
    return { secretKey: enabled.handler.args.find(arg => arg.name === 'secretKey')!.value,
      locationId: enabled.handler.args.find(arg => arg.name === 'locationId')!.value };
  }

  stripeFailure(error: unknown, extra: Record<string, unknown> = {}): Answer {
    const pi = typeof extra.paymentIntentId === 'string' ? ` (PaymentIntent ${extra.paymentIntentId})` : '';
    if (error instanceof StripeConfigurationError) {
      Logger.warn(`Stripe Terminal refused store_configuration${pi}: ${error.message}`, loggerCtx);
      return refusal(409, 'store_configuration', MESSAGES.store_configuration, extra);
    }
    if (!(error instanceof StripeRequestError)) throw error;
    if (error.uncertain) return refusal(503, 'stripe_uncertain', MESSAGES.stripe_uncertain, { retryable: true, ...extra });
    if (error.type === 'idempotency_error') return refusal(409, 'client_payment_id_reused', MESSAGES.client_payment_id_reused, extra);
    if (error.code === 'terminal_reader_busy') return refusal(409, 'reader_busy', MESSAGES.reader_busy, extra);
    if (error.code === 'terminal_reader_offline') return refusal(409, 'reader_offline', MESSAGES.reader_offline, extra);
    // Y2b (desk ruling 2026-12-17): Stripe answers 401/403 for a revoked, wrong or restricted key, a store setup fault.
    if (error.status === 401 || error.status === 403) {
      Logger.warn(`Stripe Terminal refused store_configuration${pi}: Stripe answered ${error.status}, code ${error.code ?? 'none'} (Stripe request ${error.requestId ?? 'unknown'}): ${error.message}`, loggerCtx);
      return refusal(409, 'store_configuration', MESSAGES.store_configuration, extra);
    }
    // #1081: a refused Stripe call is logged with its cause; the till's answer is unchanged.
    Logger.warn(`Stripe Terminal refused stripe_refused${pi}: Stripe answered ${error.status ?? 'no status'}, code ${error.code ?? 'none'} (Stripe request ${error.requestId ?? 'unknown'}): ${error.message}`, loggerCtx);
    return refusal(502, 'stripe_refused', MESSAGES.stripe_refused, { stripeCode: error.code ?? null, ...extra });
  }

  async readers(ctx: RequestContext, body: unknown): Promise<Answer> {
    const invalid = invalidPayload(body, ['methodId']);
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

  // #685: once recorded, the leg's PaymentIntent is reused even without a body id after Stripe's 24-hour window.
  async collect(ctx: RequestContext, body: unknown): Promise<Answer> {
    const invalid = invalidPayload(body, ['methodId', 'readerId', 'amountMinor', 'currency', 'clientOrderId', 'clientPaymentId'], ['paymentIntentId']);
    if (invalid) return refusal(400, 'invalid_payload', invalid);
    const { methodId, readerId, amountMinor, currency, clientOrderId, clientPaymentId } = body as {
      methodId: string; readerId: string; amountMinor: number; currency: CurrencyCode; clientOrderId: string; clientPaymentId: string };
    const method = await this.resolve(ctx, methodId);
    if ('status' in method) return method;
    if (!ctx.channel.availableCurrencyCodes.includes(currency)) return refusal(422, 'unsupported_currency', MESSAGES.unsupported_currency);
    const precision = this.moneyPrecision();
    if (STRIPE_NON_TWO_DECIMAL_CURRENCIES.has(currency) || precision !== 2) {
      Logger.warn(`Stripe Terminal collect ${clientPaymentId} refused store_configuration: currency ${currency}, money precision ${precision}; Stripe Terminal takes two-decimal currencies at money precision 2`, loggerCtx);
      return refusal(409, 'store_configuration', MESSAGES.store_configuration);
    }
    let paymentIntentId = (body as { paymentIntentId?: string }).paymentIntentId;
    const legs = this.connection.getRepository(ctx, TallyTerminalLeg), key = { channelId: String(ctx.channelId), clientPaymentId };
    await legs.createQueryBuilder().insert().values({ ...key, id: randomUUID(), state: 'creating', paymentIntentId: null,
      methodId, readerId, amountMinor, currency, clientOrderId }).orIgnore().updateEntity(false).execute();
    let row: TallyTerminalLeg;
    for (;;) {
      row = await legs.findOneByOrFail(key);
      if (row.state === 'closed') return refusal(409, 'payment_cancelled', MESSAGES.payment_cancelled);
      if (row.methodId !== methodId || row.amountMinor !== amountMinor || row.currency !== currency)
        return refusal(409, 'client_payment_id_reused', MESSAGES.client_payment_id_reused, row.paymentIntentId ? { paymentIntentId: row.paymentIntentId } : undefined);
      const where = { channelId: key.channelId, id: row.id };
      if (row.readerId !== readerId && !(await legs.update({ ...where, state: row.state }, { readerId })).affected) continue;
      if (paymentIntentId && row.paymentIntentId && paymentIntentId !== row.paymentIntentId) return refusal(404, 'unknown_payment', MESSAGES.unknown_payment);
      paymentIntentId ??= row.paymentIntentId ?? undefined;
      if (paymentIntentId || (await legs.update({ ...where, state: In(['creating', 'refused']), paymentIntentId: IsNull() }, { state: 'creating' })).affected) break;
    }
    const where = { channelId: key.channelId, id: row.id };
    try {
      const client = this.clientFor(method.secretKey);
      let pi: StripePaymentIntent;
      if (paymentIntentId) {
        try { pi = await client.retrievePaymentIntent(paymentIntentId); } catch (error) {
          if (error instanceof StripeRequestError && error.code === 'resource_missing') return refusal(404, 'unknown_payment', MESSAGES.unknown_payment);
          throw error;
        }
        if (pi.metadata?.tally_client_payment_id !== clientPaymentId) return refusal(404, 'unknown_payment', MESSAGES.unknown_payment);
        if (pi.amount !== amountMinor || pi.currency !== currency.toLowerCase()) return refusal(409, 'client_payment_id_reused', MESSAGES.client_payment_id_reused, { paymentIntentId });
      } else {
        pi = await client.createPaymentIntent({ amount: amountMinor, currency,
          metadata: { tally_client_payment_id: clientPaymentId, tally_client_order_id: clientOrderId } }, `tally-collect-${clientPaymentId}`);
      }
      const retrieved = !!paymentIntentId;
      if (!row.paymentIntentId && !(await legs.update({ ...where, state: In(['creating', 'refused']), paymentIntentId: IsNull() }, { state: 'created', paymentIntentId: pi.id })).affected) {
        const now = await legs.findOneByOrFail(where);
        if (now.paymentIntentId !== pi.id) {
          if (!retrieved) await client.cancelPaymentIntent(pi.id, `tally-cancel-${pi.id}-${randomUUID()}`).catch(() => undefined);
          if (now.paymentIntentId) return this.find(ctx, { clientPaymentId });
          return refusal(409, 'payment_cancelled', MESSAGES.payment_cancelled, { paymentIntentId: pi.id });
        }
      }
      paymentIntentId = pi.id;
      if (retrieved && await stripePaymentIntentRecorded(this.connection, ctx, pi.id)) return refusal(409, 'payment_recorded', MESSAGES.payment_recorded, { paymentIntentId });
      const live = retrieved ? pi : await client.retrievePaymentIntent(pi.id);
      const pending = { status: 200, body: { paymentIntentId, state: 'pending' } };
      if (live.status === 'requires_capture') return { status: 200, body: { paymentIntentId, state: 'authorized' } };
      if (live.status === 'succeeded') return refusal(409, 'already_captured', MESSAGES.already_captured, { paymentIntentId });
      if (live.status === 'canceled') return refusal(409, 'payment_cancelled', MESSAGES.payment_cancelled, { paymentIntentId });
      if (live.status !== 'requires_payment_method') return pending;
      const reader = await client.retrieveReader(readerId);
      if (reader.location !== method.locationId) return refusal(404, 'unknown_reader', MESSAGES.unknown_reader, { paymentIntentId });
      // The card was approved after the PaymentIntent read.
      if (thisLeg(reader, pi)?.status === 'succeeded') return pending;
      if (reader.action?.status === 'in_progress') return reader.action.process_payment_intent?.payment_intent === pi.id
        ? pending : refusal(409, 'reader_busy', MESSAGES.reader_busy, { paymentIntentId });
      try {
        // Nothing is in flight: use a fresh attempt key because Stripe stores even a busy or declined attempt's answer for 24 hours.
        await client.processPaymentIntent(readerId, pi.id, `tally-process-${clientPaymentId}-${randomUUID()}`);
      } catch (error) {
        if (!(error instanceof StripeRequestError && error.code === 'terminal_reader_busy')) throw error;
        const status = thisLeg(await client.retrieveReader(readerId), pi)?.status;
        if (status !== 'in_progress' && status !== 'succeeded') return refusal(409, 'reader_busy', MESSAGES.reader_busy, { paymentIntentId });
      }
      return pending;
    } catch (error) {
      if (!paymentIntentId && (error instanceof StripeConfigurationError || (error instanceof StripeRequestError && !error.uncertain))) {
        await legs.update({ ...where, state: 'creating' }, { state: 'refused' });
      }
      return this.stripeFailure(error, paymentIntentId === undefined ? {} : { paymentIntentId });
    }
  }

  private async owned(ctx: RequestContext, body: unknown) {
    const invalid = invalidPayload(body, ['methodId', 'readerId', 'paymentIntentId', 'clientPaymentId']);
    if (invalid) return refusal(400, 'invalid_payload', invalid);
    const { methodId, readerId, paymentIntentId, clientPaymentId } = body as Record<string, string>;
    const method = await this.resolve(ctx, methodId);
    if ('status' in method) return method;
    try {
      const client = this.clientFor(method.secretKey), pi = await client.retrievePaymentIntent(paymentIntentId);
      if (pi.metadata?.tally_client_payment_id !== clientPaymentId) return refusal(404, 'unknown_payment', MESSAGES.unknown_payment);
      return { client, pi, readerId, locationId: method.locationId };
    } catch (error) {
      if (error instanceof StripeRequestError && error.code === 'resource_missing') return refusal(404, 'unknown_payment', MESSAGES.unknown_payment);
      return this.stripeFailure(error, { paymentIntentId });
    }
  }
  private async readerAt(client: StripeTerminalClient, readerId: string, locationId: string) {
    const reader = await client.retrieveReader(readerId);
    return reader.location === locationId ? reader : refusal(404, 'unknown_reader', MESSAGES.unknown_reader);
  }
  async status(ctx: RequestContext, body: unknown): Promise<Answer> {
    const owned = await this.owned(ctx, body);
    if ('status' in owned) return owned;
    return this.mapStatus(owned);
  }
  async find(ctx: RequestContext, body: unknown): Promise<Answer> {
    const invalid = invalidPayload(body, ['clientPaymentId']);
    if (invalid) return refusal(400, 'invalid_payload', invalid);
    const key = { channelId: String(ctx.channelId), clientPaymentId: (body as { clientPaymentId: string }).clientPaymentId };
    const legs = this.connection.getRepository(ctx, TallyTerminalLeg);
    await legs.createQueryBuilder().insert().values({ ...key, id: randomUUID(), state: 'closed' }).orIgnore().updateEntity(false).execute();
    let row = await legs.findOneByOrFail(key);
    if (!row.paymentIntentId && row.state !== 'closed' && !(await legs.update({ id: row.id, ...key, state: In(['creating', 'refused']), paymentIntentId: IsNull() }, { state: 'closed' })).affected)
      row = await legs.findOneByOrFail(key);
    const paymentIntentId = row.paymentIntentId;
    if (!paymentIntentId) return refusal(404, 'unknown_payment', MESSAGES.unknown_payment);
    const method = await this.resolve(ctx, row.methodId!);
    if ('status' in method) return method;
    try {
      const client = this.clientFor(method.secretKey), pi = await client.retrievePaymentIntent(paymentIntentId);
      if (pi.metadata?.tally_client_payment_id !== key.clientPaymentId) throw new StripeConfigurationError('PaymentIntent metadata does not match the recorded leg');
      return this.mapStatus({ client, pi, readerId: row.readerId!, locationId: method.locationId });
    } catch (error) {
      return this.stripeFailure(error instanceof StripeRequestError && error.code === 'resource_missing' ? new StripeConfigurationError(error.message) : error, { paymentIntentId });
    }
  }
  private async mapStatus({ client, pi, readerId, locationId }: { client: StripeTerminalClient; pi: StripePaymentIntent; readerId: string; locationId: string }): Promise<Answer> {
    const answer = (state: string, amountMinor = pi.amount, extra = {}) => ({ status: 200, body: { paymentIntentId: pi.id, state, amountMinor, currency: pi.currency.toUpperCase(), ...extra } });
    // #1143: TallyUI knows no captured state, so a captured PaymentIntent answers authorized with the amount Stripe received.
    // Both callers have checked it is this leg's; order.create re-checks the amount under its lock before recording it.
    if (pi.status === 'requires_capture' || pi.status === 'succeeded') {
      const card = typeof pi.latest_charge === 'object' ? pi.latest_charge?.payment_method_details?.card_present : undefined;
      return answer('authorized', pi.status === 'succeeded' ? pi.amount_received : pi.amount_capturable, { brand: card?.brand ?? null, last4: card?.last4 ?? null });
    }
    if (pi.status === 'canceled') return answer('cancelled');
    if (pi.status !== 'requires_payment_method') return answer('pending');
    const reader = await this.readerAt(client, readerId, locationId).catch(error => this.stripeFailure(error, { paymentIntentId: pi.id }));
    if ('body' in reader) return reader;
    const action = thisLeg(reader, pi), error = pi.last_payment_error;
    // The card was approved after the PaymentIntent read; the next read shows requires_capture.
    if (action?.status === 'succeeded') return answer('pending');
    // A retry in progress keeps the earlier decline on the PaymentIntent, so check the reader first.
    if (action?.status === 'in_progress') return answer('pending');
    if (action?.status === 'failed' || error) return answer('declined', pi.amount, { failureReason: (action?.status === 'failed' ? action.failure_code : undefined) ?? error?.decline_code ?? error?.code ?? 'declined' });
    return answer('pending');
  }
  async cancel(ctx: RequestContext, body: unknown): Promise<Answer> {
    const owned = await this.owned(ctx, body);
    if ('status' in owned) return owned;
    const { client, pi, readerId, locationId } = owned, paymentIntentId = pi.id;
    const cancelled = { status: 200, body: { paymentIntentId, state: 'cancelled' } };
    const captured = refusal(409, 'already_captured', MESSAGES.already_captured, { paymentIntentId });
    if (pi.status === 'canceled') return cancelled;
    if (pi.status === 'succeeded') return captured;
    const uncertain = refusal(503, 'stripe_uncertain', MESSAGES.stripe_uncertain, { retryable: true, paymentIntentId });
    try {
      let reader = await this.readerAt(client, readerId, locationId);
      if (!('body' in reader) && thisLeg(reader, pi)?.status === 'in_progress') {
        try {
          // The PaymentIntent cancel releases the hold; a reader we cannot read or stop must not block it.
          // cancel_action acts on the last reader read: a leg started since then stops before any hold and its till collects again.
          await client.cancelReaderAction(readerId);
        } catch (error) {
          if (!(error instanceof StripeRequestError && error.code === 'terminal_reader_busy')) throw error;
          for (let attempt = 0; thisLeg(reader, pi)?.status === 'in_progress'; attempt++) {
            if (attempt === CANCEL_POLL_ATTEMPTS) return uncertain;
            await new Promise(resolve => setTimeout(resolve, this.pollDelayMs));
            reader = await this.readerAt(client, readerId, locationId);
            if ('body' in reader) break;
          }
        }
      }
    } catch (error) {
      if (!(error instanceof StripeRequestError)) throw error;
    }
    try {
      return await this.connection.withTransaction(ctx, async tx => {
        await this.connection.getRepository(tx, Payment).query(`SET LOCAL lock_timeout = '${this.lockTimeout}'`);
        // order.create holds this lock from verification until commit, so the check sees every committed sale.
        // Holding it through the Stripe cancel prevents a sale recording the PaymentIntent in between.
        await lockStripePaymentIntent(this.connection, tx, pi.id);
        if (await stripePaymentIntentRecorded(this.connection, tx, pi.id)) return refusal(409, 'payment_recorded', MESSAGES.payment_recorded, { paymentIntentId });
        try {
          // Use a fresh attempt key because Stripe stores even a failed cancel's answer for 24 hours.
          return (await client.cancelPaymentIntent(pi.id, `tally-cancel-${pi.id}-${randomUUID()}`)).status === 'canceled' ? cancelled : uncertain;
        } catch (error) {
          const live = await client.retrievePaymentIntent(pi.id);
          return live.status === 'canceled' ? cancelled : live.status === 'succeeded' ? captured : this.stripeFailure(error, { paymentIntentId });
        }
      });
    } catch (error) {
      if (transientKind(error) === 'lock') return refusal(503, 'payment_busy', MESSAGES.payment_busy, { retryable: true, paymentIntentId });
      return this.stripeFailure(error, { paymentIntentId });
    }
  }
}
