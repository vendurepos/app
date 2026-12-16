import { TransactionalConnection } from '@vendure/core';
import { TallyCashierCheck } from '../entities/cashier-check.entity';
import { TallyRegisterApproval } from '../entities/register.entities';
import { APPROVAL_FAILURE_WINDOW_MS, CASHIER_CHECK_FAILURE_WINDOW_MS } from './constants';

/** #974: deletes failed attempts once they are older than their rate-limit window; verified and issued rows are kept (ADR 0014 Amendment 1). */
export async function pruneAttempts(connection: TransactionalConnection): Promise<{ approvals: number; cashierChecks: number }> {
  const approvals = await connection.rawConnection.createQueryBuilder().delete().from(TallyRegisterApproval)
    .where(`"approvedBy" IS NULL AND "createdAt" <= now() - (:ms * interval '1 millisecond')`, { ms: APPROVAL_FAILURE_WINDOW_MS }).execute();
  const cashierChecks = await connection.rawConnection.createQueryBuilder().delete().from(TallyCashierCheck)
    .where(`"verifiedAt" IS NULL AND "createdAt" <= now() - (:ms * interval '1 millisecond')`, { ms: CASHIER_CHECK_FAILURE_WINDOW_MS }).execute();
  return { approvals: approvals.affected ?? 0, cashierChecks: cashierChecks.affected ?? 0 };
}
