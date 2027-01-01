import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  DefaultTaxLineCalculationStrategy,
  Allocation, ConfigService, Country, Customer, CustomerService, ID, Logger, Order, OrderCalculator, OrderLine, OrderModifier, OrderService, PaymentMethod, PaymentService,
  ProductVariant, ProductVariantService, RequestContext, ShippingLine, ShippingMethod, StockLevel, StockLevelService,
  StockLocationService, StockMovementService, Surcharge, TaxCategory, TaxRate, TaxRateService, TransactionalConnection, ZoneService,
  idsAreEqual, isGraphQlErrorResult, manualFulfillmentHandler, normalizeEmailAddress,
} from '@vendure/core';
import type { CurrencyCode, Payment, Promotion } from '@vendure/core';
import { In, IsNull } from 'typeorm';
import { tallyPosTaxExempt } from '../config/permissions';
import { lockStripePaymentIntent, stripePaymentIntentHeldElsewhere } from '../config/stripe-terminal-handler';
import {
  TALLY_PAYMENT_METHOD_CODE, TALLY_SHIPPING_METHOD_CODE, isTallyRoute, markTallyRoute, tallyPaymentChecker, tallyPaymentHandler,
  tallyShippingChecker,
} from '../config/strategies';
import { TallyCommand } from '../entities/tally-command.entity';
import { TallyRegisterSession, TallyRegisterSessionAlias } from '../entities/register.entities';
import type { CommandEnvelope, CommandResult, CommandWarning, OrderCreatePayload } from '../vendored/commands';
import { commandFingerprint } from '../vendored/fingerprint';
import { fiscalFiguresErrors } from '../vendored/fiscal-figures';
import { payloadShapeErrors } from '../vendored/payload-shape';
import { ratePpmFromPercent } from '../vendored/tax-exact';
import {
  STRIPE_TERMINAL_SETUP_REFUSAL, TALLY_PLUGIN_OPTIONS,
  IN_STORE_COLLECTION, CUSTOMER_LOCK_NAMESPACE, CUSTOMER_LOCK_ROW_PREFIX, ORDER_CREATE_VERSIONS, TALLY_CUSTOM_ITEM_SKU, TALLY_DISCOUNT_SKU, TALLY_FEE_SKU,
  TALLY_NO_TAX_CATEGORY, TALLY_CASH_ROUNDING_SKU, TALLY_ROUNDING_SKU, TALLY_STRIPE_TERMINAL_HANDLER_CODE, TAX_EXEMPT_SUPPORT, WALK_IN_EMAIL, SHOP_CANCEL_REASON,
} from './constants';
import { cashRoundingPayloadErrors, cashRoundingRefusal, cashRoundingSum, cashRoundingUnexplained, withoutCashRounding } from './cash-rounding';
import { isMarkedFailed } from './channel-refunds';
import { classify } from './classification';
import { compareVariantIds, CouponCodesService, inPriorityOrder } from './coupon-codes';
import { couponFailures, couponPayloadErrors, type OrderCoupon, withoutCoupons } from './coupon-order';
import { bridgeBoundMinor, isoResolutionFactor, rateToleranceMinor } from './bridge-bound';
import {
  CLAIM_LOCK_TIMEOUT, CREATED_AT_SKEW_MS, RECIPE_LOCK_TIMEOUT, claim as claimCommand, clientTimeRefusal, loneSurrogateRefusal, nulPath, refuse, replayRead, transientAfterClaim,
} from './command-ledger';
import {
  BusinessRejection, PLATFORM_ERROR_CODE, StoreConfigurationRefusal, StripeUnansweredRejection, TransientCommandError, internalErrorFor, loggerCtx, pluginBug,
  transientKind, unwrap,
} from './errors';
import { PaymentMethodsService, handlerLabel } from './payment-methods.service';
import type { MethodFallback, TenderPayment } from './payment-methods.service';
import { StoreSetupService } from './store-setup.service';
import { strictShapeErrors } from './strict-shape';
import { isTallyStripePayment } from './stripe-marker';
import { STRIPE_READ_LIMIT_MS, startStripeReadBudget } from './stripe-read-budget';
import { stripeRecordingNote } from './stripe-recording-note';
import { StripeConfigurationError, StripeTerminalClient } from './stripe-terminal-client';
import { resolveTaxCategory } from './tax-class';
import { taxExemptPayloadErrors, taxExemptReasonErrors } from './tax-exempt';
import { type CashierCheckRefused, cashierCheckRefusedNote, verifyCashierCheck } from './cashier-attribution';
import { taxRoundingFor, type TaxRounding } from './tax-rounding';
import { tillClockAtSale, withoutTillClock } from './till-clock';
import { MAX_INT4, MAX_STRING, maxMoneyMinor, valueRangeErrors } from './value-ranges';

/**
 * @deprecated Read `warnings`. It carries `tax_rate_mismatch` since app#528 and `total_mismatch` since app#528 half 2.
 * `totalWarnings` will be removed in a later release.
 */
export type TotalWarning =
  | { code: 'total_mismatch'; expectedMinor: number; serverMinor: number; bridgeMinor: number }
  | { code: 'tax_rate_mismatch'; ratePpm: number; expectedMinor: number; serverMinor: number };

/** A customerId treated as absent (the fallback chain); the till ignores the code as unknown. */
export type CustomerIgnored = { code: 'customer_ignored'; customerId: string; reason: 'unknown' };

/** Core's figures warning (#38). */
export type FiguresMismatch = Extract<CommandWarning, { code: 'figures_mismatch' }>;

/** ADR-078 d7: an unknown register session warns without refusing the sale. */
type SessionUnknown = Extract<CommandWarning, { code: 'register_session_unknown' }>;

/** TallyUI ADR-094: a cash rounding entry whose running sum is outside its leg's range R; the sale is still applied. */
export type CashRoundingUnexplained = { code: 'cash_rounding_unexplained'; paymentId: string; minor: number; maxMinor: number };
type Unexplained = Omit<CashRoundingUnexplained, 'code'> & { sumMinor: number; lowMinor: number; highMinor: number };

type PaymentCaptureWarning = { clientPaymentId: string; paymentIntentId: string } & (
  { code: 'payment_capture_uncertain' } | { code: 'payment_capture_failed'; holdReleased: boolean });
export type OrderCreateResult = Omit<CommandResult, 'warnings'>
  & { warnings?: Array<CommandWarning | CustomerIgnored | FiguresMismatch | SessionUnknown | MethodFallback | PaymentCaptureWarning | CashRoundingUnexplained | CashierCheckRefused>;
    /** @deprecated see TotalWarning. */
    totalWarnings?: TotalWarning[] };

/** Where a sale's stock top-up was made, kept on the ledger row for an admin's take-back. */
export type TopUp = { variantId: string; stockLocationId: string; quantity: number };

export type PricingStage = 'addItemToOrder' | 'setShippingMethod' | 'surchargeSave' | 'finalPass' | 'payments';

export { WALK_IN_EMAIL };
// Front desk ruling 6: the wait for the sale's stock rows; a timeout is a 503 (transient timeout).
export const STOCK_LOCK_TIMEOUT = '5s';
/** The environment variable that enables the test hooks; production never sets it. */
export const TEST_HOOKS_ENV = 'VENDUREPOS_PLUGIN_TEST_HOOKS';
// platformCode of an admin's `rejected` resolution of a needs_admin row.
const ADMIN_REJECTED = 'TALLY_ADMIN_REJECTED';

type TestHook = 'beforeStoringRejection' | 'afterCommit' | 'beforeFirstWrite' | 'insideRepair' | 'afterCaptures';
type SaleOutcome = { result: OrderCreateResult; needsAdmin?: boolean; compensationError?: unknown };
/** A clientOrderId collision after the recipe's first event: roll everything back and run the command again. */
class Rerun extends Error {}
class RepairStoreSetup extends Error {}
/** order.create 11's address fields (5.2a), unchecked by the vendored payload type. */
type SaleAddress = Partial<Record<'firstName' | 'lastName' | 'company' | 'address1' | 'address2' | 'city' | 'state' | 'postcode' | 'country' | 'phone', string>>;
const saleAddresses = (payload: OrderCreatePayload) => payload.customer as { billing?: SaleAddress; shipping?: SaleAddress } | undefined;

/** A v11 address as Vendure's order address input, with only its present, non-empty fields. */
function toVendure(address: SaleAddress): Parameters<OrderService['setShippingAddress']>[2] {
  const fullName = [address.firstName, address.lastName].filter(Boolean).join(' ');
  const fields = { fullName, company: address.company, streetLine2: address.address2, city: address.city,
    province: address.state, postalCode: address.postcode, phoneNumber: address.phone };
  // streetLine1 is required by the GraphQL type; setShippingAddress stores the object as given.
  return { ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value)), streetLine1: address.address1 || '', countryCode: address.country! };
}

/** A refusal after the claim that rolls the claim back; create() then keeps it in a transaction of its own (#1370), except UNSTORED_REFUSALS. */
class SetupRefusal extends Error {
  constructor(readonly result: OrderCreateResult) {
    super(result.error!.code);
  }
}
/** #1370: unstored after the claim, as the till's Retry sends these again under the same command id (TallyUI SAME_COMMAND_CODES). */
const UNSTORED_REFUSALS: ReadonlySet<string> = new Set(['store_configuration', 'unsupported_currency', 'unsupported_tax_mode']);
/** What the recipe has written so far, for an admin when it cannot finish. */
type SaleProgress = { written?: boolean; order?: Order; topUps: TopUp[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const storeConfiguration = (id: string) => refuse(id, 'store_configuration',
  'Missing or reconfigured POS payment or shipping method, manual fulfilment handler, or usable default-zone tax rates');

@Injectable()
export class OrderCreateService {
  clientFor: (secretKey: string) => StripeTerminalClient = key => new StripeTerminalClient(key);
  /** Test seam: observes the order inside the command's transaction after each pricing stage. */
  testObserver?: (stage: PricingStage, ctx: RequestContext, order: Order) => Promise<void>;
  private clientOrderIdConstraint?: string;
  /** Ruling 16: the walk-in customer's id, a per-process cache that spares walk-in sales the email scan. */
  private walkInId?: ID;

  constructor(
    private connection: TransactionalConnection,
    private customers: CustomerService,
    private orders: OrderService,
    private orderModifier: OrderModifier,
    private calculator: OrderCalculator,
    private payments: PaymentService,
    private variants: ProductVariantService,
    private stockLocations: StockLocationService,
    private stockLevels: StockLevelService,
    private stockMovements: StockMovementService,
    private config: ConfigService,
    private storeSetup: StoreSetupService,
    private taxRateService: TaxRateService,
    private zoneService: ZoneService,
    private tenderMethods: PaymentMethodsService,
    private couponCodes: CouponCodesService,
    @Optional() @Inject(TALLY_PLUGIN_OPTIONS) private readonly options: { stripeReadLimitMs?: number } = {},
  ) {}

  private get taxRounding(): TaxRounding {
    const { taxOptions, entityOptions } = this.config;
    return taxRoundingFor({
      orderTax: taxOptions.orderTaxCalculationStrategy,
      taxLine: taxOptions.taxLineCalculationStrategy,
      money: entityOptions.moneyStrategy,
    });
  }

  /**
   * Runs one order.create command in its own transaction (ADR 0002 §2). Returns the command's
   * result; throws TransientCommandError for every failure that may be retried (classification.ts),
   * and with kind `needs_admin` once part of a sale remains that the plugin cannot finish or undo.
   */
  async create(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, options?: { repaired?: boolean; requestTimeMs?: number }): Promise<OrderCreateResult> {
    // ADR-038 #220's step order. 1. Shape, NUL included, before any database access.
    const invalid = this.shapeRefusal(command);
    if (invalid) return invalid;
    const { payload } = command;
    let outcome: SaleOutcome;
    let commandCtx!: RequestContext;
    try {
      // 2. The replay read: a committed id answers as recorded, never entering the claim, whatever its values now.
      const replay = await replayRead(this.connection, ctx, command);
      if (replay) return replay;
      // 3. The collision lookup: a sale already recorded is answered by the collision guard after the claim.
      const recorded = await this.recordedAnywhere(ctx, payload.clientOrderId);
      // 4. A lone surrogate (#515), then the exempt channel gate, then value refusals (ruling 17's strict shape, amounts, quantities, v3 fiscal
      // figures): unstored, but the two exempt refusals are kept (#1370). Then the client-time stage (TallyUI #337): the envelope's createdAt, then the payload's; its own
      // refusal with only time messages; the clock is the request's, read once. The exempt permission checks
      // run last. A recorded sale skips these checks: the
      // collision guard answers it, and its claim row holds only the id, channel, clientOrderId, fingerprint and status.
      const invalidValue = recorded ? undefined
        : loneSurrogateRefusal(command.id, command) ?? this.exemptChannelRefusal(ctx, command) ?? this.valueRefusal(command)
          ?? clientTimeRefusal(command.id,
          [['createdAt', command.createdAt], ['payload.createdAt', command.payload.createdAt]],
          (options?.requestTimeMs ?? Date.now()) + CREATED_AT_SKEW_MS)
          ?? this.exemptPermissionRefusal(ctx, command);
      if (invalidValue) return invalidValue.error!.code === 'invalid_payload' ? invalidValue : await this.keepRefusal(ctx, command, invalidValue);
      // ADR 0002 "Currency": set before any line is added. A fresh context has no transaction.
      commandCtx = new RequestContext({
        req: ctx.req, apiType: ctx.apiType, channel: ctx.channel, session: ctx.session,
        languageCode: ctx.languageCode, currencyCode: payload.currency as CurrencyCode,
        isAuthorized: ctx.isAuthorized, authorizedAsOwnerOnly: ctx.authorizedAsOwnerOnly,
      });
      if (isTallyRoute(ctx)) markTallyRoute(commandCtx);
      outcome = await this.connection.withTransaction(commandCtx, async txCtx => {
        // 5. The claim (its conflict handling is the safety net for a concurrent request), and the collision guard.
        const concurrent = await this.claim(txCtx, command);
        if (concurrent) return { result: concurrent };
        const requeued = await this.requeueResult(txCtx, command);
        if (requeued) return { result: requeued };
        // The recorded sale vanished meanwhile (an admin rejection released it): start again as a new sale.
        if (recorded) throw new Rerun();
        // 6. The stored and unstored checks: nothing of the sale is written, no event fires.
        const codes: string[] = []; // 3.2a: each payment's resolved method code, filled by the checks.
        const stripe: Array<PaymentMethod | undefined> = [];
        const unexplained: Unexplained[] = []; // TallyUI ADR-094: filled by the checks, from the same resolve.
        const refusal = await this.deterministicRefusal(txCtx, command, codes, stripe, unexplained);
        if (refusal) {
          // A Stripe leg waits on its PaymentIntent lock, so the same sale under another command id may have committed meanwhile.
          if (stripe.some(Boolean)) {
            const requeued = await this.requeueResult(txCtx, command);
            if (requeued) return { result: requeued };
          }
          const result = await this.withStripeLegs(txCtx, command, stripe, refusal);
          await this.runTestHook('beforeStoringRejection', command.id);
          await this.connection.getRepository(txCtx, TallyCommand).update(command.id, { status: 'rejected', result: { ...result } });
          return { result };
        }
        // 7. The recipe.
        return await this.runSale(txCtx, command, codes, stripe, unexplained);
      });
    } catch (error) {
      // A collision after the recipe's first event: everything rolled back (its events with it), so start again.
      if (error instanceof Rerun) return this.create(ctx, command, options);
      if (error instanceof RepairStoreSetup) {
        if (options?.repaired) return storeConfiguration(command.id);
        try {
          await this.connection.withTransaction(commandCtx, async tx => {
            await this.storeSetup.ensureChannelSetup(tx);
            await this.runTestHook('insideRepair', command.id);
          });
        } catch (repairError) {
          const kind = transientKind(repairError);
          throw new TransientCommandError(command.id, kind === 'lock' ? 'timeout' : kind ?? 'unclassified', repairError);
        }
        return this.create(ctx, command, { ...options, repaired: true });
      }
      if (error instanceof SetupRefusal) return UNSTORED_REFUSALS.has(error.result.error!.code) ? error.result : this.keepRefusal(ctx, command, error.result);
      if (error instanceof StoreConfigurationRefusal) return error.message
        ? refuse(command.id, 'store_configuration', error.message) : storeConfiguration(command.id);
      if (error instanceof TransientCommandError) throw error;
      throw new TransientCommandError(command.id, transientKind(error) ?? 'unclassified', error);
    }
    if (outcome.needsAdmin) throw new TransientCommandError(command.id, 'needs_admin', outcome.compensationError);
    return outcome.result;
  }

  /** #1370: keeps a refusal that left no row, so a late copy never records the sale. Another copy's row wins; a failed write is transient. */
  private async keepRefusal(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, result: OrderCreateResult): Promise<OrderCreateResult> {
    try {
      await this.runTestHook('beforeStoringRejection', command.id);
      return await this.connection.withTransaction(ctx, async tx => {
        const standing = await this.claim(tx, command);
        if (standing) return standing;
        await this.connection.getRepository(tx, TallyCommand).update(command.id, { status: 'rejected', result: { ...result } });
        return result;
      });
    } catch (error) {
      throw error instanceof TransientCommandError ? error : transientAfterClaim(command.id, error, true);
    }
  }

  /**
   * Front desk re-ruling 3: the recipe publishes its first event at its first write (a new
   * customer's CustomerEvent in createOrUpdate, else createDraft's OrderEvent), and a committed
   * stored rejection would deliver it for an order that does not exist. So no error from the recipe
   * becomes a stored rejection: a race or any other failure rolls everything back (its events are
   * then dropped), a clientOrderId collision starts the command again, and a plugin bug with part of
   * the sale written is kept for an admin (needs_admin).
   */
  private async runSale(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, codes: string[], stripe: Array<PaymentMethod | undefined>, unexplained: Unexplained[]): Promise<SaleOutcome> {
    const progress: SaleProgress = { topUps: [] };
    try {
      return await this.recipe(ctx, command, progress, codes, stripe, unexplained);
    } catch (error) {
      if (error instanceof TransientCommandError || error instanceof RepairStoreSetup || error instanceof SetupRefusal) throw error;
      const verdict = classify(error, this.clientOrderIdIndex());
      if (verdict.outcome === 'notStored') throw error;
      if (verdict.outcome === 'collision') throw new Rerun();
      if (verdict.outcome === 'needsAdmin' && !progress.written) {
        // TallyUI #219 R2: a plugin bug before the first write stores internal_error; nothing was written or emitted.
        const result = await this.withStripeLegs(ctx, command, stripe, internalErrorFor(command.id, error));
        await this.connection.getRepository(ctx, TallyCommand).update(command.id, { status: 'rejected', result: { ...result } });
        return { result };
      }
      if (verdict.outcome === 'needsAdmin' && progress.order) return this.markNeedsAdmin(ctx, command, progress, error);
      // N5: after the claim, a lock timeout is a timeout, not another request's claim.
      const kind = verdict.outcome === 'transient' ? verdict.kind : 'unclassified';
      throw new TransientCommandError(command.id, kind === 'lock' ? 'timeout' : kind, error);
    }
  }

  /** Keeps a sale the plugin cannot finish or undo for an admin: the row is needs_admin, resends answer 409. */
  private async markNeedsAdmin(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, progress: SaleProgress, error: unknown) {
    const order = progress.order!;
    const result: OrderCreateResult = { id: command.id, status: 'applied',
      serverRefs: { orderId: this.encodeId(order.id), displayId: order.code, totalMinor: order.totalWithTax } };
    await this.connection.getRepository(ctx, TallyCommand).update(command.id, {
      status: 'needs_admin', result: { ...result }, topUps: progress.topUps.length ? progress.topUps : null,
    });
    Logger.error(`order.create ${command.id} needs an admin: order ${order.code} is partly recorded `
      + `(${error instanceof Error ? error.message : String(error)})`, loggerCtx, error instanceof Error ? error.stack : undefined);
    return { result, needsAdmin: true, compensationError: error };
  }

  private async readErrorPayments(ctx: RequestContext, commandId: string) {
    const reads = new Map<string, { status: string; amountReceived: number; refunded: number } | { error: string }>();
    let payments: Payment[] = [];
    try {
      const row = await this.connection.getRepository(ctx, TallyCommand).findOneBy({ id: commandId });
      const ref = (row?.result as unknown as OrderCreateResult | undefined)?.serverRefs?.orderId;
      if (row?.status !== 'needs_admin' || row.clientOrderId === null || !ref) return reads;
      const orderId = this.decodeId(ref)!;
      if (!await this.orders.findOne(ctx, orderId)) return reads;
      payments = (await this.orders.getOrderPayments(ctx, orderId)).filter(payment => payment.metadata?.tender &&
        isTallyStripePayment(payment) && payment.state === 'Error' && payment.metadata?.stripeHold !== 'released');
      if (!payments.length) return reads;
      const methods = await this.tenderMethods.stripeTerminalMethods(ctx);
      for (const payment of payments) {
        let secretKey = '';
        try {
          if (this.tenderMethods.heldBy(methods, payment.method) || this.tenderMethods.unusable(methods, payment.method)) continue;
          const method = methods.find(entry => entry.code === payment.method && entry.enabled)!;
          secretKey = method.handler.args.find(arg => arg.name === 'secretKey')!.value;
          const client = this.clientFor(secretKey);
          const intent = await client.retrievePaymentIntent(payment.transactionId);
          let refunded = 0;
          if (intent.status === 'succeeded') {
            const list = await client.listRefunds(payment.transactionId);
            if (list.has_more) throw new Error(`Stripe lists more than 100 refunds for ${payment.transactionId}`);
            refunded = list.data.filter(refund => refund.status === 'succeeded' || refund.status === 'pending').reduce((sum, refund) => sum + refund.amount, 0);
          }
          reads.set(String(payment.id), { status: intent.status, amountReceived: intent.amount_received, refunded });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          reads.set(String(payment.id), { error: secretKey ? message.replaceAll(secretKey, '[redacted]') : message });
        }
      }
    } catch (error) {
      for (const payment of payments) reads.set(String(payment.id), { error: error instanceof Error ? error.message : String(error) });
    }
    return reads;
  }

  /**
   * Resolves a `needs_admin` ledger row (the amendment): `applied` replays the sale's stored refs as
   * `duplicate`; `rejected` replays a `platform_error` carrying the admin's note. Not exposed over
   * any API; a caller that exposes it must guard it with Permission.SuperAdmin.
   */
  async resolveNeedsAdmin(ctx: RequestContext, commandId: string, resolution: 'applied' | 'rejected', note: string) {
    const reads = resolution === 'rejected' ? await this.readErrorPayments(ctx, commandId) : undefined;
    return this.connection.withTransaction(ctx, async txCtx => {
      const ledger = this.connection.getRepository(txCtx, TallyCommand);
      const row = await ledger.findOne({ where: { id: commandId }, lock: { mode: 'pessimistic_write' } });
      if (row?.status !== 'needs_admin' || row.clientOrderId === null) throw new Error(`Command ${commandId} does not need an admin`);
      const stored = row.result as unknown as OrderCreateResult;
      if (resolution === 'rejected') {
        // #711: Take refund.service's order lock before stock, as a till refund does, so a racing refund is counted or refused not_till_order.
        await this.connection.getRepository(txCtx, Order).createQueryBuilder('order').setLock('for_no_key_update')
          .where('order.id = :id', { id: this.decodeId(stored.serverRefs!.orderId) }).getOne();
      }
      // Either resolution takes back the top-up the failed take-back left, exactly where it was made
      // (the admin's channel may have another default location), in the resolution's transaction.
      const takeBackTopUps = async () => {
        if (row.topUps?.length) await this.lockStock(txCtx, [...new Set(row.topUps.map(topUp => topUp.variantId))]);
        for (const topUp of row.topUps ?? []) await this.adjustStock(txCtx, topUp.variantId, topUp.stockLocationId, -topUp.quantity);
      };
      if (resolution === 'applied') await takeBackTopUps();
      let tillCashRefundedMinor = 0;
      if (resolution === 'rejected') {
        // Rulings 4, N4 and re-ruling 1: a rejected row never keeps a live order. The top-up, the settled
        // POS payments, Vendure's cancellation (stock restored as it restores it) and releasing the
        // clientOrderId commit with the rejection, or none of them does.
        const refuse = (reason: string) => new Error(`Command ${commandId} is not rejected: ${reason}`);
        const orderId = this.decodeId(stored.serverRefs!.orderId)!;
        const order = await this.orders.findOne(txCtx, orderId);
        if (!order) {
          // The order exists but this context's channel does not see it: refuse, and the transaction changes nothing.
          if (await this.connection.getRepository(txCtx, Order).existsBy({ id: orderId })) {
            throw refuse(`the order is in channel ${row.channelId}; resolve from that channel`);
          }
          pluginBug(`Order ${orderId} of ${commandId} is missing`);
        }
        const tally = await this.tenderMethods.tallyMethods(txCtx);
        const allPayments = await this.orders.getOrderPayments(txCtx, orderId);
        // #711: count the cash already refunded at any till before cancelling payments.
        for (const payment of allPayments) {
          for (const refund of payment.refunds) {
            if (refund.metadata?.tallyMethod === 'cash' && (refund.state !== 'Failed' || isMarkedFailed(refund))) tillCashRefundedMinor += refund.total;
          }
        }
        const payments = allPayments.filter(payment => payment.metadata?.tender);
        const stripe = payments.some(isTallyStripePayment) ? await this.tenderMethods.stripeTerminalMethods(txCtx) : undefined;
        const blockers: string[] = [];
        const toCancel: Payment[] = [];
        // #704: under each PaymentIntent's lock, find another order's live payment on the same PaymentIntent (a resent Error leg).
        const guarded = payments.filter(payment => isTallyStripePayment(payment)
          && ((payment.state === 'Error' && payment.metadata?.stripeHold !== 'released') || payment.state === 'Authorized'));
        const intentIds = [...new Set(guarded.map(payment => payment.transactionId))].sort();
        for (const intentId of intentIds) {
          try { await lockStripePaymentIntent(this.connection, txCtx, intentId); }
          catch (error) { throw error instanceof StripeConfigurationError ? refuse(error.message) : error; }
        }
        // #704 review: order.create locks the PaymentIntent (createPayment, step 6) before stock (the recipe's lockStock), so a rejection takes its PaymentIntent locks before any stock lock.
        await takeBackTopUps();
        const heldElsewhere = new Map<string, NonNullable<Awaited<ReturnType<typeof stripePaymentIntentHeldElsewhere>>>>();
        for (const intentId of intentIds) {
          const hit = await stripePaymentIntentHeldElsewhere(this.connection, txCtx, intentId, orderId);
          if (hit) for (const payment of guarded) if (payment.transactionId === intentId) heldElsewhere.set(String(payment.id), hit);
        }
        const skipped: Payment[] = [];
        for (const payment of payments) {
          const marked = isTallyStripePayment(payment);
          if (marked && payment.state === 'Settled') {
            const covered = payment.refunds.filter(refund => refund.state === 'Settled' || (refund.state === 'Pending' && refund.transactionId))
              .reduce((sum, refund) => sum + refund.total, 0);
            if (covered < payment.amount) blockers.push(`payment ${payment.id} was captured by Stripe Terminal (PaymentIntent ${payment.transactionId}, ${payment.amount}); refund payment ${payment.id} in full from the order first, then reject again`);
            continue;
          }
          const stripeError = marked && payment.state === 'Error' && payment.metadata?.stripeHold !== 'released';
          if (!stripeError && payment.state !== (marked ? 'Authorized' : 'Settled')) continue;
          const hit = heldElsewhere.get(String(payment.id));
          if (hit && stripeError) { skipped.push(payment); continue; }
          if (hit && marked && payment.state === 'Authorized') {
            blockers.push(`payment ${payment.id}: PaymentIntent ${payment.transactionId} is also recorded on order ${hit.orderCode} (payment ${hit.paymentId}); resolve that order's payment first, then reject again`);
            continue;
          }
          const methods = marked ? stripe! : tally;
          const label = marked ? 'Stripe Terminal' : 'Tally POS';
          // 3.2a-2 review: Vendure cancels a Payment only under the one enabled method with its code.
          const held = this.tenderMethods.heldBy(methods, payment.method);
          if (held) {
            const other = handlerLabel(held);
            blockers.push(`payment ${payment.id} cannot be cancelled: its method ${payment.method} is the code of an enabled ${other} payment method in this channel, but this payment needs a ${label} one; give that ${other} method another code, make sure an enabled ${label} payment method has the code ${payment.method}, then reject again`);
            continue;
          }
          const unusable = this.tenderMethods.unusable(methods, payment.method);
          if (unusable) blockers.push(`payment ${payment.id} cannot be cancelled: its method ${payment.method} ${{
            disabled: 'is disabled; enable it and reject again',
            duplicate_code: 'shares its code with another payment method; give one a unique code and reject again',
            unknown: marked ? `no longer exists as a Stripe Terminal payment method in this channel; this payment was taken by Stripe Terminal, so give a Stripe Terminal payment method the code ${payment.method}, then reject again`
              : `no longer exists in this channel; add a Tally POS payment method with code ${payment.method}, then reject again` }[unusable]}`);
          else if (stripeError) {
            const read = reads?.get(String(payment.id));
            if (!read) blockers.push(`payment ${payment.id}: PaymentIntent ${payment.transactionId} was not read from Stripe before the rejection; reject again`);
            else if ('error' in read) blockers.push(`payment ${payment.id}: could not read PaymentIntent ${payment.transactionId} from Stripe (${read.error}); reject again`);
            else if (read.status === 'succeeded') {
              if (read.refunded < read.amountReceived) blockers.push(`payment ${payment.id}: the card was charged ${read.amountReceived} on PaymentIntent ${payment.transactionId}; refund it in Stripe, then reject again`);
            } else if (payment.metadata?.stripeHold === 'release_failed' || read.status === 'requires_capture') toCancel.push(payment);
          } else toCancel.push(payment);
        }
        if (blockers.length) throw refuse(blockers.join('; '));
        toCancel.sort((left, right) => Number(right.state === 'Error') - Number(left.state === 'Error'));
        for (const payment of toCancel) {
          const cancelledPayment = await this.payments.cancelPayment(txCtx, payment.id);
          if (isGraphQlErrorResult(cancelledPayment) || cancelledPayment.state !== 'Cancelled') {
            if (isTallyStripePayment(payment)) {
              if (!isGraphQlErrorResult(cancelledPayment) && cancelledPayment.errorMessage?.startsWith('cancel_held_elsewhere:')) {
                throw refuse(`payment ${payment.id}: ${cancelledPayment.errorMessage.slice('cancel_held_elsewhere: '.length)}; resolve that order's payment first, then reject again`);
              }
              if (!isGraphQlErrorResult(cancelledPayment) && cancelledPayment.errorMessage?.startsWith('cancel_refused:')) {
                if (payment.state === 'Error') throw refuse(`payment ${payment.id}: the card was charged on PaymentIntent ${payment.transactionId}; refund it in Stripe, then reject again`);
                throw refuse(`payment ${payment.id} was captured by Stripe Terminal (PaymentIntent ${payment.transactionId}); settle payment ${payment.id}, refund it in full from the order, then reject again`);
              }
              const reason = !isGraphQlErrorResult(cancelledPayment) && cancelledPayment.errorMessage ? ` (${cancelledPayment.errorMessage})` : '';
              throw refuse(`payment ${payment.id} cannot be cancelled: the card hold on PaymentIntent ${payment.transactionId} was not released${reason}; reject again, or cancel it in Stripe`);
            }
            throw refuse(`payment ${payment.id} cannot be cancelled`);
          }
        }
        await this.orders.addNoteToOrder(txCtx, { id: orderId, note: `Rejected by an admin: ${note}`, isPublic: false });
        for (const payment of skipped) {
          const hit = heldElsewhere.get(String(payment.id))!;
          const text = `Payment ${payment.id} was not released: its PaymentIntent ${payment.transactionId} is held by order ${hit.orderCode} (payment ${hit.paymentId}).`;
          await this.orders.addNoteToOrder(txCtx, { id: orderId, note: text, isPublic: false });
          Logger.warn(text, loggerCtx);
        }
        // Idempotent: an order an admin already cancelled is left as it is. Vendure refuses an empty line selection.
        const cancelled = order.state === 'Cancelled' ? order : order.lines.length
          ? await this.orders.cancelOrder(txCtx, { orderId, reason: SHOP_CANCEL_REASON, cancelShipping: true })
          : await this.orders.transitionToState(txCtx, orderId, 'Cancelled');
        if (isGraphQlErrorResult(cancelled)) {
          throw refuse(`order ${stored.serverRefs!.displayId} cannot be cancelled (${cancelled.errorCode}: ${cancelled.message})`);
        }
        // Re-ruling 1: release the client id (the Retry's new sale takes it) and keep it, flagged, on the
        // cancelled order. Re-ruling 2: a tallyRejected order counts as never placed in any register figure.
        await this.connection.getRepository(txCtx, Order).update(orderId, { customFields: {
          tallyClientOrderId: null, tallyRejectedClientOrderId: row.clientOrderId, tallyRejected: true,
        } });
      }
      const result = resolution === 'applied' ? stored
        : refuse(commandId, PLATFORM_ERROR_CODE, `${ADMIN_REJECTED}: ${note}`, { platformCode: ADMIN_REJECTED, platformMessage: note, tillCashRefundedMinor });
      // Compare-and-set: only a row still awaiting an admin is resolved.
      const updated = await ledger.update({ id: commandId, status: 'needs_admin' }, { status: resolution, result: { ...result } });
      if (updated.affected !== 1) throw new Error(`Command ${commandId} was resolved meanwhile`);
      Logger.warn(`order.create ${commandId}: needs_admin resolved as ${resolution} (${note})`, loggerCtx);
      return result;
    });
  }

  /** Test seams (VP2): they run only while VENDUREPOS_PLUGIN_TEST_HOOKS is '1', which production never sets. */
  testHooks: Partial<Record<TestHook, (commandId: string) => Promise<void>>> = {};

  async runTestHook(name: TestHook, commandId: string) {
    if (process.env[TEST_HOOKS_ENV] === '1') await this.testHooks[name]?.(commandId);
  }

  // ADR-038 #220 step 1: shape and version refusals (U+0000, duplicate clientLineIds included), before any database access.
  private shapeRefusal(command: CommandEnvelope<OrderCreatePayload>): OrderCreateResult | undefined {
    const id = typeof command?.id === 'string' ? command.id : '';
    if (!command || typeof command !== 'object' || Array.isArray(command)) {
      return refuse(id, 'invalid_payload', 'Expected command object');
    }
    // Review: Postgres text cannot hold U+0000, so a string carrying it is refused before any database access.
    const nul = nulPath(command, '');
    if (nul) return refuse(id, 'invalid_payload', `${nul}: must not contain U+0000`);
    const errors: string[] = [];
    if (!id.length || id.length > 64) errors.push('Invalid id');
    if (command.type !== 'order.create') errors.push('type: expected order.create');
    if (!Number.isSafeInteger(command.version) || command.version < 1) errors.push('Invalid version');
    if (typeof command.createdAt !== 'string') errors.push('Invalid createdAt');
    if (typeof command.deviceId !== 'string') errors.push('Invalid deviceId');
    if (!Number.isSafeInteger(command.attempt) || command.attempt < 1) errors.push('Invalid attempt');
    if (!errors.length && !ORDER_CREATE_VERSIONS.includes(command.version)) {
      return refuse(id, 'unsupported_version', 'Unsupported order.create version',
        { orderCreate: Math.max(...ORDER_CREATE_VERSIONS) });
    }
    errors.push(...payloadShapeErrors(command.payload));
    // #12 review: a repeated clientLineId could merge order lines and meet ORDER_LIMIT_ERROR after the draft.
    const seen = new Set<string>();
    (Array.isArray(command.payload?.lines) ? command.payload.lines : []).forEach((line, index) => {
      const lineId = (line as { clientLineId?: unknown } | null)?.clientLineId;
      if (typeof lineId !== 'string') return;
      if (seen.has(lineId)) errors.push(`lines[${index}].clientLineId: expected no duplicate clientLineId`);
      seen.add(lineId);
    });
    for (const [field, key] of [['fees', 'clientFeeId'], ['shipping', 'clientShippingId']] as const) {
      const ids = new Set<string>();
      (Array.isArray(command.payload?.[field]) ? command.payload[field]! : []).forEach((item, index) => {
        const id = (item as { clientFeeId?: unknown; clientShippingId?: unknown } | null)?.[key];
        if (typeof id !== 'string') return;
        if (ids.has(id)) errors.push(`${field}[${index}].${key}: expected no duplicate ${key}`);
        ids.add(id);
      });
    }
    return errors.length ? refuse(id, 'invalid_payload', errors.join('; ')) : undefined;
  }
  // Front desk ruling #554 Q2: /info and order.create give the same answer; an exempt sale on a channel whose prices
  // include tax is refused, whatever the payload's own mode says.
  // This runs before the payload checks so an inclusive-mode payload from an inclusive-channel till gets the channel's answer.
  private exemptChannelRefusal(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>): OrderCreateResult | undefined {
    if (command.payload.clientOrderId.length > MAX_STRING) return undefined;
    if (TAX_EXEMPT_SUPPORT.taxExempt && (command.payload as { taxExempt?: unknown }).taxExempt === true && ctx.channel.pricesIncludeTax) {
      return refuse(command.id, 'tax_exempt_prices_include_tax', 'Tax exemption is unavailable on a channel whose prices include tax');
    }
  }
  // Front desk ruling #542: refuse a new exempt sale without permission, before the claim.
  private exemptPermissionRefusal(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>): OrderCreateResult | undefined {
    if ((command.payload as { taxExempt?: unknown }).taxExempt === true && !ctx.userHasPermissions([tallyPosTaxExempt.Permission])) {
      return refuse(command.id, 'forbidden', 'TallyPosTaxExempt is required to exempt a sale from tax');
    }
  }

  // ADR-038 #220 step 4: the payload's values, after the replay read and the collision lookup and before the claim:
  // an unstored invalid_payload (Front desk, matching precheckCommand).
  private valueRefusal(command: CommandEnvelope<OrderCreatePayload>): OrderCreateResult | undefined {
    const maxMoney = maxMoneyMinor(this.config.entityOptions.moneyStrategy?.moneyColumnOptions.type);
    // Ruling 17: strict per version, by path; here, not in step 1, so a stored answer always wins (#36 review).
    const errors = strictShapeErrors(command as unknown as Record<string, unknown>, command.version, TAX_EXEMPT_SUPPORT);
    errors.push(...valueRangeErrors(command.payload, maxMoney, command.version));
    errors.push(...couponPayloadErrors(command.payload, maxMoney));
    // TallyUI ADR-094: the vendored fiscal check predates cashRoundings, so it checks the goods figures.
    errors.push(...cashRoundingPayloadErrors(command.payload));
    errors.push(...taxExemptPayloadErrors(command.payload));
    errors.push(...taxExemptReasonErrors(command.payload));
    if (!errors.length && command.version >= 3) {
      // money cutover P2: display is ISO, payload at the store's precision.
      const precision = this.config.entityOptions.moneyStrategy.precision ?? 2;
      errors.push(...fiscalFiguresErrors(withoutCashRounding(withoutCoupons(command.payload), precision), { precision }));
    }
    return errors.length ? refuse(command.id, 'invalid_payload', errors.join('; ')) : undefined;
  }

  // ADR 0002 "Store configuration": the POS payment and shipping methods and a usable tax zone.
  private async setupState(ctx: RequestContext): Promise<'ok' | 'repairable' | 'refuse'> {
    const payment = await this.connection.getRepository(ctx, PaymentMethod).findOne({
      where: { code: TALLY_PAYMENT_METHOD_CODE, channels: { id: ctx.channelId } },
    });
    const shipping = await this.connection.getRepository(ctx, ShippingMethod).findOne({
      where: { code: TALLY_SHIPPING_METHOD_CODE, deletedAt: IsNull(), channels: { id: ctx.channelId } },
    });
    const customVariant = await this.connection.getRepository(ctx, ProductVariant).findOne({
      where: { sku: TALLY_CUSTOM_ITEM_SKU, deletedAt: IsNull(), channels: { id: ctx.channelId } },
    });
    const noTax = await this.connection.getRepository(ctx, TaxCategory).findOneBy({ name: TALLY_NO_TAX_CATEGORY });
    const zone = ctx.channel.defaultTaxZone;
    const rates = zone && await this.connection.getRepository(ctx, TaxRate).count({
      where: { zoneId: zone.id, enabled: true, customerGroup: IsNull() },
    });
    // Front desk ruling (A): the permanent-list configuration errors, found before any write. The
    // plugin's own checkers and handler accept every POS order; a replaced one or a missing manual handler would not.
    const checkers = (!payment || (payment.enabled && (!payment.checker || payment.checker.code === tallyPaymentChecker.code)
      && payment.handler.code === tallyPaymentHandler.code)) && (!shipping || shipping.checker.code === tallyShippingChecker.code)
      && this.config.shippingOptions.fulfillmentHandlers.some(handler => handler.code === manualFulfillmentHandler.code);
    if (!rates || !checkers) return 'refuse';
    return payment && shipping && (!zone || customVariant) && noTax ? 'ok' : 'repairable';
  }

  /**
   * Checked after the claim and before the recipe writes anything, so no event fires: store-wide setup
   * (currency, configuration, order limits) rolls the claim back; the state-dependent per-sale
   * facts (unknown_variant, underpaid) are stored on the claim. The recipe keeps the checks for races.
   */
  private async deterministicRefusal(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, codes: string[], stripe: Array<PaymentMethod | undefined>, unexplained: Unexplained[]) {
    const { lines, payments, totalMinor, currency } = command.payload;
    // TallyUI #219: store-wide setup is never stored; the caller rolls the claim back (SetupRefusal).
    if (!ctx.channel.availableCurrencyCodes.includes(currency as CurrencyCode)) {
      throw new SetupRefusal(refuse(command.id, 'unsupported_currency', `The channel does not offer ${currency}`));
    }
    // Money P2 #4 (Front desk ruling, 2026-11-23): one currency per till. The register's expected figures and the sales
    // report both count the channel's default currency, so a sale in another currency the channel offers is refused too.
    if (currency !== ctx.channel.defaultCurrencyCode) {
      throw new SetupRefusal(refuse(command.id, 'unsupported_currency',
        `The channel takes POS sales in ${ctx.channel.defaultCurrencyCode} only, not ${currency}`));
    }
    const setup = await this.setupState(ctx);
    if (setup === 'repairable') throw new RepairStoreSetup();
    if (setup === 'refuse') throw new SetupRefusal(storeConfiguration(command.id));
    // 3.2a R4: Vendure would pick either of two enabled methods coded tally-pos, as misconfigured as tally-pos disabled.
    const resolved = await this.tenderMethods.resolve(ctx, payments);
    if (resolved.shared.has(TALLY_PAYMENT_METHOD_CODE)) throw new SetupRefusal(storeConfiguration(command.id));
    for (const [index, method] of (await this.tenderMethods.stripeLegs(ctx, payments)).entries()) {
      if (method === 'unusable') throw new SetupRefusal(refuse(command.id, 'store_configuration',
        `payments[${index}].methodId: ${resolved.codes[index]} names a Stripe Terminal payment method that is disabled or shares its code with another enabled payment method in this channel; keep exactly one enabled payment method with this code`));
      stripe.push(method);
    }
    codes.push(...resolved.codes);
    // TallyUI ADR-094: the cash rounding against the channel's own rounding methods (#1370: a refusal is kept).
    const cash = cashRoundingRefusal(command.payload, resolved.codes, resolved.listed);
    if (cash) throw new SetupRefusal(refuse(command.id, cash.code, cash.message, cash.data));
    unexplained.push(...cashRoundingUnexplained(command.payload, resolved.codes, resolved.listed));
    const { orderItemsLimit, orderLineItemsLimit } = this.config.orderOptions;
    const items = lines.reduce((sum, line) => sum + line.quantity, 0);
    // Vendure's OrderLimitError conditions; POS lines stay 1:1 with order lines. The limits are store-wide
    // setup (Front desk): not stored, so the same id applies once a limit is raised.
    if (items > orderItemsLimit || lines.some(line => line.quantity > orderLineItemsLimit)) {
      throw new SetupRefusal(refuse(command.id, 'store_configuration',
        `The sale exceeds orderOptions.orderItemsLimit ${orderItemsLimit} or orderLineItemsLimit ${orderLineItemsLimit}`));
    }
    // The bridge makes Vendure's total equal totalMinor, so the payload alone decides underpaid.
    const paidMinor = payments.reduce((sum, payment) => sum + payment.amountMinor, 0);
    if (paidMinor < totalMinor) return refuse(command.id, 'underpaid', `Payments of ${paidMinor} are below the total of ${totalMinor}`);
    for (const [i, line] of lines.entries()) {
      if (line.custom) {
        if (line.custom.taxStatus === 'taxable' && !await resolveTaxCategory(ctx, this.connection, line.custom.taxClass)) {
          return refuse(command.id, 'invalid_payload', line.custom.taxClass === undefined
            ? `lines[${i}].custom.taxClass: tax_class_unknown: this store has no default tax category; mark one as default in the Dashboard (Settings → Tax categories) or send taxClass`
            : `lines[${i}].custom.taxClass: tax_class_unknown: no tax category "${line.custom.taxClass}" in this store`,
          { reason: 'tax_class_unknown', path: `lines[${i}].custom.taxClass` });
        }
        continue;
      }
      // payload-shape guarantees variantId on non-custom lines.
      if (!await this.findVariant(ctx, line.variantId!)) {
        return refuse(command.id, 'unknown_variant', `Variant ${line.variantId} is missing or disabled`);
      }
    }
    for (const field of ['fees', 'shipping'] as const) for (const [i, charge] of (command.payload[field] ?? []).entries()) {
      if (charge.taxStatus === 'taxable' && !await resolveTaxCategory(ctx, this.connection, charge.taxClass)) {
        return refuse(command.id, 'invalid_payload',
          charge.taxClass === undefined
            ? `${field}[${i}].taxClass: tax_class_unknown: this store has no default tax category; mark one as default in the Dashboard (Settings → Tax categories) or send taxClass`
            : `${field}[${i}].taxClass: tax_class_unknown: no tax category "${charge.taxClass}" in this store`,
          { reason: 'tax_class_unknown', path: `${field}[${i}].taxClass` });
      }
    }
    // 5.2a: setBillingAddress and setShippingAddress throw for a country the store does not have.
    for (const field of command.version >= 11 ? ['billing', 'shipping'] as const : []) {
      const address = saleAddresses(command.payload)?.[field];
      if (address && !await this.connection.getRepository(ctx, Country).findOneBy({ code: address.country })) {
        return refuse(command.id, 'invalid_payload', `customer.${field}.country: country_unknown: no country "${address.country}" in this store`,
          { reason: 'country_unknown', path: `customer.${field}.country` });
      }
    }
    let remaining = totalMinor;
    const amounts = [];
    for (const [index, payment] of payments.entries()) {
      const amount = Math.min(payment.amountMinor, remaining);
      remaining -= amount;
      amounts.push(amount);
      if (stripe[index] && !amount) {
        const data = { path: `payments[${index}]`, clientPaymentId: payment.clientPaymentId };
        return refuse(command.id, 'payment_unverified', `${data.path}: the payments before this Stripe Terminal payment cover the total, so its PaymentIntent would not be captured`, data);
      }
    }
    for (const index of this.stripeLockOrder(payments, stripe)) {
      const method = stripe[index]!, payment = payments[index], amount = amounts[index];
      const data = { path: `payments[${index}]`, clientPaymentId: payment.clientPaymentId };
      const handler = this.config.paymentOptions.paymentMethodHandlers.find(handler => handler.code === TALLY_STRIPE_TERMINAL_HANDLER_CODE);
      if (!handler) throw new SetupRefusal(storeConfiguration(command.id));
      const answer = await handler.createPayment(ctx, { currencyCode: currency } as Order, amount, method.handler.args, { tender: payment }, method);
      if (answer.state === 'Authorized' || answer.state === 'Settled') continue;
      if (answer.state === 'Error') throw new TransientCommandError(command.id, 'unclassified', new Error(answer.errorMessage));
      if (answer.errorMessage?.startsWith('store_configuration: ')) {
        Logger.warn(`order.create ${command.id} refused store_configuration at ${data.path}: ${answer.errorMessage.slice('store_configuration: '.length)}`, loggerCtx);
        throw new SetupRefusal(refuse(command.id, 'store_configuration', STRIPE_TERMINAL_SETUP_REFUSAL, data));
      }
      return refuse(command.id, 'payment_unverified', answer.errorMessage!.replace(/^payment_unverified: /, ''), data);
    }
    return undefined;
  }

  // #1030: the same order as resolveNeedsAdmin's PaymentIntent locks, so a resend during a rejection cannot deadlock.
  private stripeLockOrder(payments: OrderCreatePayload['payments'], stripe: Array<PaymentMethod | undefined>) {
    return payments.flatMap((payment, index) => stripe[index] ? [{ index, reference: String(payment.reference ?? '') }] : [])
      .sort((left, right) => left.reference < right.reference ? -1 : left.reference > right.reference ? 1 : left.index - right.index)
      .map(leg => leg.index);
  }

  private async capturedStripeLegs(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, stripe: Array<PaymentMethod | undefined>) {
    const { payments, currency, totalMinor } = command.payload;
    const entries = [];
    let remaining = totalMinor;
    const amounts = payments.map(payment => {
      const amountMinor = Math.min(payment.amountMinor, remaining);
      remaining -= amountMinor;
      return amountMinor;
    });
    for (const index of this.stripeLockOrder(payments, stripe)) {
      const payment = payments[index], amountMinor = amounts[index];
      const method = stripe[index];
      if (!method || !amountMinor || typeof payment.reference !== 'string') continue;
      const handler = this.config.paymentOptions.paymentMethodHandlers.find(handler => handler.code === TALLY_STRIPE_TERMINAL_HANDLER_CODE);
      const answer = await handler?.createPayment(ctx, { currencyCode: currency } as Order, amountMinor, method.handler.args, { tender: payment }, method);
      let state: 'captured' | 'held' | 'unverified';
      if (answer?.state === 'Settled') state = 'captured';
      else if (answer?.state === 'Authorized') state = 'held';
      else if (!answer || answer.state === 'Error' || (answer.state === 'Declined' && answer.errorMessage?.startsWith('store_configuration: '))) state = 'unverified';
      else continue;
      entries[index] = { path: `payments[${index}]`, clientPaymentId: payment.clientPaymentId, paymentIntentId: payment.reference, amountMinor, state };
    }
    return entries.filter(Boolean);
  }

  private async withStripeLegs(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, stripe: Array<PaymentMethod | undefined>, refusal: ReturnType<typeof refuse>) {
    const stripeLegs = await this.capturedStripeLegs(ctx, command, stripe);
    if (!stripeLegs.length) return refusal;
    const error = refusal.error!;
    let message = error.message;
    for (const { paymentIntentId, path, amountMinor, state } of stripeLegs) {
      message += `; PaymentIntent ${paymentIntentId} (${path}, ${amountMinor}) ` + (state === 'captured'
        ? 'was captured and is on no order: check it in Stripe and refund it there if no sale records it'
        : state === 'held' ? 'is held and not captured: the till may resend the sale with it; cancel it in Stripe only if the sale will not be resent'
        : 'could not be checked at Stripe: check in Stripe whether it was captured');
    }
    Logger.error(`order.create ${command.id}: ${message}`, loggerCtx);
    return { ...refusal, error: { ...error, message, data: { ...error.data, stripeLegs } } };
  }

  async findVariant(ctx: RequestContext, variantId: string) {
    const id = this.decodeId(variantId);
    // B1: a disabled or deleted product makes addItemToOrder throw EntityNotFoundError, so it is refused here.
    const variant = id === undefined ? null : await this.connection.getRepository(ctx, ProductVariant).findOne({
      where: { id, deletedAt: IsNull(), channels: { id: ctx.channelId }, product: { enabled: true, deletedAt: IsNull() } },
    });
    return variant?.enabled ? variant : undefined;
  }

  // #22 review: rows stored before Vendure normalised emails (or imported) keep their case, so match case-insensitively;
  // of several such rows the lowest id wins, so every sale picks the same one. Ruling 16: the expression and predicate
  // match the README's optional index.
  private async findByEmail(ctx: RequestContext, emailAddress: string) {
    return await this.connection.getRepository(ctx, Customer).createQueryBuilder('customer')
      .leftJoinAndSelect('customer.channels', 'channel')
      .where('LOWER(customer.emailAddress) = LOWER(:emailAddress)', { emailAddress }).andWhere('customer.deletedAt IS NULL')
      .orderBy('customer.id', 'ASC').getOne() ?? undefined;
  }

  private async recordedAnywhere(ctx: RequestContext, clientOrderId: string) {
    return !!await this.connection.getRepository(ctx, Order).count({ where: { customFields: { tallyClientOrderId: clientOrderId } } });
  }

  private existingOrder(ctx: RequestContext, clientOrderId: string) {
    return this.connection.getRepository(ctx, Order).findOne({
      where: { customFields: { tallyClientOrderId: clientOrderId }, channels: { id: ctx.channelId } },
    });
  }

  /**
   * The collision guard (Front desk refinement 2), run on the claim of a new command id: a sale this
   * channel has recorded answers `applied` only when its own command's row is `applied`, and the new
   * id is then stored as `applied` with that result's refs and warnings, so its replay is `duplicate`.
   * A row awaiting an admin answers 409, so a new id never gets round the mark. A sale recorded in
   * another channel is a stored idempotency_mismatch (review 10). Without a recorded order, undefined.
   */
  private async requeueResult(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>) {
    const { clientOrderId } = command.payload;
    const order = await this.existingOrder(ctx, clientOrderId);
    const ledger = this.connection.getRepository(ctx, TallyCommand);
    if (order) {
      // N2: Vendure also puts every order in the default channel, so the order's command row may be another channel's.
      const orderId = this.encodeId(order.id);
      const rows = await ledger.find({ where: { clientOrderId, status: In(['applied', 'needs_admin']) } });
      const source = rows.find(row => (row.result as OrderCreateResult | null)?.serverRefs?.orderId === orderId);
      // Unreachable by construction (an admin's rejection cancels the order and frees its clientOrderId): transient.
      if (!source) throw new TransientCommandError(command.id, 'unclassified', new Error(`Order ${orderId} has no applied command`));
      if (source.channelId === String(ctx.channelId)) {
        if (source.status === 'needs_admin') throw new TransientCommandError(command.id, 'needs_admin', undefined);
        const { id: _id, status: _status, ...stored } = source.result as unknown as OrderCreateResult;
        const result: OrderCreateResult = { id: command.id, status: 'applied', ...stored };
        await ledger.update(command.id, { status: 'applied', result: { ...result } });
        return result;
      }
    } else if (!await this.recordedAnywhere(ctx, clientOrderId)) {
      return undefined;
    }
    const mismatch = refuse(command.id, 'idempotency_mismatch', 'The clientOrderId is already recorded in another channel',
      { reason: 'client_order_in_other_channel' });
    await ledger.update(command.id, { status: 'rejected', result: { ...mismatch } });
    return mismatch;
  }

  // Review 2: ids cross the wire in the configured EntityIdStrategy's encoding, as the Admin API
  // gives them. An id the strategy would not have issued decodes to undefined.
  // Public for the Admin API resolver, which hands Vendure decoded ids to encode.
  decodeId(id: string): ID | undefined {
    const strategy = this.idStrategy();
    let decoded: unknown;
    try {
      decoded = strategy.decodeId(id);
    } catch {
      return undefined;
    }
    const valid = strategy.primaryKeyType === 'uuid'
      ? typeof decoded === 'string' && UUID.test(decoded)
      : Number.isSafeInteger(decoded) && (decoded as number) > 0 && (decoded as number) <= MAX_INT4;
    return valid && String(strategy.encodeId(decoded as never)) === id ? decoded as ID : undefined;
  }

  encodeId(id: ID): string {
    return String(this.idStrategy().encodeId(id as never));
  }

  // As Vendure's own IdCodecService picks it: entityOptions first, then the deprecated top level.
  private idStrategy() {
    return this.config.entityOptions.entityIdStrategy ?? this.config.entityIdStrategy;
  }

  // A delegate, so ledger.e2e.ts can prove a replay never claims (tidy B1).
  private claim(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>): Promise<OrderCreateResult | undefined> {
    return claimCommand(this.connection, ctx, command, command.payload.clientOrderId);
  }

  private clientOrderIdIndex(): string {
    this.clientOrderIdConstraint ??= this.connection.rawConnection.getMetadata(Order).uniques
      .find(unique => unique.columns.some(column => column.propertyPath === 'customFields.tallyClientOrderId'))?.name ?? '';
    return this.clientOrderIdConstraint;
  }

  // The S1 recipe (docs/spikes/s1-order-recipe.md). Its money and tax logic is unchanged; VP1 adds
  // the refused-PaymentSettled mapping, id decoding and the live-shipping-method lookup.
  private async recipe(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, progress: SaleProgress, codes: string[], stripe: Array<PaymentMethod | undefined>, unexplained: Unexplained[]): Promise<SaleOutcome> {
    const payload = command.payload;
    const exempt = (payload as { taxExempt?: unknown }).taxExempt === true;
    // ADR 0002 "Customer": a customerId unknown here is treated as absent, with a warning.
    // #43: one over CUSTOMER_ID_MAX never gets here; step 4 refuses it as invalid_payload.
    const given = payload.customer?.customerId;
    const customerId = given ? this.decodeId(given) : undefined;
    let customer = customerId !== undefined ? await this.customers.findOne(ctx, customerId) : undefined;
    const walkIn = !customer && !payload.customer?.email;
    const ignored: CustomerIgnored[] = given && !customer
      ? [{ code: 'customer_ignored', customerId: given, reason: 'unknown' }] : [];
    await this.runTestHook('beforeFirstWrite', command.id);
    if (!customer) {
      // Review: createOrUpdate matches a customer of any channel and overwrites its names, so find it the
      // same way first (and add this channel, as createOrUpdate did); create only a missing one.
      const emailAddress = normalizeEmailAddress(payload.customer?.email || WALK_IN_EMAIL);
      const customers = this.connection.getRepository(ctx, Customer);
      // Ruling 16: the walk-in's cached id, checked by primary key on every use; a deleted or changed row falls back to the lookup.
      if (walkIn && this.walkInId !== undefined) {
        const cached = await customers.findOne({ where: { id: this.walkInId }, relations: { channels: true } });
        customer = cached?.emailAddress === WALK_IN_EMAIL && !cached.deletedAt ? cached : undefined;
      }
      customer ??= await this.findByEmail(ctx, emailAddress);
      if (!customer) {
        // Ruling 14: emailAddress has no unique index, so a miss is checked again under a per-email lock held to
        // commit (bounded by the recipe's lock timeout). An existing customer, the walk-in included, never takes it.
        // VP3-4d: keyed on lower(email), as the lookup matches, since Vendure lowercases only what looks like an email.
        await customers.query('SELECT pg_advisory_xact_lock($1, hashtext(lower($2)))', [CUSTOMER_LOCK_NAMESPACE, emailAddress]);
        // #1262: above READ COMMITTED the lookup below cannot see a customer committed while this sale waited, so both sales
        // write one row and Postgres refuses the later one with 40001: a 503, and the resend finds the customer. DO NOTHING
        // would write nothing. Every level writes it, since the sale that waits may be on another server at a higher level.
        // The ids are a fixed set of 256, so the rows never pile up and hold no email; at worst two emails sharing one wait or retry.
        await this.connection.getRepository(ctx, TallyCommand).createQueryBuilder().insert()
          .values({ id: () => `'${CUSTOMER_LOCK_ROW_PREFIX}' || (hashtext(lower(:emailAddress)) & 255)`, channelId: '', fingerprint: '', status: 'lock' })
          .orUpdate(['status'], ['id']).setParameter('emailAddress', emailAddress).callListeners(false).updateEntity(false).execute();
        customer = await this.findByEmail(ctx, emailAddress);
      }
      progress.written = true; // The recipe's first write follows: nothing it raises from here is stored.
      if (!customer) {
        customer = unwrap(await this.customers.createOrUpdate(ctx, { emailAddress, firstName: '', lastName: '' }));
      } else if (!customer.channels.some(channel => idsAreEqual(channel.id, ctx.channelId))) {
        // Ruling 8: idempotent, so a concurrent sale linking the same customer waits for that commit and succeeds (no 23505).
        const junction = customers.metadata.findRelationWithPropertyPath('channels')!.junctionEntityMetadata!;
        const quote = (name: string) => customers.manager.connection.driver.escape(name);
        await customers.query(`INSERT INTO ${junction.tablePath.split('.').map(quote).join('.')} (${quote(junction.ownerColumns[0].databaseName)},
          ${quote(junction.inverseColumns[0].databaseName)}) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [customer.id, ctx.channelId]);
      }
      if (walkIn) this.walkInId = customer.id;
    }
    progress.written = true;
    // The recipe's first event is published here (a new customer's CustomerEvent comes just before it).
    let order = await this.orders.createDraft(ctx);
    progress.order = order;
    order.customer = customer;
    const reason = (payload as { taxExemptReason?: { text: string; certificateId?: string } }).taxExemptReason;
    const { cashierCheckId } = payload as { cashierCheckId?: string };
    const attribution = command.version >= 15 && cashierCheckId !== undefined
      ? await verifyCashierCheck(this.connection, ctx, { cashierCheckId, cashierRef: payload.cashierRef, createdAt: payload.createdAt }) : undefined;
    order.customFields = {
      ...order.customFields,
      tallyClientOrderId: payload.clientOrderId,
      tallySaleAt: new Date(payload.createdAt),
      tallyRegisterId: payload.registerId,
      tallySessionId: command.version >= 3 ? payload.sessionId : undefined,
      tallyCashierRef: payload.cashierRef,
      ...(attribution && 'administratorId' in attribution ? { tallyCashierAdministratorId: attribution.administratorId, tallyCashierCheckId: attribution.checkId } : {}),
      ...(command.version >= 13 && reason ? { tallyTaxExemptReason: reason.text, tallyTaxExemptCertificateId: reason.certificateId ?? null } : {}),
    };
    // The collision guard's in-progress case: another transaction still recording this sale holds
    // the unique tallyClientOrderId key. Wait on it as long as a claim waits, then answer 409.
    const orderRepository = this.connection.getRepository(ctx, Order);
    await orderRepository.query(`SET LOCAL lock_timeout = '${CLAIM_LOCK_TIMEOUT}'`);
    try {
      await orderRepository.save(order);
    } catch (error) {
      throw transientKind(error) === 'lock' ? new TransientCommandError(command.id, 'lock', error) : error;
    }
    await orderRepository.query(`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT}'`);
    // 5.2a: v11's addresses are informational. Stored on the order (never on the customer's saved addresses), and the
    // sale refused when they would move it out of the tax zone the till priced it in.
    const { billing, shipping: shippingAddress } = (command.version >= 11 && saleAddresses(payload)) || {};
    if (billing || shippingAddress) {
      const strategy = this.config.taxOptions.taxZoneStrategy;
      const zones = await this.zoneService.getAllWithMembers(ctx);
      const tillZone = await strategy.determineTaxZone(ctx, zones, ctx.channel, order);
      if (billing) order = await this.orders.setBillingAddress(ctx, order.id, toVendure(billing));
      if (shippingAddress) order = await this.orders.setShippingAddress(ctx, order.id, toVendure(shippingAddress));
      const addressZone = await strategy.determineTaxZone(ctx, zones, ctx.channel, order);
      if (!idsAreEqual(tillZone?.id, addressZone?.id)) {
        const data = { tillZone: tillZone?.name ?? null, addressZone: addressZone?.name ?? null };
        Logger.warn(`order.create ${command.id} refused tax_zone_mismatch: ${JSON.stringify({
          clientOrderId: payload.clientOrderId, version: command.version, ...data,
        })}`, loggerCtx);
        throw new SetupRefusal(refuse(command.id, 'tax_zone_mismatch',
          `The sale's address puts it in tax zone ${addressZone?.name ?? 'none'}, but the till priced it in ${tillZone?.name ?? 'none'}`, data));
      }
    }
    const { coupons } = payload as { coupons?: OrderCoupon[] };
    let promotions: Promotion[] = [];
    const invalidCoupon = (couponCode: string, storeCode: string, message: string) => {
      Logger.warn(`order.create ${command.id} refused coupon_invalid: ${JSON.stringify({
        clientOrderId: payload.clientOrderId, version: command.version, storeCode, index: coupons!.findIndex(c => c.code === couponCode),
      })}`, loggerCtx);
      return new SetupRefusal(refuse(command.id, 'coupon_invalid', message, { couponCode, storeCode }));
    };
    if (coupons?.length) {
      const requestedCodes = coupons.map(coupon => coupon.code);
      // Vendure's storefront also locks promotions before stock. Keep both sets locked through the sale.
      const lockedIds = await this.couponCodes.lockPromotions(ctx, requestedCodes);
      const resolved = await this.couponCodes.resolveCodes(ctx, requestedCodes, walkIn ? undefined : customer, lockedIds);
      if ('refusal' in resolved) throw invalidCoupon(resolved.code, resolved.storeCode, resolved.refusal);
      if ('duplicate' in resolved) throw invalidCoupon(requestedCodes[resolved.duplicate], 'duplicate', `codes[${resolved.duplicate}]: duplicate code`);
      promotions = resolved.promotions;
    }
    const requested = new Map<string, { variant: ProductVariant; quantity: number }>();
    for (const line of payload.lines) {
      if (line.custom) continue;
      // A race after the pre-claim check: the variant was disabled or removed meanwhile.
      const variant = await this.findVariant(ctx, line.variantId!);
      if (!variant) throw new BusinessRejection('unknown_variant', `Variant ${line.variantId} is missing or disabled`);
      const entry = requested.get(line.variantId!) ?? { variant, quantity: 0 };
      requested.set(line.variantId!, { variant, quantity: entry.quantity + line.quantity });
    }
    // Ruling 5: Vendure's stock writes are absolute values from unlocked reads, so a concurrent sale of the variant
    // lost its update (VP3 investigation Q2). Outside the order-save try, so a lock timeout here is a 503.
    if (requested.size) await this.lockStock(ctx, [...requested.values()].map(({ variant }) => variant.id));
    const stripeReadLimitMs = this.options.stripeReadLimitMs ?? STRIPE_READ_LIMIT_MS;
    if (requested.size) startStripeReadBudget(ctx, stripeReadLimitMs);
    // ADR 0002 "Stock": top up a shortage before addItemToOrder, which would otherwise save the
    // line at the saleable quantity, and before ArrangingPayment, which checks saleable stock again.
    const topUps: TopUp[] = [];
    const stockWarnings: CommandWarning[] = [];
    for (const [variantId, { variant, quantity }] of requested) {
      const available = await this.stockLevels.getAvailableStock(ctx, variant.id);
      const physicalShort = Math.max(0, quantity - Math.max(0, available.stockOnHand - available.stockAllocated));
      if (physicalShort > 0) stockWarnings.push({ code: 'insufficient_stock', variantId, quantity: physicalShort });
      const topUp = Math.max(0, quantity - await this.variants.getSaleableStockLevel(ctx, variant));
      if (topUp === 0) continue;
      // A copied context keeps the probe's per-request stock cache out of the real allocation after the top-up.
      const plan = await this.stockLocations.getAllocationLocations(ctx.copy(),
        new OrderLine({ productVariantId: variant.id, productVariant: variant, quantity }), quantity);
      // Vendure creates a stock location at start and falls back to the oldest, so none at all is a bug, not a pre-check.
      const location = plan.reduce((sum, entry) => sum + entry.quantity, 0) >= quantity
        ? plan[0].location : (await this.stockLocations.defaultStockLocation(ctx)) ?? pluginBug('Vendure returned no default stock location');
      await this.adjustStock(ctx, variant.id, location.id, topUp);
      const entry = { variantId: String(variant.id), stockLocationId: String(location.id), quantity: topUp };
      topUps.push(entry);
      progress.topUps.push(entry);
      if (await this.variants.getSaleableStockLevel(ctx, variant) < quantity) throw new StoreConfigurationRefusal(
        `Variant ${variantId} cannot be made saleable in this channel (no stock location the StockLocationStrategy sells from)`);
    }
    const customLines: OrderLine[] = [];
    for (const line of payload.lines) {
      if (line.custom) {
        const variant = await this.connection.getRepository(ctx, ProductVariant).findOne({
          where: { sku: TALLY_CUSTOM_ITEM_SKU, deletedAt: IsNull(), channels: { id: ctx.channelId } },
        });
        if (!variant) throw new RepairStoreSetup();
        // ADR 0005 ruling (a): OrderModifier, because addItemToOrder refuses the disabled product;
        // Vendure re-prices these lines through TallyPriceStrategy.
        const orderLine = await this.orderModifier.getOrCreateOrderLine(ctx, order, variant.id, {
          tallyUnitPrice: line.unitPriceMinor, tallyClientLineId: line.clientLineId,
          tallyPriceIncludesTax: line.taxInclusive ?? payload.pricesIncludeTax,
          tallyCustomName: line.custom.name, tallyCustomSku: line.custom.sku ?? null,
        });
        await this.orderModifier.updateOrderLineQuantity(ctx, orderLine, line.quantity, order);
        orderLine.listPrice = line.unitPriceMinor;
        orderLine.listPriceIncludesTax = line.taxInclusive ?? payload.pricesIncludeTax;
        orderLine.initialListPrice ??= line.unitPriceMinor;
        const category = line.custom.taxStatus === 'none'
          ? await this.connection.getRepository(ctx, TaxCategory).findOneByOrFail({ name: TALLY_NO_TAX_CATEGORY })
          : (await resolveTaxCategory(ctx, this.connection, line.custom.taxClass))!;
        orderLine.taxCategory = category;
        orderLine.taxCategoryId = category.id;
        customLines.push(orderLine);
        continue;
      }
      const variantId = requested.get(line.variantId!)!.variant.id;
      order = unwrap(await this.orders.addItemToOrder(ctx, order.id, variantId, line.quantity, {
        tallyUnitPrice: line.unitPriceMinor,
        tallyClientLineId: line.clientLineId,
        tallyPriceIncludesTax: line.taxInclusive ?? payload.pricesIncludeTax,
      }));
      await this.testObserver?.('addItemToOrder', ctx, order);
    }
    if (customLines.length) {
      // Product additions reload the order; retain the custom lines' prices and tax categories for this pass.
      order.lines = order.lines.map(line => customLines.find(custom => idsAreEqual(custom.id, line.id)) ?? line);
      await this.calculator.applyPriceAdjustments(ctx, order, [], customLines);
      await this.connection.getRepository(ctx, OrderLine).save(customLines);
    }
    if (exempt) {
      const category = await this.connection.getRepository(ctx, TaxCategory).findOneByOrFail({ name: TALLY_NO_TAX_CATEGORY });
      for (const line of order.lines) {
        line.taxCategory = category;
        line.taxCategoryId = category.id;
      }
      await this.calculator.applyPriceAdjustments(ctx, order, [], order.lines);
      await this.connection.getRepository(ctx, OrderLine).save(order.lines);
    }
    const shipping = await this.connection.getRepository(ctx, ShippingMethod).findOneOrFail({
      where: { code: TALLY_SHIPPING_METHOD_CODE, deletedAt: IsNull(), channels: { id: ctx.channelId } },
    });
    // ADR 0005 ruling (b): one charge prices the real ShippingLine through tally-in-store.
    if (payload.shipping?.length === 1) {
      const { clientShippingId, name, methodId, amountMinor, taxStatus, taxClass } = payload.shipping[0];
      let taxRate = 0;
      if (taxStatus === 'taxable' && !exempt) {
        const zones = await this.zoneService.getAllWithMembers(ctx);
        const zone = await this.config.taxOptions.taxZoneStrategy.determineTaxZone(ctx, zones, ctx.channel, order);
        const category = await resolveTaxCategory(ctx, this.connection, taxClass);
        taxRate = (await this.taxRateService.getApplicableTaxRate(ctx, zone!, category!)).value;
      }
      const includesTax = (payload.shipping[0] as { amountIncludesTax?: boolean }).amountIncludesTax ?? payload.pricesIncludeTax;
      order.customFields.tallyShipping = JSON.stringify({ clientShippingId, name, methodId, amountMinor, includesTax, taxRate });
      await this.connection.getRepository(ctx, Order).save(order);
    }
    order = unwrap(await this.orders.setShippingMethod(ctx, order.id, [shipping.id]));
    await this.testObserver?.('setShippingMethod', ctx, order);
    // TallyUI #286: from v4 every discountMinor is tax-exclusive, so the surcharge is net whatever the line's mode, and
    // Vendure grosses it up by the line's taxLines with its own rounding. v2/v3 send it in the line's own mode.
    const netDiscounts = command.version >= 4;
    const lineDiscounts: Record<string, string> = {};
    for (const line of payload.lines) {
      if (!(line.discountMinor! > 0)) continue;
      const orderLine = order.lines.find(item => item.customFields.tallyClientLineId === line.clientLineId) ?? pluginBug(`No order line for clientLineId ${line.clientLineId}`);
      const surcharge = await this.connection.getRepository(ctx, Surcharge).save(new Surcharge({
        order, description: 'POS discount', sku: TALLY_DISCOUNT_SKU, listPrice: -line.discountMinor!,
        listPriceIncludesTax: netDiscounts ? false : line.taxInclusive ?? payload.pricesIncludeTax,
        taxLines: orderLine.taxLines.map(({ taxRate, description }) => ({ taxRate, description })),
      }));
      order.surcharges.push(surcharge);
      lineDiscounts[String(orderLine.id)] = String(surcharge.id);
      await this.testObserver?.('surchargeSave', ctx, order);
    }
    // ADR 0005: fees are Surcharges and never discounted.
    if (payload.fees?.length) {
      const zones = await this.zoneService.getAllWithMembers(ctx);
      const zone = await this.config.taxOptions.taxZoneStrategy.determineTaxZone(ctx, zones, ctx.channel, order);
      for (const fee of payload.fees) {
        let taxLines: Surcharge['taxLines'] = [];
        if (fee.taxStatus === 'taxable' && !exempt) {
          const category = await resolveTaxCategory(ctx, this.connection, fee.taxClass);
          const rate = await this.taxRateService.getApplicableTaxRate(ctx, zone!, category!);
          taxLines = [{ taxRate: rate.value, description: rate.name }];
        }
        const surcharge = await this.connection.getRepository(ctx, Surcharge).save(new Surcharge({
          order, description: fee.name, sku: TALLY_FEE_SKU, listPrice: fee.amountMinor,
          listPriceIncludesTax: (fee as { amountIncludesTax?: boolean }).amountIncludesTax ?? payload.pricesIncludeTax, taxLines,
        }));
        order.surcharges.push(surcharge);
        await this.testObserver?.('surchargeSave', ctx, order);
      }
    }
    // calculateOrderTotals reads surcharge.price/priceWithTax; these getters compute tax
    // from taxLines. applyTaxes only visits product lines, so attach surcharges above.
    if (coupons?.length) {
      order.couponCodes = promotions.map(promotion => promotion.couponCode);
      const positions = new Map(payload.lines.map((line, index) => [line.clientLineId, index]));
      order.lines.sort((a, b) => compareVariantIds(a.productVariantId, b.productVariantId)
        || positions.get(a.customFields.tallyClientLineId!)! - positions.get(b.customFields.tallyClientLineId!)!);
    }
    order = await this.calculator.applyPriceAdjustments(ctx, order, coupons?.length ? inPriorityOrder(promotions) : []);
    if (exempt && order.totalWithTax !== order.total) {
      throw new StoreConfigurationRefusal(`Tax-exempt order ${payload.clientOrderId} would carry tax ${order.totalWithTax - order.total}: the "${TALLY_NO_TAX_CATEGORY}" tax category has a rate in this zone`);
    }
    // #911 (desk 2026-12-15): size the bridge and per-rate allowances at ISO resolution; store raw amounts.
    const F = isoResolutionFactor(this.config.entityOptions.moneyStrategy.precision ?? 2, payload.currency);
    if (coupons?.length) {
      const { invalid, fields } = couponFailures(coupons, promotions, order,
        this.taxRounding.granularity === 'per_line_items', rateToleranceMinor(payload) * F);
      if (invalid !== undefined) throw invalidCoupon(invalid, "doesn't-apply", `Coupon ${invalid} doesn't apply to this sale`);
      if (fields.length) {
        Logger.warn(`order.create ${command.id} refused total_mismatch: ${JSON.stringify({
          clientOrderId: payload.clientOrderId, version: command.version,
          fields: fields.map(({ field, tillMinor, serverMinor }) => ({
            index: coupons.findIndex(coupon => field === `coupon:${coupon.code}`), tillMinor, serverMinor,
          })),
        })}`, loggerCtx);
        throw new SetupRefusal(refuse(command.id, 'total_mismatch', "The POS coupon amounts differ from the server's", { fields }));
      }
    }
    // #495: the default tax line strategy ignores the address. This probe does not cover
    // a promotion condition that reads the address; the bridge bound holds the total.
    if ((billing || shippingAddress) && this.config.taxOptions.taxLineCalculationStrategy.constructor !== DefaultTaxLineCalculationStrategy) {
      await this.probeAddressTaxLines(ctx, command, order);
    }
    const totalWarnings: TotalWarning[] = [];
    const serverMinor = order.totalWithTax;
    // TallyUI ADR-094: the bridge reaches the goods total; the cash rounding is its own surcharge, saved below.
    const cashMinor = cashRoundingSum(payload);
    const goodsMinor = payload.totalMinor - cashMinor;
    const bridgeMinor = goodsMinor - serverMinor;
    // Money P3 #7 (Front desk ruling, 2026-11-23): a bridge over the bound is not rounding. Refused: the
    // sale rolls back with its claim, then create() keeps the refusal (#1370). A command already in the ledger replays its recorded answer before this point.
    const boundMinor = bridgeBoundMinor(order) * F;
    if (Math.abs(bridgeMinor) > boundMinor) {
      const figures = { expectedMinor: goodsMinor, serverMinor, bridgeMinor, boundMinor };
      Logger.warn(`order.create ${command.id} refused total_mismatch: ${JSON.stringify({
        clientOrderId: payload.clientOrderId, version: command.version, ...figures,
      })}`, loggerCtx);
      throw new SetupRefusal(refuse(command.id, 'total_mismatch',
        `The POS total ${goodsMinor} differs from the server's ${serverMinor} by ${bridgeMinor}, `
        + `more than the ${boundMinor} allowed for rounding`, figures));
    }
    if (bridgeMinor !== 0) {
      const bridge = await this.connection.getRepository(ctx, Surcharge).save(new Surcharge({
        order, description: 'POS rounding', sku: TALLY_ROUNDING_SKU, listPrice: bridgeMinor,
        listPriceIncludesTax: true, taxLines: [],
      }));
      order.surcharges.push(bridge);
      this.calculator.calculateOrderTotals(order);
      if (Math.abs(bridgeMinor) >= F) {
        totalWarnings.push({ code: 'total_mismatch', expectedMinor: goodsMinor, serverMinor, bridgeMinor });
      }
    }
    if (command.version >= 3) {
      const T = rateToleranceMinor(payload) * F;
      const pos = new Map<number, number>();
      const vendure = new Map<number, number>();
      for (const rate of payload.taxByRate!) {
        pos.set(rate.ratePpm, (pos.get(rate.ratePpm) ?? 0) + rate.taxMinor);
      }
      for (const rate of order.taxSummary) {
        const ratePpm = ratePpmFromPercent(rate.taxRate);
        vendure.set(ratePpm, (vendure.get(ratePpm) ?? 0) + rate.taxTotal);
      }
      for (const ratePpm of new Set([...pos.keys(), ...vendure.keys()])) {
        const expectedMinor = pos.get(ratePpm) ?? 0;
        const serverRateMinor = vendure.get(ratePpm) ?? 0;
        if (Math.abs(serverRateMinor - expectedMinor) > T) {
          totalWarnings.push({ code: 'tax_rate_mismatch', ratePpm, expectedMinor, serverMinor: serverRateMinor });
        }
      }
    }
    const figureWarnings: FiguresMismatch[] = [];
    if ((command.version as number) >= 4) {
      // #911 (desk 2026-12-15): only subtotal and tax get slack when raw precision is finer than ISO; discount stays exact.
      const slack = F > 1 ? rateToleranceMinor(payload) * F : 0;
      // TallyUI #310: per-rate rounding with any inclusive line still keeps the till's per-order figures.
      const fields: FiguresMismatch['fields'] = [];
      const { granularity } = this.taxRounding;
      const compareTax = granularity === 'per_line_items'
        || (granularity === 'per_rate_group_items' && !payload.lines.some(line => line.taxInclusive ?? payload.pricesIncludeTax));
      const serverFigures = {
        subtotalMinor: order.subTotal - bridgeMinor
          - order.surcharges.filter(surcharge => surcharge.sku === TALLY_FEE_SKU).reduce((sum, surcharge) => sum + surcharge.price, 0),
        taxMinor: (order.subTotalWithTax - order.subTotal) + (order.shippingWithTax - order.shipping),
        discountMinor: -order.surcharges.filter(surcharge => surcharge.sku === TALLY_DISCOUNT_SKU).reduce((sum, surcharge) => sum + surcharge.price, 0),
      };
      for (const field of ['subtotalMinor', 'taxMinor', 'discountMinor'] as const) {
        const tillMinor = payload[field] ?? 0, serverMinor = serverFigures[field];
        const allowance = field === 'discountMinor' ? 0 : slack;
        if ((field === 'discountMinor' || compareTax) && Math.abs(tillMinor - serverMinor) > allowance) fields.push({ field, tillMinor, serverMinor });
      }
      if (fields.length) figureWarnings.push({ code: 'figures_mismatch', fields });
    }
    if (cashMinor !== 0) {
      const cash = await this.connection.getRepository(ctx, Surcharge).save(new Surcharge({
        order, description: 'POS cash rounding', sku: TALLY_CASH_ROUNDING_SKU, listPrice: cashMinor,
        listPriceIncludesTax: true, taxLines: [],
      }));
      order.surcharges.push(cash);
      this.calculator.calculateOrderTotals(order);
      if (order.totalWithTax !== payload.totalMinor) {
        pluginBug(`Order total ${order.totalWithTax} after cash rounding ${cashMinor} is not the POS total ${payload.totalMinor}`);
      }
    }
    await this.connection.getRepository(ctx, Order).save(order);
    await this.connection.getRepository(ctx, OrderLine).save(order.lines);
    await this.connection.getRepository(ctx, ShippingLine).save(order.shippingLines);
    await this.testObserver?.('finalPass', ctx, order);
    order = unwrap(await this.orders.transitionToState(ctx, order.id, 'ArrangingPayment'));

    // ADR-039: tenders above the total are allowed; the covering tender's payment is capped.
    let remaining = payload.totalMinor;
    // 3.2a R3: a method disabled or ineligible since the till listed it falls back to tally-pos, decided before createPayment.
    const fallbacks: MethodFallback[] = [];
    const authorized: Array<{ payment: Payment; tender: TenderPayment }> = [];
    const alreadyCaptured: Parameters<typeof stripeRecordingNote>[0] = [];
    const reasons = await this.tenderMethods.fallbacks(ctx, order, codes);
    for (const [index, tender] of payload.payments.entries()) {
      if (remaining === 0) break;
      const amount = Math.min(tender.amountMinor, remaining);
      const reason = stripe[index] ? undefined : reasons.get(codes[index]);
      if (reason) fallbacks.push({ code: 'payment_method_fallback', clientPaymentId: tender.clientPaymentId, methodId: codes[index], reason });
      const method = reason ? TALLY_PAYMENT_METHOD_CODE : codes[index];
      const payment = unwrap(await this.payments.createPayment(ctx, order, amount, method, { tender }));
      // N1: the payload covers the total (pre-claim), so any Tally payment not Settled is the store's
      // configuration (a replaced handler, a missing route mark), never underpaid.
      if (stripe[index]) {
        if (payment.state === 'Authorized') authorized.push({ payment, tender });
        else if (payment.state !== 'Settled' && payment.errorMessage?.startsWith('store_configuration: ')) {
          Logger.warn(`order.create ${command.id} refused store_configuration at payments[${index}]: ${payment.errorMessage.slice('store_configuration: '.length)}`, loggerCtx);
          throw new StoreConfigurationRefusal(STRIPE_TERMINAL_SETUP_REFUSAL);
        }
        else if (payment.state !== 'Settled') throw new (payment.state === 'Error' ? StripeUnansweredRejection : BusinessRejection)('payment_unverified', payment.errorMessage ?? `Stripe Terminal payment ${tender.clientPaymentId} was not verified`);
        else alreadyCaptured.push({ paymentIntentId: payment.transactionId,
          clientFor: () => this.clientFor(stripe[index]!.handler.args.find(arg => arg.name === 'secretKey')!.value) });
      } else if (payment.state !== 'Settled') throw new StoreConfigurationRefusal();
      remaining -= amount;
    }
    order = await this.orders.findOne(ctx, order.id) ?? pluginBug(`Order ${order.id} vanished inside its own transaction`);
    progress.order = order;
    await this.testObserver?.('payments', ctx, order);
    const target = authorized.length ? 'PaymentAuthorized' : 'PaymentSettled';
    if (order.state !== target) {
      const settled = await this.orders.transitionToState(ctx, order.id, target);
      // ADR 0002 §2: `underpaid` only when the payments really are below the bridged total.
      if (isGraphQlErrorResult(settled)) {
        const paidMinor = (await this.orders.getOrderPayments(ctx, order.id))
          .filter(payment => payment.state === 'Settled' || (target === 'PaymentAuthorized' && payment.state === 'Authorized')).reduce((sum, payment) => sum + payment.amount, 0);
        if (paidMinor < order.totalWithTax) {
          throw new BusinessRejection('underpaid', `Payments of ${paidMinor} are below the total of ${order.totalWithTax}`);
        }
        // Review 13: enough payment, so look for a configuration cause first; else an unlisted ErrorResult (transient).
        if (await this.setupState(ctx) !== 'ok') throw new StoreConfigurationRefusal();
      }
      order = unwrap(settled);
    }
    // Backstop for custom strategies: every POS line must be allocated in full, exactly once.
    for (const line of order.lines.filter(line => line.customFields.tallyClientLineId)) {
      const allocations = await this.connection.getRepository(ctx, Allocation).find({ where: { orderLine: { id: line.id } } });
      if (allocations.reduce((sum, entry) => sum + entry.quantity, 0) !== line.quantity) throw new StoreConfigurationRefusal(
        `Stock allocation for POS line ${line.customFields.tallyClientLineId} did not match its quantity; a custom StockLocationStrategy or StockAllocationStrategy may allocate later than PaymentSettled or not in full`);
    }
    order.customFields.tallyPayments = JSON.stringify(payload.payments);
    order.orderPlacedAt = new Date(payload.createdAt);
    // #460: lineDiscounts is the link from each order line id to its TALLY_DISCOUNT_SKU surcharge id, which refunds read.
    // An empty map is an order with no line discounts; no lineDiscounts key at all means the order was sold before links.
    // totalMinor is the total the tender cap used (ADR-039), and the register reads it.
    const wireEntries = unexplained.map(({ paymentId, minor, maxMinor }) => ({ paymentId, minor, maxMinor }));
    const unexplainedKey = wireEntries.length ? { cashRoundingUnexplained: wireEntries } : {}; // TallyUI ADR-094: only when warned.
    const exemptKey = exempt ? { taxExempt: true as const } : {}; // #540: the stored exemption marker, TallyUI StoreOrder.taxExempt; absent on a taxed sale.
    if (command.version >= 3) {
      order.customFields.tallySnapshot = JSON.stringify({ display: payload.display, taxByRate: payload.taxByRate, lineDiscounts, totalMinor: payload.totalMinor, ...unexplainedKey, ...exemptKey });
    } else {
      order.customFields.tallySnapshot = JSON.stringify({ ...(Object.keys(lineDiscounts).length ? { lineDiscounts } : {}), totalMinor: payload.totalMinor, ...unexplainedKey, ...exemptKey });
    }
    await this.connection.getRepository(ctx, Order).save(order);
    // P2.11a: order.create 7's sale note, as Vendure's own public order note, in the sale's transaction. A replay never
    // reaches the recipe (the replay read answers it), and a rerun rolls this back with the rest, so it is written once.
    const note = (payload as OrderCreatePayload & { note?: string }).note;
    if (command.version >= 7 && note !== undefined) await this.orders.addNoteToOrder(ctx, { id: order.id, note, isPublic: true });
    const clock = tillClockAtSale(command);
    if (clock !== undefined) {
      const time = new Date(clock).toISOString().slice(0, 16).replace('T', ' ');
      await this.orders.addNoteToOrder(ctx, { id: order.id, isPublic: false,
        note: `Till clock at sale: ${time} UTC. The store did not accept this time, so the order has the time when the sale was sent again. The till's clock may have been wrong.` });
    }
    // TallyUI ADR-094: one private note for the admin, in the same transaction, so it too is written once.
    if (unexplained.length) await this.orders.addNoteToOrder(ctx, { id: order.id, isPublic: false, note: 'Cash rounding out of range: the roundings on this sale add up to '
      + unexplained.map(({ sumMinor, paymentId, lowMinor, highMinor }) => `${sumMinor} at payment ${paymentId}, outside the allowed ${lowMinor} to ${highMinor}`).join('; ')
      + ". Check this sale's payments before relying on its total." });
    // #1153: Stripe captured these before this sale, so money may have gone back already. A note only: the payment stays Settled in full.
    const stripeNote = alreadyCaptured.length ? await stripeRecordingNote(alreadyCaptured, order.currencyCode, ctx, stripeReadLimitMs) : undefined;
    if (stripeNote) {
      await this.orders.addNoteToOrder(ctx, { id: order.id, isPublic: false, note: stripeNote });
      if (stripeNote.includes(' could not be read (')) Logger.warn(`order.create ${command.id}: ${stripeNote}`, loggerCtx);
    }

    const captures: PaymentCaptureWarning[] = [];
    for (const { payment, tender } of authorized) {
      const settled = unwrap(await this.payments.settlePayment(ctx, payment.id));
      if (settled.state === 'Settled') continue;
      const refs = { clientPaymentId: tender.clientPaymentId, paymentIntentId: payment.transactionId };
      captures.push(settled.state === 'Authorized' ? { code: 'payment_capture_uncertain', ...refs }
        : { code: 'payment_capture_failed', ...refs, holdReleased: settled.metadata?.stripeHold === 'released' });
    }
    await this.runTestHook('afterCaptures', command.id);
    if (!captures.length) {
      order = await this.orders.findOne(ctx, order.id) ?? pluginBug(`Order ${order.id} vanished inside its own transaction`);
      if (order.state !== 'PaymentSettled') order = unwrap(await this.orders.transitionToState(ctx, order.id, 'PaymentSettled'));
      const fulfillment = unwrap(await this.orders.createFulfillment(ctx, {
        lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity })),
        handler: {
          code: manualFulfillmentHandler.code,
          arguments: [{ name: 'method', value: IN_STORE_COLLECTION }, { name: 'trackingCode', value: '' }],
        },
      }));
      unwrap(await this.orders.transitionFulfillmentToState(ctx, fulfillment.id, 'Delivered'));
    }
    // The take-back is the one compensating write (the amendment). It runs in a savepoint of its own:
    // if it fails, the sale stays committed, the claim stays as needs_admin, and an admin resolves it.
    let compensation: { error: unknown } | undefined;
    if (topUps.length) {
      try {
        await this.connection.withTransaction(ctx, async takeBackCtx => {
          for (const topUp of topUps) await this.adjustStock(takeBackCtx, topUp.variantId, topUp.stockLocationId, -topUp.quantity);
        });
      } catch (error) {
        compensation = { error };
      }
    }
    const warnings: NonNullable<OrderCreateResult['warnings']> = [
      ...stockWarnings, ...ignored, ...figureWarnings,
      ...totalWarnings,
      ...fallbacks, ...captures,
      ...wireEntries.map(entry => ({ code: 'cash_rounding_unexplained' as const, ...entry })),
    ];
    if (command.version >= 3 && payload.sessionId !== undefined) {
      const where = { channelId: String(ctx.channelId), id: payload.sessionId };
      if (!await this.connection.getRepository(ctx, TallyRegisterSession).existsBy(where)
        && !await this.connection.getRepository(ctx, TallyRegisterSessionAlias).existsBy(where)) {
        warnings.push({ code: 'register_session_unknown', sessionId: payload.sessionId });
      }
    }
    if (cashierCheckId !== undefined && attribution && 'refused' in attribution) {
      const warning: CashierCheckRefused = { code: 'cashier_check_refused', cashierCheckId, reason: attribution.refused };
      warnings.push(warning);
      await this.orders.addNoteToOrder(ctx, { id: order.id, isPublic: false, note: cashierCheckRefusedNote(warning, payload.cashierRef) });
    }
    const result: OrderCreateResult = {
      id: command.id, status: 'applied',
      serverRefs: { orderId: this.encodeId(order.id), displayId: order.code, totalMinor: order.totalWithTax },
      ...(warnings.length ? { warnings } : {}),
      ...(totalWarnings.length ? { totalWarnings } : {}),
    };
    await this.connection.getRepository(ctx, TallyCommand).save({
      id: command.id, channelId: String(ctx.channelId), clientOrderId: payload.clientOrderId, fingerprint: commandFingerprint(withoutTillClock(command)),
      status: compensation ? 'needs_admin' : 'applied', result: { ...result }, topUps: progress.topUps.length ? progress.topUps : null,
    });
    if (compensation) {
      const { error } = compensation;
      Logger.error(`order.create ${command.id} needs an admin: order ${result.serverRefs!.displayId} is recorded, but taking back `
        + `its stock top-up failed (${error instanceof Error ? error.message : String(error)})`, loggerCtx,
        error instanceof Error ? error.stack : undefined);
    }
    return { result, needsAdmin: !!compensation, compensationError: compensation?.error };
  }

  private async probeAddressTaxLines(ctx: RequestContext, command: CommandEnvelope<OrderCreatePayload>, order: Order) {
    const { taxZoneStrategy, taxLineCalculationStrategy } = this.config.taxOptions;
    const zone = await taxZoneStrategy.determineTaxZone(ctx, await this.zoneService.getAllWithMembers(ctx), ctx.channel, order);
    const emptied: Order = Object.defineProperties(Object.create(Object.getPrototypeOf(order)), {
      ...Object.getOwnPropertyDescriptors(order),
      shippingAddress: { value: {}, enumerable: true, writable: true, configurable: true },
      billingAddress: { value: {}, enumerable: true, writable: true, configurable: true },
    });
    for (const line of order.lines) {
      const applicableTaxRate = await this.taxRateService.getApplicableTaxRate(ctx, zone!, line.taxCategoryId);
      const args = { ctx, order, orderLine: line, applicableTaxRate };
      const withAddress = (await taxLineCalculationStrategy.calculate(args)).map(row => row.taxRate).sort((left, right) => left - right);
      let emptiedLines: Awaited<ReturnType<typeof taxLineCalculationStrategy.calculate>> | undefined;
      let error: string | undefined;
      try {
        emptiedLines = await taxLineCalculationStrategy.calculate({ ...args, order: emptied });
      } catch (thrown) {
        error = thrown instanceof Error ? thrown.message : String(thrown);
      }
      const withoutAddress = emptiedLines?.map(row => row.taxRate).sort((left, right) => left - right);
      if (withoutAddress && withAddress.length === withoutAddress.length && withAddress.every((rate, index) => rate === withoutAddress[index])) continue;
      const clientLineId = line.customFields.tallyClientLineId;
      const data = { tillZone: zone?.name ?? null, addressZone: zone?.name ?? null, cause: 'tax_lines' };
      Logger.warn(`order.create ${command.id} refused tax_zone_mismatch: ${JSON.stringify({
        clientOrderId: command.payload.clientOrderId, version: command.version, ...data, clientLineId, withAddress,
        ...(withoutAddress ? { withoutAddress } : { error }),
      })}`, loggerCtx);
      throw new SetupRefusal(refuse(command.id, 'tax_zone_mismatch',
        `The sale's address changes the tax the store's tax line strategy gives line ${clientLineId} in tax zone ${zone?.name ?? 'none'}`, data));
    }
  }

  // Locks every stock_level row of the sale's variants, in one order, so overlapping sales cannot deadlock on them.
  private async lockStock(ctx: RequestContext, ids: ID[]) {
    const levels = this.connection.getRepository(ctx, StockLevel);
    await levels.query(`SET LOCAL lock_timeout = '${STOCK_LOCK_TIMEOUT}'`);
    await levels.createQueryBuilder('level').select('level.id').where('level.productVariantId IN (:...ids)', { ids })
      .orderBy('level.productVariantId').addOrderBy('level.stockLocationId').setLock('pessimistic_write').getMany();
    await levels.query(`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT}'`);
  }

  private async adjustStock(ctx: RequestContext, variantId: ID, stockLocationId: ID, change: number) {
    // Read under the row lock: a no-op inside the recipe, the protection for resolveNeedsAdmin's take-back.
    await this.connection.getRepository(ctx, StockLevel).createQueryBuilder('level').select('level.id')
      .where({ productVariantId: variantId, stockLocationId }).setLock('pessimistic_write').getMany();
    const level = await this.stockLevels.getStockLevel(ctx, variantId, stockLocationId);
    await this.stockMovements.adjustProductVariantStock(ctx, variantId, [
      { stockLocationId, stockOnHand: level.stockOnHand + change },
    ]);
  }
}
