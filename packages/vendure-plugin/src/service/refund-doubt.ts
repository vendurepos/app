import type { ID } from '@vendure/core';
import { In, IsNull, Not, type Repository } from 'typeorm';
import type { TallyRegisterApproval } from '../entities/register.entities';

export type RefundDoubt = { clientRefundId: string; amountMinor: number; unread: string[] };

export async function refundDoubts(repo: Repository<TallyRegisterApproval>, orderIds: ID[]) {
  const byOrder = new Map<string, Array<RefundDoubt & { approvedByName: string; releasedAt: string }>>();
  if (!orderIds.length) return byOrder;
  const rows = await repo.findBy({ kind: 'refund_release', approvedBy: Not(IsNull()), droppedKey: In(orderIds.map(String)), droppedCommands: Not(IsNull()) });
  for (const row of rows) {
    const doubts = byOrder.get(row.droppedKey!) ?? [];
    doubts.push({ ...row.droppedCommands as RefundDoubt, approvedByName: row.approvedByName!, releasedAt: row.usedAt!.toISOString() });
    byOrder.set(row.droppedKey!, doubts);
  }
  return byOrder;
}
