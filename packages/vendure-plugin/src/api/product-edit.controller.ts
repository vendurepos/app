import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { Allow, Ctx, Permission, RequestContext } from '@vendure/core';
import { tallyPosSell } from '../config/permissions';
import { transientKind } from '../service/errors';
import { ProductEditService } from '../service/product-edit.service';

type Response = { status(code: number): unknown };

/**
 * 10.2n (TallyUI/tallyui#2031): the till's product edit, TallyUI's ProductEdit contract (ADR-095 d9) passed through unchanged by
 * connector-vendure. A till without catalogue rights passes @Allow and gets the contract's `forbidden` or `snapshot: null`, never
 * Vendure's own 403, which the app reads as a sign-out. A 404 always carries a `code`, unlike a plugin without these routes.
 */
@Controller('tally/v1')
export class TallyProductEditController {
  constructor(private edits: ProductEditService) {}

  @Get('products/:id/edit')
  @HttpCode(200)
  @Allow(tallyPosSell.Permission, Permission.CreateOrder, Permission.UpdateCatalog, Permission.UpdateProduct)
  async read(@Ctx() ctx: RequestContext, @Param('id') id: string, @Query('variantId') variantId: string | undefined,
    @Res({ passthrough: true }) res: Response) {
    const answer = await this.edits.read(ctx, id, typeof variantId === 'string' ? variantId : undefined);
    if ('snapshot' in answer) return answer;
    res.status(404);
    return answer.notFound === 'product' ? { code: 'product_not_found', message: `No product ${id} in this channel` }
      : { code: 'variant_not_found', message: `No variant ${variantId} of product ${id} in this channel` };
  }

  @Post('products/:id/edit')
  @HttpCode(200)
  @Allow(tallyPosSell.Permission, Permission.CreateOrder, Permission.UpdateCatalog, Permission.UpdateProduct)
  async update(@Ctx() ctx: RequestContext, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    try {
      return await this.edits.update(ctx, id, body);
    } catch (error) {
      // 55P03 lock_not_available (a sale or another edit held the record past the lock timeout) or a deadlock, 40P01 or 40001
      // (an Admin updateProduct takes the product and its translation in the other order): either way the transaction rolled back.
      const kind = transientKind(error);
      if (kind !== 'lock' && kind !== 'deadlock') throw error;
      res.status(503);
      return { code: 'busy', message: 'Another sale or edit holds this record; try again' };
    }
  }
}
