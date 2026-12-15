import { Administrator, idsAreEqual, Permission, type RequestContext, type TransactionalConnection } from '@vendure/core';
import { getUserChannelsPermissions } from '@vendure/core/dist/service/helpers/utils/get-user-channels-permissions';
import { tallyPosSell } from '../config/permissions';
import { TallyCashierCheck } from '../entities/cashier-check.entity';
import { CASHIER_CHECK_ATTRIBUTION_MS, CASHIER_CHECK_SKEW_MS } from './constants';

export type CashierCheckRefusal = 'unknown' | 'other_key' | 'other_channel' | 'administrator_gone' | 'cashier_mismatch' | 'expired';
/** ADR 0014 Amendment 1 point 5: a refused id is a warning; the command is still applied. */
export type CashierCheckRefused = { code: 'cashier_check_refused'; cashierCheckId: string; reason: CashierCheckRefusal };
export type CashierAttribution = { administratorId: string; checkId: string } | { refused: CashierCheckRefusal };

export async function verifyCashierCheck(connection: TransactionalConnection, ctx: RequestContext,
  input: { cashierCheckId: string; cashierRef: string | undefined; createdAt: string }): Promise<CashierAttribution> {
  const row = await connection.getRepository(ctx, TallyCashierCheck).findOneBy({ id: input.cashierCheckId });
  if (!row?.verifiedAt || row.administratorId === null) return { refused: 'unknown' };
  if (row.requestedBy !== String(ctx.activeUserId)) return { refused: 'other_key' };
  if (row.channelId !== String(ctx.channelId)) return { refused: 'other_channel' };
  const admin = await connection.getRepository(ctx, Administrator).findOne({ where: { id: row.administratorId },
    relations: { user: { roles: { channels: true } } } });
  if (!admin || admin.deletedAt || !admin.user || admin.user.deletedAt) return { refused: 'administrator_gone' };
  const permissions = getUserChannelsPermissions(admin.user).find(channel => idsAreEqual(channel.id, ctx.channelId))?.permissions;
  if (!permissions?.some(permission => permission === Permission.SuperAdmin || permission === tallyPosSell.Permission || permission === Permission.CreateOrder)) {
    return { refused: 'administrator_gone' };
  }
  if (input.cashierRef?.toLowerCase() !== admin.user.identifier.toLowerCase()) return { refused: 'cashier_mismatch' };
  const sale = Date.parse(input.createdAt);
  if (!Number.isFinite(sale)) return { refused: 'expired' };
  const at = row.verifiedAt.getTime();
  if (sale < at - CASHIER_CHECK_SKEW_MS || sale > at + CASHIER_CHECK_ATTRIBUTION_MS) return { refused: 'expired' };
  return { administratorId: row.administratorId, checkId: row.id };
}

/** The private order-history note for a refused id. */
export function cashierCheckRefusedNote({ cashierCheckId, reason }: CashierCheckRefused, cashierRef: string | undefined, clientRefundId?: string): string {
  return clientRefundId === undefined
    ? `Cashier check ${cashierCheckId} was refused (${reason}); the sale is recorded under the till's cashier ${cashierRef ?? '(none)'} only.`
    : `Cashier check ${cashierCheckId} was refused (${reason}) for refund ${clientRefundId}; it is recorded under the till's cashier ${cashierRef ?? '(none)'} only.`;
}
