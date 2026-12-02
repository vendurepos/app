# 0010. Pending card refunds converge without the merchant's scheduler

- Status: Accepted (front desk, 2026-12-02, on app#613)
- Date: 2026-12-01
- Issue: #598 part (b). Part (a) is app#611.

## Context

After app#611, a Stripe Terminal refund that Stripe answers `pending` is stored as a Vendure Refund in `Pending`, with the Stripe refund id as its `transactionId`. Nothing moves it on afterwards, although Stripe can later settle it or fail it.

The front desk ruled on 2026-12-01:
- A Pending refund counts as paid out.
- If it later fails, that is a correction dated when it failed. The correction shows on the order and in the period it failed in. A closed store closure is never rewritten.
- Stock and line state stay refunded. The operator follows up by retrying the refund or paying out another way.
- Convergence must not depend on the merchant's scheduler. Besides an admin mutation and a ScheduledTask, a Pending refund is re-read whenever that order's refunds are read and whenever a new refund command touches the payment (under the PaymentIntent lock).
- A Pending refund older than Stripe's own window is surfaced to the admin as needing attention.
- Out of scope: webhooks, cash refunds, and UI beyond the state label.

Stripe documents (https://docs.stripe.com/refunds?locale=en-US and https://docs.stripe.com/api/refunds/object, read 2026-12-01):
- "Stripe holds the refund as pending for card transactions … until your Stripe balance becomes sufficient."
- "If your balance is still insufficient 45 days after you create the refund, the refund fails with a `failure_reason` of `insufficient_funds`."
- "Pending refunds in sandboxes don't expire, but no real money moves."
- Refund `status` "can be `pending`, `requires_action`, `succeeded`, `failed`, or `canceled`".

Vendure 3.7.3 behaves as follows:
- `OrderService.transitionRefundToState` runs the refund process. The default process writes an `ORDER_REFUND_TRANSITION` history entry on the order.
- `PaymentService.createRefund` checks the refundable amount (payment amount less non-Failed refunds) before it calls the handler (`payment.service.js:268`, `:380`).
- `ScheduledTask.execute` runs in the default channel (`scheduled-task.js:42`).
- `withTransaction(ctx)` reuses a query runner the ctx already holds (`transaction-wrapper.js:26`).

## Decision

1. **One payment-scoped reconcile.** `PendingRefundReconciler.reconcilePayment(ctx, paymentId)` handles one payment on a Stripe Terminal method.
   - It runs in its own transaction, never inside a caller's.
   - It never waits on a lock. It tries the PaymentIntent advisory lock (`pg_try_advisory_xact_lock`), then locks the Order row `FOR NO KEY UPDATE SKIP LOCKED`. If either is held, it returns the payment's Pending refunds unchanged with `checked: false` and does not call Stripe. The holder converges them only when it works on the same payment (a refund command under that PaymentIntent lock, or a reconcile of that payment). A holder on another payment of the same order (a split tender) does not, so the skipped payment waits for the next read, command or task run. Waiting would deadlock Vendure's admin `refundOrder`: it holds the PaymentIntent lock and then inserts rows that reference the order (`FOR KEY SHARE`). `FOR NO KEY UPDATE` still excludes order.refund, which locks the order `FOR NO KEY UPDATE` too (it used `FOR UPDATE` before #613, and that had the same cycle against admin `refundOrder`).
   - Inside the locks it re-reads the payment's refunds `FOR UPDATE` (the handler's sibling pass takes the same row locks). Under READ COMMITTED Postgres re-checks `state = 'Pending'` after any wait, so a refund settled by hand before the read drops out. A wait on a refund row is bounded by `lock_timeout` 5 s. The lock does not stop an overlapping hand settle: Vendure's `settleRefund` reads the refund with a plain SELECT, which a row lock never blocks, so any settle whose read runs before the reconcile (or the handler's whole admin `refundOrder` transaction) commits still sees Pending. Its save waits for the commit and then applies, so the operator's settle writes last and wins: one final state, Settled, counted once (every reader of `tallyFailedObservedAt` requires `state = 'Failed'`). It leaves residue on the Settled row: the "observed failed" note, `stripeRefundStatus: failed` and `tallyFailedObservedAt` in its metadata, a `Pending → Failed` history line before `Pending → Settled`, and a reconcile response that said Failed. Closing the window is app#615. If none is Pending, it stops.
   - It reads the Stripe key from the payment's own method in the order's channel. It makes one `listRefunds(paymentIntent)` call, with a deadline.
   - For each still-Pending Refund it matches the Stripe refund by `metadata.stripeRefundId`, falling back to `transactionId` for refunds recorded before that field existed:
     - `succeeded` → Settled.
     - `failed` or `canceled` → Failed. It stamps `metadata.tallyFailedObservedAt` (the server's time when the plugin first observed the failure; Stripe's own failure time is not fetched: no Events API, no extra key permission) and `stripeRefundError`, and adds a private `ORDER_NOTE`: "Card refund {id} of {amount} was observed failed at Stripe on {observed time} ({reason}). Its units stay refunded; retry the refund or pay the customer another way."
     - `pending` and `requires_action` → it stamps `metadata.tallyCheckedAt` and leaves the state.
     - A refund that is missing or has an unknown status keeps its state, with a warning, and is stamped `tallyCheckedAt` so the task does not pick it first on every run.
   - A Stripe list with more pages (`has_more`) is not trusted: the refunds are left unchecked.
   - On a Stripe error, a lock timeout or a transition error, it rolls back and logs. Callers that are reads never fail because of it.
   - It never touches a refund on any other handler.
2. **Triggers. Each one calls (1).**
   - **Admin mutation** `tallyReconcilePendingRefunds(orderId: ID!)`, requiring `UpdateOrder`. It reconciles each Stripe Terminal payment on the order and returns each refund that was Pending when it began, with its `id`, `state`, `needsAttention`, and `checked` (false when Stripe could not be read this time).
   - **ScheduledTask** `tally-reconcile-pending-refunds`, hourly. It picks Pending Stripe Terminal refunds in any channel, least recently checked or attempted first, capped per run:
     - The order key is the later of `tallyCheckedAt` and `tallyAttemptedAt`. A key that does not parse is ignored, so refunds with no valid key come first. Ties go to `createdAt`, then id.
     - It builds a ctx in each order's own channel. A payment whose order shares no channel with its method is skipped before the cap and takes no slot.
     - When an attempt leaves a refund Pending without a Stripe answer, the task stamps `metadata.tallyAttemptedAt`. That covers a Stripe error, the deadline, `has_more`, a busy lock, a throw, and a payment the reconcile refuses outright (two Stripe Terminal methods with its code in the chosen channel, or an order outside that channel). Every unanswered Pending refund of the payment is stamped. The stamp locks the rows in id order, the same order the reconcile locks them, and runs under a 2 s lock timeout. If one row is held past that, none of the payment's stamps are written that run, and the task warns on its own. Without the stamp, a refund whose read keeps failing (a revoked key) would come first on every run and starve the rest.
     - The stamp is a compare-and-set on the metadata text read just before the attempt, and only while the row is still Pending. If anything moved the row or changed its metadata during the attempt, it writes nothing. Reads and commands never stamp it (app#615 item 1).
   - **Read.** An Admin API `Refund.state` field resolver reconciles the refund's whole order once per request (`reconcileOrder`, its Stripe Terminal payments one after another, each in its own transaction), using the request cache, and returns the fresh state. Sibling refunds' fields resolve concurrently, so a per-payment reconcile would have the payments of a split tender skip one another on the Order row; one shared per-order pass does not. It does nothing when the stored state is not Pending, when the method is not Stripe Terminal, or when the ctx is already inside a transaction. A mutation's response is not inside one: Vendure's transaction interceptor has committed by the time field resolvers run, so a Pending refund returned by admin `refundOrder` is reconciled too (one Stripe GET). The till reads orders through the Admin API (`payments { refunds { state … } }`), so a till read of the order converges it unless another transaction holds that payment's PaymentIntent lock or the Order row at that moment (then the read returns the stored state and a later trigger converges it). Within that one response, sibling fields such as `metadata` may show the pre-reconcile row.
   - **Refund command.**
     - order.refund reconciles the order's Stripe Terminal payments in an independent, committed transaction before it takes its own locks. This means Vendure's refundable-amount check sees a failed refund as failed.
     - Inside the handler's `createRefund`, which already holds the lock and has the `listRefunds` answer, still-Pending sibling Refunds on the same payment are moved by that answer on the same ctx, inside a savepoint. The admin idempotency key (`refundedSoFar` and the marked-failed count) is then built from the states convergence produced, so once the payment's refunds have settled into their states, a retry reproduces the key (a retry that itself observes a sibling fail gets the new key that failure calls for). If convergence fails, the savepoint is rolled back and the key uses the stored states.
     - Admin dashboard refunds converge through the dashboard's order read and the handler pass.
3. **Correction, not rewrite.** A Failed Refund carrying `tallyFailedObservedAt` ("marked failed") counts twice in reports:
   - as `(+total, count 1)` at its `createdAt`;
   - as a correction `(−total, count 0)` at `tallyFailedObservedAt`.

   Each entry is range-filtered and bucketed by its own instant, under the same channel, currency, register, cashier, method and timezone rules. A correction alone never adds an order to the refunded-order counts. In the v4 report, keyed cash rounding (on the refund) is added at `createdAt` as before and subtracted again at `tallyFailedObservedAt`. Inferred rounding (from the order) follows the sale's refunds in time order: each refund adds its total at `createdAt`, each marked-failed refund takes it away at `tallyFailedObservedAt`, and the rounding is credited to the refund that brings the running total up to the settled payments and debited at the observation that drops it back below. So, on the inferred path, a money-only retry that completes the return earns the credit again on its own date, and a failure is debited even when another refund was the one that completed the return (app#615 item 4, inferred half). A sale with a keyed refund follows the same running total (app#615 item 4, keyed half). The keyed refund fixes a level: the running total just after it is made, or the settled payments if lower. While the running total is at or above that level, the keyed amount stands returned once; when a failure drops the total below the level, the amount is debited at that observation, and when a money-only retry brings the total back up, it is credited on the retry's own date. The keyed refund's own SQL credit and its own observation debit still count, and the walk adds only the difference, so over any history the returned rounding is either 0 or the keyed amount. A credit from the walk counts as a rounding refund on the retry's date; a debit never changes the count. Nothing new is stored. The observed instant counts only on a Failed row; a Settled row's stale marker is ignored. The rounding refund count counts crediting events (each keyed refund made, each inferred crossing, each keyed-walk credit), never corrections. Each event lands at its own refund's register and cashier, so a register- or cashier-filtered report can show a debit whose credit sits on another register; summed over every register the figure is right. A refund whose transaction began before an observation but committed after it can still cancel that observation's debit in a later read, the same late appearance any long refund transaction already gives `createdAt`.

   Register `sessionRefunds` counts the marked original in its own session, as before the failure. No register session gets a negative entry, and stored closures are never recomputed. An open session's figures therefore never change silently: its card-refund total and expected counts stay as they were, and the session view lists each marked-failed refund made in it as a separate line (`failedRefunds`: refund id, method, amount, observed time), never folded into an earlier figure. `failedRefunds` is shown to every caller, blind counters included: it changes no derived figure, and the cashier is the one who follows up. The negative correction is in reports only.

   On the order: Vendure's history entry, the "observed failed" note from (1), and the till's "· Failed" label (a failed refund is not counted in Refunded).
4. **Lines stay refunded, money does not.**
   - In order.refund, a marked-failed Refund's lines count as refunded in quantity, discount allocation and rounding. Shipping is not counted.
   - Its total stays out of refundable money, as in Vendure's own check.
   - The admin idempotency key gains a discriminator, the number of marked-failed refunds on the payment, so a retry of the same amount gets a new Stripe key. The key does not change while that number is 0.
   - The till key stays tied to `clientRefundId`. A replayed command returns its stored result, and the marked-failed original keeps its `clientRefundId`, so the till retries the money with a new one (a new Stripe key).
5. **The Stripe id survives a hand settle.** Vendure's admin `settleRefund` overwrites `transactionId`. The handler therefore stamps `metadata.stripeRefundId` on every Stripe refund it records, and both `recorded` (the handler's set of ids already in Vendure) and the reconciler read that field first. A card refund an admin settles by hand stays known by its Stripe id, so later refunds on the PaymentIntent are not refused `refund_mismatch`.
6. **Needs attention.** A Refund still Pending after a reconcile (Stripe says pending, or Stripe's list does not show it), with `createdAt` more than 45 days ago (Stripe's documented `insufficient_funds` window, a code constant quoting this ADR), gets these once:
   - a private `ORDER_NOTE`. When Stripe says pending: "Card refund {id} of {amount} has been pending at Stripe for more than 45 days. Check it in Stripe. Do not pay the customer again while it is pending there." When Stripe's list does not show it (or shows an unknown status): "Card refund {id} of {amount} has been pending for more than 45 days and is not in Stripe's refund list. Check it in Stripe. Do not pay the customer again until Stripe shows it failed." ({id} is `metadata.stripeRefundId`, else `transactionId`.)
   - `metadata.tallyAttentionAt`
   - a `Logger.warn`

   The admin mutation returns `needsAttention: true` for it.

## Consequences

- A store with no scheduler converges on the first till read of the order, the first refund command on the payment, or an admin's mutation.
- Without webhooks, the correction is dated when the failure is first observed, and the ADR, the order note and the field name all say "observed", so nobody reads it as Stripe's failure time. With the scheduler running, that is within an hour. Without it, it is the next read.
- While a refund is Pending, each Admin API read of the order costs one Stripe GET per payment. Settled and Failed refunds cost nothing.
- Reports change: a pending-then-failed refund nets to zero across two dates, instead of vanishing from its first date.
- Known gap: TallyUI counts only non-Failed refund lines as refunded (connector-vendure `refunds.ts:31`). After a failure, its form offers those units again and the plugin refuses with `quantity_exceeds`. Tracked as app#614 (the fix is in TallyUI).
- Known gaps from the #613 review, none losing money (app#615): a renamed method code, or two Stripe Terminal methods sharing a code in the channel the task picks (the task stamps and warns each time it picks the payment and never reconciles it; a refund command or a read in a channel with one matching method still converges it; a method created in a second channel is also assigned to the default channel), a split-tender read waiting on one Stripe deadline per payment, a transition event published after a rolled-back savepoint, a hand settle that overlaps a reconcile and wins, and a retry that gets a different admin key from its first attempt (refused by the #600 list check, never paid twice).
- Known gap: the till does not render `failedRefunds` yet; the X report line goes with VP-3 (app#612).
- Not covered: only a webhook would see a refund that fails after showing `succeeded`.
