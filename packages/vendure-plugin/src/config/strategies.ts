import {
  Allocation, Cancellation, FulfillmentLine, LanguageCode, Logger, PaymentMethodEligibilityChecker, PaymentMethodHandler,
  Order, OrderLine, Refund, Release, Sale, ShippingCalculator, ShippingEligibilityChecker, StockLevel, StockLocationService, TransactionalConnection,
  UserInputError, idsAreEqual, type ID,
} from '@vendure/core';
import { Not } from 'typeorm';
import type { RefundProcess } from '@vendure/core/dist/config/refund/refund-process';
import type { FulfillmentProcess, Injector, OrderItemPriceCalculationStrategy, Payment, PaymentMethod, ProductVariant, RequestContext, StockLocationStrategy } from '@vendure/core';
import { isPosOrder } from '../api/shop-api';
import { IN_STORE_COLLECTION, MAX_CASH_ROUNDING_INCREMENT_MINOR } from '../service/constants';
import { loggerCtx } from '../service/errors';
import { refundItemsExceeded } from '../service/refund-items-left';

export const TALLY_PAYMENT_METHOD_CODE = 'tally-pos';
export const TALLY_SHIPPING_METHOD_CODE = 'tally-in-store';

/**
 * ADR 0002 "As-sold price and tax mode": POS orders keep the till's unit price in the line's own
 * mode. Every other line, and the strategy's lifecycle, goes to the merchant's configured strategy
 * (review 7).
 */
export class TallyPriceStrategy implements OrderItemPriceCalculationStrategy {
  constructor(readonly inner: OrderItemPriceCalculationStrategy) {}

  init(injector: Injector) {
    return this.inner.init?.(injector);
  }

  destroy() {
    return this.inner.destroy?.();
  }

  calculateUnitPrice(ctx: RequestContext, variant: ProductVariant, customFields: Record<string, any>, order: Order, quantity: number) {
    if (order.customFields.tallyClientOrderId && customFields.tallyUnitPrice != null) {
      return {
        price: customFields.tallyUnitPrice,
        priceIncludesTax: customFields.tallyPriceIncludesTax,
      };
    }
    return this.inner.calculateUnitPrice(ctx, variant, customFields, order, quantity);
  }
}

// The plugin has no metrics system, so this count of stock writes made without the lock is the metric for now.
let unprotectedWrites = 0;

/** Stock writes made without the #62 finding 5 lock because Vendure called the strategy outside a transaction. */
export function unprotectedStockWrites() {
  return unprotectedWrites;
}

// #1261: For one cancel Vendure writes a Cancellation per stock location, each with the full quantity. Rows written in one
// transaction share createdAt (the database's now()): add up per location, take the largest sum, add the transactions.
// The restock of a till refund (refund.service.ts) counts with it too (#1286).
export function cancelledQuantity(rows: Cancellation[]) {
  const transactions = new Map<number, Map<ID, number>>();
  for (const { createdAt, stockLocationId, quantity } of rows) {
    const locations = transactions.get(createdAt.getTime()) ?? new Map<ID, number>();
    transactions.set(createdAt.getTime(), locations.set(stockLocationId, (locations.get(stockLocationId) ?? 0) + quantity));
  }
  return [...transactions.values()].reduce((sum, locations) => sum + Math.max(...locations.values()), 0);
}

/**
 * Every line, POS and Shop: locks the stock_level rows of the variants on the line's order before each stock write (below).
 * POS lines only (Front desk, 2026-09-29): cap Vendure 3.7.3's MultiChannel over-allocation
 * and fill its threshold under-allocation. Storefront plans are otherwise unchanged.
 */
export class TallyStockLocationStrategy implements StockLocationStrategy {
  private injector: Injector;
  constructor(readonly inner: StockLocationStrategy) {}
  init(injector: Injector) {
    this.injector = injector;
    return this.inner.init?.(injector);
  }
  destroy() { return this.inner.destroy?.(); }
  getAvailableStock(...args: Parameters<StockLocationStrategy['getAvailableStock']>) { return this.inner.getAvailableStock(...args); }
  // #715: First lock the line's order FOR NO KEY UPDATE, as a till refund and an admin rejection do. With order before
  // stock, an admin cancelOrder racing either waits instead of deadlocking. A POS sale runs its own lockStock on an
  // order created in its own transaction, which no other transaction can wait on.
  // A fulfilment of several orders locks them all first, sorted (#720, tallyFulfillmentProcess).
  // #62 finding 5 (ADR 0002): Vendure calls the for* methods in the stock writer's transaction, just before
  // StockLevelService's unlocked read-then-write. Lock the rows of every variant on the line's order there, in the POS
  // sale's order (variant, then location), so the read is locked and two orders listing A, B and B, A cannot deadlock.
  // Taken on every call, as rows already held return at once; a per-transaction marker would outlive the locks of a
  // rolled-back savepoint, or a manual-mode transaction's commit on the same query runner.
  // Outside a transaction TypeORM refuses the lock: loud, a throw in test and development, else logged and counted.
  private async lockOrderStock(path: string, ctx: RequestContext, orderLine: OrderLine) {
    const levels = this.injector.get(TransactionalConnection).getRepository(ctx, StockLevel);
    if (!levels.manager.queryRunner?.isTransactionActive) {
      unprotectedWrites += 1;
      const message = `TallyStockLocationStrategy.${path} ran outside a transaction (order line ${orderLine.id}, variant `
        + `${orderLine.productVariantId}): its stock write is unprotected (#62 finding 5); ${unprotectedWrites} so far`;
      Logger.error(message, loggerCtx);
      if (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development') throw new Error(message);
      return;
    }
    const query = levels.createQueryBuilder('level');
    const order = query.subQuery().select('self.orderId').from(OrderLine, 'self').where('self.id = :lineId').getQuery();
    await this.injector.get(TransactionalConnection).getRepository(ctx, Order).createQueryBuilder('order').select('order.id')
      .setLock('for_no_key_update').where(`order.id = ${order}`, { lineId: orderLine.id }).getOne();
    const variants = query.subQuery().select('line.productVariantId').from(OrderLine, 'line').where(`line.orderId = ${order}`).getQuery();
    await query.select('level.id').where(`level.productVariantId IN ${variants}`, { lineId: orderLine.id })
      .orWhere('level.productVariantId = :variantId', { variantId: orderLine.productVariantId })
      .orderBy('level.productVariantId').addOrderBy('level.stockLocationId').setLock('pessimistic_write').getMany();
  }
  // #1276: a line an admin added to a till order in the dashboard has no till line id, so the order's own fields decide.
  // findOneOrFail: isPosOrder takes missing fields for a till order, which must not happen to a storefront order here.
  private async isTillLine(ctx: RequestContext, orderLine: OrderLine) {
    if (orderLine.customFields?.tallyClientLineId) return true;
    const order = await this.injector.get(TransactionalConnection).getRepository(ctx, Order)
      .findOneOrFail({ where: { lines: { id: orderLine.id } } });
    return isPosOrder(order.customFields as Parameters<typeof isPosOrder>[0]);
  }
  // As #1251 in refund.service.ts: a lock alone changes nothing, so a till refund or an admin cancel waiting for it above READ
  // COMMITTED would go on with its old view (#1312, #1300). Now it fails (40001): the till sends it again, an admin tries again.
  // Written at every isolation level: the one that waits may have another.
  private async writeOrder(ctx: RequestContext, orderLine: OrderLine) {
    const connection = this.injector.get(TransactionalConnection);
    const orders = connection.getRepository(ctx, Order);
    if (!orders.manager.queryRunner?.isTransactionActive) return;
    const { order } = await connection.getRepository(ctx, OrderLine).findOneOrFail({ where: { id: orderLine.id }, relations: ['order'] });
    await orders.createQueryBuilder().update().set({ updatedAt: () => '"updatedAt"' }).where({ id: order.id }).callListeners(false).execute();
  }
  async forRelease(...args: Parameters<StockLocationStrategy['forRelease']>) {
    const [ctx, , orderLine, quantity] = args;
    await this.lockOrderStock('forRelease', ctx, orderLine);
    if (!await this.isTillLine(ctx, orderLine)) return this.inner.forRelease(...args);
    // #1275: as #1261 in forCancellation: a cancel that waited for the lock would release the same items twice, so look
    // again now. The sum is Vendure's own (cancelOrderByOrderLines; a sale is negative), not cancelledQuantity, so this
    // never refuses a cancel that Vendure alone would accept.
    const connection = this.injector.get(TransactionalConnection);
    const where = { orderLine: { id: orderLine.id } };
    const sum = (rows: Array<{ quantity: number }>) => rows.reduce((total, row) => total + row.quantity, 0);
    const left = sum(await connection.getRepository(ctx, Allocation).find({ where }))
      + sum(await connection.getRepository(ctx, Sale).find({ where })) - sum(await connection.getRepository(ctx, Release).find({ where }));
    if (quantity > left) {
      throw new UserInputError(`Order line ${orderLine.id}: ${quantity} would be released, but only ${Math.max(0, left)} of it is `
        + 'still allocated. Nothing was changed; reload the order and try again.');
    }
    return this.inner.forRelease(...args);
  }
  async forSale(...args: Parameters<StockLocationStrategy['forSale']>) {
    const [ctx, , orderLine, quantity] = args;
    await this.lockOrderStock('forSale', ctx, orderLine);
    if (!await this.isTillLine(ctx, orderLine)) return this.inner.forSale(...args);
    // #1293: as #1275 in forRelease: a fulfilment that waited for the lock would sell the same items twice, so look again
    // now. The rule is Vendure's own (requestedFulfillmentQuantityExceedsLineQuantity); this fulfilment's rows are already
    // stored. Not the sums of forRelease: a sale from two locations is recorded with the full quantity at each (#1277).
    const connection = this.injector.get(TransactionalConnection);
    const line = await connection.getRepository(ctx, OrderLine).findOneOrFail({ where: { id: orderLine.id } });
    const rows = await connection.getRepository(ctx, FulfillmentLine)
      .find({ where: { orderLineId: orderLine.id, fulfillment: { state: Not('Cancelled') } } });
    const fulfilled = rows.reduce((sum, row) => sum + row.quantity, 0);
    if (fulfilled > line.quantity) {
      throw new UserInputError(`Order line ${orderLine.id}: ${quantity} would be fulfilled, but only `
        + `${Math.max(0, line.quantity - (fulfilled - quantity))} of it is left to fulfil. Nothing was changed; reload the order and try again.`);
    }
    await this.writeOrder(ctx, orderLine);
    return this.inner.forSale(...args);
  }
  async forCancellation(...args: Parameters<StockLocationStrategy['forCancellation']>) {
    const [ctx, , orderLine, quantity] = args;
    await this.lockOrderStock('forCancellation', ctx, orderLine);
    if (!await this.isTillLine(ctx, orderLine)) return this.inner.forCancellation(...args);
    // #1261: Vendure works out the quantity before this lock, so a cancel that waited behind a till refund would put the
    // same items back twice: look again now. Throw rather than return less, because Vendure records the Cancellation with
    // the quantity it asked for, whatever this returns.
    const connection = this.injector.get(TransactionalConnection);
    const fulfilled = await connection.getRepository(ctx, FulfillmentLine).find({ where: { orderLineId: orderLine.id } });
    const cancelled = await connection.getRepository(ctx, Cancellation).find({ where: { orderLine: { id: orderLine.id } } });
    const left = fulfilled.reduce((sum, item) => sum + item.quantity, 0) - cancelledQuantity(cancelled);
    if (quantity > left) {
      throw new UserInputError(`Order line ${orderLine.id}: ${quantity} would go back into stock, but only ${Math.max(0, left)} of it is `
        + 'still out. Nothing was changed; reload the order. If a fulfilment cannot be cancelled, cancel the order instead.');
    }
    await this.writeOrder(ctx, orderLine);
    return this.inner.forCancellation(...args);
  }
  async forAllocation(...args: Parameters<StockLocationStrategy['forAllocation']>) {
    const [ctx, stockLocations, orderLine, quantity] = args;
    await this.lockOrderStock('forAllocation', ctx, orderLine);
    if (!orderLine.customFields?.tallyClientLineId) return this.inner.forAllocation(...args);
    // Re-read stock levels for each POS line of the same variant while retaining the transaction.
    const plan = await this.inner.forAllocation(ctx.copy(), stockLocations, orderLine, quantity);
    let sum = 0;
    const capped = plan.flatMap(entry => {
      const kept = Math.min(entry.quantity, quantity - sum);
      sum += kept;
      return kept > 0 ? [{ location: entry.location, quantity: kept }] : [];
    });
    if (sum < quantity) {
      const location = await this.injector.get(StockLocationService).defaultStockLocation(ctx);
      const entry = capped.find(item => idsAreEqual(item.location.id, location.id));
      if (entry) entry.quantity += quantity - sum;
      else capped.push({ location, quantity: quantity - sum });
    }
    return capped;
  }
}

// VP2 (the handler guard): the command route marks its context. RequestContext.copy() copies own
// symbol properties, so the mark survives Vendure's transaction copies of the context.
const TALLY_ROUTE = Symbol('vendurepos.tallyCommandRoute');

/** Marks a context as the command route's own; OrderCreateService carries the mark into its contexts. */
export function markTallyRoute(ctx: RequestContext): RequestContext {
  (ctx as unknown as Record<symbol, boolean>)[TALLY_ROUTE] = true;
  return ctx;
}

export function isTallyRoute(ctx: RequestContext): boolean {
  return (ctx as unknown as Record<symbol, boolean>)[TALLY_ROUTE] === true;
}

/** ADR 0007 decision 6: the till refund RefundService is applying, read by the tally-pos handler's createRefund.
 * lines are the line quantities on the Refund being created ([] after the command's first Refund); kept as metadata in case Vendure drops RefundOrderInput.lines.
 * cashRoundingMinor is the TallyUI ADR-094 cash rounding the command returns, on its first Refund only (0 or absent on the rest).
 */
export type TallyRefundContext = {
  cashierAdministratorId?: string; cashierCheckId?: string;
  clientRefundId: string; registerId: string; sessionId: string; cashierRef?: string; destination: 'original_method' | 'cash';
  lines: Array<{ orderLineId: string; quantity: number }>;
  cashRoundingMinor?: number;
  roundingMinor?: number;
};
const TALLY_REFUND = Symbol('vendurepos.tallyRefund');

export function withTallyRefund(ctx: RequestContext, refund: TallyRefundContext): RequestContext {
  (ctx as unknown as Record<symbol, TallyRefundContext>)[TALLY_REFUND] = refund;
  return ctx;
}

export function tallyRefundOf(ctx: RequestContext): TallyRefundContext | undefined {
  return (ctx as unknown as Record<symbol, TallyRefundContext | undefined>)[TALLY_REFUND];
}

/** The method a refund leaves the till by: cash for a cash refund, else the payment's own tender method. */
export function tallyRefundMethod(destination: TallyRefundContext['destination'], payment: Payment): string {
  if (destination === 'cash') return 'cash';
  const method = payment.metadata?.tender?.method;
  return typeof method === 'string' && method.length > 0 ? method : TALLY_PAYMENT_METHOD_CODE;
}

export function tallyRefundMetadata(ctx: RequestContext, payment: Payment): Record<string, unknown> | undefined {
  const refund = tallyRefundOf(ctx);
  if (!isTallyRoute(ctx) || !refund) return undefined;
  const { clientRefundId, registerId, sessionId, cashierRef, destination, lines, cashRoundingMinor, roundingMinor } = refund;
  return {
    tallyClientRefundId: clientRefundId, tallyRegisterId: registerId, tallySessionId: sessionId,
    ...(cashierRef ? { tallyCashierRef: cashierRef } : {}),
    ...(refund.cashierAdministratorId !== undefined ? { cashierAdministratorId: refund.cashierAdministratorId } : {}),
    ...(refund.cashierCheckId !== undefined ? { cashierCheckId: refund.cashierCheckId } : {}),
    tallyDestination: destination, tallyMethod: tallyRefundMethod(destination, payment),
    tallyLines: lines,
    // TallyUI ADR-094: the only record of the cash rounding a refund returned, read by the v4 sales report.
    ...(typeof cashRoundingMinor === 'number' && cashRoundingMinor !== 0 ? { tallyCashRoundingMinor: cashRoundingMinor } : {}),
    // #578: the bridge + cash rounding this refund returned, so the order's rounding goes back once.
    ...(typeof roundingMinor === 'number' && roundingMinor !== 0 ? { tallyRoundingMinor: roundingMinor } : {}),
  };
}

let paymentConnection: TransactionalConnection;

// ADR 0002 "Closed to the storefront": only the command route, never another plugin's REST
// controller with the same apiType 'custom'.
export const tallyPaymentHandler = new PaymentMethodHandler({
  code: TALLY_PAYMENT_METHOD_CODE,
  description: [{ languageCode: LanguageCode.en, value: 'Tally POS tender' }],
  // 3.2a Q3: the till tile's kind. A method stored before this arg existed has no value, read as `other` (tenderKind).
  args: { tender: { type: 'string', required: false, defaultValue: 'other', ui: { component: 'select-form-input', options: [
    { value: 'cash', label: [{ languageCode: LanguageCode.en, value: 'Cash' }] },
    { value: 'card', label: [{ languageCode: LanguageCode.en, value: 'Card' }] },
    { value: 'other', label: [{ languageCode: LanguageCode.en, value: 'Other' }] },
  ] } },
  // TallyUI ADR-094: a cash method's rounding (cashRoundingOf). A method stored before these args existed has none.
  roundingIncrement: { type: 'int', required: false, defaultValue: 1,
    label: [{ languageCode: LanguageCode.en, value: 'Cash rounding increment' }],
    description: [{ languageCode: LanguageCode.en, value: 'The cash rounding increment in minor units, used only when tender is Cash. 1 means no rounding.' }] },
  roundingMode: { type: 'string', required: false, defaultValue: 'nearest', ui: { component: 'select-form-input', options: [
    { value: 'nearest', label: [{ languageCode: LanguageCode.en, value: 'Nearest (half up)' }] },
    { value: 'up', label: [{ languageCode: LanguageCode.en, value: 'Up' }] },
    { value: 'down', label: [{ languageCode: LanguageCode.en, value: 'Down' }] },
  ] } } },
  // 3.2a: the handler serves every Tally method, so the decline names none.
  createPayment: (ctx, order, amount, args, metadata) => ctx.apiType === 'custom' && isTallyRoute(ctx)
    ? { amount, state: 'Settled', metadata }
    : { amount, state: 'Declined', errorMessage: 'Tally POS tender is only available to the POS route', metadata },
  settlePayment: () => ({ success: true }),
  init(injector) {
    paymentConnection = injector.get(TransactionalConnection);
  },
  // ADR 0007 decision 6: a till refund settles as is; RefundService holds the order and has re-read its refunds.
  // #1263: Vendure read any other refund's remainder without a lock, so check it again here under the order's lock.
  // Failed, not a throw: a throw would roll back the record of a card leg Stripe already refunded in this mutation.
  // Never wait for the lock: this mutation can hold a PaymentIntent lock that the till, holding the order, waits for (ADR 0010 decision 1).
  createRefund: async (ctx, input, amount, order, payment) => {
    const metadata = tallyRefundMetadata(ctx, payment);
    if (metadata) return { state: 'Settled', metadata };
    const failed = (tallyRefundError: string) => ({ state: 'Failed' as const, metadata: { tallyRefundError } });
    // #1278: no lock needed; a cancel at the same moment counts as made after the refund, which Vendure allows.
    if (payment.state !== 'Settled') return failed(`refund_payment_not_settled: this payment is ${payment.state}; nothing was refunded on this payment. Reload the order and check its other payments`);
    const orders = paymentConnection.getRepository(ctx, Order);
    if (orders.manager.queryRunner?.isTransactionActive) {
      const locked = await orders.createQueryBuilder('order').select('order.id').setLock('for_no_key_update').setOnLocked('skip_locked')
        .where('order.id = :id', { id: order.id }).getOne();
      if (!locked) return failed('refund_order_busy: another refund or change of this order was in progress; nothing was refunded on this payment. Reload the order and check the refunds of all its payments. Only if the customer is still owed money, refund what is owed, at most the amount of this refund, from this payment or, if it has too little left, from another payment of the order. Set the refund total by hand if the total shown is not what is owed or the items can no longer be chosen');
      // #1251: change the row, so a till refund waiting above READ COMMITTED fails (40001) and is sent again instead of missing this refund.
      await orders.createQueryBuilder().update().set({ updatedAt: () => '"updatedAt"' }).where({ id: locked.id }).callListeners(false).execute();
    }
    const refunds = await paymentConnection.getRepository(ctx, Refund).find({ where: { paymentId: payment.id } });
    const total = refunds.filter(refund => refund.state !== 'Failed').reduce((sum, refund) => sum + refund.total, 0) + amount;
    if (total > payment.amount) {
      return failed(`refund_exceeds_payment: refund ${amount} would take this payment's refunds to ${total}, above its ${payment.amount}; nothing was refunded on this payment. Reload the order and check the refunds of all its payments`);
    }
    const exceeded = await refundItemsExceeded(paymentConnection, ctx, payment, order.id, input.lines, amount);
    return exceeded ? failed(exceeded) : { state: 'Settled' };
  },
});

let fulfillmentConnection: TransactionalConnection;

// #720: A fulfilment can span several orders. Vendure writes their stock order by order in onTransitionEnd.
// Lock every order first, sorted by id, so lockOrderStock cannot take a second order after the first one's stock
// and deadlock with a till refund. Two multi-order fulfilments now queue on the orders instead of deadlocking.
export const tallyFulfillmentProcess: FulfillmentProcess<never> = {
  init(injector) {
    fulfillmentConnection = injector.get(TransactionalConnection);
  },
  async onTransitionStart(fromState, toState, { ctx, orders }) {
    if (!(toState === 'Cancelled' || (fromState === 'Created' && toState === 'Pending'))) return;
    const repository = fulfillmentConnection.getRepository(ctx, Order);
    if (!repository.manager.queryRunner?.isTransactionActive) return;
    await repository.createQueryBuilder('order').select('order.id').where('order.id IN (:...ids)', { ids: orders.map(order => order.id) })
      .orderBy('order.id').setLock('for_no_key_update').getMany();
  },
};

let refundConnection: TransactionalConnection;

/** #598: a refund a card processor has ordered but not yet paid out stays Pending; Vendure's default process refuses Pending → Pending. */
export const tallyPendingRefundProcess: RefundProcess<'Pending'> = {
  transitions: { Pending: { to: ['Pending'] }, Failed: { to: ['Settled', 'Pending'] } },
  init(injector: Injector) {
    refundConnection = injector.get(TransactionalConnection);
  },
  /** app#615 item 6: Vendure's settleRefund reads without a lock, so re-read under one and refuse if the state has moved on. */
  async onTransitionStart(fromState, toState, { ctx, refund }) {
    if (refund.id === undefined) return true;
    const refunds = refundConnection.getRepository(ctx, Refund);
    const row = await refunds.findOne({
      where: { id: refund.id }, select: ['id', 'state', 'metadata'],
      lock: refunds.manager.queryRunner?.isTransactionActive === true ? { mode: 'pessimistic_write' } : undefined,
    });
    if (!row) return true;
    if (row.state !== fromState) return `Refund ${refund.id} is ${row.state} now, not ${fromState}; reload the order before changing it`;
    if (fromState === 'Failed') {
      const { stripeRefundStatus } = row.metadata ?? {};
      if (typeof row.metadata?.tallyLateAdoptionAt !== 'string' || typeof row.metadata.tallyRefundKey !== 'string' ||
        !(toState === 'Settled' && stripeRefundStatus === 'succeeded' || toState === 'Pending' && ['pending', 'requires_action'].includes(stripeRefundStatus))) {
        return `Refund ${refund.id} is Failed; only a card refund Stripe lists late under its key can leave Failed`;
      }
    }
    // #661: Vendure saves the entity it loaded before this locked read; keep the metadata a reconcile committed meanwhile.
    refund.metadata = row.metadata;
    return true;
  },
};

/** 3.2a: a Tally method is any PaymentMethod on the plugin's handler, enabled or not. */
export function isTallyMethod(paymentMethod: Pick<PaymentMethod, 'handler'>): boolean {
  return paymentMethod.handler.code === TALLY_PAYMENT_METHOD_CODE;
}

/** 3.2a Q3: the method's `tender` arg; absent or unknown is `other`. */
export function tenderKind(paymentMethod: Pick<PaymentMethod, 'handler'>): 'cash' | 'card' | 'other' {
  const value = paymentMethod.handler.args.find(arg => arg.name === 'tender')?.value;
  return value === 'cash' || value === 'card' ? value : 'other';
}

export type CashRoundingMode = 'nearest' | 'up' | 'down';
export type CashRounding = { incrementMinor: number; mode: CashRoundingMode };

/**
 * TallyUI ADR-094: a cash method's rounding, or null when the method is not cash or its increment is unusable.
 * The plugin re-derives every cash rounding from this, never the till's figure.
 */
export function cashRoundingOf(paymentMethod: Pick<PaymentMethod, 'handler'>): CashRounding | null {
  if (tenderKind(paymentMethod) !== 'cash') return null;
  const arg = (name: string) => paymentMethod.handler.args.find(stored => stored.name === name)?.value;
  const increment = arg('roundingIncrement');
  if (increment === undefined || !/^[0-9]+$/.test(increment)) return null;
  const incrementMinor = Number(increment);
  if (!Number.isInteger(incrementMinor) || incrementMinor < 2 || incrementMinor > MAX_CASH_ROUNDING_INCREMENT_MINOR) return null;
  const mode = arg('roundingMode');
  return { incrementMinor, mode: mode === 'up' || mode === 'down' || mode === 'nearest' ? mode : 'nearest' };
}

export const tallyPaymentChecker = new PaymentMethodEligibilityChecker({
  code: TALLY_PAYMENT_METHOD_CODE,
  description: [{ languageCode: LanguageCode.en, value: 'Tally POS orders' }],
  args: {},
  check: (ctx, order) => !!order.customFields.tallyClientOrderId,
});

export const tallyShippingChecker = new ShippingEligibilityChecker({
  code: TALLY_SHIPPING_METHOD_CODE,
  description: [{ languageCode: LanguageCode.en, value: 'Tally POS orders' }],
  args: {},
  check: (ctx, order) => !!order.customFields.tallyClientOrderId,
});

export const tallyShippingCalculator = new ShippingCalculator({
  code: TALLY_SHIPPING_METHOD_CODE,
  description: [{ languageCode: LanguageCode.en, value: IN_STORE_COLLECTION }],
  args: {},
  calculate: (ctx, order) => {
    try {
      const shipping = typeof order.customFields.tallyShipping === 'string' ? JSON.parse(order.customFields.tallyShipping) : undefined;
      if (typeof shipping?.amountMinor === 'number' && typeof shipping.includesTax === 'boolean' && typeof shipping.taxRate === 'number') {
        return { price: shipping.amountMinor, priceIncludesTax: shipping.includesTax, taxRate: shipping.taxRate };
      }
    } catch { /* A malformed custom field retains the zero shipping price. */ }
    return { price: 0, priceIncludesTax: false, taxRate: 0 };
  },
});
