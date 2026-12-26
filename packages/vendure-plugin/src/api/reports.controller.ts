import { Controller, Get, Query, Res } from '@nestjs/common';
import { Allow, Ctx, Permission, RequestContext } from '@vendure/core';
import { tallyPosSell } from '../config/permissions';
import { ReportService } from '../service/report.service';
import type { SalesQuery, SalesQueryV2 } from '../service/report.service';

type StatusResponse = { status(code: number): unknown };

// An instant with an explicit offset; `from` is inclusive and `to` exclusive.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
// A range of at most 366 days, so a leap year fits and the day rows stay bounded.
const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;

// Amendment 1: `UTC` or an IANA Area/Location name. Intl accepts a numeric offset such as +01:00, which Postgres's
// AT TIME ZONE reads POSIX-style (sign inverted), so offsets and bare abbreviations are refused.
const IANA_ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)+$/;

function validZone(timeZone: string) {
  if (timeZone !== 'UTC' && (timeZone.length > 64 || !IANA_ZONE.test(timeZone))) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The report's query parameters, checked in order; the first failure is the answer. Unknown keys are ignored. */
export function validateSalesQuery(raw: Record<string, unknown>): SalesQuery | { message: string } {
  for (const key of ['from', 'to'] as const) {
    const value = raw[key];
    if (typeof value !== 'string' || !ISO_INSTANT.test(value) || !Number.isFinite(Date.parse(value))) {
      return { message: `${key} must be an ISO date-time with an offset` };
    }
  }
  const from = raw.from as string, to = raw.to as string;
  const span = Date.parse(to) - Date.parse(from);
  if (span <= 0) return { message: 'to must be after from' };
  if (span > MAX_RANGE_MS) return { message: 'The range is at most 366 days' };
  const { registerId } = raw;
  if (registerId !== undefined && (typeof registerId !== 'string' || !registerId.length || registerId.length > 64)) {
    return { message: 'registerId must be 1 to 64 characters' };
  }
  const timezone = raw.timezone ?? 'UTC';
  if (typeof timezone !== 'string' || !validZone(timezone)) return { message: 'timezone must be an IANA time zone' };
  return { from, to, timezone, ...(registerId !== undefined ? { registerId } : {}) };
}

/** v2's query: v1's, checked first and unchanged, then an optional `cashierId` (a sale's tallyCashierRef). */
export function validateSalesQueryV2(raw: Record<string, unknown>): SalesQueryV2 | { message: string } {
  const query = validateSalesQuery(raw);
  if ('message' in query) return query;
  const { cashierId } = raw;
  if (cashierId !== undefined && (typeof cashierId !== 'string' || !cashierId.length || cashierId.length > 64)) {
    return { message: 'cashierId must be 1 to 64 characters' };
  }
  return { ...query, ...(cashierId !== undefined ? { cashierId } : {}) };
}

/**
 * `GET /tally/v1/reports/sales`: the channel's POS sales and refunds in a range. Answers other than 200 are written
 * through the Express response, never thrown, as in the command route.
 */
@Controller('tally/v1')
export class TallyReportsController {
  constructor(private reports: ReportService) {}

  @Get('reports/sales')
  @Allow(tallyPosSell.Permission)
  async sales(@Ctx() ctx: RequestContext, @Query() raw: Record<string, unknown>, @Res({ passthrough: true }) res: StatusResponse) {
    // Every till's order totals, the same data as Vendure's order list, so ReadOrder as well as the till permission.
    if (!ctx.userHasAllPermissions([tallyPosSell.Permission as Permission, Permission.ReadOrder])) {
      res.status(403);
      return { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' };
    }
    const query = validateSalesQuery(raw);
    if ('message' in query) {
      res.status(400);
      return { code: 'invalid_query', message: query.message };
    }
    return await this.reports.sales(ctx, query);
  }

  /** `GET /tally/v1/reports/sales/v2`: v1's figures plus hours, items, products, taxes and counts, with a cashier filter. */
  @Get('reports/sales/v2')
  @Allow(tallyPosSell.Permission)
  async salesV2(@Ctx() ctx: RequestContext, @Query() raw: Record<string, unknown>, @Res({ passthrough: true }) res: StatusResponse) {
    // As v1: every till's figures, so ReadOrder as well as the till permission.
    if (!ctx.userHasAllPermissions([tallyPosSell.Permission as Permission, Permission.ReadOrder])) {
      res.status(403);
      return { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' };
    }
    const query = validateSalesQueryV2(raw);
    if ('message' in query) {
      res.status(400);
      return { code: 'invalid_query', message: query.message };
    }
    return await this.reports.salesV2(ctx, query);
  }

  /** `GET /tally/v1/reports/sales/v3`: v2's figures plus the median and largest order and categories; v2's query and answers. */
  @Get('reports/sales/v3')
  @Allow(tallyPosSell.Permission)
  async salesV3(@Ctx() ctx: RequestContext, @Query() raw: Record<string, unknown>, @Res({ passthrough: true }) res: StatusResponse) {
    if (!ctx.userHasAllPermissions([tallyPosSell.Permission as Permission, Permission.ReadOrder])) {
      res.status(403);
      return { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' };
    }
    const query = validateSalesQueryV2(raw);
    if ('message' in query) {
      res.status(400);
      return { code: 'invalid_query', message: query.message };
    }
    return await this.reports.salesV3(ctx, query);
  }

  /** `GET /tally/v1/reports/sales/v4`: v3's figures plus the cash rounding in them (TallyUI ADR-094); v2's query and answers. */
  @Get('reports/sales/v4')
  @Allow(tallyPosSell.Permission)
  async salesV4(@Ctx() ctx: RequestContext, @Query() raw: Record<string, unknown>, @Res({ passthrough: true }) res: StatusResponse) {
    if (!ctx.userHasAllPermissions([tallyPosSell.Permission as Permission, Permission.ReadOrder])) {
      res.status(403);
      return { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' };
    }
    const query = validateSalesQueryV2(raw);
    if ('message' in query) {
      res.status(400);
      return { code: 'invalid_query', message: query.message };
    }
    return await this.reports.salesV4(ctx, query);
  }

  /** `GET /tally/v1/reports/sales/v5`: v4's figures plus the sales by till cashier (vendurepos/app#643); v2's query and answers. */
  @Get('reports/sales/v5')
  @Allow(tallyPosSell.Permission)
  async salesV5(@Ctx() ctx: RequestContext, @Query() raw: Record<string, unknown>, @Res({ passthrough: true }) res: StatusResponse) {
    if (!ctx.userHasAllPermissions([tallyPosSell.Permission as Permission, Permission.ReadOrder])) {
      res.status(403);
      return { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' };
    }
    const query = validateSalesQueryV2(raw);
    if ('message' in query) {
      res.status(400);
      return { code: 'invalid_query', message: query.message };
    }
    return await this.reports.salesV5(ctx, query);
  }

  /** `GET /tally/v1/reports/sales/v6`: v5's figures plus the placed orders that are not POS sales (vendurepos/app#641); v2's query and answers. */
  @Get('reports/sales/v6')
  @Allow(tallyPosSell.Permission)
  async salesV6(@Ctx() ctx: RequestContext, @Query() raw: Record<string, unknown>, @Res({ passthrough: true }) res: StatusResponse) {
    if (!ctx.userHasAllPermissions([tallyPosSell.Permission as Permission, Permission.ReadOrder])) {
      res.status(403);
      return { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' };
    }
    const query = validateSalesQueryV2(raw);
    if ('message' in query) {
      res.status(400);
      return { code: 'invalid_query', message: query.message };
    }
    return await this.reports.salesV6(ctx, query);
  }

  /** `GET /tally/v1/reports/sales/v7`: v6's report plus the rows its refund figures are made of; v2's query and answers. */
  @Get('reports/sales/v7')
  @Allow(tallyPosSell.Permission)
  async salesV7(@Ctx() ctx: RequestContext, @Query() raw: Record<string, unknown>, @Res({ passthrough: true }) res: StatusResponse) {
    if (!ctx.userHasAllPermissions([tallyPosSell.Permission as Permission, Permission.ReadOrder])) {
      res.status(403);
      return { code: 'forbidden', message: 'The sales report needs TallyPosSell and ReadOrder' };
    }
    const query = validateSalesQueryV2(raw);
    if ('message' in query) {
      res.status(400);
      return { code: 'invalid_query', message: query.message };
    }
    return await this.reports.salesV7(ctx, query);
  }
}
