import { Controller, Get, Header, Inject } from '@nestjs/common';
import { Allow, ConfigService, Ctx, Permission, RequestContext, TransactionalConnection, ZoneService, idsAreEqual } from '@vendure/core';
import type { TaxZoneStrategy, Zone } from '@vendure/core';
import { tallyPosSell, tallyPosTaxExempt } from '../config/permissions';
import { TALLY_RECEIPT_EMAIL } from './receipt-email.controller';
import type { ReceiptEmailCaps } from './receipt-email.controller';
import { DisplaySignallingService } from '../service/display-signalling.service';
import type { IceServer } from '../service/display-signalling.service';
import { ADVERTISED_ORDER_CREATE_VERSIONS, COMMANDS_BODY_MAX_BYTES, MAX_DROPPED_COMMANDS, MAX_DROPPED_COMMANDS_BYTES, MAX_SHIPPING_LINES, ORDER_REFUND_VERSIONS, REGISTER_VERSIONS, TAX_EXEMPT_SUPPORT } from '../service/constants';
import { PaymentMethodsService } from '../service/payment-methods.service';
import { ShippingMethodsService, type ListedShippingMethod } from '../service/shipping-methods.service';
import { MoneyUnitsService } from '../service/money-units.service';
import type { StripeTenderMethod, TenderMethod } from '../service/payment-methods.service';
import { TALLY_PLUGIN_OPTIONS } from '../service/register.service';
import type { RegisterApprovalOptions } from '../service/register.service';
import { taxRoundingFor } from '../service/tax-rounding';
import type { TaxRounding } from '../service/tax-rounding';
import { shippingOutside, taxesByAddress, taxZoneStrategyKind, type TaxZoneStrategyKind } from '../service/tax-zone-info';
import { sessionChannelPermissions } from '../service/session-permissions';
import { StoreEpochService } from '../service/store-epoch.service';
import { configuredNativeStrategy } from '../service/cashier-check.service';

export type TallyInfo = { contracts: { 'order.create': number[]; register: number[]; 'order.refund': number[] }; taxRounding: TaxRounding;
  /** #836: changes when the store's database is replaced, e.g. the demo reset; a till that saw another epoch for this store clears its local data. */
  storeEpoch: string;
  /** #1465: the server's time when it answers, UTC, ISO 8601 with milliseconds. */ storeTime: string;
  /** 5.2a: whether the tax zone can follow the order's address, and the channel's default tax zone's country codes.
   * `strategy` names the configured strategy, and `shippingOutside` (stock address strategy only) lists the zone member codes (countries, and any province codes) that, as a shipping country code, move a sale out of the till's zone; a shipping country not listed stays in it. */
  taxZone: { byAddress: boolean; countries: string[]; strategy: TaxZoneStrategyKind; shippingOutside?: string[] };
  maxShippingLines: number;
  /** The channel's shipping methods by id, excluding the plugin's own, or `[]` when the channel has none.
   * `id` is the method's code. The till sends it back as `shipping[].methodId`, which is recorded on the order and does not price it. */
  shippingMethods: ListedShippingMethod[];
  /** 9.5: the channel's receipt name, address and phone as the admin typed them, '' when empty. The till trims them and splits the lines. */
  receiptStore: { v: 1; name: string; address: string; phone: string };
  tillClockAtSale: { v: 1 };
  lineTax: { none: boolean; classes: boolean }; device?: { name: string };
  /** TallyUI ADR-085 d7, d8: the signalling routes exist; `iceServers` only when the plugin's init option sets it. */
  customerDisplay: { v: 1; snapshot: 1; iceServers?: IceServer[] };
  /** The Tally methods by id, then the usable Stripe Terminal methods by id with their server capture block; [] keeps the till's default tiles. */
  paymentMethods: Array<TenderMethod | StripeTenderMethod>;
  /** TallyUI ADR-094: order.create accepts `cashRoundings` at every content version (docs/adr 0009). */
  cashRounding: { v: 1 };
  /** The till can price coupon codes and send them with order.create from version 6. */
  coupons: true;
  /** 10.2n: GET and POST /tally/v1/products/:id/edit exist (TallyUI ProductEdit contract). */
  productEdit: { v: 1 };
  /** TallyUI 2.10b: fees[] and shipping[] may carry amountIncludesTax. */
  chargeTaxMode: { v: 1 }; taxExempt: boolean; taxExemptReason?: 'required'; taxExemptCoupons: boolean; receiptEmail?: { v: 1 };
  /** #332: only when the plugin's `registerApproval` option is set. */
  registerApproval?: { thresholdMinor: number };
  /** #970: POST /tally/v1/register-approvals records a manager's take-over of a parked sale; a till offers one only with this. */
  parkedTakeover?: { v: 1 };
  parkedDiscard?: { v: 1 };
  terminalFind?: { v: 1 };
  /** #1012: POST /tally/v1/register-approvals accepts { sessionId, counted }; the store computes the variance. */
  registerApprovalCounted?: { v: 1 };
  /** #1102: register-approvals records { droppedCommands, droppedBy }; a till drops locally only on its 2xx record. */
  droppedCommands?: { v: 1; maxCommands: number; maxBytes: number; maxRowBytes: number };
  refundRelease?: { v: 2 };
  refundItemsLeft?: { v: 1 };
  cashierCheck?: { v: 2 };
  moneyUnits?: 'store';
  /** #487: the caller's own permissions on the active channel (a device-key till cannot read Admin `me`). */
  permissions: string[] };

/** Capability discovery (ADR 0002 §5), behind Vendure's own auth like the command route. */
@Controller('tally/v1')
export class TallyInfoController {
  // Store-wide, so the same for every channel: mapped once at bootstrap.
  private readonly taxRounding: TaxRounding;
  private readonly taxByAddress: boolean;
  private readonly strategyKind: TaxZoneStrategyKind;
  private readonly strategy: TaxZoneStrategy;

  constructor(
    private readonly configService: ConfigService, private readonly connection: TransactionalConnection, private readonly displays: DisplaySignallingService,
    @Inject(TALLY_RECEIPT_EMAIL) private readonly receiptEmail: ReceiptEmailCaps, // 12.1a: init({ receiptEmail })
    @Inject(TALLY_PLUGIN_OPTIONS) private readonly options: RegisterApprovalOptions,
    private readonly paymentMethods: PaymentMethodsService, private readonly zones: ZoneService,
    private readonly shippingMethods: ShippingMethodsService,
    private readonly storeEpoch: StoreEpochService,
    private readonly moneyUnits: MoneyUnitsService,
  ) {
    const { taxOptions, entityOptions } = configService;
    this.taxRounding = taxRoundingFor({
      orderTax: taxOptions.orderTaxCalculationStrategy,
      taxLine: taxOptions.taxLineCalculationStrategy,
      money: entityOptions.moneyStrategy,
    });
    this.taxByAddress = taxesByAddress(taxOptions.taxZoneStrategy);
    this.strategy = taxOptions.taxZoneStrategy;
    this.strategyKind = taxZoneStrategyKind(this.strategy);
  }

  @Get('info')
  @Header('Cache-Control', 'no-store')
  @Allow(tallyPosSell.Permission, Permission.CreateOrder)
  async info(@Ctx() ctx: RequestContext): Promise<TallyInfo> {
    const zones = await this.zones.getAllWithMembers(ctx);
    const taxExempt = TAX_EXEMPT_SUPPORT.taxExempt && !ctx.channel.pricesIncludeTax && ctx.userHasPermissions([tallyPosTaxExempt.Permission]);
    const advertises = await this.moneyUnits.advertises(ctx);
    const { tallyReceiptName, tallyReceiptAddress, tallyReceiptPhone } = ctx.channel.customFields;
    const info: Omit<TallyInfo, 'storeTime'> = { contracts: { 'order.create': [...ADVERTISED_ORDER_CREATE_VERSIONS], register: REGISTER_VERSIONS.filter(v => v !== 6 || advertises),
      'order.refund': [...ORDER_REFUND_VERSIONS] }, taxRounding: this.taxRounding,
      storeEpoch: await this.storeEpoch.current(ctx),
      taxZone: { byAddress: this.taxByAddress, countries: this.zoneCountries(ctx, zones), strategy: this.strategyKind,
        ...(this.strategyKind === 'address' ? { shippingOutside: await shippingOutside(ctx, this.strategy, zones, ctx.channel) } : {}) },
      maxShippingLines: MAX_SHIPPING_LINES, // ADR 0005 ruling (b): one shipping charge per order.
      shippingMethods: await this.shippingMethods.listed(ctx),
      receiptStore: { v: 1, name: tallyReceiptName ?? '', address: tallyReceiptAddress ?? '', phone: tallyReceiptPhone ?? '' },
      lineTax: { none: true, classes: true }, // v5 contract §1b: Vendure honours taxStatus none and taxClass.
      customerDisplay: this.displays.advertisement(),
      paymentMethods: [...await this.paymentMethods.listed(ctx), ...await this.paymentMethods.listedStripeTerminal(ctx)],
      cashRounding: { v: 1 }, chargeTaxMode: { v: 1 },
      productEdit: { v: 1 },
      parkedTakeover: { v: 1 }, // #970: whatever the registerApproval option says
      parkedDiscard: { v: 1 }, // U11: register-approvals records { parkedDiscard, sessionId, discardedBy }; whatever the registerApproval option says
      terminalFind: { v: 1 }, // TallyUI#2466: POST terminal/find
      registerApprovalCounted: { v: 1 }, // #1012: register-approvals accepts { sessionId, counted }; the store computes the variance
      droppedCommands: { v: 1, maxCommands: MAX_DROPPED_COMMANDS, maxBytes: MAX_DROPPED_COMMANDS_BYTES, maxRowBytes: COMMANDS_BODY_MAX_BYTES }, // #1102: whatever the registerApproval option says
      refundRelease: { v: 2 },
      refundItemsLeft: { v: 1 },
      tillClockAtSale: { v: 1 },
      // Match the exemption gate for this channel and session (#542).
      taxExempt, ...(taxExempt && TAX_EXEMPT_SUPPORT.taxExemptReason ? { taxExemptReason: TAX_EXEMPT_SUPPORT.taxExemptReason } : {}),
      taxExemptCoupons: TAX_EXEMPT_SUPPORT.taxExemptCoupons, coupons: true, permissions: sessionChannelPermissions(ctx),
    };
    const name = await this.deviceName(ctx);
    if (name !== undefined) info.device = { name };
    if (this.receiptEmail) info.receiptEmail = { v: 1 };
    const approval = this.options.registerApproval;
    if (approval) info.registerApproval = { thresholdMinor: approval.thresholdMinor };
    if (configuredNativeStrategy(this.configService.authOptions.adminAuthenticationStrategy)) info.cashierCheck = { v: 2 };
    if (advertises) info.moneyUnits = 'store';
    return { ...info, storeTime: new Date().toISOString() }; // Taken last: a time read before the awaits would be old.
  }

  // The till prices in the channel's default tax zone (connector-vendure): its country members, sorted and unique.
  private zoneCountries(ctx: RequestContext, zones: Zone[]): string[] {
    const id = ctx.channel.defaultTaxZone?.id;
    const zone = id === undefined ? undefined : zones.find(item => idsAreEqual(item.id, id));
    return [...new Set((zone?.members ?? []).filter(member => member.type === 'country').map(member => member.code))].sort();
  }

  private async deviceName(ctx: RequestContext): Promise<string | undefined> {
    if (ctx.activeUserId === undefined) return undefined;
    // Vendure gives each API key its own user, so the active user identifies the key; @vendure/core doesn't export ApiKey.
    const key = await this.connection.getRepository(ctx, 'ApiKey').findOne({
      where: { user: { id: ctx.activeUserId } }, relations: ['translations'],
    });
    if (!key) return undefined;
    const translations: Array<{ languageCode: string; name: string }> = key.translations;
    const translation = translations.find(item => item.languageCode === ctx.languageCode)
      ?? translations.find(item => item.languageCode === ctx.channel.defaultLanguageCode)
      ?? translations[0];
    return translation?.name.trim() || undefined;
  }
}
