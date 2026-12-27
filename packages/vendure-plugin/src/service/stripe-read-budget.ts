import type { RequestContext } from '@vendure/core';
import { StripeRequestError } from './stripe-terminal-client';

/** #1302: the default of `stripeReadLimitMs`. The sale holds its stock rows meanwhile, so it stays below STOCK_LOCK_TIMEOUT, when another sale of the product fails. */
export const STRIPE_READ_LIMIT_MS = 3_000;

const BUDGET = Symbol('TALLY_STRIPE_READ_BUDGET');
type Marked = { [BUDGET]?: { limitMs: number; leftMs: number } };

/** From here on, this context's reads through `withinStripeReadBudget` wait for Stripe at most `limitMs` together. Time spent elsewhere does not count. */
export function startStripeReadBudget(ctx: RequestContext, limitMs: number): void {
  (ctx as Marked)[BUDGET] = { limitMs, leftMs: limitMs };
}

/** Runs `read` with the time left as its deadline, or without one on a context that has no budget. Reads side by side each get all that is left. */
export async function withinStripeReadBudget<T>(ctx: RequestContext | undefined, read: (deadlineMs?: number) => Promise<T>): Promise<T> {
  const budget = (ctx as Marked | undefined)?.[BUDGET];
  if (!budget) return read();
  if (budget.leftMs <= 0) throw new StripeRequestError(`Stripe's answers for this sale took longer than ${budget.limitMs} ms together`, undefined, undefined, true);
  const startedAt = performance.now();
  try { return await read(Math.ceil(budget.leftMs)); }
  finally { budget.leftMs -= performance.now() - startedAt; }
}
