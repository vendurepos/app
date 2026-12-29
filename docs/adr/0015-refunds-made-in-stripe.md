# 0015. Refunds made in Stripe are recorded in Vendure

Status: Accepted by the front desk, 2026-12-23 (vendurepos/app#1294). Rewritten the same day after a second opinion broke decisions 4 and 6. Merges with PR 1. PR 2 (the till asks) and PR 3 (the hourly task) followed on 2026-12-24.
Date: 2026-12-23

## Context

A shop owner refunds a till card sale in the Stripe dashboard. Vendure never hears of it:
- the payment stays Settled in full, and the store reports never count the money as paid back;
- every later refund that reaches that payment, at the till or in the Vendure admin, is refused with `refund_mismatch`, and nothing in the plugin can clear it.

ADR 0010's reconciler already reads Stripe's refund list for a payment, but only for a payment that has a Pending (or recently Failed) Refund row, and it only moves rows that exist.

`refund_mismatch` has one good effect: it stops the shop from paying the same goods back twice, once in Stripe and once at the till. Recording the refund removes that stop, so this ADR puts another in its place (decision 6).

## Decision

1. **One Refund row per Stripe refund.** The reconciler adds a row for each live Stripe refund on a Settled Stripe Terminal payment that no row stands for. It never moves money: it makes no Stripe POST. Such a row is called a **found refund** below.

   | Stripe refund | What happens |
   |---|---|
   | `succeeded` | Row, Settled |
   | `pending`, `requires_action` | Row, Pending; ADR 0010 converges it from there |
   | `failed`, `canceled` | Nothing; the money came back |
   | unknown status | Nothing, a warning |
   | made by the plugin for a **till** refund | See 4 |
   | made by the plugin for an **admin** refund, over an hour old | Row (nothing will resend it) |
   | would take the payment's refunds above the payment | No row, one private order note |
   | another currency than the order, or money precision not 2 | No row, a warning |
   | list has more than 100 refunds | Nothing is recorded, a warning (as today) |

   A refund is the plugin's own for a till when its `tally_refund_key` ends in exactly `-<PaymentIntent>-<payment id>`. Client refund ids are free text, so neither a prefix nor a count of hyphens decides it.

2. **The row.** `total` is Stripe's amount. No lines, no shipping, no till session, no cashier. `transactionId` and `metadata.stripeRefundId` are the `re_` id; `metadata.tallyFoundAtStripe` is when we recorded it, `metadata.stripeCreatedAt` when Stripe made it.
   - It is created Pending, Vendure's `RefundEvent` is published, and it is moved with `OrderService.transitionRefundToState`, so history and events are those of any refund.
   - One private note. For a `succeeded` refund: "3.00 of card payment pi_… was refunded in Stripe on {date}. It is recorded here now. No items were returned and no stock was changed." For one that is not finished: "A refund of 3.00 of card payment pi_… was ordered in Stripe on {date}. …"

3. **Once only.** The reconciler holds the PaymentIntent lock and the Order row, as today, and reads the payment's rows again inside them.
   - A row stands for a Stripe refund when it carries its `re_` id **or** its `tally_refund_key`, whatever the row's state. An admin can settle an uncertain refund by hand under another reference, and then only the key ties the two together.
   - Rows are added only in a READ COMMITTED transaction. Under a higher level the reconciler could miss a row committed just before it got the locks, and add a second.
   - Every plugin path that creates a Stripe refund holds the same PaymentIntent lock until its row commits, so a refund in progress is never taken for a missing one.

4. **A till refund that lost its row is left for the till for 24 hours.** If the plugin's transaction rolled back after Stripe paid, the till sends the command again and the handler adopts the Stripe refund by its key, with the items, the session and the cashier. A row written before that would take this away.
   - 24 hours after Stripe made the refund, it is recorded as a found refund that also carries the till's refund id. Until then the payment refuses other refunds with `refund_mismatch`, as today. Without this rule a till whose session has closed leaves the payment stuck for good. When a manager released the refund while Stripe could not be read (#1323), the 24 hours do not apply: no till will send it again, so it is recorded as soon as Stripe shows it.
   - A resend after that is refused, because its refund id is already used. In `order.refund` version 4 that refusal has its own code, `refund_recorded`, with what was paid in `refundedMinor`, and the app says the money **was** refunded (PR 2). Older versions keep the code they have. A refund that a manager released keeps its answer `released_by_manager`.
   - `refundedMinor` is the whole of what Stripe paid for this refund. When its rows come to less than the refund, the plugin first asks Stripe about each card of the order that has no row for it. While such a card cannot be read, that resend fails with a 503 and nothing is said: a total that is too low could make the cashier pay the difference again.
   - `refund_recorded` counts only rows that are not Failed. If Stripe fails the recorded refund later, the customer has nothing, so the resend gets the code of the older versions.
   - Only what Stripe paid is recorded. If a part of the till refund was to come from the drawer, the row holds the card's part and its note says to check the rest.

5. **Three triggers.**
   - **A refund attempt**, at the till or in the admin.
   - **The admin mutation** `tallyReconcilePendingRefunds`.
   - **The hourly task.** One new Stripe read per secret key: all refunds created in the last 7 days (`GET /refunds?created[gte]=…`, 100 a page, at most 10 pages), matched to payments by PaymentIntent. Only payments with an unrecorded refund are then reconciled, the oldest such refund first. They take at most 10 of the 25 payments of a run, so refunds that are Pending always get their turn. All the lists together get 60 seconds. No stored cursor: the same window is read again each hour. A payment is reconciled in the first channel of its order in which exactly one Stripe Terminal method fits it: Vendure puts every order and method in the default channel too, so a method per shop under one code makes two there. A payment without such a channel takes no place and logs a warning. One whose code now belongs to a method that is not Stripe Terminal is skipped without a warning. A refund made before the sale reached Vendure is picked up the same way.

   Not order reads: that would cost a Stripe call for every paid card order anyone opens.

6. **After a found refund, the till pays only when the cashier has seen it.** The owner refunds 10.00 in Stripe, then someone refunds the same goods at the till to put them back in stock. A found refund names no item, so Vendure still shows the goods as refundable, and the payment may still have 10.00 left.
   - The rule looks at the state of the order, on every attempt. While the order has found refunds that are not Failed, a till refund is refused unless the command says how much of them the cashier was shown, and that amount equals the plugin's own total. Another found refund changes the total, so it refuses again. An amount sent for an order that has no found refund is refused too.
   - It counts the whole order, not one payment: goods belong to no card in particular.
   - The amount travels in a new `order.refund` version, 4, as `foundRefundsMinor`. The refusal has its own code and carries the plugin's total. The till asks "10.00 of this sale was already refunded in Stripe. Refund another 10.00?" and sends the amount only after a yes.
   - In version 4 the rule covers every till refund of the order, cash included: 10.00 back in Stripe and 10.00 out of the drawer pays the same goods twice.
   - Versions 1 to 3 cannot say it. A refund that would reach a card is refused every time, with the code tills get for `refund_mismatch` today. A refund that takes only cash passes, as today, and is held to what is really left.
   - For versions 1 to 3 the plan is worked out as if the found refunds were not recorded, so a till gets today's code and not "a different refund amount", also after a full refund in Stripe.
   - **A refund whose own money has already left Stripe is not refused.** Before refusing, the plugin looks for this refund's own key on the order's cards. If the found legs cover the whole card share, they are adopted, as today, and nothing new is paid. If only a part landed, the command is refused and the message names that leg. If the lookup fails, the till gets a 503 and nothing is paid.
   - The refusal is not stored with the command id. It is judged again on every resend and comes out the same until the state changes. So nothing depends on recording and refusing in one commit.
   - All Stripe payments of the order are reconciled before the first Stripe POST, and an unrecorded refund on any of them refuses the whole command, so a split refund never pays one card and then stops at the other. One exception: a Stripe refund whose key is on a row an admin settled by hand under another reference is counted in Vendure, so it refuses only a plan that reaches its own card.

7. **In the admin card refunds are refused until 30 seconds after the last refusal.** Vendure's refund form has no field for a confirmation, but the admin sees the recorded refund on the order page.
   - The first card refund of the order after a found refund becomes a Failed Refund with the reason, and the found row is marked as seen in the same commit. A mark counts once it is more than 30 seconds old, and every refusal for a found refund writes it again. So the next refund goes through 30 seconds after the last refused one. A new found refund starts this again. A mark that is no time, for example after a hand edit in the database, does not count, and the refusal writes it new.
   - Vendure's older line-based `refundOrder` continues with the next payment after a Failed one. So a row marked as seen in the same request does not count as seen, for any payment of the order.
   - Vendure's refund dialog (3.7.3) sends one request for each ticked payment, one after the other, and goes on after a Failed one. Without the 30 seconds the second card was paid before anyone could read the reason (found in review, by running it). The dialog also reports success for a Failed refund, so the README tells the admin to look at the refund's state.
   - Only a refusal for a found refund renews the mark. If requests in the middle of a long row of cards fail for another reason and take more than 30 seconds together, a later card is paid. Accepted: it takes several cards on one order and Stripe reads that time out.
   - A double click makes two requests, and nobody has read the answer to the first when the second runs. So the 30 seconds are counted back from the start of the request's transaction, both by the database clock, and the request looks at the mark twice, and both looks must find it old enough. The first look is before it waits for any lock: a mark that is committed during the wait was read by nobody when the request began, even if its transaction took longer than 30 seconds. The second is after the last lock: a refusal that commits during the wait starts the 30 seconds again.
   - Since app#1399 the resolver makes the first look before it takes the order lock.
   - The mark holds the time it was written, not the time of the commit. If a refusal needs more than 30 seconds to commit, or the browser stands still that long between two cards of one dialog, the next card is paid. Accepted: before this rule it was always paid.
   - Seen in the admin means nothing at the till, and the other way round.

8. **Dated when recorded, not when Stripe made it.** This follows ADR 0010's rule for late failures: a day already closed and printed never changes. With the task running the gap is about an hour. The Stripe date is in the note and the metadata.

9. **Disputes: note only.** The bank has not decided yet, and Vendure has no state for it. The note `order.create` writes stays as it is; this ADR adds nothing.

## Consequences

- Store reports fall by the amount on the day it is recorded. The drawer, the shift and the stock do not change.
- After PR 1 alone, found refunds are recorded and the reports are right, but the till still refuses, as today. It can refund again when PR 2 is live and the store runs the plugin release with PR 1 (0.16.0 or later). In the admin a new attempt after 30 seconds works from PR 1 on.
- A till refund of more than the payment has left is refused for the amount, as after an amount-only admin refund today. Putting those goods back in stock is then a Vendure admin job.
- A merchant with a mail or accounting subscriber on refund events gets the events for each found refund.
- While Stripe cannot be reached, a found refund that is not recorded yet cannot be seen. A refund that reaches a card then fails too, because it needs Stripe. A refund of a split sale that takes only cash goes through. The changelog must say so.
- A store that goes back to an older plugin release loses the rule of decision 6: the found rows stay, and the older release refunds what is left without asking. The changelog must say so.
- With a till older than version 4, a refund that takes only cash still passes after a found refund, so the same goods can be paid back in Stripe and from the drawer, as today. The changelog must say so.
- With a till at version 4, such a refund asks first (decision 6), and the plugin reads Stripe before that. On an order with one card and cash it therefore waits while Stripe cannot be read, and is refused each time when the store's Stripe account does not have the payment; at version 3 it was paid. A yes that never reached the store waits when the store goes back below version 4. The changelog must say so.
- A store with no scheduler, or no worker process (our demo store has none), records only on a refund attempt or the mutation. The README must say so.
- After the upgrade to PR 3, the first task runs record the Stripe refunds of the 7 days before it, 10 payments an hour, each dated when it is recorded. A refund that turns 7 days old before its turn comes is left out. That one, and older ones, are recorded when someone next refunds that order. The changelog must say so.
- The task does not see a refund beyond the newest 1,000 of the 7 days, or one that a slow Stripe account keeps it from reading in the 60 seconds. It logs a warning. Such a refund is recorded when someone refunds the order or runs the mutation.
- The task does not record a refund when no channel of the order has exactly one Stripe Terminal method that fits the payment. It logs a warning each hour. The changelog must say so.
- A refund that cannot be recorded (above what was paid, another currency, an unknown status) takes one of the 10 places each hour until it is 7 days old.
- Not covered: a refund that Stripe fails after showing it `succeeded` (ADR 0010's known gap; only a webhook sees it).

## To prove before merge

**PR 1**
- Every row of the table in 1, plus: a full refund; a split sale (only the card payment changes); two workers at once give one row; a sale recorded after its Stripe refund; an uncertain refund settled by hand under another reference gets no second row; no row is added above READ COMMITTED.
- A Stripe refund found while a plugin refund of the same payment is mid-flight in another worker: one row each, one payout.
- Decision 4, first 24 hours: Stripe paid, transaction rolled back, reconcile runs, till resends: one row, with its items, and one payout.
- Decision 6: 10.00 in Stripe, then 10.00 at the till with enough left: refused in versions 1 to 4, no Stripe POST. The same command resent, a new command, a second till, and a row recorded hours before: refused as well. With the right amount: paid once. With the amount of one found refund when there are two: refused. A version 4 command with an amount on an order that has no found refund: refused, not paid.
- **The till as it is today refuses exactly as before**: same code, same words, no POST.
- A split sale with the found refund on the second card: refused before the first card is paid.
- Decision 7: first refused and marked, the next paid once the mark is more than 30 seconds old; one request for each of two or three cards, sent one after the other, pays none of them, wherever the found refund is; every refusal starts the 30 seconds again; the line-based `refundOrder` over two cards pays neither in the first request; a new found refund refuses again. The Failed Refund it writes changes no report, drawer or shift figure.
- A refund whose own money already left Stripe: adopted when its legs cover the card share, refused naming the leg when only a part landed, 503 when the lookup fails. No second payout in any of them.
- A cash-only refund from a till older than version 4 cannot take more than is really left.
- A double click in the admin, with the first request held open until the second waits, both before and after the mark is written: neither pays.
- The refusal is judged again after a plugin downgrade and upgrade, for a command sent before the downgrade.
- `RefundEvent` is published once per row.
- Reports: the day it was recorded falls once; the day of the sale does not change.

**PR 2 (app)**
- A partial Stripe refund, then a till refund of the remainder: asked, confirmed, and it succeeds.
- A no sends nothing. A second found refund while the question is open asks again with the new amount.
- A late resend after 24 hours says the money was refunded.
- Against a plugin without version 4 the app behaves as before.

**PR 3**
- The task run twice gives one row; the 24 hour rule on both sides of the limit; a late resend is refused and pays nothing.
- On the live Stripe test account: the list by date returns refunds made outside the plugin. (Proven. A restricted key was not tried: our test setup takes only full test keys. The list is the same Stripe resource as the refunds of one payment, which the plugin reads already.)

## Size

Three PRs, each one-way, no new table:
1. **Plugin:** recording on a refund attempt and by the mutation, decision 6 with version 4, decision 7.
2. **App:** show the found refund, ask, send the amount, the new wording. Not merged before a plugin tag carrying PR 1 is out.
3. **Plugin:** the hourly task and the 24 hour rule.
