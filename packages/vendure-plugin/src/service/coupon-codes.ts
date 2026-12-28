import { Injectable } from '@nestjs/common';
import {
  ConfigService, Customer, Logger, Promotion, PromotionItemAction, PromotionLineAction, PromotionOrderAction,
  PromotionService, PromotionShippingAction, RequestContext, TransactionalConnection, TranslatorService,
} from '@vendure/core';
import { BusinessRejection, loggerCtx } from './errors';

// Unknown code counts are per server process and restart with it. Keep only the most recent 1000 sessions by first attempt.
const MAX_UNKNOWN_CODE_SESSIONS = 1000;

const refusalTexts = {
  invalid: (code: string) => `Coupon ${code} isn't valid`,
  'used-up': (code: string) => `Coupon ${code} has been used up`,
  'customer-used': (code: string) => `This customer has already used coupon ${code}`,
  ambiguous: (code: string) => `Coupon ${code} matches more than one promotion; the store must fix it`,
  shipping: (code: string) => `Coupon ${code} discounts shipping, which the till can't apply`,
  mixed: (code: string) => `Coupon ${code} combines item and order discounts, which the till can't apply`,
  'side-effects': (code: string) => `Coupon ${code} adds items to the order, which the till can't apply`,
  "doesn't-apply": (code: string) => `Coupon ${code} doesn't apply to this sale`,
  exceed: (code: string) => `Coupon ${code} and the line's discount together exceed its price`,
  'no-longer-sold': () => 'This sale has a product the store no longer sells',
};

// Postgres order for productVariantId: numeric for integer ids, plain string comparison otherwise.
// It also orders promotion ids, for equal priorityScore.
export function compareVariantIds(a: string | number, b: string | number): number {
  const integer = (id: string | number) => typeof id === 'number' || /^\d+$/.test(id);
  if (integer(a) && integer(b)) return Number(a) - Number(b);
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

// Vendure applies promotions in priorityScore order (getActivePromotionsInChannel), whatever order the codes came in. Equal scores go by promotion id, so the answer never depends on the order sent; CPN-2's final pass must apply this same order.
export function inPriorityOrder(promotions: Promotion[]): Promotion[] {
  return [...promotions].sort((a, b) => a.priorityScore - b.priorityScore || compareVariantIds(a.id, b.id));
}

@Injectable()
export class CouponCodesService {
  private readonly unknownAttempts = new Map<string, number>();

  constructor(
    private connection: TransactionalConnection, private promotionService: PromotionService, private config: ConfigService,
    private translator: TranslatorService,
  ) {}

  refuse(ctx: RequestContext, code: string, kind: keyof typeof refusalTexts, errorCode: string = kind) {
    Logger.info(`Coupon ${code}: ${errorCode}; activeUserId=${ctx.activeUserId}`, loggerCtx);
    return { code, refusal: refusalTexts[kind](code), storeCode: errorCode };
  }

  private matchingPromotions(ctx: RequestContext, code: string) {
    return this.connection.getRepository(ctx, Promotion).createQueryBuilder('promotion')
      .select('promotion.id').innerJoin('promotion.channels', 'channel')
      .where('channel.id = :channelId', { channelId: ctx.channelId })
      .andWhere('promotion.enabled = :enabled', { enabled: true }).andWhere('promotion.deletedAt IS NULL')
      .andWhere('LOWER(promotion.couponCode) = LOWER(:code)', { code }).getMany();
  }

  async lockPromotions(ctx: RequestContext, codes: string[]): Promise<ReadonlySet<Promotion['id']>> {
    const ids = new Set<Promotion['id']>();
    for (const code of codes) {
      for (const promotion of await this.matchingPromotions(ctx, code)) ids.add(promotion.id);
    }
    const repo = this.connection.getRepository(ctx, Promotion);
    // Take the same row locks as Vendure's revalidateCouponCodesForOrder before checking usage.
    for (const id of [...ids].sort(compareVariantIds)) {
      await repo.createQueryBuilder('promotion')
        .select('promotion.id').where({ id }).setLock('pessimistic_write').getOne();
      // #1221: Above READ COMMITTED a waiting sale keeps its old snapshot and would count one use too few.
      // Write at every level since the waiter may be on another server at a higher level. The row change makes
      // Postgres fail it (40001) so the till resends. Disable listeners or TypeORM calls store subscribers without an entity.
      await repo.createQueryBuilder().update().set({ updatedAt: () => '"updatedAt"' }).where({ id })
        .callListeners(false).execute();
    }
    return ids;
  }

  async resolveCodes(ctx: RequestContext, codes: string[], customer: Customer | undefined, lockedIds?: ReadonlySet<Promotion['id']>): Promise<{ promotions: Promotion[] } | { code: string; refusal: string; storeCode: string } | { duplicate: number }> {
    const promotions: Promotion[] = [];
    for (const [index, code] of codes.entries()) {
      const matches = await this.matchingPromotions(ctx, code);
      if (matches.length > 1) {
        Logger.warn(`Coupon ${code} matches promotion ids ${matches.map(promotion => promotion.id).join(', ')}`, loggerCtx);
        return this.refuse(ctx, code, 'ambiguous');
      }
      const promotion = await this.promotionService.validateCouponCode(ctx, code, customer?.id);
      if (!(promotion instanceof Promotion)) {
        let kind: keyof typeof refusalTexts = 'invalid';
        if (promotion.errorCode === 'COUPON_CODE_LIMIT_ERROR') {
          const withoutCustomer = await this.promotionService.validateCouponCode(ctx, code);
          kind = withoutCustomer instanceof Promotion ? 'customer-used' : 'used-up';
        }
        // Unknown means no enabled promotion in this channel has the code, so disabled codes and other channels' codes count too.
        if (matches.length === 0) {
          const sessionId = ctx.session?.id;
          const key = sessionId == null ? `user:${ctx.activeUserId}` : `session:${sessionId}`;
          const attempt = (this.unknownAttempts.get(key) ?? 0) + 1;
          if (attempt === 1 && this.unknownAttempts.size >= MAX_UNKNOWN_CODE_SESSIONS) {
            this.unknownAttempts.delete(this.unknownAttempts.keys().next().value!);
          }
          this.unknownAttempts.set(key, attempt);
          const message = `Coupon ${JSON.stringify(Array.from(code).slice(0, 3).join(''))}: ${promotion.errorCode}; `
            + `sessionId=${sessionId} activeUserId=${ctx.activeUserId} attempt=${attempt}`;
          if (attempt === 1) Logger.info(message, loggerCtx);
          else Logger.warn(message, loggerCtx);
          return { code, refusal: refusalTexts[kind](code), storeCode: promotion.errorCode };
        }
        return this.refuse(ctx, code, kind, promotion.errorCode);
      }
      // #1257: An administrator's change after the lock's lookup can bring in a promotion this sale never locked, and
      // another sale could then take the same last use. The resend locks it. Pricing takes no lock and passes no ids.
      if (lockedIds && !lockedIds.has(promotion.id)) {
        throw new BusinessRejection('coupon_changed', `The promotion of coupon ${code} changed while the sale was being recorded`);
      }
      // Database LOWER can fold codes that JS toLowerCase keeps apart; one promotion is priced once.
      if (promotions.some(resolved => resolved.id === promotion.id)) {
        return { duplicate: index };
      }
      if (promotion.startsAt && promotion.startsAt.getTime() > Date.now()) return this.refuse(ctx, code, 'invalid');
      const actions = promotion.actions.map(action => this.config.promotionOptions.promotionActions.find(definition => definition.code === action.code));
      if (actions.some(action => action instanceof PromotionShippingAction)) return this.refuse(ctx, code, 'shipping');
      if (actions.some(action => action instanceof PromotionItemAction || action instanceof PromotionLineAction)
        && actions.some(action => action instanceof PromotionOrderAction)) {
        return this.refuse(ctx, code, 'mixed');
      }
      // Vendure keeps the side-effect hooks in non-public fields; bracket access lets us refuse them before pricing.
      if (actions.some(action => action?.['onActivateFn'] || action?.['onDeactivateFn'])) return this.refuse(ctx, code, 'side-effects');
      // #1419: Vendure stores the promotion's name with the discount, and validateCouponCode answers it untranslated.
      promotions.push(this.translator.translate(promotion, ctx));
    }
    return { promotions };
  }
}
