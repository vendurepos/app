import { Body, Controller, HttpCode, Post, Res } from '@nestjs/common';
import { Allow, Ctx, Permission, RequestContext } from '@vendure/core';
import { tallyPosSell } from '../config/permissions';
import { cashierCheckBody, CashierCheckService } from '../service/cashier-check.service';

@Controller('tally/v1')
export class CashierCheckController {
  constructor(private checks: CashierCheckService) {}

  @Post('cashier-checks')
  @HttpCode(200)
  @Allow(tallyPosSell.Permission, Permission.CreateOrder)
  async check(@Ctx() ctx: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) res: { status(code: number): unknown }) {
    const parsed = cashierCheckBody(body);
    const answer = typeof parsed === 'string' ? { status: 400, body: { code: 'invalid_payload', message: parsed } } : await this.checks.check(ctx, parsed);
    res.status(answer.status);
    return answer.body;
  }
}
