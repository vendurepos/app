import { createRequire } from 'node:module';
import { Args, Mutation, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { Allow, ChannelService, Ctx, ID, Logger, Order, OrderService, Payment, PaymentMethod, Permission, Refund, RequestContext, RequestContextCacheService, RoleService, Transaction, TransactionalConnection, UserInputError, idsAreEqual, isGraphQlErrorResult } from '@vendure/core';
import type { CancelOrderInput, ModifyOrderInput, RefundOrderInput } from '@vendure/common/lib/generated-types';
import { IsNull, Not } from 'typeorm';
import { tallyPosResetDisplayDevice } from '../config/permissions';
import { POS_TILL_PERMISSIONS, POS_TILL_ROLE_CODE } from '../config/pos-till-role';
import { TallyCommand } from '../entities/tally-command.entity';
import { TALLY_STRIPE_TERMINAL_HANDLER_CODE } from '../service/constants';
import { DisplaySignallingService } from '../service/display-signalling.service';
import { loggerCtx, transientKind } from '../service/errors';
import { OrderCreateService } from '../service/order-create.service';
import type { OrderCreateResult } from '../service/order-create.service';
import { PendingRefundReconciler } from '../service/pending-refund-reconciler';
import { paidItemPrices, refundAbovePaid, refundItemsLeft } from '../service/refund-items-left';
import { ENTER_REFUND_AMOUNT, refundStop } from '../service/refund-precheck';
import { isTallyStripePayment } from '../service/stripe-marker';
import { isPosOrder } from './shop-api';

const { parse } = createRequire(require.resolve('@vendure/core'))('graphql') as typeof import('graphql');
const ADMIN_ORDER_LOCK_TIMEOUT = '5s';

export const adminApiSchema = parse(`
enum TallyNeedsAdminResolution {
  applied
  rejected
}

"A sale the plugin kept for an admin: its order is partly recorded and resends answer 409."
type TallyNeedsAdminCommand {
  "The order.create command id."
  id: String!
  clientOrderId: String
  "The channel the sale was made in; resolve a rejection with that channel's token."
  channelId: ID!
  orderId: ID
  orderCode: String
  createdAt: DateTime!
}

type TallyNeedsAdminResolved {
  id: String!
  status: String!
}

"A till's customer-display device in the active channel. Never carries a key, token, secret, code or check code."
type TallyDisplayDevice {
  deviceId: String!
  "Whether a device key has been issued for this id; a keyless row is a pre-migration device that has not registered yet."
  keyIssued: Boolean!
  "When a pre-migration device adopted its displays, if it did."
  adoptedAt: DateTime
  "The last till call that passed the key check, or the registration."
  lastCallAt: DateTime!
  displays: [TallyDisplayDeviceDisplay!]!
}

type TallyDisplayDeviceDisplay {
  id: String!
  name: String!
  confirmedAt: DateTime!
  lastSeenAt: DateTime
}

"What the customer paid for an item that has its own till discount."
type TallyPaidItemPrice {
  orderLineId: ID!
  "How many of the item were sold."
  quantity: Int!
  "One item with tax, before the till discount. Vendure proposes this price for a refund."
  priceWithTax: Money!
  "One item with tax, after the till discount."
  paidWithTax: Money!
}

"How many of an item of a till order can still be refunded at the till."
type TallyRefundItemsLeft {
  orderLineId: ID!
  "How many of the item order.refund still accepts. Never below 0."
  quantityLeft: Int!
  "True when dashboard refunds on several payments name the item and the count can be wrong: they paid less than they name, or one of them failed. Check the order before refunding more."
  uncertain: Boolean!
  "The line's quantity with the items added back that a dashboard refund returned to stock. Use it in place of OrderLine.quantity."
  quantity: Int!
  "The line's price with tax for that quantity, before the till's discount. Use it in place of proratedLinePriceWithTax."
  lineTotalWithTax: Money!
  "How many were cancelled in Vendure without a refund the store can match, and were not refunded since. The till cannot refund these; the dashboard can. On an order that was edited after the sale it can be too low."
  cancelled: Int!
  "How many items the line's till discount was given on. Each item left carries discount / discountQuantity of it."
  discountQuantity: Int!
  "True when the count can be one too few and the store cannot tell: a refund of the item failed after it was counted, or the order was edited after the sale. If the item was not paid back, refund it as an amount."
  refundAsAmount: Boolean!
}

extend type Query {
  tallyNeedsAdminCommands: [TallyNeedsAdminCommand!]!
  "The active channel's customer-display devices, most recent till call first. Needs TallyPosResetDisplayDevice."
  tallyDisplayDevices: [TallyDisplayDevice!]!
  "The items of a till order in the active channel that have their own till discount. Empty for any other order. Needs ReadOrder."
  tallyPaidItemPrices(orderId: ID!): [TallyPaidItemPrice!]!
  "The items of a till order in the active channel with what is left to refund. Empty for any other order. Needs ReadOrder."
  tallyRefundItemsLeft(orderId: ID!): [TallyRefundItemsLeft!]!
}

"A refund tallyReconcilePendingRefunds checked, or found at Stripe and recorded."
type TallyReconciledRefund {
  id: ID!
  "Settled, Failed or Pending after this reconcile."
  state: String!
  "Still Pending more than 45 days after it was created: check it in Stripe."
  needsAttention: Boolean!
  "False when Stripe could not be read for it this time; its state is unchanged."
  checked: Boolean!
}

extend type Mutation {
  """
  Check the order's pending Stripe Terminal refunds against Stripe, and record the refunds Stripe has on its card
  payments that Vendure does not, such as one made in the Stripe dashboard. Returns both. Moves no money. Needs UpdateOrder.
  """
  tallyReconcilePendingRefunds(orderId: ID!): [TallyReconciledRefund!]!
  tallyEnsurePosTillRole: Role!
  tallyResolveNeedsAdmin(commandId: String!, resolution: TallyNeedsAdminResolution!, note: String!): TallyNeedsAdminResolved!
  """
  Deletes the device with every display, code and pending pairing it owns in the active channel, so the id registers
  as new. DELETED when anything was deleted; NOT_DELETED when the channel has nothing under this id.
  Needs TallyPosResetDisplayDevice.
  """
  tallyResetDisplayDevice(deviceId: String!): DeletionResponse!
}
`);

/** ADR 0010 decision 2 (read): an Admin read of a Pending refund re-reads its order's Stripe payments, one after another, once per order per request. */
@Resolver('Refund')
export class TallyAdminRefundResolver {
  constructor(private connection: TransactionalConnection, private cache: RequestContextCacheService, private reconciler: PendingRefundReconciler) {}

  @ResolveField()
  async state(@Ctx() ctx: RequestContext, @Parent() refund: Refund): Promise<string> {
    if (refund.state !== 'Pending') return refund.state;
    try {
      if (this.connection.getRepository(ctx, Refund).manager.queryRunner?.isTransactionActive === true) return refund.state;
      const payment = await this.connection.getRepository(ctx, Payment).findOne({ where: { id: refund.paymentId }, relations: ['order'] });
      if (!payment?.order) return refund.state;
      if (!isTallyStripePayment(payment)) {
        const methods = await this.connection.getRepository(ctx, PaymentMethod).findBy({ code: payment.method, channels: { id: ctx.channelId } });
        if (!methods.some(method => method.handler.code === TALLY_STRIPE_TERMINAL_HANDLER_CODE)) return refund.state;
      }
      const rows = await this.cache.get(ctx, `tally-reconcile-order:${payment.order.id}`, () => this.reconciler.reconcileOrder(ctx, payment.order.id));
      return rows.find(row => idsAreEqual(row.id, refund.id))?.state ?? refund.state;
    } catch (error) {
      Logger.warn(`Could not reconcile Pending refund ${refund.id}: ${error instanceof Error ? error.message : String(error)}`, loggerCtx);
      return refund.state;
    }
  }
}

@Resolver()
export class TallyAdminResolver {
  constructor(
    private connection: TransactionalConnection, private orderCreate: OrderCreateService,
    private roles: RoleService, private channels: ChannelService, private signalling: DisplaySignallingService,
    private reconciler: PendingRefundReconciler, private orders: OrderService,
  ) {}

  // #1299, #1317, #1399: lock till and web orders before Vendure reads quantities it later writes back or pays a refund.
  // The UPDATE must be the first statement that can wait, after the first look at refund marks (ADR 0015). The
  // write takes the lock and, as #1251 in refund.service.ts, makes a waiter above READ COMMITTED fail (40001).
  private async lockOrder(ctx: RequestContext, orderId: ID) {
    const orders = this.connection.getRepository(ctx, Order);
    const [{ timeout }] = await orders.query("SELECT current_setting('lock_timeout') AS timeout");
    await orders.query(`SET LOCAL lock_timeout = '${ADMIN_ORDER_LOCK_TIMEOUT}'`);
    try {
      await orders.createQueryBuilder().update().set({ updatedAt: () => '"updatedAt"' }).where({ id: orderId }).callListeners(false).execute();
    } catch (error) {
      if (['lock', 'deadlock'].includes(transientKind(error) ?? '')) throw new UserInputError('Another change to this order is running. Nothing was saved and nothing was paid back. Reload the order and try again.');
      throw error;
    }
    await orders.query("SELECT set_config('lock_timeout', $1, true)", [timeout]);
  }

  // #1399: a refund this change recorded is rolled back with it, but the payment provider may have paid it.
  private async warnOfPaidRefund<T>(ctx: RequestContext, orderId: ID, change: () => Promise<T>): Promise<T> {
    const refunds = async () => this.connection.getRepository(ctx, Refund).findBy({ payment: { order: { id: orderId } } });
    const before = (await refunds()).map(r => String(r.id));
    try {
      return await change();
    } catch (error) {
      // StoppedChangeInterceptor answers a database error. A failed read warns too: the plugin then does not know.
      const { driverError, name } = (error ?? {}) as { driverError?: unknown; name?: unknown };
      if (driverError || name === 'QueryRunnerAlreadyReleasedError') throw error;
      if (!await refunds().then(now => now.some(r => r.state !== 'Failed' && !before.includes(String(r.id))), () => true)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      Logger.error(message, loggerCtx, error instanceof Error ? error.stack : undefined);
      throw new UserInputError(`This change was not saved, but a refund of it may already be paid. Check the payment provider first. If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. The change stopped on: ${message}`);
    }
  }

  @Transaction()
  @Mutation()
  @Allow(Permission.UpdateOrder)
  async cancelOrder(@Ctx() ctx: RequestContext, @Args() { input }: { input: CancelOrderInput }) {
    await this.lockOrder(ctx, input.orderId);
    return this.orders.cancelOrder(ctx, input);
  }

  // #1414: Vendure's refundOrder, refused before any money moves when it asks more for the items it names than the customer paid.
  // It throws because the dashboard calls a refund that comes back Failed "processed successfully", and shows an error as one.
  @Transaction()
  @Mutation()
  @Allow(Permission.UpdateOrder)
  async refundOrder(@Ctx() ctx: RequestContext, @Args() { input }: { input: RefundOrderInput }) {
    const payment = await this.connection.getRepository(ctx, Payment).findOne({
      where: { id: input.paymentId, order: { channels: { id: ctx.channelId } } }, relations: ['order'],
    });
    if (!payment) return this.orders.refundOrder(ctx, input);
    await this.reconciler.lookBeforeLock(ctx, input.paymentId);
    await this.lockOrder(ctx, payment.order.id);
    const money = (minor: number, currency: string) => this.reconciler.formatMoney(minor, this.reconciler.moneyPrecision(), currency);
    const refusal = await refundAbovePaid(this.connection, ctx, input, money)
      ?? await refundStop(this.connection, ctx, payment.order.id, [input], 'refundOrder', undefined, card => this.reconciler.tryIntentLock(ctx, card), money);
    if (refusal) throw new UserInputError(refusal);
    return this.warnOfPaidRefund(ctx, payment.order.id, () => this.orders.refundOrder(ctx, input));
  }

  @Transaction('manual')
  @Mutation()
  @Allow(Permission.UpdateOrder)
  async modifyOrder(@Ctx() ctx: RequestContext, @Args() { input }: { input: ModifyOrderInput }) {
    await this.connection.startTransaction(ctx);
    const refunds = Array.isArray(input.refunds) ? input.refunds : input.refund ? [input.refund] : [];
    if (!input.dryRun && refunds.length) await this.reconciler.lookBeforeLock(ctx, refunds[0].paymentId);
    await this.lockOrder(ctx, input.orderId);
    let amountMissing = false;
    if (!input.dryRun && refunds.length) {
      const cards = new Set<string>();
      const refusal = await refundStop(this.connection, ctx, input.orderId, refunds, 'modifyOrder', input.surcharges, card => {
        cards.add(String(card.id));
        return this.reconciler.tryIntentLock(ctx, card);
      }, (minor, currency) => this.reconciler.formatMoney(minor, this.reconciler.moneyPrecision(), currency));
      amountMissing = refusal === ENTER_REFUND_AMOUNT;
      if (refusal && !amountMissing) throw new UserInputError(refusal);
      // Without its refunds, Vendure makes a change that does not lower the price, and refuses one that does before it pays anything.
      if (amountMissing) input = { ...input, refund: undefined, refunds: undefined };
      // Stripe's answer can still stop a card refund. A lost card refund is found again at Stripe, one at the store's own gateway is not.
      else if (Array.isArray(input.refunds)) input = { ...input, refunds: refunds.slice().sort((a, b) =>
        Number(cards.has(String(b.paymentId))) - Number(cards.has(String(a.paymentId)))) };
    }
    const change = () => this.orders.modifyOrder(ctx, input);
    const result = await (!input.dryRun && refunds.length ? this.warnOfPaidRefund(ctx, input.orderId, change) : change());
    if (amountMissing && isGraphQlErrorResult(result) && result.errorCode === 'REFUND_PAYMENT_ID_MISSING_ERROR') throw new UserInputError(ENTER_REFUND_AMOUNT);
    if (input.dryRun || isGraphQlErrorResult(result)) await this.connection.rollBackTransaction(ctx);
    else await this.connection.commitOpenTransaction(ctx);
    return result;
  }

  @Mutation()
  @Allow(Permission.UpdateOrder)
  tallyReconcilePendingRefunds(@Ctx() ctx: RequestContext, @Args() { orderId }: { orderId: ID }) {
    return this.reconciler.reconcileOrder(ctx, orderId, { recordFound: true });
  }

  @Query()
  @Allow(Permission.ReadOrder)
  async tallyPaidItemPrices(@Ctx() ctx: RequestContext, @Args() { orderId }: { orderId: ID }) {
    const order = await this.connection.getRepository(ctx, Order).findOne({ where: { id: orderId, channels: { id: ctx.channelId } } });
    return order && isPosOrder(order.customFields as Parameters<typeof isPosOrder>[0]) ? paidItemPrices(this.connection, ctx, order.id) : [];
  }

  @Query()
  @Allow(Permission.ReadOrder)
  async tallyRefundItemsLeft(@Ctx() ctx: RequestContext, @Args() { orderId }: { orderId: ID }) {
    const order = await this.connection.getRepository(ctx, Order).findOne({ where: { id: orderId, channels: { id: ctx.channelId } } });
    return order && isPosOrder(order.customFields as Parameters<typeof isPosOrder>[0]) ? refundItemsLeft(this.connection, ctx, order.id) : [];
  }

  @Mutation()
  @Allow(Permission.SuperAdmin)
  async tallyEnsurePosTillRole(@Ctx() ctx: RequestContext) {
    const { items: [role] } = await this.roles.findAll(ctx, { filter: { code: { eq: POS_TILL_ROLE_CODE } } });
    const channelIds: ID[] = [];
    let totalItems: number;
    do {
      const channels = await this.channels.findAll(ctx, { skip: channelIds.length });
      channelIds.push(...channels.items.map(channel => channel.id));
      totalItems = channels.totalItems;
    } while (channelIds.length < totalItems);
    if (!role) {
      return this.roles.create(ctx, {
        code: POS_TILL_ROLE_CODE, description: 'VendurePOS till',
        permissions: POS_TILL_PERMISSIONS as Permission[], channelIds,
      });
    }
    return this.roles.update(ctx, {
      id: role.id,
      permissions: [...new Set([...role.permissions, ...POS_TILL_PERMISSIONS])] as Permission[],
      channelIds: [...new Set([...role.channels.map(channel => channel.id), ...channelIds])],
    });
  }

  @Query()
  @Allow(Permission.SuperAdmin)
  async tallyNeedsAdminCommands(@Ctx() ctx: RequestContext) {
    const rows = await this.connection.getRepository(ctx, TallyCommand).find({
      where: { status: 'needs_admin', clientOrderId: Not(IsNull()) }, order: { createdAt: 'ASC', id: 'ASC' },
    });
    return rows.map(row => {
      const result = row.result as unknown as OrderCreateResult | null;
      return {
        id: row.id, clientOrderId: row.clientOrderId, channelId: row.channelId,
        // Stored encoded (the commands API's serverRefs); the ID type encodes again, so decode first.
        orderId: (result?.serverRefs?.orderId && this.orderCreate.decodeId(result.serverRefs.orderId)) ?? null, orderCode: result?.serverRefs?.displayId ?? null,
        createdAt: row.createdAt,
      };
    });
  }

  @Mutation()
  @Allow(Permission.SuperAdmin)
  async tallyResolveNeedsAdmin(@Ctx() ctx: RequestContext, @Args() args: {
    commandId: string; resolution: 'applied' | 'rejected'; note: string;
  }) {
    if (!args.note.trim()) throw new UserInputError('A note is required to resolve a sale');
    const result = await this.orderCreate.resolveNeedsAdmin(ctx, args.commandId, args.resolution, args.note.trim());
    return { id: result.id, status: result.status };
  }

  @Query()
  @Allow(tallyPosResetDisplayDevice.Permission)
  tallyDisplayDevices(@Ctx() ctx: RequestContext) {
    return this.signalling.listDevices(ctx);
  }

  @Mutation()
  @Allow(tallyPosResetDisplayDevice.Permission)
  tallyResetDisplayDevice(@Ctx() ctx: RequestContext, @Args() { deviceId }: { deviceId: string }) {
    return this.signalling.resetDevice(ctx, deviceId);
  }
}
