import { Body, Controller, HttpCode, Post, Res } from '@nestjs/common';
import { Allow, Ctx, Permission, RequestContext } from '@vendure/core';
import { tallyPosSell } from '../config/permissions';
import { TallyTerminalService } from '../service/terminal.service';

/** VP-3b: the till lists readers, collects card authorisations, checks status and cancels payments. /info does not advertise these routes until VP-3c. */
@Controller('tally/v1')
export class TallyTerminalController {
  constructor(private service: TallyTerminalService) {}

  @Post('terminal/readers')
  @HttpCode(200)
  @Allow(tallyPosSell.Permission, Permission.CreateOrder)
  async readers(@Ctx() ctx: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) res: { status(code: number): unknown }) {
    const answer = await this.service.readers(ctx, body);
    res.status(answer.status);
    return answer.body;
  }

  @Post('terminal/collect')
  @HttpCode(200)
  @Allow(tallyPosSell.Permission, Permission.CreateOrder)
  async collect(@Ctx() ctx: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) res: { status(code: number): unknown }) {
    const answer = await this.service.collect(ctx, body);
    res.status(answer.status);
    return answer.body;
  }

  @Post('terminal/find')
  @HttpCode(200)
  @Allow(tallyPosSell.Permission, Permission.CreateOrder)
  async find(@Ctx() ctx: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) res: { status(code: number): unknown }) {
    const answer = await this.service.find(ctx, body);
    res.status(answer.status);
    return answer.body;
  }

  @Post('terminal/status')
  @HttpCode(200)
  @Allow(tallyPosSell.Permission, Permission.CreateOrder)
  async status(@Ctx() ctx: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) res: { status(code: number): unknown }) {
    const answer = await this.service.status(ctx, body);
    res.status(answer.status);
    return answer.body;
  }

  @Post('terminal/cancel')
  @HttpCode(200)
  @Allow(tallyPosSell.Permission, Permission.CreateOrder)
  async cancel(@Ctx() ctx: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) res: { status(code: number): unknown }) {
    const answer = await this.service.cancel(ctx, body);
    res.status(answer.status);
    return answer.body;
  }
}
