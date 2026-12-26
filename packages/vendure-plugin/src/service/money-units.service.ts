import { Injectable } from '@nestjs/common';
import { Channel, ConfigService, Logger, Order, RequestContext, TransactionalConnection } from '@vendure/core';
import { IsNull, LessThan, Not, type Repository } from 'typeorm';
import { TallyRegisterClosure, TallyRegisterSession } from '../entities/register.entities';
import { currencyDecimals } from '../vendored/money';
import { loggerCtx } from './errors';

export function moneyUnitsExponentGap(precision: number, currency: string): number | undefined {
  try { return precision - currencyDecimals(currency); } catch { return undefined; }
}

function legacySession(sessions: Repository<TallyRegisterSession>, channelId: string) {
  return sessions.findOne({ select: { id: true }, where: [{ channelId, openVersion: IsNull() }, { channelId, openVersion: LessThan(6) }] });
}

@Injectable()
export class MoneyUnitsService {
  constructor(private connection: TransactionalConnection, private configService: ConfigService) {}

  async advertises(ctx: RequestContext): Promise<boolean> {
    const gap = moneyUnitsExponentGap(this.configService.entityOptions.moneyStrategy.precision ?? 2, ctx.channel.defaultCurrencyCode);
    if (gap === undefined || gap < 0) return false;
    return gap === 0 || !await legacySession(this.connection.getRepository(ctx, TallyRegisterSession), String(ctx.channelId));
  }

  async logLegacyChannels(): Promise<void> {
    const db = this.connection.rawConnection;
    const sessions = db.getRepository(TallyRegisterSession);
    const precision = this.configService.entityOptions.moneyStrategy.precision ?? 2;
    for (const channel of await db.getRepository(Channel).find({ order: { id: 'ASC' } })) {
      const gap = moneyUnitsExponentGap(precision, channel.defaultCurrencyCode);
      const channelId = String(channel.id);
      if (gap === undefined || gap <= 0 || !await legacySession(sessions, channelId)) continue;
      const sessionCount = await sessions.countBy({ channelId });
      const closures = await db.getRepository(TallyRegisterClosure).countBy({ channelId });
      const orders = await db.getRepository(Order).countBy({ channels: { id: channel.id }, customFields: { tallyClientOrderId: Not(IsNull()) } });
      Logger.error(`Channel ${channel.code} (${channel.defaultCurrencyCode}, precision ${precision}): register sessions: ${sessionCount}, `
        + `register closures: ${closures}, POS orders: ${orders}. It keeps register contracts 1-5, 7 and 8 without moneyUnits until that data is migrated. `
        + 'See "Money units per channel" in the @vendurepos/plugin README.', loggerCtx);
    }
  }
}
