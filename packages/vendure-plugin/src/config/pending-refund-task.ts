import { ScheduledTask } from '@vendure/core';
import { PendingRefundReconciler } from '../service/pending-refund-reconciler';

/** ADR 0010 decision 2: payments reconciled per run. Each can take two 5 s lock waits and a 10 s Stripe read, so 25 fit well inside the timeout. */
export const RECONCILE_TASK_MAX_PAYMENTS = 25;
/** ADR 0010 decision 2: the run's timeout; 25 payments at their 20 s worst case is 500 s. */
export const RECONCILE_TASK_TIMEOUT_MS = 600_000;

/** ADR 0010 decision 2: converges Pending Stripe Terminal refunds hourly when the merchant runs a scheduler. */
export const tallyReconcilePendingRefundsTask = new ScheduledTask({
  id: 'tally-reconcile-pending-refunds',
  description: 'Re-read Pending Stripe Terminal refunds at Stripe and settle or fail them',
  params: { maxPayments: RECONCILE_TASK_MAX_PAYMENTS },
  schedule: cron => cron.everyHour(),
  timeout: RECONCILE_TASK_TIMEOUT_MS,
  execute: ({ injector, params }) => injector.get(PendingRefundReconciler).reconcileDue(params.maxPayments),
});
