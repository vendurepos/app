import {
  callbackSink, consoleSink, type Logger, saleLogger, outboxLogger, posOrdersLogger,
  taxLogger, registerCommandsLogger, registerFactsLogger, registerSessionsLogger,
} from '@tallyui/pos';
import { customerDisplayLogger } from './customer-display';
import { keepLogEntry } from './log-buffer';
import { managerRecordSink } from './manager-records';

/** TallyUI's POS loggers, and this app's customer display logger, whose warnings and errors this app keeps (#82 item 5). */
export const POS_LOGGERS: readonly Logger[] = [
  saleLogger, outboxLogger, posOrdersLogger, taxLogger, registerCommandsLogger, registerFactsLogger, registerSessionsLogger,
  customerDisplayLogger,
];
const LOG_SINK_ID = 'vendurepos-console';
const LOG_BUFFER_SINK_ID = 'vendurepos-log-buffer';

/** Installs the manager record sink for register facts and the console and sync log sinks for every POS logger, safely on repeat calls. */
export function installLogSinks(): void {
  // Keep the record first so a failure leaves no console or sync log line saying a manager released it.
  registerFactsLogger.addSink(managerRecordSink());
  // The console gets warn and error only, because debug and info can carry whole command results; the sync log keeps
  // every level, redacted to ids, outcomes and error text (`lib/log-buffer.ts`).
  for (const logger of POS_LOGGERS) {
    logger.addSink(consoleSink({ id: LOG_SINK_ID, levels: ['warn', 'error'] }));
    logger.addSink(callbackSink({ id: LOG_BUFFER_SINK_ID, levels: ['debug', 'info', 'warn', 'error'], callback: keepLogEntry }));
  }
}
