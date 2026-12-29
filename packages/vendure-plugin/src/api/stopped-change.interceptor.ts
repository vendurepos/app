import { createRequire } from 'node:module';
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Logger, parseContext, UserInputError } from '@vendure/core';
import { loggerCtx, transientKind } from '../service/errors';

const { defer, lastValueFrom } = createRequire(require.resolve('@vendure/core'))('rxjs') as typeof import('rxjs');

// Two admin actions can each hold what the other needs, and then Postgres stops one of them.
// The payment provider may already have released a card, charged it or paid a refund before Vendure saves.
const CANCEL_PAYMENT_STOPPED = 'Another change was running at the same moment, so the cancelled payment was not saved. The card may already be released. Reload the order, and cancel the payment again if it is still authorized.';
const SETTLE_PAYMENT_STOPPED = 'Another change was running at the same moment, so the settled payment was not saved. The customer may already be charged. Reload the order, and settle the payment again if it is still authorized.';
const CHANGE_STOPPED = 'Another change was running at the same moment, so this change was not saved. Reload the order and try again.';
const REFUND_STOPPED = 'Another change was running at the same moment, so this change was not saved. If it paid money back, the refund may already be paid: check the payment provider first. If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. If it is not paid, reload the order and try again.';
const REFUND_LOST = 'The database stopped this change, so it was not saved. If it paid money back, the refund may already be paid: check the payment provider first. If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till. If it is not paid, reload the order and try again.';

const messages = new Map([
  ['cancelPayment', CANCEL_PAYMENT_STOPPED],
  ['settlePayment', SETTLE_PAYMENT_STOPPED],
  ['modifyOrder', REFUND_STOPPED],
  ['refundOrder', REFUND_STOPPED],
  ['cancelOrder', CHANGE_STOPPED],
  ['settleRefund', CHANGE_STOPPED],
  ['addManualPaymentToOrder', CHANGE_STOPPED],
  ['addFulfillmentToOrder', CHANGE_STOPPED],
  ['addNoteToOrder', CHANGE_STOPPED],
  ['updateOrderNote', CHANGE_STOPPED],
  ['deleteOrderNote', CHANGE_STOPPED],
  ['setOrderCustomFields', CHANGE_STOPPED],
  ['setOrderCustomer', CHANGE_STOPPED],
  ['transitionOrderToState', CHANGE_STOPPED],
  ['transitionFulfillmentToState', CHANGE_STOPPED],
  ['transitionPaymentToState', CHANGE_STOPPED],
]);

@Injectable()
export class StoppedChangeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const { isGraphQL, info } = parseContext(context);
    if (!isGraphQL || info.parentType !== info.schema.getMutationType() || !info.schema.getQueryType()?.getFields().administrators) return next.handle();
    let field = info.fieldName;
    if (field === 'transitionPaymentToState') {
      // Vendure calls the payment provider for these two states before saving.
      const { state } = context.getArgByIndex<{ state: string }>(1);
      if (state === 'Settled') field = 'settlePayment';
      if (state === 'Cancelled') field = 'cancelPayment';
    }
    const message = messages.get(field);
    if (!message) return next.handle();

    // Vendure's @Transaction returns of(promise). Await it here, outside the resolver, to catch a failed commit too.
    return defer(async () => {
      try {
        return await lastValueFrom(next.handle());
      } catch (error) {
        // Vendure swallows the error at the plugin's order lock. Only the failed savepoint release gets here.
        const err = error as { name?: unknown; driverError?: { code?: unknown }; code?: unknown };
        const failedSavepoint = (field === 'addFulfillmentToOrder' || field === 'transitionFulfillmentToState')
          && (err?.driverError?.code ?? err?.code) === '25P02';
        if (transientKind(error) === 'deadlock' || failedSavepoint) throw new UserInputError(message);
        // TypeORM's error for the first query after the connection has gone has no driverError.
        // Neither has a gateway's own network error, which keeps its text.
        if ((field === 'modifyOrder' || field === 'refundOrder') && (err?.driverError || err?.name === 'QueryRunnerAlreadyReleasedError')
          && !context.getArgByIndex<{ input: { dryRun?: boolean } }>(1).input.dryRun) {
          Logger.error(error instanceof Error ? error.message : String(error), loggerCtx, error instanceof Error ? error.stack : undefined);
          throw new UserInputError(REFUND_LOST);
        }
        throw error;
      }
    });
  }
}
