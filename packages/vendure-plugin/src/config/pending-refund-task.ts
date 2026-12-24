import { ScheduledTask } from '@vendure/core';
import { PendingRefundReconciler } from '../service/pending-refund-reconciler';

/** ADR 0010 decision 2: payments reconciled per run. Each can take two 5 s lock waits, a 10 s Stripe read and a 2 s wait for the attempt stamp, so 25 fit inside the timeout. */
export const RECONCILE_TASK_MAX_PAYMENTS = 25;
/** ADR 0010 decision 2: the run's timeout; 25 payments at their 22 s worst case is 550 s, and reading Stripe's refund lists before them takes at most 60 s (ADR 0015). The stamp's 2 s applies per refund row it waits on, so a payment whose Pending refunds are held by several transactions adds 2 s for each. */
export const RECONCILE_TASK_TIMEOUT_MS = 720_000;

/** ADR 0010 decision 2: converges Pending Stripe Terminal refunds hourly when the merchant runs a scheduler. */
export const tallyReconcilePendingRefundsTask = new ScheduledTask({
  id: 'tally-reconcile-pending-refunds',
  description: 'Re-read Pending Stripe Terminal refunds at Stripe and settle or fail them, and record refunds made in Stripe',
  params: { maxPayments: RECONCILE_TASK_MAX_PAYMENTS },
  schedule: cron => cron.everyHour(),
  timeout: RECONCILE_TASK_TIMEOUT_MS,
  execute: ({ injector, params }) => injector.get(PendingRefundReconciler).reconcileDue(params.maxPayments),
});
