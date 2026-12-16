import { ScheduledTask, TransactionalConnection } from '@vendure/core';
import { pruneAttempts } from '../service/attempt-prune';

/** #974: prunes failed approval and cashier-check attempts hourly when the merchant runs a scheduler. */
export const tallyPruneAttemptsTask = new ScheduledTask({
  id: 'tally-prune-attempts',
  description: 'Delete failed manager-approval and cashier-check attempts older than their rate-limit window',
  schedule: cron => cron.everyHour(),
  execute: ({ injector }) => pruneAttempts(injector.get(TransactionalConnection)),
});
