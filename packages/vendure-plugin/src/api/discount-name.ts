import { Parent, ResolveField, Resolver } from '@nestjs/graphql';
import { Ctx, Promotion, RequestContext, RequestContextCacheService, TransactionalConnection, TranslatorService } from '@vendure/core';

@Resolver('Discount')
export class TallyDiscountNameResolver {
  constructor(
    private connection: TransactionalConnection, private cache: RequestContextCacheService, private translator: TranslatorService,
  ) {}

  // #1419: plugin 0.15.0 to 0.20.0 stored a coupon's discount without its name, and Vendure's API requires one.
  @ResolveField()
  description(
    @Ctx() ctx: RequestContext, @Parent() discount: { adjustmentSource: string; description?: string | null },
  ): string | Promise<string> {
    const { adjustmentSource, description } = discount;
    if (description) return description;
    const [type, id] = adjustmentSource.split(':');
    if (type !== 'PROMOTION' || !id) return adjustmentSource;
    return this.cache.get(ctx, `tally-discount-name:${id}`, async () => await this.promotionName(ctx, id) || adjustmentSource);
  }

  private async promotionName(ctx: RequestContext, id: string): Promise<string | undefined> {
    // A deleted promotion still names its old sales.
    const promotion = await this.connection.getRepository(ctx, Promotion).findOneBy({ id });
    if (!promotion) return undefined;
    // Vendure can throw when an entity has no translations.
    const name = promotion.translations.length ? this.translator.translate(promotion, ctx).name : '';
    return name || promotion.couponCode;
  }
}
