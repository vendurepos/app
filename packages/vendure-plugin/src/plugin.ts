import { createRequire } from 'node:module';
import { OnApplicationBootstrap } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import {
  defaultFulfillmentProcess, defaultRefundProcess,
  SettingsStoreScopes,
  Channel, Customer, Logger, PluginCommonModule, ProcessContext, RequestContextService, TransactionalConnection, VendurePlugin,
} from '@vendure/core';
import type { CustomFieldConfig, Middleware } from '@vendure/core';
import { adminApiSchema, TallyAdminRefundResolver, TallyAdminResolver } from './api/admin-api';
import { TallyCommandsController } from './api/commands.controller';
import { TallyCouponsController } from './api/coupons.controller';
import { TallyDiscountNameResolver } from './api/discount-name';
import { TallyDisplaysController } from './api/displays.controller';
import { TallyInfoController } from './api/info.controller';
import { CashierCheckController } from './api/cashier-check.controller';
import { TALLY_RECEIPT_EMAIL, TallyReceiptEmailController, receiptEmailCaps } from './api/receipt-email.controller';
import { TallyRegistersController } from './api/registers.controller';
import { TallyReportsController } from './api/reports.controller';
import { TallyShopHistoryEntryResolver, TallyShopRefundResolver } from './api/shop-api';
import { TallyProductEditController } from './api/product-edit.controller';
import { TallyStockEditController } from './api/stock-edit.controller';
import { StoppedChangeInterceptor } from './api/stopped-change.interceptor';
import { TallyTerminalController } from './api/terminal.controller';
import { channelCustomFields, orderCustomFields, orderLineCustomFields, registerOrderIndexes } from './config/custom-fields';
import { tallyReconcilePendingRefundsTask } from './config/pending-refund-task';
import { tallyPruneAttemptsTask } from './config/attempt-prune-task';
import { tallyPosSell, tallyPosApproveVariance, tallyPosPairDisplay, tallyPosRefund, tallyPosResetDisplayDevice, tallyPosTaxExempt } from './config/permissions';
import {
  TallyPriceStrategy, TallyStockLocationStrategy, tallyPaymentChecker, tallyPaymentHandler,
  tallyFulfillmentProcess, tallyPendingRefundProcess,
  tallyShippingCalculator, tallyShippingChecker,
} from './config/strategies';
import { tallyStripeTerminalHandler } from './config/stripe-terminal-handler';
import { DISPLAY_ENTITIES } from './entities/display.entities';
import { TallyCashierCheck } from './entities/cashier-check.entity';
import { TallyTerminalLeg } from './entities/terminal-leg.entity';
import { TallyReceiptEmailWindow } from './entities/receipt-email.entities';
import { REGISTER_ENTITIES } from './entities/register.entities';
import { TallyCommand } from './entities/tally-command.entity';
import { APPROVALS_BODY_MAX_BYTES, COMMANDS_BODY_MAX_BYTES } from './service/constants';
import { CouponCodesService } from './service/coupon-codes';
import { CouponPricingService } from './service/coupon-pricing';
import {
  DisplayRefusal, DisplaySignallingService, SNAPSHOT_MAX_BYTES, TALLY_DISPLAY_OPTIONS,
} from './service/display-signalling.service';
import type { CustomerDisplayOptions } from './service/display-signalling.service';
import { loggerCtx } from './service/errors';
import { MovedOrderAddresses } from './service/moved-order-addresses';
import { OrderCreateService } from './service/order-create.service';
import { PaymentMethodsService } from './service/payment-methods.service';
import { ShippingMethodsService } from './service/shipping-methods.service';
import { PendingRefundReconciler } from './service/pending-refund-reconciler';
import { ProductEditService } from './service/product-edit.service';
import { ReceiptEmailLimits } from './service/receipt-email-limits.service';
import { RegisterApprovalService } from './service/register-approval.service';
import { CashierCheckService } from './service/cashier-check.service';
import { RegisterService, TALLY_PLUGIN_OPTIONS } from './service/register.service';
import { MoneyUnitsService } from './service/money-units.service';
import { RefundService } from './service/refund.service';
import { RefundRefusals } from './service/refund-refusals';
import { STORE_EPOCH_FIELD, STORE_EPOCH_NAMESPACE, StoreEpochService } from './service/store-epoch.service';
import { ReportService } from './service/report.service';
import { StoreSetupService } from './service/store-setup.service';
import { TallyTerminalService } from './service/terminal.service';

/** A new array: `list` plus each item it does not already hold. */
function withMissing<T>(list: T[], items: T[], same: (a: T, b: T) => boolean): T[] {
  return [...list, ...items.filter(item => !list.some(existing => same(existing, item)))];
}

/** `withMissing` for our custom fields. A store's own field of the same name stops the start unless it is private and has our type, `list`, `unique` and `readonly`:
 * the plugin would write it as its own, and a shopper could read it, an admin edit it, or a client order id be there twice (#1452, #1486). */
function withOwnFields(entity: 'Channel' | 'Order' | 'OrderLine', list: CustomFieldConfig[], own: CustomFieldConfig[]): CustomFieldConfig[] {
  for (const ours of own) for (const theirs of list.filter(field => field.name === ours.name)) {
    const { name, type } = ours;
    const flags = (['list', 'unique', 'readonly'] as const).map(key => Boolean(theirs[key]) !== Boolean(ours[key]) && `${key} ${Boolean(theirs[key])} instead of ${Boolean(ours[key])}`);
    const what = [theirs.type !== type && `type '${theirs.type}' instead of '${type}'`, theirs.public !== false && 'public not set to false', ...flags].filter(Boolean).join(' and ');
    if (what) throw new Error(`TallyPosPlugin cannot start: customFields.${entity}.${name} is a field of this plugin, but your Vendure config also declares it, with ${what}. Remove your field or give it another name.`);
  }
  return withMissing(list, own, (a, b) => a.name === b.name);
}

export { COMMANDS_BODY_MAX_BYTES } from './service/constants';
const COMMANDS_ROUTE = '/tally/v1/commands';
const APPROVALS_ROUTE = '/tally/v1/register-approvals';
const PROTOCOL_HEADER = 'X-Tally-Protocol';
const TALLY_HEADERS = [PROTOCOL_HEADER, 'X-Tally-Device-Id', 'X-Tally-Display-Token'];
const DISPLAYS_ROUTE = '/tally/v1/displays';
const DISPLAY_ROUTE = '/tally/v1/display';
// Twice the snapshot cap, so a snapshot just over it still reaches the service: too_large there, and the old one stays.
const DISPLAYS_BODY_MAX_BYTES = 2 * SNAPSHOT_MAX_BYTES;
// Ruling 16: from about this many customers, the email lookup's sequential scan is worth the README's optional index.
export const CUSTOMER_INDEX_WARN_ROWS = 50_000;
export const CUSTOMER_INDEX_SECTION = 'Optional: an index for POS customer lookups';

type Next = (error?: unknown) => void;
type Reply = { status(code: number): { json(body: unknown): void } };
type Parser = (req: unknown, res: Reply, next: Next) => void;

// The JSON parser Vendure itself uses: express is @vendure/core's dependency, so it is loaded from
// there rather than added to this package's. A body it refuses (too large, malformed) is the
// client's fault: answered here with the parser's own 4xx, never as the 500 Nest would make of it.
const jsonParser = (limit: number): Parser =>
  (createRequire(require.resolve('@vendure/core'))('express') as { json(options: { limit: number }): Parser }).json({ limit });

function commandsBodyParser(): Middleware['handler'] {
  const parse = jsonParser(COMMANDS_BODY_MAX_BYTES);
  return ((req: unknown, res: Reply, next: Next) => parse(req, res, error => {
    const status = (error as { status?: unknown } | undefined)?.status;
    if (typeof status !== 'number' || status < 400 || status >= 500) return next(error);
    // Ruling 20: a size limit is not order-specific, so never invalid_payload.
    if (status === 413 || (error as { type?: unknown }).type === 'entity.too.large') {
      return res.status(413).json({
        code: 'body_too_large', maxBytes: COMMANDS_BODY_MAX_BYTES, message: `The request body exceeds ${COMMANDS_BODY_MAX_BYTES} bytes`,
      });
    }
    res.status(status).json({ code: 'invalid_payload', message: (error as Error).message });
  })) as Middleware['handler'];
}

function approvalsBodyParser(): Middleware['handler'] {
  const parse = jsonParser(APPROVALS_BODY_MAX_BYTES);
  return ((req: unknown, res: Reply, next: Next) => parse(req, res, error => {
    const failure = error as { status?: unknown; type?: unknown } | undefined;
    if (failure?.status === 413 || failure?.type === 'entity.too.large') {
      return res.status(413).json({ code: 'drop_too_large', message: 'These till updates are too large to record in one approval.' });
    }
    next(error);
  })) as Middleware['handler'];
}

// The parser of both display route groups, the till's `displays/…` and the display's public `display/…`: a refused body is answered in the seam's shape, `too_large` or `invalid_request`.
function displaysBodyParser(): Middleware['handler'] {
  const parse = jsonParser(DISPLAYS_BODY_MAX_BYTES);
  return ((req: unknown, res: Reply, next: Next) => parse(req, res, error => {
    const status = (error as { status?: unknown } | undefined)?.status;
    if (typeof status !== 'number' || status < 400 || status >= 500) return next(error);
    const refusal = new DisplayRefusal(status === 413 ? 'too_large' : 'invalid_request');
    res.status(refusal.status).json({ code: refusal.code, message: refusal.message });
  })) as Middleware['handler'];
}

/** `receiptEmail` (12.1a): `true` or an object turns on the receipt-email route and its `/info` key; set it only with `tallyReceiptEmailHandler` installed in EmailPlugin. The object overrides the caps: `perOrder` sends per order in 30 days (default 3), `perUserPerMinute` requests per user (default 20), `perUserPerDay` sends per user (default 500) and `perChannelPerDay` sends per channel (default 1000) in 24 hours. The per-minute cap is kept in memory, per server process (#318); `perOrder` and the two daily caps are kept in the database, so they hold across restarts and server instances (#345). */
export type TallyPosPluginOptions = { customerDisplay?: CustomerDisplayOptions;
  receiptEmail?: boolean | { perOrder?: number; perUserPerMinute?: number; perUserPerDay?: number; perChannelPerDay?: number };
  /** Off by default (#332). With it set, a register v3 closure whose server cash variance, rounded half away from zero to whole currency
   * minor units, is over `thresholdMinor` (either way, in Vendure's stored money units at the store's precision) needs a manager's proof
   * from `POST /tally/v1/register-approvals`, and `/info` advertises the threshold. Do not set
   * this yet: with it set, a register opens only at v3 (#334), and TallyUI's till still opens at v1 or v2 until TallyUI/tallyui#1105 ships. */
  registerApproval?: { thresholdMinor: number };
  /** The longest time in milliseconds that a sale waits for Stripe's card reads together while it holds its stock rows (#1302).
   * 1 to 4999, default 3000: another sale of the same product fails after waiting 5000 for those rows. */
  stripeReadLimitMs?: number };

/** VendurePOS: TallyUI's order.create (ADR 0002) and register commands (ADR 0003), one Postgres transaction per command. */
@VendurePlugin({
  compatibility: '^3.6.0',
  // The Dashboard's Vite plugin resolves this next to compiled dist/plugin.js, so the build copies src/dashboard/ there.
  dashboard: './dashboard/index.tsx',
  imports: [PluginCommonModule],
  entities: [TallyCommand, ...REGISTER_ENTITIES, ...DISPLAY_ENTITIES, TallyReceiptEmailWindow, TallyCashierCheck, TallyTerminalLeg],
  controllers: [TallyInfoController, TallyCommandsController, TallyRegistersController, TallyReportsController, TallyDisplaysController, TallyReceiptEmailController,
    TallyStockEditController, TallyProductEditController, TallyCouponsController, TallyTerminalController, CashierCheckController],
  providers: [OrderCreateService, PaymentMethodsService, RegisterService, MoneyUnitsService, RegisterApprovalService, RefundService, ReportService, StoreSetupService, DisplaySignallingService, ReceiptEmailLimits,
    PendingRefundReconciler, RefundRefusals, StoreEpochService, CashierCheckService,
    CouponCodesService, CouponPricingService, TallyTerminalService, ProductEditService, ShippingMethodsService,
    { provide: APP_INTERCEPTOR, useClass: StoppedChangeInterceptor },
    { provide: TALLY_DISPLAY_OPTIONS, useFactory: () => TallyPosPlugin.options.customerDisplay ?? {} },
    { provide: TALLY_PLUGIN_OPTIONS, useFactory: () => TallyPosPlugin.options },
    { provide: TALLY_RECEIPT_EMAIL, useFactory: () => receiptEmailCaps(TallyPosPlugin.options.receiptEmail) }],
  exports: [OrderCreateService, RegisterService, RefundService, PendingRefundReconciler],
  adminApiExtensions: { schema: adminApiSchema, resolvers: [TallyAdminResolver, TallyAdminRefundResolver, TallyDiscountNameResolver] },
  shopApiExtensions: { resolvers: [TallyShopRefundResolver, TallyShopHistoryEntryResolver, TallyDiscountNameResolver] },
  // Idempotent: Vendure's starter runs runMigrations(config) and then bootstrap(config), and both
  // run this on arrays that setConfig shares with the caller's config.
  configuration: config => {
    const { subscribers = [] } = config.dbConnectionOptions;
    if (!Array.isArray(subscribers)) throw new Error('TallyPosPlugin needs dbConnectionOptions.subscribers to be an array');
    if (!subscribers.includes(MovedOrderAddresses)) {
      config.dbConnectionOptions = { ...config.dbConnectionOptions, subscribers: [...subscribers, MovedOrderAddresses] };
    }
    const byName = (a: { name: string }, b: { name: string }) => a.name === b.name;
    const byCode = (a: { code: string }, b: { code: string }) => a.code === b.code;
    config.settingsStoreFields = {
      ...config.settingsStoreFields,
      [STORE_EPOCH_NAMESPACE]: withMissing(config.settingsStoreFields?.[STORE_EPOCH_NAMESPACE] ?? [],
        [{ name: STORE_EPOCH_FIELD, scope: SettingsStoreScopes.global, readonly: true }], byName),
    };
    config.customFields.Channel = withOwnFields('Channel', config.customFields.Channel, channelCustomFields);
    config.customFields.Order = withOwnFields('Order', config.customFields.Order, orderCustomFields);
    config.customFields.OrderLine = withOwnFields('OrderLine', config.customFields.OrderLine, orderLineCustomFields);
    config.schedulerOptions.tasks = withMissing(config.schedulerOptions.tasks ?? [], [tallyReconcilePendingRefundsTask, tallyPruneAttemptsTask], (a, b) => a.id === b.id);
    config.authOptions.customPermissions = withMissing(config.authOptions.customPermissions, [tallyPosSell, tallyPosApproveVariance, tallyPosRefund, tallyPosPairDisplay, tallyPosResetDisplayDevice, tallyPosTaxExempt], (a, b) => a.Permission === b.Permission);
    registerOrderIndexes();
    const { orderOptions } = config;
    if (!(orderOptions.orderItemPriceCalculationStrategy instanceof TallyPriceStrategy)) {
      orderOptions.orderItemPriceCalculationStrategy = new TallyPriceStrategy(orderOptions.orderItemPriceCalculationStrategy);
    }
    const { catalogOptions } = config;
    if (!(catalogOptions.stockLocationStrategy instanceof TallyStockLocationStrategy)) {
      catalogOptions.stockLocationStrategy = new TallyStockLocationStrategy(catalogOptions.stockLocationStrategy);
    }
    const { paymentOptions: payment, shippingOptions: shipping } = config;
    payment.paymentMethodHandlers = withMissing(payment.paymentMethodHandlers, [tallyPaymentHandler, tallyStripeTerminalHandler], byCode);
    payment.paymentMethodEligibilityCheckers = withMissing(payment.paymentMethodEligibilityCheckers ?? [], [tallyPaymentChecker], byCode);
    payment.refundProcess = withMissing(payment.refundProcess ?? [defaultRefundProcess], [tallyPendingRefundProcess], (a, b) => a === b);
    shipping.process = withMissing(shipping.process ?? [defaultFulfillmentProcess], [tallyFulfillmentProcess], (a, b) => a === b);
    shipping.shippingEligibilityCheckers = withMissing(shipping.shippingEligibilityCheckers, [tallyShippingChecker], byCode);
    shipping.shippingCalculators = withMissing(shipping.shippingCalculators, [tallyShippingCalculator], byCode);
    const api = config.apiOptions;
    api.middleware = withMissing(api.middleware, [{ route: COMMANDS_ROUTE, handler: commandsBodyParser(), beforeListen: true },
      { route: APPROVALS_ROUTE, handler: approvalsBodyParser(), beforeListen: true },
      { route: DISPLAYS_ROUTE, handler: displaysBodyParser(), beforeListen: true },
      { route: DISPLAY_ROUTE, handler: displaysBodyParser(), beforeListen: true }],
      (a, b) => a.route === b.route);
    // A preflight carrying the X-Tally-* headers passes without auth. Vendure's default CORS reflects the
    // requested headers; a merchant's explicit allowedHeaders list gets each one added.
    const cors = api.cors;
    if (typeof cors === 'object' && cors.allowedHeaders !== undefined) {
      const headers = typeof cors.allowedHeaders === 'string' ? cors.allowedHeaders.split(',').map(h => h.trim()) : cors.allowedHeaders;
      cors.allowedHeaders = withMissing(headers, TALLY_HEADERS, (a, b) => a.toLowerCase() === b.toLowerCase());
    }
    return config;
  },
})
export class TallyPosPlugin implements OnApplicationBootstrap {
  /** What `init` was given; the plugin needs none of it. */
  static options: TallyPosPluginOptions = {};

  /** `TallyPosPlugin.init({ customerDisplay: { iceServers } })`: the ICE servers `/info` advertises (TallyUI ADR-085 d7). */
  static init(options: TallyPosPluginOptions): typeof TallyPosPlugin {
    const limit = options.stripeReadLimitMs;
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 4_999)) throw new Error(`TallyPosPlugin.init: stripeReadLimitMs must be a whole number of milliseconds from 1 to 4999, not ${String(limit)}`);
    TallyPosPlugin.options = options;
    return TallyPosPlugin;
  }

  constructor(
    private connection: TransactionalConnection,
    private contexts: RequestContextService,
    private processContext: ProcessContext,
    private storeSetup: StoreSetupService,
    private moneyUnits: MoneyUnitsService,
  ) {}

  // ADR 0002 "Store configuration" (review 9): in the server process only, every channel gets the
  // POS payment method, the in-store shipping method and the walk-in customer when it lacks them.
  // Each method is shared across channels; bootstrap and on-demand repairs use the same setup lock.
  async onApplicationBootstrap() {
    if (!this.processContext.isServer) return;
    // Contexts come from the channel token, so the channel carries the relations Vendure loads.
    for (const channel of await this.connection.rawConnection.getRepository(Channel).find({ order: { id: 'ASC' } })) {
      const ctx = await this.contexts.create({ apiType: 'admin', channelOrToken: channel.token });
      await this.connection.withTransaction(ctx, tx => this.storeSetup.ensureChannelSetup(tx));
    }
    await this.moneyUnits.logLegacyChannels().catch((error: unknown) => Logger.warn(`Money units check skipped: ${String(error)}`, loggerCtx));
    // Not awaited: the check never delays the start.
    void this.warnWithoutEmailIndex().catch((error: unknown) => Logger.debug(`Customer index check skipped: ${String(error)}`, loggerCtx));
  }

  // Ruling 16: the plugin never indexes Vendure's customer table; a large one without the optional index gets one warning.
  private async warnWithoutEmailIndex() {
    const db = this.connection.rawConnection;
    const table = db.getMetadata(Customer).tablePath;
    // The planner's estimate (pg_class.reltuples, kept by ANALYZE and autovacuum) rather than a count, so a large table
    // costs nothing here; it includes soft-deleted rows, which the unindexed lookup scans too. It is -1 before the table's
    // first ANALYZE (a restore, say): the check is skipped, and a start after autovacuum has analysed the table warns.
    const [{ rows }] = await db.query('SELECT reltuples::float8 AS rows FROM pg_class WHERE oid = $1::regclass', [table]);
    if (rows < 0) {
      Logger.debug('Customer index check skipped: the customer table has not been analysed', loggerCtx);
      return;
    }
    if (rows <= CUSTOMER_INDEX_WARN_ROWS) return;
    // Only a valid index counts: a failed CREATE INDEX CONCURRENTLY leaves an INVALID one that pg_indexes still lists.
    const indexed = await db.query(`SELECT 1 FROM pg_indexes JOIN pg_index ON indexrelid = format('%I.%I', schemaname, indexname)::regclass
      WHERE format('%I.%I', schemaname, tablename)::regclass = $1::regclass AND indisvalid
      AND indexdef LIKE '%lower(("emailAddress")%'`, [table]);
    if (indexed.length) return;
    Logger.warn(`The customer table holds about ${Math.round(rows)} rows and has no lower("emailAddress") index, so each POS sale `
      + `with an email scans it. See "${CUSTOMER_INDEX_SECTION}" in the @vendurepos/plugin README.`, loggerCtx);
  }
}
