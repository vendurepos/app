import type { ID } from '@vendure/core';
import { In, IsNull, Not, type Repository } from 'typeorm';
import type { TallyRegisterApproval } from '../entities/register.entities';

export type RefundDoubt = { clientRefundId: string; amountMinor: number; unread: string[] };

export async function refundDoubts(repo: Repository<TallyRegisterApproval>, orderIds: ID[]) {
  const byOrder = new Map<string, Set<string>>();
  if (!orderIds.length) return byOrder;
  const rows = await repo.findBy({ kind: 'refund_release', approvedBy: Not(IsNull()), droppedKey: In(orderIds.map(String)), droppedCommands: Not(IsNull()) });
  for (const row of rows) {
    const ids = byOrder.get(row.droppedKey!) ?? new Set<string>();
    ids.add((row.droppedCommands as RefundDoubt).clientRefundId);
    byOrder.set(row.droppedKey!, ids);
  }
  return byOrder;
}
