# Changelog

## Unreleased

### Added

- **The till can ask how many of each item are left to refund (#1425).** The new Admin query `tallyRefundItemsLeft` answers it, and says when dashboard refunds on several payments cannot be counted with certainty. It also gives the quantity and the price to count with, on how many items a till discount was given (#1433), and how many items were cancelled in the dashboard and can only be refunded there (#1428). `/tally/v1/info` lists `refundItemsLeft: { v: 1 }`.
- **Receipts can show the store's name, address and phone (CHECKLIST 9.5).** An admin fills them in for each channel in the dashboard, under Settings, Channels. `/tally/v1/info` sends them to the till as `receiptStore: { v: 1, name, address, phone }`. An older app ignores them.
- **The store tells the till its time (#1465).** `/tally/v1/info` has a new field `storeTime`, the server's time when it answers, so that a till can check its own clock before it opens a register. An answer with status 200 is sent with `Cache-Control: no-store`. An older app ignores the field.
- **A sale made while the till's clock was wrong keeps its first time (#1490).** The store refuses a sale whose time is more than 24 hours ahead. When it is sent again with Retry, the order gets the time of the Retry. The time that the till showed at the sale is now added as a private note, which staff can read in the order's history. Reports do not use it. `/tally/v1/info` says so as `tillClockAtSale: { v: 1 }`. An older app does not send the time.

### Fixed

- **Two tills could pay for the same return twice (#1495).** Both could open the order before either refunded it. With `order.refund` version 5 the store pays nothing more if the till missed a refund on the order. Older tills can still pay twice. Two cashiers who each read the latest order can still both refund.
- **An item refunded in the dashboard over two payments counted as two items at the till (#1425).** With two mugs sold and one refunded that way, the till refused to refund the second. Now it counts once. The till offers the second mug when its app reads the new count; an older app still does not. **Known limit:** two items that were each refunded for a part of their price, on different payments, are stored in the same way and also count as one.
- **An item refunded in the dashboard with "Return to stock" was taken off twice at the till (#1428).** The dashboard ticks that box by itself. With two mugs sold and one refunded that way, the till refused to refund the second. Now it counts once, also for orders refunded before this version. The till offers the second mug when its app reads the new count; an older app still does not. **Known limits:** the till offers too few when the refund failed after the items went back to stock and was made again more than a minute later or with the box still ticked, and when it names another quantity than the cancel; refund the rest in the dashboard. On an order that was edited after the sale it can also offer one too few; refund that one as an amount.
- **The till can say why an item is not offered after a failed refund (#1430).** A card refund that fails after it was accepted keeps its items, and only the money is paid again. When it was paid again together with its item, the till no longer offered the next item and gave no way forward. `tallyRefundItemsLeft` and the refusal now have `refundAsAmount: true` for such an item, and for an item that was refunded in the dashboard on an order edited after the sale. A till that reads it says to refund the item as an amount. An older app does not show it. What is counted does not change. **Known limit:** an amount does not put the item back into stock; an admin does that by hand. **Known limit:** when an admin's order edit takes an item off and pays it back, the till can offer one item too few. The item has the mark; check the order's refunds, then refund it as an amount (#1440).
- **The till paid too little for a discounted item after another one was cancelled (#1433).** With two mugs of 10.00 and 5.00 off, and one cancelled in the dashboard, the till paid 5.00 for the other mug instead of 7.50. Each item now keeps its own part of the discount, as in the dashboard. **Update the till first:** an app that does not know the new rule asks for the old amount, and the store refuses it and pays nothing. **Known limits:** after an item of a line was cancelled, the refunds of that line can be a cent or two off, up or down, on stores that keep prices without tax and on lines with a coupon. If the store then refuses the last refund, it says what is left. For an order that had an item cancelled and was also edited, even if only its address was, the till still pays too little, and so it does for sales made before plugin 0.5.0 with a discount on several items; refund the rest there as an amount.
- **An order change could pay one refund and then stop without saving it.** Trying again could pay it twice. The Admin API now checks the refunds together before paying. Amounts below zero next to other refunds, and payments that took no money, are refused there. It also waits for another change to the order to finish: usually up to 5 seconds, and at most about 10 when several changes wait. If a database error stops an order change or refund, or another error stops it after a refund was recorded, the message tells the admin to check the payment provider before trying again. This covers till and web orders (#1399).

### Upgrading

- **Update the till first, then the plugin (#1495).** An older till keeps working as before.
- **Run the migration `TallyPosReceiptStore1793000000000` before you start the new version.** It adds three columns that may be empty to Vendure's `channel` table.
- **Changed behaviour for your own API clients:** `modifyOrder`, `refundOrder` and `cancelOrder` can refuse a change when the order is still busy after the wait described under #1399 above. A refund can also be refused if a card payment of the order is busy. In either case nothing was paid back. Reload the order and try again. If `modifyOrder` refuses a refund without an amount, enter the amount of each refund.
- **A store that declares one of the plugin's custom fields itself, with another type, without `public: false`, or with another `list`, `unique` or `readonly` than the plugin's, will not start after the upgrade (#1452, #1486).** This is only about a field on `Channel`, `Order` or `OrderLine` in your own Vendure config that has one of this plugin's `tally…` names. With an earlier version your definition was used, and the till's data could be readable on the Shop API. The error names the field and what is wrong with it. Remove your field or give it another name before you upgrade. The old column stays in the database: keep a copy of its data, and rename or drop a `tallyReceipt…` column on `channel` before you run the migration above, which adds its own. For any other field, make a migration that brings the column in line with the plugin's field.

## 0.21.0 (2026-12-28)

**An item can no longer be refunded twice by the till and the dashboard, or by two admins, in the ways listed below. Sales with a coupon code can be opened and refunded again. A slow answer from Stripe no longer makes another sale of the same product fail. When two actions on one order stop each other, the admin gets a plain message that says what to check.**

- One migration, `TallyPosContract81792900000000`. One new option, `stripeReadLimitMs`. No new permission.
- `/tally/v1/info` lists register version 8. Older tills keep working with the versions they send.
- **Changed behaviour:** a dashboard refund that names items of a till order can now come back as `Failed`, or be refused, where it was paid before: when the item is already refunded, or when the amount is above what the customer paid. An amount can still be refunded without choosing items.
- **Changed behaviour:** a card sale on a store whose Stripe answers slowly can take longer than before. See the table under #1302.

### Added

- **The sales report can list its refunds.** `GET /tally/v1/reports/sales/v7` is v6's report plus `refundRows`: each refund with its order, reason, amount and time, and a minus row for a card refund that failed after it was counted. The list is null above 500 rows. v1 to v6 are unchanged. The POS app's Refunds panel reads it.
- **The store keeps what a closing report left out, and the late card payments it lists (#1378).** Register version 8 is version 7 plus `leftOut` and `latePayments`. The store keeps both with the closing report, and `GET /tally/v1/registers/:id` returns them. No figure changes, and no closing report needs a manager because of them. No screen shows them yet.

### Fixed

- **A refused sale could be recorded later (#1370).** The till sends a sale again when no answer came back. If the store refused the first copy and a late copy arrived after the cause was put right, the late copy was recorded and a held card was charged, also when the cashier had settled the sale another way. The store now keeps the refusal, and the late copy gets the same answer. This works with every version of the POS app.
- **Known limit:** `store_configuration`, `unsupported_currency` and `unsupported_tax_mode` are still not kept, because the till's Retry sends the same command after them. `unsupported_version` is not kept either. For these four a late copy can still be recorded.
- **Changing a till order's quantities while another admin cancels items of it no longer loses one of the two changes (#1317).** Before, both answers said that it worked, but one change was lost, and in the worst case too much was refunded and too many items went back into stock. Now the second one waits for the first. A till refund of the order also waits. Before, a change that paid money back to a card could then end in a database deadlock, with the money paid and no refund in Vendure. This affects only orders that Vendure lets an admin modify: sales that were not handed over because the card payment was uncertain, also after an admin has settled that payment, or more if the store uses its own order process.
- **A plain message when a payment cancel, an item cancel or an order change is stopped by another action (#1396).** Before, one of the two answered only `deadlock detected`. If you were cancelling a card payment, reload the order and cancel the payment again if it is still authorized: the card may already be released. If you were cancelling items, nothing was saved: reload the order and try again. If you were changing the order, nothing was saved in Vendure, but a refund that belongs to the change may already be paid: check the payment provider first. If it is paid, trying again can pay it a second time, except on a Stripe Terminal card from the till.
- **The other order actions in the dashboard now give a plain message too when another action stops them (#1398).** If a refund was stopped, check the payment provider before trying again. If you were settling a payment, the customer may already be charged. Reload the order and settle the payment again only if it is still authorized. **Known limits:** in a store that raised Postgres' isolation level, deleting a note can still show the database's own text. Actions on draft orders, customers and products, and the Shop API, keep their old messages.
- **An item could be refunded twice when the dashboard and the till refunded it at the same moment (#1320).** This affected orders with one Stripe Terminal card, alone or with cash. The till refund now waits for the dashboard refund and is refused when the item is already refunded. A cash refund of such an order waits too.
- **A dashboard refund could pay again for an item that was already refunded (#1391).** This happened when the refund window was opened before another refund of the same item and sent after it. The later refund now comes back as `Failed` and pays nothing. Its details name the item and say how many are left to refund. An amount can still be refunded without choosing items. Do that too when one part of a till refund over several payments failed: refund the missing amount without choosing the item.
- **An item that was refunded in full on one payment could be refunded again from the dashboard on another payment (#1404).** The later refund now comes back as `Failed` and pays nothing. One refund that is split over several payments still works: an item counts by the share of its price that each part paid. **Known limits:** a second refund of an item that costs no more than the order's shipping is not refused, and neither are two refunds of the same item made at the same moment, one on a payment of this plugin and one on a payment of another plugin. The dashboard proposes an item's price without its till discount; when that amount, or one with a fee or a cash rounding added, is split over two payments, the second part can be refused. The refusal says how to refund the rest.
- **Two admins who refunded the same item at the same moment, one on the card and one in cash, were both paid (#1412).** The card refund now looks whether something else is changing the order. If so, it comes back as `Failed`, nothing is sent to Stripe, and the reason says that the order is being changed. **What this costs:** two correct refunds of different items at the same moment can need a second try. While Stripe answers a card refund that names items, other changes of that order wait, at most 15 seconds.
- **The dashboard could pay back more than the customer paid for an item that was discounted at the till (#1414).** The refund window proposes the price before the till discount. A dashboard refund that names items of a till order and asks for more than the customer paid for them, plus the shipping, is now refused with a message that names the price paid. No money moves. A new **Till discounts** block on the order page shows that price, and the Admin query `tallyPaidItemPrices` gives it. To pay back more as goodwill, refund an amount without choosing items. **Known limits:** a till discount that is not linked to its item (sales from before #460) is not taken off. A fee or a cash rounding that is added to the amount of chosen items is refused too: refund it without choosing items. The window still proposes the full price. If **Return to stock** was ticked, the items are already back in stock after the refusal: clear that box before you try again.
- **A slow answer from Stripe could make another sale of the same product fail (#1302).** A card sale holds the product's stock while it checks the card at Stripe, and there was no limit on that wait. Another sale of the product waits 5 seconds and then fails. The checks that one sale makes before it charges, while it holds the stock, now take at most 3 seconds together. After that the sale is undone, that attempt charges no card, and the till sends it again with the same card authorization. If only the check for earlier refunds and disputes was too slow, the sale is saved with a note that says so. The new plugin option `stripeReadLimitMs` changes the limit. The charge itself, and the requests that follow a failed charge, have no limit yet (#1397).

  **A store whose Stripe takes about 2 seconds for each read now waits longer for a card sale than before.** The times are from test runs with a simulated Stripe that was slow for the first 20 seconds. The sale was sent again 1 second after each 503, and the card was charged once in every run.

  | A read at Stripe takes | Before | With the default limit |
  |---|---|---|
  | 2 seconds | 8.2 s | 21.7 s, after two 503 answers |
  | 5 seconds | 20.2 s | 24.5 s, after one 503 answer |
  | 9 seconds | 27.3 s | 22.3 s, after one 503 answer |
  | 10 seconds, but only the first one | 10.2 s | 4.3 s, after one 503 answer |

  A store whose Stripe is often slow may raise `stripeReadLimitMs`, up to 4,999.
- **The reason on a failed dashboard refund now says what to do next (#1279, #1392).** This is about the payments the till records itself; the reasons of a refund on a Stripe Terminal card are as before. The reason said that nothing was refunded, also when another payment of the same order had just been refunded. It now speaks of this payment only and asks you to check the order's payments. When the order was busy, it also says when and how much to refund again. No refund is paid or refused differently. **Known limit:** the dashboard can still say that a failed refund was processed; the state and the reason are in the payment's details on the order page.
- **Refunded items could stay out of stock when a dashboard fulfilment of the same order ran at the same moment (#1312, #1300).** This affected only stores whose database is set stricter than READ COMMITTED, Postgres' default. A till refund or an admin cancel that waited behind the fulfilment did not see it, so the refunded items were not put back into stock, or the cancelled items were booked as never sent. The waiting request is now refused and nothing is stored: the till asks the cashier to send the refund again, and an admin tries again. This also happens to other requests that wait for the same order at that moment, such as a second fulfilment, a change to the order or setting its customer. Nothing changes at READ COMMITTED.
- **Orders with a coupon sale can be opened and refunded again (#1419).** Since version 0.15.0, a sale with a Vendure coupon code was stored without the name of its discount. One such sale was enough to stop Orders in the till from loading, and the sale could not be opened or refunded. Vendure's own page for such an order failed too: stores on 0.15.0 to 0.20.0 see that error until they upgrade. New sales are stored with the name. Sales that are already stored work again without a migration: the name is filled in when the order is read, from the promotion, also when it was deleted, or else the coupon code. The amounts were always right and do not change.
- **A sale with a much too long `clientOrderId` gets a clear refusal (#1381).** On a tax-exempt sale it was answered with 503 "try again". The POS app never sends such an id.

### Upgrading

- **Run the migration `TallyPosContract81792900000000` before you start the new version.** It adds two columns that may be empty to the closing reports.
- **Rolling back to 0.20.0.** Let every till send its closing reports first; 0.20.0 does not take register version 8. The new columns can stay.
- **Changed behaviour for your own API clients:** after any other refusal of `order.create` that comes from the store's data, send the corrected sale with a new command id. The refused id always gets the first answer, and `idempotency_mismatch` when the payload has changed. The POS app already does this.

### Known gaps

- **An order change with two refunds can pay the first one twice (#1399).** This is Vendure's own behaviour, with or without this plugin. An admin changes an order and enters two refunds, and the second is more than its payment can give back. Vendure pays the first, stops at the second and saves nothing. When the admin corrects the amount and sends the change again, the first refund is paid again if the store's own payment handler sends no idempotency key. It takes only one admin. Check the payment provider before you send such a change again. A fix is on its way.
- **A stopped order change can leave a refund that is paid but not in Vendure (#1399).** This can now also happen at Postgres' default level, on an order that has both a Stripe Terminal card and a payment of another handler. Check the payment provider before you try again. A paid refund on the Stripe Terminal card is found again by the plugin about an hour later.
- **A card sale that got no answer can be charged after the same goods were sold again for cash (#1406).** The customer then pays twice. This is not new. When each read at Stripe takes 2 to 5 seconds, the card sale now stays open for longer than on 0.20.0 (see the table under #1302), and with longer reads for less long. The POS app's receipt now tells the cashier not to take the payment again.
- **The till pays too little for a discounted item after another one was cancelled in Vendure without a refund (#1433).** Two mugs at 10.00 are sold with 5.00 off, so each cost 7.50. An admin cancels one without a refund. The till then refuses 7.50 for the other one and pays 5.00. Refund the difference as an amount without choosing items. A discount from a Vendure promotion is not affected.
- **An item refunded in the dashboard over two payments counts as two at the till (#1425).** The till then refuses a right refund of the next item. Refund it as an amount without choosing items.
- **An item can be paid back once more in the dashboard on an order line that an order edit changed (#1411).** This needs two things on the same line: Vendure's history counts too many items, for example after two admins returned the same item at the same moment, and its stock allocations do too, for example after a cancelled fulfilment. It happens only when someone asks for that extra refund. The till cannot do it.
- The other known gaps of 0.20.0 are still open, except the late copy of a refused sale (#1370), which now has only the limit named above.

## 0.20.0 (2026-12-26)

**A closing report now counts the money that was in the drawer when it was counted, also when a sale or a refund went over the close. A till refund that was refused because the cashier may not refund stays refused, so it cannot pay later beside a second refund. A manager can end a held refund whose card the store cannot check in Stripe.**

- One migration, `TallyPosContract71792800000000`. No new option.
- `/tally/v1/info` lists `order.create` 16 and 17 and register version 7, and `refundRelease: { v: 2 }`.
- The figures of a sale or refund that went over a close become right when the till is updated too.
- **Changed behaviour, also for older tills:** a closing report counts a payment only when it was taken in that report's own session, or when neither the payment nor its sale names a session. Before, it counted every payment of every sale that the till listed. The same payment id counts once in a report, and a refund that another report has already named is left out.
- **Changed behaviour, also for past dates:** the sales report leaves out a sale when any payment on it was cancelled and the rest does not cover the order (#1298). Before, only a cancelled Stripe Terminal payment did that; a sale whose cash or external card payment was cancelled stayed in sales, takings and tax. Refunds on a cancelled payment leave the refund figures. The closing report of a register does not change, so the two can differ by such a payment.
- **Changed behaviour:** when a refund is refused because the cashier lacks `TallyPosRefund`, someone who has it enters the refund again. Before, that person could send the refused one again and it paid. On a sale paid by card, a refund whose first answer was lost can then stay held at the till for up to an hour, unless a manager releases it.

### Added

- **The sales that the report leaves out are listed (#1298).** `notPaid.orders` gives the number and the amount of the newest 20. An updated POS app shows them in Reports, in the printed summary and in the CSV.
- **A part-paid sale that is left over a register close (#1344).** The till says which session took each payment (`order.create` 17, `payments[].sessionId`), and the closure names the payments that were in the drawer on unfinished sales (register version 7, `heldPayments`). Each closure then expects the cash it held.
- **A refund that is paid out in a later session (#595).** The closure names the refunds its drawer was counted against (register version 7, `refundIds`). Vendure takes off those, at its own amounts, and each refund counts in one closure only.
- A manager's approval worked out by the store (`counted`) takes both lists, so it counts the same refunds and held payments as the closure.
- **A manager can end a refund whose card cannot be read (#1323).** Before, a refund stayed held for good when the store could not read a card of the sale, for example after it changed its Stripe account. `refundRelease` now takes `unreadConfirmed: true`. The store asks Stripe again before the next refund of that sale that pays nothing to a card. If it still cannot see whether the first refund was paid, a manager must approve that refund too (`refund_approval_required`, `refundInDoubt`). This needs an updated POS app.

### Fixed

- **One refund could be paid twice (#1305).** This needed four steps: the first request of a refund hung in the store, the cashier's second try was refused because that cashier may not refund, a new refund was made, and the first request then went on. The refused refund is now kept under its id, and the first request finds it and does not pay. This works with every version of the POS app.
- **The same could happen after a refusal that can be put right (#1366).** When the second try was refused because the payment method was disabled or unavailable, or because of the order's state or the payload, the first request could still pay beside a new refund. The store now remembers the refusal, and the first request pays nothing. The same holds when the first refund still waits behind another command in its request. Sending the same refund again still works once the cause is gone.

### Upgrading

1. **Run the migration before you start the new version.** It builds an index on the order table, and no order can be written while it does. On a store with many orders, run it outside opening hours.
2. **While tills are updated, one refund can come off two closing reports:** the earlier one from an older till, and the later one that names it. The later one is right.
3. **Update the POS app too.** An older app cannot end a refund whose card the store cannot check. When this version asks for a manager's approval of a refund, an older app shows the refusal, and nothing is paid.
4. **Rolling back to 0.19.0.** Let every till send its sales and closures first; 0.19.0 does not take the new versions. The new columns, table and index can stay. Then reload each till or sign in again: until then no count can be approved on it. A refund that was refused stays refused, also one that could be sent again on this version: the cashier enters it again. It never reads as paid. 0.19.0 does not ask for a manager's approval after a refund that was ended without a check in Stripe, so settle those sales in the Stripe account that took the payment before you go back.

### Known gaps

- When another session finishes a sale that names a payment of the open session, and the closing report neither lists the sale nor holds the payment, an approval by `counted` does not fit the closing report. It is refused `variance_mismatch`. Approve it by `closureId` instead.
- The known gaps of 0.19.0 are still open. For an updated till these end: the two about closing reports (#595 and #1344), and the one about a refund that cannot be ended while a card cannot be read (#1323).
- **A manager who approves a refund without looking in Stripe can still pay the customer twice (#1323).** The store can say only what Stripe shows at that moment. The approval is asked at the till; a refund made in the Vendure dashboard is not stopped by it.
- When Stripe paid one card of a refund and another card of the sale cannot be read, the refund stays held, and a manager cannot end it. The till cannot pay the rest until the card can be read (#1323).
- **A late copy of a refused sale can still be recorded (#1370).** Some refusals of a sale leave nothing in the store, for example a total that does not match. When a slow first copy of that sale arrives after the cause is gone, the store records it and takes a card payment that is still held.
- When a sale has a settled and a cancelled payment and the sales report leaves it out, a refund on its settled payment is still in the refund figures (#1298).
- A POS app older than this version shows no line for a sale that the sales report leaves out (#1298).
- A refund that no closing report names is in none of them. A closing report from before the update does not change.
- When a sale is refused after the close and never sent again, its cash stays in the closing report that took it.
- When another till or the Dashboard refunds the same order while the first request is still running, both can pay if the order has enough money left. The store has not heard of the first request yet.
- A copy of a refund that only reaches the store after a refusal that can be put right looks the same as a new send, and can pay beside a new refund. The first request can also still pay when the refusal comes from a server that runs 0.19.0 or older, so update every server. The current POS app is not exposed: it makes no other refund of an order while one has no final answer.

## 0.19.0 (2026-12-25)

**A register close that was refused because the manager's approval was no longer valid can be approved again. A till refund that was refused or held is kept, and the store says when it is over for good.**

- No migration and no new option.
- `/tally/v1/info` has a new field, `refundRelease: { v: 1 }`.
- **Changed behaviour:** a refused till refund stays refused. Before, the same refund was checked again each time it was sent, and could pay later. A corrected refund needs new ids, which the POS app already gives it.
- **Changed behaviour:** on a sale paid by card, a refund whose first answer was lost and that is then refused can stay held at the till for up to an hour, unless a manager releases it. This needs a POS app that reads the new mark; older ones let go of the refund at any refusal.

### Added

- **A manager can give up a held refund (tallyui#3250).** `POST /tally/v1/register-approvals` accepts `refundRelease` with a manager's sign-in. The store first asks Stripe, and refuses when Stripe has paid the refund or a card cannot be read. After the release no copy of the refund can pay.
- **The answer to a refused refund says when it is over for good (tallyui#3250).** It then carries `released: true`: at once for cash and for a sale without a card, unless Vendure already has the refund, and an hour after the refusal for a card, when Stripe has nothing for the refund.

### Fixed

- **A refused refund can no longer pay later (tallyui#3250).** When the answer to a refund was lost and the second try was refused, a late copy of the first request could still pay after the cashier had refunded the customer in another way.
- **A held refund stays held for a cashier who may not refund (#1337).** Before, "Check again" by that cashier was refused, and the till dropped the refund although Stripe had paid it.
- **A close refused `register_approval_invalid` no longer stays stuck (#1338).** This happened when the approval was older than 15 minutes when the close reached the store, or when a cash movement reached the store after the approval. A manager who then approved the close again got "The store has no refused closure to approve for this session.", or, when the same close had been refused `register_approval_required` before, approved that older variance and the store refused the close again. The later closes of that register waited behind it. The store now keeps its own variance with such a refusal, so a new approval by closure id works. The variance is not sent to the till. The refusal's `data` gains `sessionId` and `closureId`.
- A close that was refused before this update can be approved again too, with an updated POS app. If the till and the store disagree on the variance, the first new approval is refused once more and the second one works.

### Upgrading

1. **Update the plugin at any time.** The new mark and the manager's release need an updated VendurePOS app. An older app lets go of a refund at any refusal, as before.
2. **When a till holds a refund on a card sale:** press "Check again" after an hour, or let a manager end the refund. The store asks Stripe first. When Stripe has paid the refund, the store refuses to end it: do not give cash for it.
3. **Rolling back to 0.18.0.** There is nothing to undo in the database. A refund that was refused or given up stays refused. A refund that the plugin holds stays held and is not tried again until you update, and `tallyNeedsAdminCommands` lists it as a sale without an order. Finish the held refunds before you roll back.

### Known gaps

The known gaps of 0.18.0 other than #1337 are still open.

- **A refund that reaches Stripe very late can still be paid.** This needs a request that arrives more than an hour after the refusal, or after a manager has ended the refund. The customer may have been refunded again by then. The hourly task records it.
- **A refund cannot be ended while a card of the sale cannot be read.** This is so after a revoked key, when the payment method is gone, or when another Stripe account took the card. The till starts no other refund of the order until the card can be read again.
- **The check for a refund that Vendure already has looks at the order of the refund only.** It matters only when two commands with the same refund id name different orders, which the POS app never sends. Nothing is paid twice.

## 0.18.0 (2026-12-24)

**Once an hour the plugin now records refunds that were made in Stripe. A till refund that Stripe already holds money for is kept instead of refused.**

- No migration and no new option.
- `/tally/v1/info` does not change.
- **Changed behaviour:** the hourly task `tally-reconcile-pending-refunds` now also records refunds that were made in Stripe. Before, that happened only when someone refunded the order or ran the admin mutation.
- **Changed behaviour:** a till refund that Stripe paid and Vendure never recorded is now recorded after 24 hours. Before, it waited for the till for good, and the card refused every other refund.
- **Changed behaviour:** a till refund that Stripe has already paid, but that no longer fits the order, now stays on the till until a manager has looked at it. Before, it was refused.
- **Changed behaviour:** a till refund that the order itself no longer allows also waits while Stripe cannot be read, when a card on the order was paid through Stripe Terminal.
- **Changed behaviour:** on an order paid with a card first and cash second, a dashboard refund that was not made at Stripe can take up all that is left on the card. A till refund that would then come from the cash now needs an answer from Stripe first. That goes for a new refund too. While Stripe cannot be read, or when more than one payment method could be the one to read it with, the refund waits. When the payment is not in the connected Stripe account, it is refused. Before, it was paid in cash.

### Added

- **Refunds made in Stripe are found without anyone asking (#1294).** Once an hour the task reads the refunds of the last 7 days from Stripe, once for each secret key, and records those that Vendure lacks: one refund each, with Stripe's amount, a private note, no items and no till session. It never moves money. It needs a scheduler such as `DefaultSchedulerPlugin`. A store without one works as before.
- **A till refund that Vendure lost is recorded after 24 hours (#1294).** It gets the till's refund id, so sending it again never pays twice. The refund has no items and is not part of any till session. Its note says to check the items, and any part that was not paid to the card.
- `order.refund` version 4 has a new refusal, `refund_recorded`: the refund was already paid, and `refundedMinor` says how much, over all cards of the order. When Vendure has only a part of the refund and Stripe cannot be read for another card of the order, the answer is 503 and the till tries again. Versions 1 to 3 keep `invalid_payload`. An updated VendurePOS till sends version 4 and tells the cashier how much was paid.

### Fixed

- **The till no longer says that nothing was refunded when Stripe already holds money for the refund (#1327).** Stripe paid a refund, the answer was lost, and the order changed before the till sent the refund again. The plugin then refused it, the till dropped it and said that nothing was refunded, and giving the money in cash paid the customer twice. The plugin now looks at Stripe before it refuses. If Stripe holds money for this very refund, nothing is stored and nothing more is paid. The answer (HTTP 409, `needs_admin`, reason `held_at_stripe`) names the amount and the refunds at Stripe, and the till keeps the refund. The same goes when one of two cards was refunded and Stripe declines the other (that part of #1320), and when a refund was sent before its register was closed. A register with such a refund can still sell, refund other orders and close.
- **A refund that Stripe paid is no longer paid again in cash (#1326).** This needed an order paid with a card first and cash second, a lost answer, and a dashboard refund that took all that was left on the card without being made at Stripe: one that is unfinished, one that was settled by hand, or one in a refund state that the store added itself. The plugin now looks at Stripe before it pays such a refund from the cash.

### Upgrading

1. **Update the plugin at any time.** An updated POS app names the amount. An older one says only that a manager must check the refund in the store admin before any money is handed over.
2. **Expect older refunds in the reports after the update.** The first runs of the task record the refunds made in Stripe in the last 7 days, for 10 payments an hour. Each is dated when it is recorded, so the store report of that day falls by its amount. A day that is already closed does not change. If there are so many that a refund turns 7 days old before its turn, it is left out. That one, and older ones, are recorded when someone next refunds the order.
3. **Refund events go out for each of them.** If your store sends mail or books entries on Vendure's `RefundEvent`, it does so for these refunds too.
4. **When a till says that Stripe already holds money:** look up the refund that it names in Stripe. Do not give cash for it. The refund stays on the till, and that till starts no other refund of the order, until the refund can be recorded. In the case of #1326 that is when the unfinished dashboard refund becomes `Failed`. The plugin does that by itself only when it sent that refund to Stripe and Stripe does not list it an hour later. The Vendure admin has no button for it, so otherwise a developer must do it in the store's code (`OrderService.transitionRefundToState`), after a look in Stripe that the dashboard refund was not paid. Do not settle that dashboard refund by hand: it cannot be undone, and the till's refund then stays held.
5. **Rolling back to 0.17.0.** There is nothing to undo in the database, and the recorded refunds stay. Finish the refunds that the plugin holds before you roll back. 0.17.0 does not hold them. When the till sends one again, 0.17.0 refuses it, and the till drops it and can say that nothing was refunded. In the case of #1326 it is worse: 0.17.0 pays the refund again from the cash. If you must roll back before they are finished, do not press "Send again" for them, and look in Stripe before you give any money.

### Known gaps

The known gaps of 0.17.0 other than #1326 and #1327 are still open, except where an item below says something else. In the case of #1320 the till now keeps the refund, and what Stripe paid is recorded after 24 hours.

- **A refund that is held can still stay on the till for good.** After 24 hours the plugin records what Stripe paid, and when that is the whole refund, the till's next "Send again" ends it. It stays on the till when Stripe failed the refund later, and when the order has no room for it (the order gets a note then). A refund first sent at version 1 to 3 also stays when only a part went to a card; at version 4 the till says how much was paid and ends it. Until it is recorded, Vendure does not show the money that Stripe paid, so do not refund the order from the dashboard or from another till without looking in Stripe first.
- **The task does not reach every refund.** It reads at most the newest 1,000 refunds of the 7 days for each secret key, and all keys together get 60 seconds. It logs a warning when it could not read them all. A refund it cannot record, for example one above what was paid, takes one of its 10 places each hour until it is 7 days old.
- **The task skips a payment when it cannot tell which payment method took it.** That happens when several Stripe Terminal methods share the payment's code and no channel of the order has just one of them. A channel of its own does not prevent it, because Vendure also puts every method in the default channel. The task logs a warning each hour. Give each new shop's method its own code from the start. If you change the code of a method that has already taken payments, the task may not record refunds made in Stripe for those payments. Then run the admin mutation `tallyReconcilePendingRefunds` for the order in that shop's channel. The task also skips a payment, without a warning, when its code now belongs to a method that is not Stripe Terminal.
- **A restricted Stripe key was not tested with the new list.** It needs read access to refunds, which the plugin already uses. Without it the task logs a warning, and refunds are recorded as before.
- **The till drops a held refund when a later try is refused (#1337).** That happens when "Send again" is pressed under an account that may not refund, or, on an order with one card, after a second payment method got the same code. The till can then say that nothing was refunded. Look in Stripe before you give cash.
- **While Stripe cannot be read, a refund on an order with a Stripe Terminal card can wait.** After a revoked key, or a change of Stripe account on an order with two cards, that does not end by itself. With one card, a changed account means that the refund is refused each time. The till starts no other refund of the order until the plugin can read the payment at Stripe again.
- **The cash part of a split sale can wait or be refused after a refund made in Stripe.** This is about an order paid with cash first and then a Stripe Terminal card, when Vendure already shows a refund that the plugin found in Stripe. That can also be a till refund whose answer was lost and that was recorded after 24 hours. A till that sends `order.refund` version 1 to 3 pays a refund that takes only cash at once. A till that sends version 4, as an updated VendurePOS till does, asks the cashier first, and the plugin looks at Stripe before that question. While Stripe cannot be read, or when more than one payment method could be the one to read it with, the refund waits, and the till starts no other refund of the order. When the order has one card and the connected Stripe account does not have the payment, every try is refused. Nothing is paid in any of these cases.
- **A refund that the cashier confirmed can wait after a rollback.** The cashier says yes to another refund, the request never reaches the plugin, and the plugin then goes back to a release without `order.refund` version 4 (0.15.0 or older). The refund waits on the till, and that till starts no other refund of the order, until the plugin has version 4 again. Nothing is paid meanwhile. After that, "Send again" pays it once. If the register was closed in between, the refund is refused and nothing is paid. Start a new refund then. If another refund was made in Stripe in between, the till asks again.
- **An order paid in cash first can still pay a refund twice.** This needs a dashboard refund on the cash that is unfinished when the till sends the refund, so that the card pays it, a lost answer, and that dashboard refund marked as failed before the till sends the refund again. The refund is then paid from the cash without a look at Stripe.
- **When no single payment method can be used to read Stripe, a refund that the order no longer allows is still refused (one card).** An earlier try may have been paid. Look in Stripe before you give cash.
- **A refund sent as a cash refund is still answered without a look at Stripe.**
- **Vendure's register figures stay wrong for a refund that is paid out in a later session (#595).** The till sends a refund, the answer is lost, the register is closed, and the refund is sent again in the next session. An updated POS app counts it in the later session, whose drawer the cash comes from. Vendure still counts it in the session it was made in. If all the money was counted, Vendure's report shows the refund as cash over in the first session and as cash short in the second. The two differences cancel out. If the store asks for a manager's approval, both closing reports can need one. This stays so until a later version of the plugin.
- **A part-paid sale that is left over a register close gives two wrong closing reports (#1344).** Vendure counts all payments of an order in the session of the order. When a sale takes a part of its cash before the register is closed and the rest after it, the first report shows that part as cash over and the second shows it as cash short, although both counts were right. The two differences cancel out. If the store asks for a manager's approval, both reports can need one. Finish a part-paid sale before you close the register. The till warns about it on the count.

## 0.17.0 (2026-12-24)

**A till refund looks at Stripe before it is refused, and one that Stripe already paid is recorded even after its register was closed.**

- No migration and no new option.
- `/tally/v1/info` does not change.
- **Changed behaviour:** a till refund of an order with one card now waits when Stripe cannot be read. Before, it was refused.
- **Changed behaviour:** a card refund that Stripe already paid is now recorded even if its register session has been closed since. Any other refund for a closed session is still refused.

### Upgrading

1. **Update the plugin at any time.** Older tills work with it, but only an updated till shows the new messages. For a refund that is recorded after its register was closed, an older till says only that it went through, also when a part of it still has to be handed over in cash. The private note on the order says which part.
2. **Send refunds that still wait on a till again after the update.** A refund that 0.16.0 refused because its register was closed does not wait on the till any more, so the update does not find it. Look in Stripe whether it was paid.
3. **Check that every server can reach Stripe with a working key.** A till refund on a card now waits for as long as Stripe cannot be read. The reason is in the server log.
4. **Rolling back to 0.16.0.** There is nothing to undo in the database, and the recorded refunds stay. A refund that Stripe paid is then refused again once its register is closed.

### Fixed

- **A refund that Stripe paid is no longer lost when its register is closed (#1328).** The till sends a refund, Stripe pays it, the answer is lost, and the register is closed or taken over by another till. Until now the till's next try was refused, and Vendure never showed the refund. The plugin now looks at Stripe first. If this very refund is there, it is recorded once, under the session it was made in. If a part of it was still to be paid, for example the cash part of an order paid with cash and card, that part is paid now. The answer to the till names the parts that were paid now, and a private note on the order says which session the refund was made in, what Stripe had already paid, what was paid now, and which session was open at that moment. The POS app tells the cashier from its next release whether there is still cash to hand over; an older app only says that the refund went through. A closing report that has already been stored does not change. If Stripe has no such refund, the till's try is refused as before and nothing is paid.
- **The plugin now looks at Stripe before it plans a till refund on a card (#1321).** This affected orders with one card payment on Stripe Terminal. When Stripe's answer to a refund was lost and the till sent the refund again, the plugin could refuse it although the money had gone out, for example because the store's Stripe key had stopped working or the payment method had been disabled. In a rare order of events a new refund then paid the customer twice. When the refund reaches the card, the plugin now looks at Stripe first. It records the refund it finds there if that still fits the order; Known gaps says what happens if it does not. Some refusals still come without that look: when less is left to refund than the till asks for, and when no single payment method can be used to read Stripe. Such a refusal does not prove that nothing was paid. While Stripe cannot be read, the till is asked to send the same refund again. The reason is in the server log. This is also so when the payment method is disabled or its code is gone: the plugin's refusal names that reason only while Stripe can be read. Orders with two or more cards already worked this way, except that a key that stopped working between the two cards could still end in a refusal. That refund now waits too. Refunds that were already paid twice are not corrected.
- **A refund now says so when Stripe does not know the payment (#1321).** This happens after a store changes its Stripe account. On an order with one card the refund is still refused, but the message no longer says that nothing was refunded: it says that the till could not check, and to look in the old Stripe account first. The refusal carries `stripeCheck: 'payment_unknown'` in its data. The POS app shows this text from its next release; an older app still says that nothing was refunded.

### Known gaps

The known gaps of 0.16.0 other than #1321 are still open.

- **A refund can wait for as long as Stripe cannot be read.** While it waits, the till cannot make another refund of that order, and it does not show the reason. The server log has it. Do not refund the order in cash from another till or the dashboard meanwhile: if Stripe has already paid, the customer is paid twice. Look in Stripe first.
- **If the order changes while a refund is on its way, the refund can wait for a day or more.** This happens when the card's share of the refund is then another amount and the first request never reached a payout: Stripe refuses the second amount for at least 24 hours.
- **A change of Stripe account can still hide a refund that was paid.** If Stripe's answer was lost just before the change, the plugin cannot see that refund any more. Giving the money back in another way then pays twice. Look in the old Stripe account first.
- **When no single payment method can be used to read Stripe, for example because two share a code, the refund is still refused with "nothing was refunded" (one card).** An earlier try may have been paid. A new card refund is stopped by the one Stripe has, but cash is not. Look in Stripe before you give cash.
- **The till can still say that nothing was refunded when the order changed in the meantime (#1327).** For example, Stripe paid the card's share, the answer was lost, and someone refunded a part in cash before the till sent the refund again. The plugin refuses, and its message names the refund at Stripe, but the till does not show that. When less is left to refund than the till asks for, the plugin's message does not name the refund at Stripe either. Giving the money in cash then pays twice. Look in Stripe before you refund such an order again.
- **When Stripe declines the refund on one of two cards, the refund on the other card is still not recorded (#1320).** The till says that nothing was refunded. Look in Stripe before you refund such an order again.
- **A refund that Stripe paid can be paid again in cash (#1326).** This needs an order paid with a card first and cash second, a lost answer, and an unfinished dashboard refund that takes all that is left on the card.
- **No closing report counts a refund that is recorded after its register was closed (#1328, #595).** If a part of it is then paid in cash, that cash is missing from the drawer that is open now, and no line in its report explains it. The private note on the order does. Send waiting refunds again before you close the register.
- **If the till has closed the session but its closing report has not reached Vendure yet, the report's expected cash counts such a refund,** although the drawer was counted before. The report then shows a difference of that amount. If the store asks for a manager's approval above a set difference, the report may need one.
- **A refund for a closed session is still refused without an answer from Stripe in two cases:** when it is sent as a cash refund, and when no single payment method can be used to read Stripe (one card). The till then says to open the register and try again. That starts a new refund, and in cash it can pay twice. Look in Stripe first.
- **A request that reaches Stripe very late can be missed.** If the refund was sent again and refused for another reason before the first request arrived, the first one can still pay.

## 0.16.0 (2026-12-24)

**Refunds made in Stripe are recorded in Vendure, and requests at the same moment no longer spoil stock or refunds.**
- No migration and no new option.
- New in `/tally/v1/info`: `order.refund` version 4.
- **Changed behaviour:** a dashboard refund or cancel that used to go through wrongly is now stopped. A stopped refund shows as `Failed` on the order.

### Upgrading

1. **Release the plugin before the app.** Update the plugin first, then the tills. Tills of today work as before, except as in point 2.
2. **A refund made in Stripe now stops the next card refund of that order (#1294).** See the entry under Fixed. Tills refuse such a refund until the app's next release can ask the cashier; in the dashboard they are refused until 30 seconds after the last attempt that was stopped.
3. **Tell everyone who makes refunds in the Vendure dashboard to look at the refund's state.** Vendure's refund dialog reports success even when the refund is `Failed`. The reason is in the refund's metadata.
4. **Restricted Stripe keys need one more permission:** read access to disputes. Without it sales still work, but the note on an order says that disputes could not be read.
5. **Rolling back to 0.15.0.** There is nothing to undo in the database.
   - The recorded refunds stay in Vendure, but 0.15.0 no longer asks: it refunds what the card payment has left without saying that money already went back in Stripe.
   - 0.15.0 does not know `order.refund` version 4. This only matters once a till or your own software sends it: let its waiting refunds go through first.

### Added

- **`order.refund` version 4 (#1294).** It carries `foundRefundsMinor`, the amount already refunded in Stripe that the cashier has seen. Versions 1 to 3 cannot carry it and otherwise work as before.

### Changed

- **`tallyReconcilePendingRefunds` also records refunds made in Stripe (#1294).** The Admin mutation still settles or fails pending refunds. It now also adds the refunds Stripe has on the order's card payments that Vendure does not, and returns both. It moves no money.

### Fixed

- **A refund made in the Stripe dashboard is now recorded in Vendure (#1294).** Before, Vendure never heard of it: the payment stayed paid in full, the store reports did not count the money, and every later refund of that payment was refused for good. The plugin now adds a refund to the order, with a private note, when someone next refunds the order at a till or in the dashboard, or when the Admin mutation `tallyReconcilePendingRefunds` runs. It is dated on the day it is recorded; Stripe's own date is in the note. No items are returned and no stock changes.
  - **The same goods are not paid back twice.** A refund made in Stripe names no items, so the next card refund of that order is stopped to say so. In the dashboard it becomes `Failed` with the reason, and so does every further card refund of the order until 30 seconds have passed since the last one that was stopped. After that a refund goes through. In rare cases it goes through sooner: when the server or the browser needs more than 30 seconds between two cards of one refund dialog. The wait is there because Vendure's refund dialog sends one request for each ticked payment, faster than anyone can read the reason. At the till it is refused, as before, until the app can ask the cashier: `order.refund` version 4 carries the amount already refunded in Stripe (`foundRefundsMinor`), and is refused with `found_refunds_unconfirmed` when it is missing or wrong.
  - **Known limits.** A Stripe refund the plugin cannot record, for example one in another currency than the order, does not stop a dashboard refund of another card of the order; the till refuses that refund. The README lists when that is. The other way round, a dashboard refund to a card now also becomes `Failed` when the refunds of another card of the order cannot be read, for example because that card was charged by another Stripe account. The reason says whether trying again can help; if not, make the refund in Stripe. A till that does not send version 4 yet can still refund such an order in cash, so the same goods can be paid back in Stripe and from the drawer, as before. While Stripe cannot be reached, a refund made there that is not recorded yet cannot be seen; a refund to a card then fails too, but a refund of a split sale that takes only cash goes through. A refund made for a till whose answer was lost is left for that till, and until the till sends it again, the till refuses other card refunds of the order, and the dashboard refuses those of the same card.
- **Two tills can no longer both take a coupon's last use at REPEATABLE READ (#1221).** On a store whose database connections default to REPEATABLE READ, two till sales at the same moment could each be recorded with the last use. This could happen even if only one of the store's servers was above READ COMMITTED. The second sale is now refused. On a server above READ COMMITTED it first gets a retryable error, and is refused when the till sends it again. Stores where every server is at READ COMMITTED, Postgres's default, were not affected.
- **Two tills can no longer both refund the same order at REPEATABLE READ (#1251).** Two till refunds of one order at the same moment could both pay out, even when only one of the store's servers used an isolation level above READ COMMITTED. The second refund is now refused. On a server above READ COMMITTED it first gets a retryable error, and is refused when the till sends it again. Stores where every server is at READ COMMITTED, Postgres's default, were not affected.
- **Overlapping commands on the same register.** On a store where any server is at REPEATABLE READ or SERIALIZABLE, a refund, a cash movement, an open or a closure that waited for another command on the same register could act on the register's old state. For example, a refund could be recorded in a session that had just closed. A refund that waited for a register's first open could be refused although the register was open. A command that waited on a server above READ COMMITTED is now asked to try again and then gets the right answer (#1253).
- **Two first sales for the same new email no longer create two customers at REPEATABLE READ (#1262).** On a store where any server is above READ COMMITTED, two till sales at the same moment could each create a customer for that email, and a coupon limited per customer then counted them apart. The second sale now uses the first one's customer; on a server above READ COMMITTED it first gets a retryable error, and succeeds when the till sends it again. To make this work, the plugin keeps up to 256 rows with the status `lock` in `tally_command`, which are not commands and never hold an email address.
- **Command ids that start with `customer-lock:` are now refused (#1285).** The plugin keeps its own rows under those ids. This only matters if you send commands from your own software: a request with such an id is refused as a whole. The POS app never sends one.
- **Two servers that start together on a new store no longer create the POS methods twice (#1264).** This affected stores whose servers run above READ COMMITTED, when two of them started at the same moment on a store the plugin had not set up yet. At REPEATABLE READ the store could end up with two of each: the shipping and payment methods, the walk-in customer, the no-tax category and the custom item. At either level the second server could also fail to start.
- **A till refund with restock no longer puts too little back when the line's stock came from two locations (#1286).** Before, a line that was refunded in parts, or whose fulfilment had been cancelled and made again, could end with a stock count that was too low, although the refund itself was right. For example, 5 sold from two locations and refunded as 4 and then 1 left the stock 1 short. A refund with restock now puts back every item it refunds that is still out, and in total never more than was sold. As before, items can go back to another of the line's locations than the one they came from. Stock counts that are already too low are not corrected.
- **Cancelling a till order in the Vendure dashboard while a till refund puts it back in stock no longer puts the items back twice (#1261).** The cancel now waits for the refund and then goes through, with the right stock. On a server above READ COMMITTED it fails with a message instead and changes nothing, and it works when you make it again. Cancelling the fulfilment of a till order whose items a refund already put back is refused too.
- **Two cancels of one till order at the same moment no longer lower the allocated stock twice (#1275).** This affected orders whose fulfilment had been cancelled first, so that their items were allocated again. Two dashboard cancels at once each lowered the allocated stock, so the store showed more for sale than it had and could sell too much. A cancel that asks for more than is still allocated is now refused with a message and changes nothing. Stock counts that are already wrong are not corrected.
- **Two cancels at the same moment no longer put an item back in stock twice when it was added to a till order in the Vendure dashboard (#1276).** The checks of #1261 and #1275 missed items that an admin had added by changing a till order. Two dashboard cancels of such an item at once both went through and put it back twice, or lowered its allocated stock twice. Cancelling part of such an item and then its whole fulfilment put too much back too. The cancel that asks for too much is now refused with a message and changes nothing. Once some items of a fulfilment have gone back into stock, cancelling that fulfilment on its own is therefore refused for good; cancel the order instead. Storefront orders work as before. Stock counts that are already wrong are not corrected.
- **A refund from the Vendure dashboard and a till refund of the same order can no longer pay out more than was paid (#1263).** Before, both could go through when they were made at the same moment. The dashboard refund that no longer fits is now recorded as `Failed`, with the reason in its metadata, and nothing is refunded. A dashboard refund made while another refund or change of the order is in progress is also `Failed`, and can be made again. On a server above READ COMMITTED the dashboard can show an error instead, and then nothing is recorded.
- **A dashboard refund of a cancelled till payment is no longer recorded as settled (#1278).** Before, refunding a till payment that had been cancelled in the Vendure dashboard was recorded as `Settled` in full, so the store's records showed money going back for a payment that no longer stood. The refund is now recorded as `Failed`, with the reason in its metadata, and nothing is refunded. Refunds already recorded are not changed. Stripe Terminal payments were not affected.
- **A coupon switched on while a till sale is being recorded can no longer be used more often than its limit (#1257).** Before, two till sales at that moment could both take the last use. The sale now gets a retryable error, and is recorded or refused when the till sends it again.
- **A till sale now says when Stripe already shows a refund or a dispute of its card payment (#1153).** Stripe can have captured the card before the sale is recorded, for example when a first try failed after the capture and the till sent the sale again. Money given back in Stripe in the meantime went unnoticed. The order now gets a private note that names the refunds and disputes, or says that Stripe could not be read. Vendure still shows the payment as paid in full, and the sale is recorded as before. A restricted Stripe key needs read access to disputes for this.
- **A till refund that is sent again is no longer paid a second time from the order's other card (#1306).** This affected orders paid with two or more cards on Stripe Terminal. When Stripe's answer to a refund was lost, the till sent the refund again. If a pending refund on another card of the order had failed in the meantime, the refund could then be paid from that card too, so the customer got the money twice. The plugin now asks Stripe about every card of such an order first, and records the refund on the card it was paid from. While Stripe cannot be reached for one of the cards, the refund is not made and has to be sent again. The same goes when a refund was already paid at Stripe, or one of the cards cannot be looked up, and a payment method is disabled, gone or shares its code: the till is asked to send the refund again until the store has put the method right. The reason is in the server log. Refunds that were already paid twice are not corrected.
- **A till refund now waits for a dashboard refund of the order's other card (#1309).** This affected orders paid with two or more cards on Stripe Terminal. A till refund made while a dashboard refund of one of the cards was still on its way could pay back one card and then be refused, without saying that this card had been refunded. Nobody was paid twice. The till refund now waits for the dashboard refund and counts it before any card is paid. A second fix also covers orders with one card. If Vendure refuses a refund after a card was already paid back, for example because the store's own refund rules do not allow it, the till is now asked to send the refund again. It is recorded once Vendure accepts it, as long as the refund still fits the order and the register session is still open. Before, the till was told that the refund was refused. The reason is in the server log. Refunds whose refusal was stored before the update stay refused.
- **Two fulfilments of one till order at the same moment no longer sell the same items twice (#1293).** This affected till orders with items still to fulfil in the Vendure dashboard, for example after their fulfilment had been cancelled there. Two such requests at once could both go through and sell the same items twice. A fulfilment made at the same moment as a cancel could also sell the items that were just cancelled. Stock and allocated stock then ended too low. A fulfilment that asks for more than is left to fulfil is now refused with a message and changes nothing. On a server above READ COMMITTED the second of two such requests gets a database error instead of that message, and changes nothing either. When one request names the same line twice and asks for too much, it is refused, but the number left in the message is too low. One request for a till order and a storefront order together is refused as a whole when the till order's part is too much. Storefront orders on their own work as before. Stock counts that are already wrong are not corrected.
- **Two cancels of parts of one till order at the same moment are both counted (#1299).** Before, two such cancels in the Vendure dashboard both went through, but the order kept the wrong quantity and total. For example, two cancels of 1 of 3 items left 2 items on the order instead of 1. The second cancel now waits for the first, and both are counted. On a server above READ COMMITTED the second one fails with a message instead and changes nothing, and it works when you make it again. Storefront orders work as before. Orders that are already wrong are not corrected.

### Known gaps

These were found since 0.15.0. All of them were there before, except where it says so.

- **The till can say that nothing was refunded although Stripe paid (#1321).** With one card, this happens when Stripe's answer to a refund is lost and the store's Stripe key then stops working before the till sends the refund again. In a rare order of events a new refund then pays the customer twice. Look in Stripe before you refund again.
- **A till refund over two cards can pay one card and not be recorded in Vendure (#1320).** This happens when Stripe refuses the second card for good, or when Stripe's answer is lost and the other card is refunded in the dashboard before the till sends the refund again. When Stripe refused the second card, the app says that nothing was refunded. Look in Stripe before you refund again.
- **A refund command that was refused and arrives once more much later can pay again (#1320).** This needs a new refund in between. The POS app never sends a refused command again, so this only matters if you send commands from your own software. New in 0.16.0: it can also happen on a store whose own refund rules do not allow a refund to become `Failed`.
- **Stock can still end wrong after some dashboard cancels (#1277).** These are faults in Vendure itself.
  - When part of a line is fulfilled and some of its items are then cancelled, too much can go back into stock. For example, of 3 items, fulfil 2 and cancel 1: stock ends 1 too high. New in 0.16.0: two such requests at the same moment used to end right by luck, and now end wrong like the same two one after the other.
  - When the stock of a line came from two locations and part of it was already put back, a later cancel can put too little back.
  - An item can go back to another of the line's locations than the one it came from. Deleting a stock location deletes its cancel records.
- **Changing a till order's quantities while another admin cancels items of it can lose the change (#1317).** Both answers say that it worked. New in 0.16.0: in rare cases one of the two fails with a database error instead and changes nothing.
- **On a server above READ COMMITTED:**
  - a till refund with restock that waits for a fulfilment of the same items does not put them back into stock (#1312);
  - a cancel and a fulfilment of the same untracked items at the same moment can both go through (#1300). No stock count is wrong;
  - one of two overlapping requests can get a retryable error once, and works when the till sends it again. Another plugin's own request on the same order can fail once too.

## 0.15.0 (2026-12-21)

**Coupon codes on till sales, the channel's shipping methods for the till, and larger dropped till updates.**
- No migration and no new option.
- New in `/tally/v1/info`: `coupons: true`, `shippingMethods` and `droppedCommands.maxRowBytes`.
- **Changed behaviour:** `order.create` accepts coupon codes from version 6. Until now every sale with a code was refused.

### Upgrading

1. **Release the plugin before the app.** Update the plugin first, then the tills. A till that does not know the new `/info` fields works as before.
2. **Check your coupon promotions.** Once the plugin and the till are both updated, cashiers can use the coupon codes of the till's channel, and till sales count towards their usage limits.
   - **A per-customer limit does not bind walk-in sales.** For a sale with no known customer and no email address, the plugin checks the promotion's total limit only, because all walk-ins share one customer record. Set a total limit on a code that must not be used freely.
   - A refund does not give a use back.
3. **Rolling back to 0.14.0.** There is nothing to undo in the database, and orders already recorded keep their codes. Let every till send its waiting sales first: 0.14.0 refuses a new sale that carries a coupon code. Drop any large till update first too, because 0.14.0 has the 64 KiB limit even for a single one.

### Added

- **Till sales can carry coupon codes (#1199, #1200).** `order.create` versions 6 to 15 record up to 10 codes as Vendure promotions on the order, and the sale counts towards their usage limits. Only the promotions of the codes sent are applied; automatic promotions stay off till orders. `/tally/v1/info` advertises `coupons: true`.
  - A code that is invalid or no longer applies is refused as `coupon_invalid`. A discount that differs from the server's by more than the rounding allowance is refused as `total_mismatch`. Nothing is stored in either case, and the till can send the sale again with the amount as its own discount.
  - The promotions are locked before the usage check, so two tills cannot both take the last use. This holds at READ COMMITTED, Postgres's default; on a store that runs at REPEATABLE READ it is not proven (#1221).
  - Tax-exempt sales with codes are still refused. So is any code that discounts shipping, mixes item and order discounts, matches more than one promotion, or uses an action that does something when the promotion is switched on or off for an order, such as adding items.
  - A sale with a code and a fee can be refused, because Vendure may count the fee in an order-percentage discount.
- **The channel's shipping methods (#1207).** `/tally/v1/info` adds `shippingMethods`, a list of `{ id, name }`, so a cashier can choose a method when adding a shipping charge. The chosen method's code is saved in the order's existing `tallyShipping` custom field. The order's shipping line still uses the plugin's own `tally-in-store` method at the cashier's typed price; the chosen method's calculator and checker do not run. Any session with `TallyPosSell` or `CreateOrder` sees these codes and names.
- **One large dropped till update (#1174, #1181).** A manager can now drop a single till update of up to 1 MiB, such as the closure of a very long register session. A list of two or more keeps the 64 KiB limit. `droppedCommands` adds `maxRowBytes: 1048576`. A body over the route's limit answers 413 `drop_too_large` and records no attempt.

### Changed

- **Unknown coupon codes are counted (#1199).** The server counts codes that no enabled promotion of the channel has, per till session, and logs a warning from the second attempt on. It logs only the first three characters of such a code; a known code that is refused can be logged in full. The count refuses nothing, is kept in memory for up to 1,000 sessions, and starts again when the server restarts.

### Fixed

- **A missing “POS no tax” category (#1199).** Coupon pricing now answers 503 `store_setup` instead of 500 when a custom item needs that category and the store does not have it.

## 0.14.0 (2026-12-18)

**A manager's record of dropped till updates, `terminal/find` for a card leg whose answer was lost, and fixes for stores at REPEATABLE READ or SERIALIZABLE.**
- Two migrations, 1792600000000 and 1792700000000. Run them in that order, before starting the new version.
- New `/tally/v1/info` markers: `droppedCommands: { v: 1, maxCommands: 50, maxBytes: 65536 }` and `terminalFind: { v: 1 }`.
- **Changed wire value:** `terminal/status` no longer answers the state `captured`; a captured PaymentIntent answers `authorized` (#1143).

### Upgrading

1. **Release the plugin before the app.** Update the plugin first, then the tills.
2. **Run the migrations with no card payment in progress at any till.** Add both to your `migrations` list. They run in this order:
   1. `TallyPosDroppedCommands1792600000000` (#1102) adds `droppedKey` and `droppedCommands` to `tally_register_approval`, and a unique partial index on issued dropped-till-updates records per (channel, sorted command ids).
   2. `TallyPosTerminalLeg1792700000000` (TallyUI#2466) creates the `tally_terminal_leg` table, unique on (channel, `clientPaymentId`). A card leg collected by the old version has no row: `terminal/find` answers `unknown_payment` for it, its uncaptured hold lapses at Stripe, and the till asks for payment again.
3. **Rolling back to 0.13.0.** The new columns and table can stay; 0.13.0 ignores them. To remove them, run the `down` of 1792700000000, then 1792600000000, with this version's package, then start 0.13.0.
   - The 1792700000000 `down` deletes every card leg record, including the closed rows that stop a released leg from being charged later. Run it only with no card payment in progress.
   - The 1792600000000 `down` deletes every dropped-till-updates record, and with it the only copy of those updates.

### Added

- **`terminal/find`: what became of a card leg (TallyUI#2466).** `POST /tally/v1/terminal/find { clientPaymentId }` answers for a till that lost a collect's answer. `terminal/collect` now records each leg in `tally_terminal_leg` before it calls Stripe, and only ever presents the recorded PaymentIntent to a reader.
  - A leg with no PaymentIntent proves no card was asked for: `find` closes it and answers `404 unknown_payment`, and a later collect for it answers `payment_cancelled` before calling Stripe. A PaymentIntent created after `find` closed the leg is cancelled (best effort) and never sent to a reader. No answer depends on the leg's age.
  - A leg with a PaymentIntent: `find` reads it from Stripe on every call and answers as `terminal/status` does, with Stripe's amount. A missing PaymentIntent, or one whose metadata does not match, answers `409 store_configuration`.
  - Every leg and lookup is per channel, and the route has `terminal/collect`'s permissions.
  - `terminal/collect` matches a retried leg on method, amount and currency, so a till that re-keys its order keeps its leg. A reuse refusal (`client_payment_id_reused`) names the recorded PaymentIntent when one is recorded. A collect whose `paymentIntentId` differs from the recorded one answers `404 unknown_payment`, and the losing collect of a race answers as `find` does. A retry without `paymentIntentId` retrieves the recorded PaymentIntent instead of creating another, also after Stripe's 24-hour idempotency window (#685).
  - `/tally/v1/info` advertises `terminalFind: { v: 1 }`. Migration `TallyPosTerminalLeg1792700000000`.
- **A manager's record of dropped till updates (#1102).** `POST /tally/v1/register-approvals` accepts `{ droppedCommands, droppedBy, username, password }`: a manager with `ApproveTallyPosVariance` (or SuperAdmin) approves dropping up to 50 refused or stuck till updates, and the store keeps each one's full payload in the approval row before the till removes anything. The answer is the record (`drop`), never a proof. The same command ids sent again return the stored record; a list over 64 KiB is refused whole with 413 `drop_too_large`. Failed attempts share the approval rate limits. `/tally/v1/info` advertises `droppedCommands: { v: 1, maxCommands: 50, maxBytes: 65536 }`. Migration `TallyPosDroppedCommands1792600000000` adds the columns and a unique partial index on issued records per (channel, sorted command ids).

### Changed

- **A captured card leg reads as `authorized` (#1143).** `terminal/status` answered `captured` for a PaymentIntent Stripe had already captured, a state tills do not know, so the till saw an unknown outcome. It now answers, as the new `terminal/find` does, `authorized` with `amountMinor` from its `amount_received` and the card's brand and last 4 digits, as for a held payment. `order.create` still verifies the PaymentIntent under its lock and refuses one whose received amount is not the payment's. A refund or dispute in Stripe does not change the answer. No migration.

### Fixed

- **A racing parked-sale approval at REPEATABLE READ (#1123).** On a store whose database connections run at REPEATABLE READ, the later of two racing take-over or discard approvals for one parked sale now gets the recorded answer (200 for the same taker, 409 `takeover_recorded` or `discard_recorded` otherwise), as at READ COMMITTED, instead of a 500. Its pending row is removed. No migration.
- **Failure limits for manager approvals and cashier checks hold at any isolation level (#1155).** On a store whose database connections run at REPEATABLE READ or SERIALIZABLE, a burst of concurrent wrong attempts could pass the per-user and per-username limits on `POST /tally/v1/register-approvals` and `POST /tally/v1/cashier-checks`. Each limit check now runs at READ COMMITTED, after its lock. At SERIALIZABLE, an approval step that hits a serialization failure is run again, up to 3 more times, before it answers 500; the password is checked once. The parked-sale race from #1123 now gets the recorded answer at SERIALIZABLE too. No migration.
- **A racing drop of till updates at REPEATABLE READ (#1151).** On a store whose database connections run at REPEATABLE READ, the later of two racing manager approvals to drop the same till updates now gets the recorded drop, as at READ COMMITTED, instead of a 500. Its pending row is removed. No migration.

## 0.13.0 (2026-12-17)

**A manager's take-over and discard of parked sales, tighter Stripe Terminal locking, and a hardened approval table.**
- Five migrations, 1792100000000 to 1792500000000. Run them in that order, before starting the new version.
- New `/tally/v1/info` markers: `parkedTakeover: { v: 1 }`, `parkedDiscard: { v: 1 }` and `registerApprovalCounted: { v: 1 }`.

### Upgrading

1. **Release the plugin before the app.** Update the plugin first, then the tills.
2. **Add the five migrations to your `migrations` list** and run them before starting the new version. They run in this order:
   1. `TallyPosParkedTakeover1792100000000` (#970) adds `kind`, `draftId`, `parkedBy`, `parkedAt` and `takenBy` to `tally_register_approval`. `sessionId` and `variance` become nullable. It also adds a unique partial index on issued take-overs.
   2. `TallyPosApprovalCreatedAtTz1792200000000` (#974) rewrites `tally_register_approval.createdAt` as `timestamp with time zone`. **It briefly locks and rewrites the table.**
   3. `TallyPosAttemptIndexes1792300000000` (#974) adds partial indexes for failed manager approvals and cashier checks. New approvals and cashier checks wait while the indexes build.
   4. `TallyPosHashedAttemptIdentifiers1792400000000` (#974) replaces each attempt row's username with its SHA-256 digest. **It cannot be undone.** It needs Postgres 11 or later, and it is safe to run again.
   5. `TallyPosParkedIndexBothKinds1792500000000` (#1098) replaces the take-over-only index with `IDX_tally_register_approval_parked`, which covers take-overs and discards. It fails only if a row was edited by hand to make a second issued approval for one parked sale. In that case the migration rolls back and leaves the old index in place: remove the duplicate and run it again.
3. **Run a scheduler.** The new `tally-prune-attempts` task deletes failed attempts once they are older than their 15-minute window, for example under Vendure's `DefaultSchedulerPlugin`. Without a scheduler, failed attempts are kept, as before.
4. **Rolling back to 0.12.0.** Run the `down` of 1792500000000 to 1792100000000 in reverse order with this version's package, then start 0.12.0. The 1792400000000 `down` does nothing.
   - The 1792100000000 `down` deletes every parked take-over and discard record.
   - The digests from 1792400000000 stay. For one 15-minute window, 0.12.0 counts failures per name from zero.

### Added

- **A manager approves a take-over of a parked sale (#970).** `POST /tally/v1/register-approvals` accepts `{ parkedSale: { draftId, parkedBy, parkedAt }, takenBy, username, password }`.
  - It checks the manager's credentials and stores one `parked_takeover` record per park instance (draft, stamp and park time). A sale parked again needs a fresh approval.
  - A retry from the same taker gets the original record back. A different taker gets 409 `takeover_recorded`.
  - It issues no proof, so it can never approve a closure.
  - It shares the approval rate limits. A take-over that succeeds is not counted as a failed approval: a failure is now any attempt row with no `approvedBy`.
  - `GET /tally/v1/info` advertises `parkedTakeover: { v: 1 }`. Migration `TallyPosParkedTakeover1792100000000`.
- **A manager approves a discard of a parked sale that holds payments (U11).** The same route accepts `{ parkedDiscard: { draftId, parkedBy, parkedAt }, sessionId, discardedBy, username, password }` and stores a `parked_discard` record.
  - A replay of the same park instance returns the stored record without checking credentials.
  - A take-over and a discard of the same park instance refuse each other: 409 `takeover_recorded` or 409 `discard_recorded`.
  - `GET /tally/v1/info` advertises `parkedDiscard: { v: 1 }`. It has no migration of its own: it uses the columns from 1792100000000, and 1792500000000 adds discards to the unique index.
- **Approval from counted figures (#1012).** `POST /tally/v1/register-approvals` also accepts `{ sessionId, counted, username, password }`, with `counted` in store units. The store computes the variance from `counted` and its own live expected for the session, by the close's own formula, and binds the proof to it; the answer never carries a figure. A till on a store whose money precision differs from its currency's digits no longer has its proof refused `variance_mismatch` for a variance it could not compute exactly. Additive: the variance and closure id forms are unchanged, no migration, and `GET /tally/v1/info` gains `registerApprovalCounted: { v: 1 }`.
- **Migration `TallyPosAttemptIndexes1792300000000`** and the scheduled task `tally-prune-attempts` (#974). The migration adds partial indexes for failed manager approvals and cashier checks. The task runs hourly and deletes failed attempts once they are older than their 15-minute rate-limit window. Issued approvals and verified cashier checks are kept, since closures, takeovers, orders and refunds reference them. The task needs a scheduler (for example Vendure's `DefaultSchedulerPlugin`); without one, failed attempts are kept, as before. While the indexes build, the migration briefly blocks new manager approvals and cashier checks. The first run of the task removes the whole backlog of old failed attempts. Add the migration to your `migrations` list.

### Changed

- **Migration `TallyPosApprovalCreatedAtTz1792200000000`.** `tally_register_approval.createdAt` becomes `timestamp with time zone`, so the approval rate-limit window no longer depends on the connection's time zone (#974), as #973 did for cashier checks. Existing rows are converted as if written in the time zone of the session that runs the migration; only stores whose database connections differ in TimeZone were affected. The migration briefly locks and rewrites the table. Add the migration to your `migrations` list.
- **Migration `TallyPosHashedAttemptIdentifiers1792400000000`** (#974). Manager-approval and cashier-check attempt rows no longer keep the username as typed: `targetIdentifier` in `tally_register_approval` and `tally_cashier_check` holds the SHA-256 hex digest of the trimmed, lower-cased name. A password typed into the username field is not stored in plain text. Someone with a database copy can still guess a weak password from its unsalted digest, so protect backups as before. The rate limits are unchanged. Add the migration to your `migrations` list and run it before starting the new version. It requires Postgres 11 or later for `sha256()` and skips rows that already hold a digest, so it is safe to run again. It cannot be undone: rolling back keeps the digests, so the older plugin counts failures per name from zero again for at most one 15-minute window. During a rolling deploy, old instances still write plain names, and old and new instances count the same name separately until the old ones stop. The pruning task needs a scheduler to delete failed rows once they are older than the window. Verified checks and issued approvals that old instances write during the deploy are never pruned and keep the plain name, since the migration does not run again.
- **One issued approval per parked sale, at database level (#1098).** Migration `TallyPosParkedIndexBothKinds1792500000000` replaces `IDX_tally_register_approval_takeover` with `IDX_tally_register_approval_parked`, a unique partial index over issued `parked_takeover` and `parked_discard` rows on (channel, draftId, parkedBy, parkedAt). The `down` of `TallyPosParkedTakeover1792100000000` deletes both parked kinds before it drops their columns.
- **A custom tax line strategy that reads the address can now refuse a till sale (#495).** On a store whose `taxLineCalculationStrategy` is not Vendure's `DefaultTaxLineCalculationStrategy`, an `order.create` (v11+) sale that carries a billing or shipping address is checked line by line: the strategy is asked for each line's tax lines with the address and without it. If the rates differ, or the strategy throws without the address, the sale is refused `tax_zone_mismatch` with `data.cause: 'tax_lines'`, unstored, and a server warning names the line and both rate lists. Before, such a sale was stored with only a `tax_rate_mismatch` warning. Stores on the default strategy are unchanged. A promotion condition that reads the address is not checked; the total stays held by the bridge bound. No migration, no new refusal code.
- A Stripe Terminal till route whose Stripe call is refused with HTTP 401 or 403 (a revoked, wrong or restricted secret key) now answers `409 store_configuration` with the store-setup message, instead of `502 stripe_refused`. The server warning still names Stripe's status, code and request id. Other Stripe refusals are unchanged.
- A till terminal call that Stripe refuses (`stripe_refused`) now logs Stripe's status, code, request id and message, with the PaymentIntent when there is one (#1081). The answer to the till is unchanged. Since the 401/403 change above, those two cases log as `store_configuration`, so a search for `stripe_refused` no longer finds them.
- A Stripe Terminal till route that refuses `store_configuration` now logs the cause (the secret key or isolation fault, or the currency and money precision) as a server warning, as `order.create` does since #680. The answer to the till is unchanged (#733).
- The plugin no longer imports private Vendure `dist` paths. The Shop API order history finds `OrderHistoryEntry` by entity name, and channel permissions use the plugin's own helper (#1077, #974). A Vendure minor release that moves its internal files no longer breaks the plugin. A test now refuses such imports.

### Fixed

- **A card sale whose Stripe hold was cancelled before it was recorded is refused (#1019).** `createPayment` reads the PaymentIntent again after taking its lock. Before, a hold cancelled between the first read and the lock was recorded as Authorized on a dead hold. This adds one Stripe read per card sale.
- **`order.create` and `order.refund` lock a sale's Stripe Terminal PaymentIntents in sorted order (#1030, #1046).** This is the order a rejection already used, so a split-card sale, a resend, a rejection and a refund can no longer deadlock on the same intents. Amounts and reported paths keep the till's order.
- A Failed refund whose `tallyFailedObservedAt` is empty or not a string is no longer marked-failed, matching TallyUI’s connector (#1024). Previously its lines stayed refunded and a sales report including it could fail on the timestamp cast. No migration.
- After an uncertain Stripe Terminal capture, settling again checks the PaymentIntent first. A full capture is reported as settled without another capture request; if the hold still requires capture, the retry uses a fresh key so Stripe does not replay the earlier failure (#1032).
- The pending-refund task now finds a late Stripe landing on an uncertain admin refund whatever the database session's time zone (#738). Its filter assumed the session was within 14 hours of the server's time zone and could miss a landing near the end of the 24 hours otherwise.
- A Stripe Terminal admin refund is refused with `refund_key_used` when another refund of the payment already carries its idempotency key and Stripe holds no live refund under that key to adopt, as a second click that read the refunds before the first one's row existed would. Before, once that row had failed, Stripe replayed its answer and a second row could record the same Stripe refund (#738).
- **A Pending card refund the POS cannot match gets one order note (#738).** When Stripe's refund under a Pending row's key is already recorded on another refund of the payment, or refunds a different amount, the row stays pending and counted as before, and the order now gets one private note saying so the first time (stamped `tallyUnmatchedAt`). No migration.
- A Stripe Terminal admin refund that Stripe fails or cancels in its create answer can be retried at once (app#1088). Its Failed row now records its idempotency key and Stripe's refund id, and a retry of the same amount posts under a new key. Before, the retry reused the key and Stripe replayed the failure for 24 hours. Rows from before this version keep the old behaviour. No migration.
- A Stripe Terminal payment whose capture was uncertain, and which Stripe then shows captured for a different amount (for example, a partial capture made in the Stripe Dashboard), now fails its settle at once as `capture_failed` instead of answering `capture_uncertain` on every retry for 24 hours (#1068).
- **Reconciler notes show the right amount (#1091).**
  - A Failed card refund that never reached Stripe, but later matches a Stripe refund of a different amount by its key, gets one private order note, as a Pending one now does (#738, above).
  - Reconciler notes format the refund at the store's money precision. 0.12.0 always divided by 100, so the amount was wrong on a store whose money precision is not 2. Stripe's amount, in the two new notes that show one, is formatted in hundredths, as Stripe charges it, also for HUF, IDR, COP and other currencies whose ISO format has no decimals.

### Known gaps

- The gaps listed under 0.12.0 still apply.
- On a store whose database connections run at REPEATABLE READ or stricter, two racing approvals for the same parked sale can answer the later one 500 instead of 409. The unique index still refuses the second record (vendurepos/app#1123).

## 0.12.0 (2026-12-16)

**Rounding refunded once per order, and safer Stripe Terminal holds.**
- No migrations, and no new `/tally/v1/info` markers.

### Upgrading

- **Release the plugin before the app.** Update the plugin first, then the tills.
- **Upgrade every till after the plugin.** Take this case: a till older than the VendurePOS app release that ships with 0.12.0, on an order whose rounding already went back in an earlier refund, refunds a line added later. That refund hits a dead end: the plugin refuses it, the till offers a correction, and the plugin refuses the correction too. No money moves.
- **Refunds made before 0.12.0 carry no marker.** On an order whose earlier refund returned only the `TALLY-ROUNDING` bridge, that bridge can go back a second time (vendurepos/app#1036).
- **Rolling back to 0.11.0:** no schema change. 0.11.0 ignores the new `tallyRoundingMinor` refund metadata and goes back to returning the rounding on every emptying refund.

### Changed

- **An order's rounding goes back once (#578).** A refund returns the `TALLY-ROUNDING` bridge and the cash rounding only if no earlier refund of the order already returned them. Failed refunds do not count. An earlier refund is recognised by the new `tallyRoundingMinor` key in its metadata, or by `tallyCashRoundingMinor` on refunds made before this version.
  - A line an admin adds after the order was refunded in full now refunds at its own value, never with the rounding a second time.
  - A till that still sends the cash rounding on such a refund is refused, told the rounding went back earlier, and offered 0.
  - Each refund that returns rounding records the bridge and cash rounding together in `tallyRoundingMinor`, on its first leg only.

### Fixed

- **Rejecting a sale never cancels a Stripe hold that another order holds (#704).**
  - Error leg: when another order holds the same PaymentIntent live, the rejection skips it and adds a private note naming that order.
  - Authorized leg: when another order holds the same PaymentIntent, the rejection is refused, naming both orders.
  - The Stripe handler's `cancelPayment`, which the Dashboard reaches when it cancels an `Error` payment, refuses (`cancel_held_elsewhere`) without calling Stripe in that case.
  - A rejection takes its PaymentIntent locks before any stock lock, in the same order as `order.create`, so a rejection and a till resend of the same sale can no longer deadlock.
- **Every Stripe hold release and cancel uses a fresh idempotency key (#702).** Stripe replays a saved response for a key for 24 hours, so one failed release or cancel used to keep failing for a day. Now an admin's retry can release the hold. The capture key stays fixed.
- **A hand settle of a pending refund keeps the metadata that a reconcile saved in the meantime (#661).** Before, a settle that waited on the reconcile's row lock overwrote those keys.

### Known gaps

- The gaps listed under 0.11.0 still apply.
- Pre-0.12.0 bridge-only refunds carry no marker (see Upgrading, vendurepos/app#1036).
- Test gaps: the marker on a split emptying refund, and a Pending refund carrying a marker on the till (vendurepos/app#1036).

## 0.11.0 (2026-12-15)

**Card payments through Stripe Terminal, and money on stores whose precision is not their currency's.**
- The plugin now registers its Stripe Terminal payment handler. A till can take a card on a reader through the plugin and refund it.
- On a store whose money precision differs from its currency's ISO digits, `order.create` now checks its figures at the store's precision, and register contract 6 carries money in store units. Such a store needs TallyUI 6.33.0 or later on every till, and it cannot sell from the VendurePOS till yet (see Known gaps).
- The release also adds:
  - cashier checks and attribution on device-key tills;
  - the till's product edit;
  - register contracts 4 and 5 (opening float, count note);
  - sales report v6;
  - the store epoch.
- Four migrations.

### Upgrading

- **Migrations, in this order, before starting this version.** Vendure runs pending migrations in timestamp order, which is this order.
  1. `TallyPosClosureOpeningFloat1791700000000` adds three nullable columns to `tally_register_closure`. Its `down` drops them and every recorded opening float.
  2. `TallyPosCashierCheck1791800000000` creates `tally_cashier_check`. Its `down` drops it and every recorded attempt.
  3. `TallyPosCashierAttribution1791900000000` adds `administratorId` to `tally_cashier_check`, and the nullable `customFieldsTallycashieradministratorid` and `customFieldsTallycashiercheckid` columns to `order`. Its `down` drops them and every recorded attribution.
  4. `TallyPosClosureCountNote1792000000000` adds the nullable text column `countNote` to `tally_register_closure`. Its `down` drops the column and every stored count note.

  A rollback can leave all four in place, and 0.10.0 ignores them.
- **Stripe Terminal handler:** the plugin adds `tally-stripe-terminal` to `paymentOptions.paymentMethodHandlers`, and a handler of your own with that code is kept.
  - Its args are the Stripe secret key and the Stripe Terminal location id.
  - A store without a Stripe Terminal payment method makes no Stripe calls.
  - Card collection needs money precision 2 and a two-decimal currency.
- **Fulfilment process:** the plugin appends its own fulfilment process to `shippingOptions.process`, after Vendure's `defaultFulfillmentProcess` when you set none (#720). If you set your own list, keep `defaultFulfillmentProcess` in it.
- **Settings store:** the plugin adds the read-only global field for `storeEpoch` to `settingsStoreFields`. No migration.
- **Stores whose precision differs from their currency's ISO digits** (for example yen on Vendure's default precision 2):
  - update every till to TallyUI 6.33.0 or later first. That alone does not make such a store work: see Known gaps for the VendurePOS till and for refunds;
  - a till older than that is refused on `order.create` and, on an advertising channel, on register commands;
  - stores at precision 2 with a two-decimal currency are unchanged.

  See Changed, and the README's "Money units per channel".
- **Rolling back to 0.10.0:**
  - `/tally/v1/info` loses the new markers (`cashierCheck`, `productEdit`, `storeEpoch`, `moneyUnits`, register 4 to 6, `order.create` 14 and 15, `order.refund` 3, the Stripe Terminal entries in `paymentMethods`), so a till stops using those features.
  - 0.10.0 has no `tally-stripe-terminal` handler. Disable the Stripe Terminal payment methods first. A payment taken under 0.11.0 stays on its order, but refund it in Stripe, not from Vendure.
  - A rollback of more than 7 days lets Vendure's orphaned settings cleanup delete the store epoch. Tills then clear their local data after the re-upgrade.

### Added

- **Stripe Terminal card payments (VP-2, VP-3c).** The plugin registers the `tally-stripe-terminal` payment handler. A till drives the reader through four new routes: `POST /tally/v1/terminal/readers`, `collect`, `status` and `cancel` (`TallyPosSell` or `CreateOrder`).
  - `order.create` checks each Stripe Terminal leg against Stripe before it writes the sale. A leg that does not match is stored as `payment_unverified`. A disabled or shared Stripe Terminal code is refused `store_configuration` and not stored. Such a leg never falls back to `tally-pos`.
  - The payment is created `Authorized` and captured just before the fulfilment. A failed or uncertain capture leaves the order `PaymentAuthorized`, with no fulfilment and a `payment_capture_*` warning.
  - `order.refund` refunds such a payment at Stripe (ADR 0010).
- Register contract 6 uses version 5's fields with money in store units. `GET /tally/v1/info` advertises it with `moneyUnits: 'store'` per channel.
- `GET /tally/v1/registers/:id`: each `failedRefunds` entry carries `orderCode`, the Vendure order code of the refund's sale (vendurepos/app#635), so a till can name the order to retry or pay out. Additive; older tills ignore it.
- `POST /tally/v1/cashier-checks` lets a device-key till check a cashier's password and channel permissions without a login or token. A passed check returns `checkId`, the id of the stored check. `/tally/v1/info` advertises `cashierCheck: { v: 2 }` when native admin sign-in is configured.
- Cashier attribution (#975, ADR 0014 Amendment 1). `order.create` version 15 and `order.refund` version 3 may carry `cashierCheckId`, a passed check's `checkId`. The plugin accepts it when the check passed on the same till key and channel, its administrator still exists and may still sell there, its name matches the sale's `cashierRef` (case ignored), and the sale's `createdAt` is no more than 5 minutes before the check or 12 hours after it. An accepted id records the administrator's database id and the check id on the order (private custom fields `tallyCashierAdministratorId` and `tallyCashierCheckId`) or in the refund's metadata (`cashierAdministratorId`, `cashierCheckId`, also on a Stripe Terminal refund). A refused id never refuses the sale or refund: it is applied under the till's `cashierRef` only, with the warning `{ code: 'cashier_check_refused', cashierCheckId, reason }` and a private order note naming the reason (`unknown`, `other_key`, `other_channel`, `administrator_gone`, `cashier_mismatch` or `expired`). A missing id gives no warning. Only a `cashierCheckId` that is not a string, is empty or is over 255 characters is refused `invalid_payload`; any other unknown string warns with reason `unknown`. A `cashierCheckId` containing U+0000 or a lone surrogate is refused `invalid_payload` too, as any string field of a command is. An accepted id shows only that the cashier's password was checked on that till, not who stood at it.
- `order.create` version 14 (TallyUI ADR-099; `/tally/v1/info` lists `"order.create": [1, ..., 15]`): a custom line may carry `virtual: true` and `downloadable: true`. The plugin checks each is `true` and otherwise ignores them: a custom line takes no stock, its tax comes from `taxStatus` and `taxClass` only, and Vendure has no virtual or downloadable product flag. A v14 sale is priced, taxed and stocked exactly as without the flags. `/tally/v1/info` lists no `customLineFacts` (ADR-099: absent means the store records none), so a TallyUI till does not add the flags when it first sends a sale; the plugin still accepts them so any valid v14 command applies.
- `GET` and `POST /tally/v1/products/:id/edit`, the till's product edit (10.2n, TallyUI/tallyui#2031): TallyUI's `ProductEdit` contract. On Vendure a manager can change a product's name and status (enabled or disabled), and a variant's SKU, base price, stock on hand and manage-stock switch. Collections are read-only because Vendure sets them by each collection's filters, and custom fields because they are edited in the Vendure Admin. Each write locks its record, compares and sets against the store's fresh value (`saved`, `already` or `conflict`), and is refused `forbidden` without `UpdateCatalog` or `UpdateProduct`. `/tally/v1/info` advertises the routes as `productEdit: { v: 1 }`, so a till shows its product edit only on a plugin that has them.
- `/tally/v1/info`'s `taxZone` names the store's tax-zone strategy (`strategy`: `default`, `address` for Vendure's `AddressBasedTaxZoneStrategy`, or `custom` for any other, subclasses included), and with the address strategy lists in `shippingOutside` the zone member codes (countries, and any province codes) that, as a shipping country, put a sale in a different tax zone from the till's, worked out by the configured strategy itself, in Vendure's zone order (#497). A till can then refuse only the sales the server would refuse `tax_zone_mismatch`. The fields are additive; `byAddress` and `countries` are unchanged, and older tills ignore the new fields.
- Register contract version 5 (`/tally/v1/info` lists `"register": [1, 2, 3, 4, 5]`), as TallyUI 6.30.0 sends it (#983). A version 5 `register.closure.submit` may carry `countNote`, the cashier's note on the count: a non-blank string of at most 1000 code points. A note with a lone surrogate is refused, as anywhere in a register command. The plugin cleans an accepted note as TallyUI does (control characters other than line feeds removed, then trimmed) and stores it on the closure. The register read returns it as each closure's `countNote` (`null` when none) to a caller with `ApproveTallyPosVariance`, and leaves it out for any other caller, as it does the variance. A note at version 1 to 4, or one that breaks the rule, is refused `invalid_payload` and nothing is stored.
- Register contract version 4 (`/tally/v1/info` lists `"register": [1, 2, 3, 4]`), as TallyUI 6.11.0 sends it. A version 4 `register.closure.submit` may carry `openingFloat: { countedMinor, expectedMinor?, varianceMinor? }`: the till's opening float count, its expected float and their difference. The values are checked strictly and stored on the closure, and they change no expected figure, variance or approval. The other register commands are the same at version 4 as at version 3. The register read does not return the figures yet.
- `/tally/v1/info` lists each usable Stripe Terminal method in `paymentMethods`, after the Tally methods, as a card tender with `capture: { mode: 'server', provider: 'stripe_terminal', hardware: { discovery: 'server', readers: [], … } }` (VP-3c). `/info` never calls Stripe. A till older than VendurePOS app#689 shows such an entry as a manual card tile, and a sale on it is declined `payment_unverified`; if only Stripe Terminal methods are listed, the till also loses its default cash and card tiles because the list is no longer empty; update the till before enabling a Stripe Terminal method.
- `GET /tally/v1/reports/sales/v6`: v5's report plus `online`, the range's placed orders that are not POS sales (vendurepos/app#641): the channel's orders with no `tallyClientOrderId`, placed in the range, not cancelled, in its currency, as `orderCount` and `salesMinor` (the same per-order total as `orders.salesMinor`, refunds not netted). `online` is null when the query names `registerId` or `cashierId`. Every other figure stays POS-only, and v1 to v5 are unchanged. It needs the same permissions as v5. A checkout split across sellers counts once per channel: the default channel counts its aggregate order, a seller channel its own seller order, wherever the checkout was placed (vendurepos/app#784).
- An admin's rejection (`TALLY_ADMIN_REJECTED`) now carries `error.data.tillCashRefundedMinor`: the cash already refunded on the sale at any till when it was rejected (#711). A till uses it to show the cash to hand back, including refunds made on another till. Rejections stored before this version do not carry it.
- `/tally/v1/info` serves `storeEpoch`, an additive field that an older till ignores (#836). It uses Vendure's settings store, so no migration is needed. Rolling back below this version (or removing the plugin) for more than 7 days lets Vendure's orphaned settings cleanup delete the epoch, and tills then clear their local data after the re-upgrade.

### Changed

- On advertising channels where store precision differs from the currency's ISO digits, register commands from older tills are refused. Update those tills to TallyUI 6.33.0 or later.
- Money cutover P2 adopts TallyUI 6.33.0's `order.create` rule: display totals and tax are in ISO units and must exactly match the payload at store precision after scaling by 10^(p−e), and when p > e each `cashRoundings[].minor` must be a multiple of 10^(p−e). Where p ≠ e (for example JPY or KRW on Vendure's default precision 2), a till that sends the whole sale in ISO units (TallyUI before 6.33.0, or a host not yet wiring `createVendureOrderTransport`) is refused `invalid_payload`; p = e stores (every store at Vendure's default precision 2 with a 2-digit currency) are unchanged.
- The Dashboard's "Cancel the sale" dialog no longer says the till can send the sale again. From TallyUI 6.12.0 the till never resends an admin-rejected sale: the cashier hands back its cash and rings up a new sale if it should stand (#712).
- Every Vendure stock write (cancel, release, sale, allocation) now locks the order row before the order's stock rows, the order a till refund and an admin rejection use, so an admin cancelling an order while a till refunds it no longer risks a deadlock (#715).
- A fulfilment covering several orders now locks all of them, in id order, before any of their stock, so it can no longer deadlock with a till refund on one of those orders, or with another multi-order fulfilment listing them in a different order (#720).
- On a store whose money precision is finer than its currency's ISO digits (for example precision 3 for EUR, or yen on Vendure's default precision 2), `order.create` now sizes its rounding allowances at the currency's ISO resolution: the bridge bound, the per-rate `tax_rate_mismatch` tolerance and, from version 4, the `figures_mismatch` compare are each multiplied by 10^(precision − ISO digits) (#911). A bridge smaller than one ISO unit is still saved on the order, without a `total_mismatch` warning. Sales that were refused `total_mismatch` only because of sub-ISO rounding now apply. Precision-2 stores in two-decimal currencies, and every store whose precision is not finer than its currency's, are unchanged.
- On a store whose money precision is finer than its currency's ISO digits, the register approval gate compares the closure's cash variance rounded half away from zero to whole ISO units (10^(precision − ISO digits) raw units) with `thresholdMinor` (#911). A variance that a till rounding refunds to its own grid could not show, for example two raw units of a split refund on a yen store, no longer asks for approval, and a half-unit tie still asks. The stored expected cash and variance, the refusal's `data.variance` and the approval proof stay exact raw figures. Precision-2 stores in two-decimal currencies are unchanged.

### Fixed

- Stripe Terminal refunds no longer wait forever on Stripe. The refund list read and the refund request each give up after 15 s. The refund then answers `refund_uncertain` (the outcome at Stripe is unknown): nothing is recorded, and retrying the same amount adopts the refund if it went through or sends it again under the same key, so it is refunded once (#621). At the till, the refund answers a temporary failure and the till sends it again.
- When an admin rejects a sale, the register now leaves out both the sale and its till refunds from the session’s live and closure expected figures, as the sales report already did (#698).
- Rejecting a sale that needs an admin now handles Stripe Terminal payments (#636). They are checked against the channel's Stripe Terminal methods, with Stripe Terminal advice. A card hold is released. A captured card payment refuses the rejection until it is refunded in full from the order: the plugin never refunds a card on its own. Every payment that blocks a rejection is named in one message.
- Rejecting a sale that needs an admin now handles a Stripe Terminal payment in state `Error` (#697). A card hold whose release failed is released, or the rejection is refused naming the PaymentIntent to cancel in Stripe. A card that Stripe charged anyway refuses the rejection until it is refunded in full in Stripe. To tell them apart, the rejection reads the PaymentIntent from Stripe before it changes anything; if Stripe cannot be read, the rejection is refused.
- Rejecting a sale that needs an admin also releases a Stripe Terminal payment that was moved to `Error` by hand (for example with `transitionPaymentToState`) while its card hold is still live. Before, such a hold was left on the card; now it is released like any other hold, or the rejection is refused naming the PaymentIntent.
- A stored `order.create` rejection now names each Stripe Terminal leg whose PaymentIntent is captured and on no order, or that Stripe could not answer for, in its message and in `error.data.stripeLegs` (#679). This happens when a sale rolls back after its capture and its resend is refused. The plugin does not refund it; an admin checks it in Stripe.
- A stored `order.create` rejection also names a Stripe Terminal leg whose PaymentIntent still holds the card (`state: 'held'` in `error.data.stripeLegs`). The plugin does not release the hold, because the till may resend the sale with the same PaymentIntent; cancel it in Stripe only if the sale will not be resent.
- The plugin no longer imports `@vendure/common` at runtime (vendurepos/app#657). 0.10.0 began importing it, and a strict install (pnpm with `hoist=false`, Yarn PnP) could not resolve it, because the plugin does not declare it. No manifest change: like Vendure's own plugins, the plugin uses the `@nestjs/*` packages that `@vendure/core` installs (NestJS 11 on Vendure 3.6 and 3.7, NestJS 12 on 3.8) and does not declare them, since a peer range covering one NestJS major would pull a second copy on the other line. See the README's note on strict installs.
- Every sales report excludes orders with unsettled Stripe Terminal payments from sales (#678). It lists possible charges under `unsettled` and orders whose unsettled card legs were all cancelled or released under `notPaid`. Both lines show settled payments in total and by method so they tie to the register. Once every card leg of a sale under `unsettled` settles, the sale counts once in sales; a sale under `notPaid` counts once in sales when its settled payments cover its total, for example when an admin adds a manual payment for the rest; a register closed before that keeps the expected amount it closed with.
- A till refund with `destination: 'cash'` whose refund would take any amount from a Stripe Terminal payment is now refused (`invalid_payload`, path `destination`) before anything is refunded. Before, Stripe refunded the card while the till handed back cash. A cash refund that lands only on the sale's Tally payments still applies (#717).
- A Stripe Terminal setup refusal on `order.create` (an invalid API key, a currency the reader cannot take, money precision other than 2) now answers the same fixed sentence as the till's Stripe Terminal routes, plus the leg's `path` and `clientPaymentId` in `error.data` when it is found before the sale. Stripe's or the handler's own reason, with Stripe's request id, goes only to the server log as a warning, never to the till (#680, #734). The same refusal found after the check, if the key breaks while the sale is written, now answers `store_configuration` too. Before, the sale rolled back with HTTP 503, so the till retried it until the key was fixed. Both stay unstored, so the till's same command applies once the store is fixed.

### Known gaps

These two apply to stores whose money precision differs from their currency's ISO digits, for example yen on Vendure's default precision 2.
- **The VendurePOS till cannot sell there yet.** The till app refuses to sign in to such a store until its remaining money conversions ship (vendurepos/app#1004). The plugin accepts these stores, but our own till does not use them yet.
- **Refunds can be refused.** TallyUI up to and including 6.34.0 works out a till refund's total wrongly on such a store when the sale has a till discount or a rounding line (TallyUI #2431). The till refuses the refund, or the plugin refuses it as `amount_mismatch`. Nothing is refunded.

The other gaps:
- **Store precision is checked against the channel's default currency only.** On a store whose precision differs from its currency's ISO digits, a sale in a second channel currency with different digits is checked against the default currency's digits (vendurepos/app#1003).
- **Attempt tables are never pruned.** Register approvals and cashier checks keep every attempt. The approval window is not yet time-zone proof (vendurepos/app#974).
- **Test gaps** after the money cutover: an off-grid bridge bound and cash rounding e2e (vendurepos/app#1001), and the register's replay-before-strict order (vendurepos/app#987).
- **Closed before this release:** the product edit's 2-digit price gate (#884), and the till's amounts on non-2-digit channels (#886, app#910).

## 0.10.0 (2026-12-03)

**The sales report gains v5, with sales by cashier and by brand.** The release also carries the server half of card refunds that stay `Pending` (ADR 0010). The Stripe Terminal handler that makes such refunds is not registered yet, so no store can take a Stripe Terminal payment. Two refund changes reach every store: each refund transition is re-checked under a row lock, and a payment handler may now leave a refund `Pending`. No migration.

### Upgrading

- **From 0.9.0:** no migration, no new options and no new permissions. No entity or custom field changes. The new refund facts are keys in `Refund.metadata`.
- **Refund process:** the plugin appends its own refund process to `paymentOptions.refundProcess`, after Vendure's `defaultRefundProcess` when you set none. If you set your own list, keep `defaultRefundProcess` in it.
- **Scheduled task:** the plugin adds `tally-reconcile-pending-refunds` to `schedulerOptions.tasks`. Vendure runs tasks only with a scheduler such as `DefaultSchedulerPlugin`, and by default only in the worker. No store needs it today: it acts only on refunds of Stripe Terminal payments.
- **Integrators settling refunds by hand:** see Changed. A settle that loses a race now throws instead of writing a second Settled.
- **Rolling back to 0.9.0:**
  - A till asking `GET /tally/v1/reports/sales/v5` gets 404. The VendurePOS app asks v5 first and falls back to v4 on a 404, without the Cashiers and Brands cards in the store view.
  - `failedRefunds` disappears from the register read.
  - A refund that a payment handler of your own left `Pending` under 0.10.0 stays `Pending`. An admin can still settle it, since Vendure allows Pending → Settled. Under 0.9.0 that handler gets a `RefundStateTransitionError` again.

### Added

- `GET /tally/v1/reports/sales/v5`: v4's report plus `cashiers`, the range's sales by till cashier (vendurepos/app#643), and `brands`, its sold lines by the product's public `brand` facet value (vendurepos/app#645). v1 to v4 are unchanged. It needs the same permissions as v4.
- Admin API mutation `tallyReconcilePendingRefunds(orderId: ID!): [TallyReconciledRefund!]!`, which needs `UpdateOrder` (vendurepos/app#598). It reads the order's `Pending` Stripe Terminal refunds at Stripe, then settles or fails them. It answers one row per refund that was `Pending`, with `id`, `state`, `needsAttention` (still `Pending` more than 45 days) and `checked` (false when Stripe could not be read, or Stripe's refund list lacks the refund or shows a status the plugin does not handle; the state is then unchanged). An order with none answers `[]`.
- Admin API `Refund.state`: an Admin read of a `Pending` refund outside a transaction first reconciles that order's Stripe Terminal payments, once per order per request, and answers the state that results. Settled and Failed refunds read as stored. If the reconcile fails, the refund reads `Pending` and a warning is logged.
- The ScheduledTask `tally-reconcile-pending-refunds` runs hourly, takes at most 25 payments a run and times out after 600 s (vendurepos/app#598). It is exported as `tallyReconcilePendingRefundsTask`, with `RECONCILE_TASK_MAX_PAYMENTS` and `RECONCILE_TASK_TIMEOUT_MS`. With no `Pending` Stripe Terminal refund it changes nothing and returns `{ payments: 0 }`.
- `GET /tally/v1/registers/:id`: the live session carries `failedRefunds: [{ refundId, method, amountMinor, observedAt }]` (vendurepos/app#598), card refunds that Stripe failed after the session counted them, oldest first. `expected` still counts them as refunded. `observedAt` is when the plugin saw the failure. Today it is always `[]`. Additive at version 1; not on `GET /tally/v1/registers`.

### Changed

- **Every refund transition, under every payment handler, re-reads its refund row under a row lock** and refuses if the stored state is no longer the one Vendure loaded (vendurepos/app#615 item 6). Two admins settling one `Pending` refund used to both write Settled and publish two events. Now the second gets an `IllegalOperationError`: `Refund <id> is Settled now, not Pending; reload the order before changing it`. In `refundOrder` the same refusal is a `RefundStateTransitionError` carrying that message.
- **A refund can stay `Pending`**: the refund process adds Pending → Pending (vendurepos/app#598). A handler of your own whose `createRefund` returns `state: 'Pending'` now gets a `Pending` refund with no error, and Vendure publishes a `RefundStateTransitionEvent` from `Pending` to `Pending`; a subscriber of your own should not assume the two states differ. Before, Vendure refused the transition with `RefundStateTransitionError` and still saved the row as `Pending`.
- `order.refund` first reconciles the order's `Pending` Stripe Terminal refunds in a transaction of its own; if that fails, it logs a warning and continues. Without Stripe Terminal methods it changes nothing. Its order-row lock is now `FOR NO KEY UPDATE`, which still serialises the refunds of one order.
- `order.refund` checks every tender that takes a share before it refunds any of them (vendurepos/app#601). The refusal and the tender it names are as in 0.9.0.
- When a Tally POS tender's code has no enabled Tally POS method in the channel but does have an enabled method under another handler, refusals now name that handler (vendurepos/app#625):
  - `order.refund` is refused, unstored, as `payment_method_unavailable` with `{ paymentId, method }`: `Payment method <code> is the code of an enabled <handler> payment method in this channel, but this payment needs a Tally POS one; give that <handler> method another code, make sure an enabled Tally POS payment method has the code <code>, then refund again`. In 0.9.0 it got `payment_method_disabled` when a disabled Tally POS method had the code, and otherwise `payment_method_unavailable` with "… no longer exists in this channel …".
  - Rejecting a `needs_admin` sale (`tallyResolveNeedsAdmin`) fails with the same advice, worded for the payment: `payment <id> cannot be cancelled: its method <code> is the code of an enabled <handler> payment method in this channel, …`, ending `then reject again`.
- Sales reports for a card refund that Stripe failed after it was counted (no store can have one yet; vendurepos/app#615 items 4 and 10, #618, #619): v1 to v5 take its total back out of `refunds.totalMinor`, `byMethod`, `byDay` and `byHour` on the date the failure was observed, without changing the refund count. v4 and v5 `cashRounding` withdraw the sale's rounding on that date and credit it again on the date a retry restores it.

### Unchanged

- For every store without a Stripe Terminal method, reports v1 to v4 answer as in 0.9.0, and so does the register read apart from `failedRefunds: []`. `order.refund` money and its other refusals are unchanged.
- The Stripe Terminal client and the `tally-stripe-terminal` payment handler ship in the package but are not registered or exported.

### Known gaps

- The hourly task and the Admin `Refund.state` read load `Pending` refunds of every payment handler before they keep only Stripe Terminal ones, and `order.refund` reads the order and each of its payments before it takes the command, on every store. That costs reads, never a figure or a state (vendurepos/app#653).

## 0.9.0 (2026-11-30)

**A till refund can now name the cash rounding it hands back.** `order.refund` version 2 carries the sale's cash rounding, so the till's Z report can take it off its rounding line. No migration. Refund money is unchanged.

### Upgrading

- **From 0.8.0:** no migration, no new options and no new permissions. A till on `order.refund` version 1 behaves exactly as before.
- **Integrators sending version 2:** on the refund that takes everything left on the lines of a cash-rounded sale, send `cashRoundingMinor` equal to the sale's `TALLY-CASH-ROUNDING` surcharge total. Never include the `TALLY-ROUNDING` bridge. Leave the field out on every other refund. A version 2 refund whose field differs is refused, unstored. That includes leaving the field out of the emptying refund of a rounded sale.
- **Rolling back to 0.8.0:** that version supports `order.refund` 1 only. A version 2 refund still queued on a till is refused `unsupported_version` until the till reads `/tally/v1/info` again.

### Added

- `order.refund` version 2 (vendurepos/app#577, TallyUI ADR-080 amendment 4, TallyUI 6.2.0). It is version 1 plus an optional signed `cashRoundingMinor`, a non-zero safe integer. `/tally/v1/info` advertises `'order.refund': [1, 2]`.
- On version 2 the field must equal the cash rounding that refund returns. Otherwise the refund is refused `amount_mismatch` with `{ expectedRoundingMinor, requestedRoundingMinor }`, with one of these messages:
  - "This sale took no cash rounding to hand back." when the sale had none;
  - "The cash rounding goes back only on the refund that takes every line's remaining quantity." on a partial refund;
  - "The cash rounding differs from the sale's." otherwise.
- A version 1 refund carrying `cashRoundingMinor` is refused `invalid_payload` as an unknown field.

### Unchanged

- The refund's money: `totalMinor` still includes the bridge and the cash rounding on the emptying refund. The split across the sale's payments, the `rounding_exceeds_rest` refusal (#469) and the `tallyCashRoundingMinor` record on the first Vendure Refund are all as in 0.8.0.

## 0.8.0 (2026-11-29)

**An exempt sale now needs a reason.** `order.create` 13 carries a staff-only `taxExemptReason`, and the plugin refuses an exempt sale without one at every version. One new migration.

### Upgrading

- **From 0.7.0:** run the new migration `TallyPosTaxExemptReason1791600000000` before starting 0.8.0. It adds two nullable order columns. A rollback can leave them in place; the old version ignores them.
- **Its `down` deletes tax records.** It drops both columns and every recorded reason and certificate id, so export them first.
- **Settle parked exempt sales before upgrading.** An exempt sale that 0.7.0 refused as `forbidden` and parked in Needs attention carries no reason, so it is refused again (`invalid_payload`) when resent after the upgrade. The till already took payment for it.
- **Integrators:** an exempt `order.create` without `taxExemptReason` is now refused at every version, including an exempt sale below version 13 that 0.7.0 accepted. Send exempt sales at version 13 with a reason.
- No new options and no new permissions.

### Added

- `order.create` version 13 (#542, TallyUI 5.13.0). An exempt sale carries `taxExemptReason: { text, certificateId? }`.
  - `text` is trimmed and 1–200 UTF-16 code units; whitespace only counts as no reason. `certificateId`, if supplied, is trimmed and 1–64.
  - A sale that is not exempt and carries a reason, or a reason below version 13, is refused, unstored, as `invalid_payload`.
- Two new order custom fields hold the reason: `tallyTaxExemptReason` and `tallyTaxExemptCertificateId`, read-only and `public: false`. Any administrator whose role has `ReadOrder` in the channel can read them, and the Admin UI order page shows them.
- `/tally/v1/info` answers `taxExemptReason: 'required'` beside every `taxExempt: true`.
- `order.create` version 12 is accepted for its shape only: `customer.taxIds`, `lines[].sku` and `meta` are refused as not supported (#563).

### Security

- Neither reason string reaches the Shop API, a receipt or order-confirmation email, the order history, a refund result or an error message.
- The plugin's receipt and order-confirmation email handlers pass the store's template an order without the two fields. An email handler or template of your own that loads the order itself reads the stored fields.

## 0.7.0 (2026-11-28)

**Breaking for storefronts** that read till data on the Shop API: a `tally…` custom field, `Refund.metadata` beyond its `public` key, POS refund and cancel reasons, or customer-change details. The Admin API, which the VendurePOS app and connector-vendure read, is unchanged.

### Upgrading

- **From 0.6.0:** no migrations and no new options.
- **One new permission, `TallyPosTaxExempt`.** No existing role gains it except SuperAdmin. Granting it today lets that admin's till sessions send an exempt `order.create`, which the plugin stores with zero tax. No VendurePOS app or till shows the tax-exempt switch yet. Grant it only to the roles that may sell tax exempt.
- **The plugin adds a TypeORM subscriber**, `MovedOrderAddresses`, to `dbConnectionOptions.subscribers`. If your config sets `subscribers` to something other than an array, such as TypeORM's object form, the server now throws at start with `TallyPosPlugin needs dbConnectionOptions.subscribers to be an array`. List your subscribers as an array.
- **Stored data changes:** from now on, a till sale moved to another customer loses its stored billing and shipping addresses (see Security). This is a write to the order row, not a read filter.
- **Check your storefront before upgrading.** Remove any Shop API selection of a `tally…` custom field. Stop relying on `Refund.metadata` beyond its `public` key, and on POS refund or cancel reasons or customer-change details.

### Security

- A POS sale moved to another customer with the Admin API's `setOrderCustomer` now loses its billing and shipping addresses in the same transaction (#555). They were the earlier customer's (order.create 11), and the new customer could read them on the Shop API. Storefront orders are unchanged. The sale's totals, discounts, currency and tax are not recalculated. Every change of a placed POS order's customer made by setting the order's `customer` relation and saving the order entity, as every Vendure route and the plugin's own do, including `setCustomerForDraftOrder`, customer removal and a partial save, clears the addresses in the same update and rolls the clear back if the change rolls back (#557). The clear is a TypeORM entity subscriber, so it does not see a customer change written without an entity save, such as a query-builder or `Repository.update()` write, or a save that sets only `customerId`; Vendure 3.7.3 core and this plugin have no such route. Orders whose customer changed before this version keep their addresses.
- Every `tally…` order and order-line custom field is now `public: false`, so it is no longer on the Shop API. Until now an anonymous Shop API `orderByCode` of a POS sale within 2 hours of the sale, or the order's own customer at any time, could read the till's snapshot, payment list, cashier ref and register and session ids. The Admin API, where the VendurePOS app and connector-vendure read these fields, is unchanged. A storefront that selected any `tally…` field on the Shop API now gets a GraphQL validation error; with no other public custom field, the Shop API's `Order.customFields` and `OrderLine.customFields` become the `JSON` scalar and read `null`. No migration.
- On the Shop API, `Refund.metadata` now keeps only its `public` key, as Vendure already does for `Payment.metadata`. Vendure returned it raw, so the same readers could read a till refund's cashier ref, register and session ids, client refund id and refunded lines. The rule applies to every refund on the Shop API, whichever payment method made it, and a refund with no metadata reads `{}`. The Admin API is unchanged.
- Staff-typed text no longer reaches the Shop API (#546). Until now, the order's customer, and an anonymous `orderByCode` within 2 hours of the sale, could read three kinds of it in `Order.history` and on `Refund.reason`: a cashier's refund reason, an admin's rejection note (Vendure's public cancellation entry), and an admin's customer-change note. This applies to POS orders and till refunds, on the Shop API only:
  - `Refund.reason` and the refund history entry's `data.reason` read `Refunded`.
  - A cancellation entry's `data.reason` reads `Cancelled`.
  - A customer-change entry has empty `data` (#548): no `note`, and none of the previous or new customer's name and id. On a till order moved between customers, its new customer could read the earlier customers' names and ids.
  - The filter runs on read, so older orders are covered too. Stored data and the Admin API are unchanged, and so is server-side code that reads the stored entities, such as a merchant's own email template printing `refund.reason` (#549).
  - A storefront order keeps Vendure's reasons.
  - A rejection of a `needs_admin` sale now cancels with the fixed reason, and keeps the admin's note in a private order note. The till still gets the note in the command result.
  - The sale note (`order.create` version 7) stays a public order note: it is the note meant for the customer.

### Added

- Register reads carry the live session's `openVersion` (VP-B). `GET /tally/v1/registers/:id` and `GET /tally/v1/registers` return it: the register contract version of the open that created the session, or `null` for a session stored before the plugin kept it, which the store treats as 1. After you set `registerApproval`, read it, then for every live session below 3 or `null`, take it over from another version 3 till or close it at version 3. The README's #332 known limit gives the order and what the reads cannot show: the list's cap of 100 registers, and a `closed` session whose closure is not yet submitted. This replaces the #332 limit "the register read does not show which live sessions opened below version 3". Additive at read version 1. No migration: the column has existed since `TallyPosRegisterOpenVersion`.
- Tax-exempt sales (#540, TallyUI#1447):
  - `/tally/v1/info` advertises `taxExempt: true` only for a session with `TallyPosTaxExempt` on a channel whose prices exclude tax. `taxExemptCoupons` stays false.
  - New permission `TallyPosTaxExempt` (#542). An exempt `order.create` without it is refused, unstored, as `forbidden`. No existing role gains it except SuperAdmin; add it to the roles that may exempt.
  - On a channel whose prices include tax, an exempt `order.create` is refused, unstored, as `tax_exempt_prices_include_tax`, whatever the payload's mode says, so it matches `/tally/v1/info`. It answers before the payload checks below, so an inclusive-mode exempt payload gets this code too.
  - `order.create` accepts `taxExempt: true` at every content version. The order is stored with zero tax: every line goes on the `POS no tax` category, and fees and shipping are untaxed.
  - An exempt sale is refused, unstored, as `invalid_payload` when `taxExempt` is not `true`, when it is in prices-include-tax mode, when it has an inclusive line, fee or shipping charge, when any tax figure is not 0, or when it carries coupons.
  - An exempt sale is refused, unstored, as `store_configuration` if `POS no tax` has a rate in the order's zone.
  - The stored order records the exemption: an exempt order's `tallySnapshot` carries `"taxExempt": true`, and a taxed order's has no `taxExempt` key. connector-vendure reads `tallySnapshot` on its Admin API order read, so it can set `StoreOrder.taxExempt` from it.
  - Additive: there is no new version, no migration and no new custom field.
  - Exempt sales below order.create 13 are provisional. Once 13 lands, an exempt sale without a reason is refused at every version.

## 0.6.0 (2026-11-27)

**Version pairing:** serve 0.6.0 only once the VendurePOS app from vendurepos/app#537 on is deployed. That app is on @tallyui 5.3.0 and forwards connector-vendure's `discountsAreTaxedRows` to every "Needs attention" reader, so it lists a bridged sale only when the bridge is over ADR-048's tolerance T, with discounted lines counted.
- A till on @tallyui 5.2.0, or on 5.3.0 without app#537, lists every bridge over the T without discounted lines, ⌈(lines + fees + shipping)/2⌉.
- A till on a @tallyui older than 5.2.0 lists every bridged sale under "Needs attention".
- The plugin cannot tell which till is calling, so it cannot gate this. A till still running an older bundle sees the new `warnings` until it reloads the deployed app.
- `order.create` replays from the ledger return the stored answer. A sale applied before the upgrade replays with its old `warnings`.

### Upgrading

- **From 0.5.0:** no migrations, no new permissions and no new options. The changes below apply as soon as 0.6.0 serves.

### Added

- Each fee and shipping charge can carry its own tax mode (v2 parity 2.10b, ADR 0005 amendment).
  - `order.create`'s `fees[]` and `shipping[]` entries accept an optional `amountIncludesTax: boolean`, with `amountMinor` in that mode. A non-boolean value is refused `invalid_payload`.
  - The plugin stores the charge in that mode, so a charge entered including tax in a tax-exclusive store totals to the cent with Vendure. Before, it was re-taxed from a converted net, and the TALLY-ROUNDING bridge covered a one-cent drift with a `total_mismatch` warning.
  - `/tally/v1/info` advertises `chargeTaxMode: { v: 1 }`.
  - Without the field, behaviour is unchanged. No migration.

### Changed

- `order.create` sends each `tax_rate_mismatch` in `warnings` as well as in `totalWarnings`. It is the same object (vendurepos/app#530). The till parses it, shows its notice, and lists the applied sale under "Needs attention".
- `order.create` sends a bridged `total_mismatch` in `warnings` as well as in `totalWarnings` (vendurepos/app#537). It has the same figures, and it comes before any `tax_rate_mismatch`, as in `totalWarnings`. See the version pairing above.
- The per-rate tolerance T for `tax_rate_mismatch` is now counted from the payload: ⌈(lines + fees + shipping + lines with `discountMinor` > 0)/2⌉ (vendurepos/app#532). This is the same T as TallyUI ADR-048 and @tallyui/pos `needsAttention`.
  - Before, T counted the saved order's lines and surcharges. That added the TALLY-ROUNDING bridge row and Vendure's always-present shipping line.
  - T is now lower or equal on those orders, so a per-rate drift that used to pass silently can raise `tax_rate_mismatch`.
  - The bridge bound (money P3 #7) keeps its own count.

### Deprecated

- `totalWarnings`. Read `warnings`, which now carries every entry in it. `totalWarnings` is still sent, unchanged, and will be removed in a later release.

### Fixed

- A refund that takes everything left on the lines is now refused, unstored, as `rounding_exceeds_rest` when the order's negative rounding (TALLY-ROUNDING plus TALLY-CASH-ROUNDING) brings it to 0 or less (vendurepos/app#526, #469).
  - It carries `{ roundingMinor, restMinor }`. `restMinor` is the refund's total before that rounding, shipping and adjustment included.
  - Before, a sum of exactly 0 was refused `nothing_to_refund`, and the till told the cashier to pick an item. A sum below 0 was refused `amount_mismatch`.
  - The app from vendurepos/app#526 on says to refund the rest in Vendure admin. An older till shows its generic refusal with the code.
  - No figure changes.

## 0.5.0 (2026-11-26)

**0.4.0 was never published to npm.** Its version and changelog were merged on 2026-11-23, but it was not tagged. The first version on npm after 0.3.0 is 0.5.0, and it includes everything listed under 0.4.0 below.

**Version pairing:** the VendurePOS app on @tallyui 5.1.0 or later rounds cash only against a plugin whose `/tally/v1/info` advertises `cashRounding`, which needs 0.5.0. Against 0.4.0 or older, the till takes exact cash and keeps no local-only rounding (ADR 0009 item 7). The 0.4.0 pairing still applies: the app from vendurepos/app#466 on needs 0.4.0 or later.

### Upgrading

- **From 0.4.0:** no migrations and no new permissions. The behaviour changes below apply as soon as 0.5.0 serves.
- **From 0.3.0:** run the six migrations listed under 0.4.0, in its order, before serving 0.5.0. 0.5.0 adds none of its own. The 0.4.0 permissions and its handler behaviour change apply too.

### Added

- Cash rounding (TallyUI ADR-094, docs/adr/0009-cash-rounding.md).
  - A Tally cash payment method takes a rounding increment (minor units) and a mode: nearest, up or down. The method's `/tally/v1/info` entry lists both, and `/info` advertises `cashRounding: { v: 1 }`.
  - `order.create` accepts `payload.cashRoundings` (`{ paymentId, minor }[]`) at every content version. It checks the entries against the channel's enabled rounding cash methods and stores their sum as one untaxed `POS cash rounding` surcharge (SKU `TALLY-CASH-ROUNDING`), so the order total is what the till took. The TALLY-ROUNDING bridge reconciles the goods total only.
  - Refused, unstored:
    - a malformed entry;
    - payments that do not add up to `totalMinor`;
    - a rounding cash leg that is not a multiple of its increment;
    - more than one entry, or a non-negative one, on any other payment;
    - no enabled rounding cash method;
    - an entry of 2 × the largest enabled increment or more, unless the running sum of entries through it is under that or, for the last entry, the entry plus some prefix of the entries before it is (a reopened sale's settle, TallyUI#1367). An accepted sale's net rounding is at most 16 × (B − 1), with B twice the largest increment. This one is refused `total_mismatch` with `cashRoundingMinor` and `boundMinor`, and its message names void cycles (TallyUI#1365).
  - An entry whose running sum (the entries through it, in payload order) is outside its rounding mode's range is applied, and it raises `cash_rounding_unexplained`: a result warning, `tallySnapshot.cashRoundingUnexplained` and a private order note, which names the running sum at each such payment and the allowed range in minor units. The ranges are nearest (−inc/2, inc/2], up [0, inc) and down (−inc, 0]. A carried pick that brings the sum back inside is silent.
  - The refund that takes everything left on an order's lines returns its cash rounding, as it returns the bridge; no other refund returns any of it. That refund command records the cash part (never the bridge) as `tallyCashRoundingMinor` in its first Vendure Refund's metadata; the key is absent when there is none.
  - `GET /tally/v1/reports/sales/v4`, beside the unchanged v1, v2 and v3: v3's report plus `cashRounding` with `salesMinor`, `orderCount`, `unexplainedOrderCount` (sales stored with `cash_rounding_unexplained`, including any whose entries net to 0), `refundedMinor`, `refundCount` and `netMinor`. Every v3 filter applies, and refunds are dated by the refund. A refund without `tallyCashRoundingMinor`, such as one made in the Vendure dashboard, counts the sale's cash rounding as returned when it is the refund that brings the sale's non-failed refunds up to its settled payments and no refund of that sale carries the key. This is worked out when the report is read; nothing is stored (#513). It is a breakdown: the amounts are already inside `orders.salesMinor` and `refunds.totalMinor`.

### Behaviour change

- Every command (`order.create`, `order.refund` and the register commands) now refuses a string value holding a lone UTF-16 surrogate (half of an emoji, say) as `invalid_payload`, `<path>: must not contain a lone surrogate`; nothing is stored (#515). The check runs after the replay read, so a command that holds one and was already recorded before this release still replays its recorded answer. A string holding U+0000 is still refused before any database access with the U+0000 message. A valid pair, such as `😀`, is applied as before.
- A lone surrogate already stored (a refund's `cashierRef`, a tender reference, a ledger result) no longer 500s a read (#515). Before, one such refund failed every sales report v1–v4 over its range, the register session that holds it and every later refund lookup, and one such rejected register command failed every approval by `closureId` in its channel. Each stored lone surrogate now reads as U+FFFD (`�`), so a report filtered by that refund's `cashierId` no longer finds it under the original value. Well-formed data reads exactly as before.
- The sales report's `orders.discountsMinor` (v1, v2 and v3 routes) is now gross: the tax-inclusive amount taken off the receipt, as `salesMinor` is. It is computed when the report is read, from each POS discount's tax lines; no stored data changes. Past ranges change on stores with tax-exclusive prices and for every sale from a v4+ till, where the figure was net before. Lines a v2/v3 till sent tax-inclusive are unchanged. On a store using Vendure's `OrderLevelTaxCalculationStrategy`, which rounds tax once per rate group, Discounts can differ from what came off the order total by up to 1 minor unit per tax rate in the order.
- `order.create` takes the channel's default currency only. A sale in another currency the channel offers is now refused `unsupported_currency` (before, it was accepted and its amounts were added to the register's expected figures as if they were the default currency, while the sales report left it out). Nothing is stored, so the same command applies once its currency is the channel's default; a command already recorded still replays its recorded answer. A sale in another currency still queued on a till is refused on every resend until that currency is the channel's default. A store that sells in several currencies needs one channel per currency.
- `order.create` refuses a till total that is off by more than rounding. When the till's `totalMinor` differs from Vendure's total by more than max(2, one per order line) minor units (order lines are product lines, surcharges and shipping lines), the sale is refused `total_mismatch` with `expectedMinor`, `serverMinor`, `bridgeMinor` and `boundMinor` in `error.data` (before, any difference was bridged by a `POS rounding` surcharge and only warned). Nothing is stored: the sale rolls back and the same command is checked again on resend, and the server logs one `total_mismatch` warning line per refusal. Every command version is bounded; a command already recorded still replays its recorded answer. A difference within the bound is still bridged with a `total_mismatch` warning, as before.

## 0.4.0 (2026-11-23)

**Version pairing:** the VendurePOS app from vendurepos/app#466 on needs plugin 0.4.0 or later. Against 0.3.0, the final refund of a sale with a rounding bridge is refused, and nothing is refunded. Update the plugin before or with the app.

### Upgrading from 0.3.0

Run the migrations (Vendure's `runMigrations`, or the server with `migrationsRun`) before serving 0.4.0. All six are additive: they create tables and add nullable columns, and they change no existing row (the sixth fills its new table from `tally_display`, which the third creates). They run in this order:

1. `TallyPosRegisterV21791000000000`: `deviceId`, `deviceName` and `supersedes` on `tally_register_session`, a unique `(channelId, supersedes)` constraint, and the `tally_register_session_alias` table. Sessions opened before it have no device id and can only be taken over, not resumed.
2. `TallyPosRegisterOpenVersion1791100000000`: `openVersion` on `tally_register_session`.
3. `TallyPosDisplay1791200000000`: the six customer-display tables (`tally_display`, `tally_display_code`, `tally_display_pending`, `tally_display_snapshot`, `tally_display_signal`, `tally_display_claim_window`).
4. `TallyPosRegisterApproval1791300000000`: the `tally_register_approval` table and `approvalId` on `tally_register_closure`.
5. `TallyPosReceiptEmail1791400000000`: the `tally_receipt_email_window` table.
6. `TallyPosDisplayDevice1791500000000`: the `tally_display_device` table, with a row for each device already in `tally_display`.

New permissions (none of them opens the `/tally/v1` routes, which still need `TallyPosSell` or `CreateOrder`):

- `TallyPosRefund`: refund a sale at a till. SuperAdmin holds it; the till role preset does not, so add it to a till's role for till refunds.
- `ApproveTallyPosVariance`: approve a register close over the variance threshold, and see expected figures in a blind close. SuperAdmin holds it.
- `TallyPosPairDisplay`: pair a customer display. The till role preset holds it; a role made from the preset under 0.3.0 does not gain it until **New POS till key** runs again.
- `TallyPosResetDisplayDevice`: reset a till's customer-display device. SuperAdmin holds it; the till role preset does not.

**Behaviour change:** the `tally-pos` payment handler now settles every refund at once. An admin refund of a POS order used to stay `Pending` until someone settled it by hand. It is now `Settled` when made, carries no till metadata, and counts in no register session.

### Changes

- Over-tender (money P2 #3, #468): an order written by 0.4.0 stores the total its tenders were capped against (`totalMinor` in `tallySnapshot`). The register's expected figures cap an over-tender to it, so a sale books only what applied, and the app's stored receipt caps to it too. Orders sold before 0.4.0 have no `totalMinor`: the register reads them uncapped, as before. No migration.
- Customer display reset (9.8e): a new permission, `TallyPosResetDisplayDevice` (SuperAdmin holds it; the till role preset does not), opens two Admin API operations in the active channel: `tallyDisplayDevices` lists the customer-display devices with their displays and no secrets, and `tallyResetDisplayDevice(deviceId)` deletes a device with every display, code and pending pairing it owns, so the id registers again with a new key (`DeletionResponse`, `NOT_DELETED` for an unknown id). No migration.
- Blind close (4.3d): `register_approval_required`'s `data` gains `closureId`, and a caller without `ApproveTallyPosVariance` no longer receives its `data.variance` (fresh or replayed; a holder still does, and the ledger keeps it). `POST /tally/v1/register-approvals` takes exactly one of `variance` or `closureId`; with `closureId` it approves the variance stored with that closure's newest refusal for the session in this channel, or answers 404 `approval_request_unknown`. Both or neither answer 400 `invalid_payload`. No migration.
- Blind close (4.3c): a caller without `ApproveTallyPosVariance` on the active channel (SuperAdmin holds it) no longer receives `GET /tally/v1/registers/:id`'s `session.expected`, `session.paidInMinor` and `session.paidOutMinor`, nor each closure item's `expected`, `variance`, `tillExpected`, `paidInMinor` and `paidOutMinor`, nor a register command reply's `session.expected` or `closure.expected` and `closure.variance` (fresh or replayed). The keys are omitted; movement amounts, floats and `register_approval_required`'s `data.variance` are still sent, and the command ledger still stores every figure. No migration.
- Receipt email: a cap of 0 (`perOrder`, `perUserPerDay` or `perChannelPerDay`) refuses every send with its usual 429 code and no `retryAt`; before, it let one send through per window (#347).
- Dashboard: an order with till custom lines shows a **Till custom items** block after its order lines, listing each line's custom name, SKU, quantity and price with tax, as the stock table titles them all "POS custom item" (ADR 0005 ruling (a)). Needs ReadOrder. No migration.
- The till role preset (`tallyEnsurePosTillRole`) gains `UpdateCustomer`, so a till can edit a customer; it still holds no `DeleteCustomer`. An existing `vendurepos-pos-till` role gains it the next time **New POS till key** runs (or `tallyEnsurePosTillRole` is called), keeping the merchant's own additions, or a merchant can add Update customer to the role under Settings → Roles. No migration.
- Receipt email: the per-order cap and the new daily caps (perUserPerDay, perChannelPerDay) are kept in the database (migration TallyPosReceiptEmail1791400000000), so they hold across restarts and server instances (#345).
- `POST /tally/v1/variants/:id/stock` sets a variant's saleable stock only while it still equals the figure the till showed, under the same stock lock as a sale (10.2).
- The receipt-email route's per-user rate limit keeps at most 10,000 users in memory, dropping the least recently seen (#318).
- Dashboard: **POS sales to resolve** shows each sale's channel by its code. **Cancel the sale** says when the Dashboard is in another channel, offers a switch to the sale's channel and stays disabled until they match, as the server cancels only from the sale's channel. No migration.
- `GET /tally/v1/registers/:id`: the live `session` gains `movements` (every movement of the session, oldest first) and `paidInMinor` and `paidOutMinor` (the cash paid in and out its `expected` counts), additive at version 1. No migration.
- Dashboard: **POS sales to resolve** (Sales, SuperAdmin only) lists the sales kept `needs_admin` and resolves each with a note: **Keep the sale** (`applied`) or **Cancel the sale** (`rejected`), through the existing `tallyNeedsAdminCommands` and `tallyResolveNeedsAdmin`. No migration.
- `POST /tally/v1/orders/:code/receipt-email` (12.1a): with `TallyPosPlugin.init({ receiptEmail: true })` and `tallyReceiptEmailHandler` (`@vendurepos/plugin/email`) installed, a till sale's receipt is emailed on request (needs ReadOrder as well), to the order's customer or a given `emailAddress`, with the order-confirmation template; `GET /tally/v1/info` advertises `receiptEmail: { v: 1 }`; one plain address only, at most `perOrder` sends per order (default 3) and `perUserPerMinute` requests per user (default 20), each answering 429. No migration.
- `GET /tally/v1/registers/:id`: each closure item gains `countedFloatMinor`, `paidInMinor` and `paidOutMinor` (the session's float and the cash paid in and out its `expected` counted), additive at version 1. No migration.
- Customer-display pairing and signalling (TallyUI ADR-085 U7): the till-side `/tally/v1/displays` routes and the public, token-gated `/tally/v1/display` routes implement TallyUI's `DisplaySignalling` seam. A new permission, `TallyPosPairDisplay`, opens the till side only; the till role preset holds it, and roles made from the preset earlier do not gain it. Migration `TallyPosDisplay1791200000000` adds the six `tally_display_*` tables. `GET /tally/v1/info` advertises `customerDisplay`, with `iceServers` from the new `TallyPosPlugin.init({ customerDisplay })` option. Failed claims are limited per `req.ip`, so a server behind a proxy must set `trust proxy`.
- `GET /tally/v1/reports/sales/v2`, beside the unchanged v1: v1's figures plus `orders.itemCount`, `refunds.orderCount`, `orderCount` and `refundCount` per method, `byHour` rows in the query's time zone, the top 100 `products` (with `productsTruncated`) and `taxes` rows summed from Vendure's own tax summary. An optional `cashierId` filters every figure by the sale's till cashier (a till refund by its own cashier). It needs `TallyPosSell` and `ReadOrder`, as v1 does.
- order.create versions 6 and 7 (ADR-077, ADR-083): `GET /tally/v1/info` advertises order.create 1–7. A v7 sale's `note` is kept as one public order note in the order's history (Vendure's `addNoteToOrder`, in the sale's transaction; a replay adds none). v6's coupons and Any picks are refused `invalid_payload`; its regular prices and line attributes are accepted as display only and change no amount.
- `GET /tally/v1/registers` lists the active channel's registers, newest session first, at most 100: each register's id and `receivedAt`, its last session's `deviceName` as `lastDeviceName`, and its live session (`status`, `openedAt`, `openedBy`, `deviceName`) or `null`. It needs `TallyPosSell` or `CreateOrder`, as `GET /tally/v1/registers/:id` does. No migration.
- `order.refund` v1 at `POST /tally/v1/commands` (ADR 0007): a till refunds a till sale through Vendure's own `refundOrder`, attributed to its open register session, and restocks through stock cancellations. `GET /tally/v1/info` advertises `order.refund: [1]`. Register figures count the session's refunds: expected cash and external fall, and `perpetualRefundsTotalMinor` is no longer 0. A refund is priced as each line's share of its line total, so a whole line refunds exactly its total.
- **Behaviour change:** the `tally-pos` payment handler settles every refund at once. An admin refund of a POS order used to stay `Pending` until someone settled it by hand; it is now `Settled` when made, carries no till metadata and counts in no register session.
- An `order.refund` whose `clientRefundId` a refund that is not `Failed` already carries is refused `invalid_payload`.
- The till role preset (`tallyEnsurePosTillRole`) gains `ReadOrder`, so a till can list the store's order history. An existing `vendurepos-pos-till` role gains it the next time **New POS till key** runs, and keeps the merchant's own additions.
- A third custom permission, `TallyPosRefund` (`tallyPosRefund`): it may refund a sale at a till with `order.refund`, which refuses a till without it `forbidden`. The SuperAdmin role holds it, and the till role preset (`tallyEnsurePosTillRole`) does not. It never opens the `/tally/v1` routes.
- A second custom permission, `ApproveTallyPosVariance` (`tallyPosApproveVariance`): it may approve a register close over the variance threshold. The SuperAdmin role holds it. Nothing checks it yet, and it never opens the `/tally/v1` routes, which still need `TallyPosSell` or `CreateOrder`.
- A command on a superseded session is refused `register_session_superseded` when the command or the session's own open is version 2, so a till that sends later register commands at version 1 (TallyUI 3.8.0) still learns it was taken over; `register_session_closed` stays for a v1 command on a session opened at v1. Migration `TallyPosRegisterOpenVersion1791100000000` adds `openVersion` to `tally_register_session`.
- Register contract version 2 (ADR 0006): `GET /tally/v1/info` advertises register 1–2. A v2 `register.session.open` records the till's `deviceId` and `deviceName`. The device holding the live session resumes it; a different session id becomes a permanent alias and the result carries `resumed`. Another device takes over with `supersedes` naming the live session, a compare-and-set under the register lock.
- Register commands resolve session aliases. A command on a superseded session is refused `register_session_superseded` at v2 and `register_session_closed` at v1, and a v2 open naming a superseded session gets the same v2 refusal. The live `expected` and `salesCount` count sales carrying an alias.
- A v1 open from the device holding the live session, naming that session's id, is applied with the current figures.
- order.create v3 and later naming a session the store does not know is applied with a `register_session_unknown` warning.
- Migration `TallyPosRegisterV21791000000000` adds `deviceId`, `deviceName` and `supersedes` to `tally_register_session`, the `tally_register_session_alias` table and a unique `(channelId, supersedes)` constraint. Sessions opened before the migration have no device id and can only be taken over, not resumed. Run its `down` only on a store that never served a v2 open.

## 0.3.0 (2026-10-06)

- `GET /tally/v1/info` advertises order.create 1–5 (ADR 0005).
- order.create v5 custom lines are real order lines on a plugin-owned, disabled 'POS custom item' variant (SKU `TALLY-CUSTOM-ITEM`, category 'POS no tax'), created per channel at bootstrap; the till's name and SKU are on the line (`tallyCustomName`, `tallyCustomSku`) (ADR 0005).
- order.create v5 shipping: one charge per order, applied as the order's ShippingLine (`tally-in-store`, priced from the `tallyShipping` order custom field); a second entry is refused as `shipping_single` (ADR 0005).
- `GET /tally/v1/info` returns `maxShippingLines: 1` and `lineTax: { none: true, classes: true }`.
- Migration `TallyPosV51790900000000` adds the v5 custom fields (`order.tallyShipping`, `order_line.tallyCustomName`, `order_line.tallyCustomSku`).
- order.create v5 fees are applied as Vendure Surcharges (`TALLY-FEE`), taxed by `taxStatus`/`taxClass`; an unknown `taxClass` is refused as `tax_class_unknown` (ADR 0005).

## 0.2.0 (2026-10-06)

- The **New POS till key** dialog names the channel the key works in; Vendure's API keys are channel-aware.
- `GET /tally/v1/info` returns `device: { name }` (the API key's name) when the caller signs in with an API key, and leaves it out for sessions; the till shows it as its cashier (ADR 0004).
- Dashboard extension: **New POS till key** on Vendure's API keys page creates a named key with the POS till role and shows it once (ADR 0004).
- Add the `TallyPosSell` permission. The `/tally/v1` routes accept it or `CreateOrder`, so existing installs keep working with no role change; give new tills' administrators `TallyPosSell` instead of the broader `CreateOrder`.
- Admin API: `tallyNeedsAdminCommands` lists sales kept for an admin, and `tallyResolveNeedsAdmin(commandId, applied | rejected, note)` resolves one; both SuperAdmin only (#116).
- order.create v4 results carry a `figures_mismatch` warning when the till's subtotal, tax or discount differs from the store's (#117).
- Admin API: `tallyEnsurePosTillRole` (SuperAdmin) creates or extends the `vendurepos-pos-till` role: `TallyPosSell`, `ReadCatalog`, `ReadSettings`, `ReadCustomer`, `CreateCustomer` (exported as `POS_TILL_PERMISSIONS`), in every channel. It never removes a permission or channel. With Vendure's API keys (`tokenMethod` including `'api-key'`), a key with this role does everything a till does (ADR 0004).

## 0.1.0 (2026-10-01)

- Accept `order.create` v1–v4 at `POST /tally/v1/commands`, with one Postgres
  transaction per command and durable idempotent replay. Record POS prices,
  customers, payments, fulfilment and sale time; bridge tax-rounding differences.
  v2 adds discounts, v3 receipt/tax snapshots, session and customer references,
  and v4 makes every discount tax-exclusive.
- Accept all five register commands at v1: `register.session.open`,
  `register.session.transition`, `register.movement.record`,
  `register.movement.void` and `register.closure.submit`. Store sessions,
  movements and immutable closures with expected amounts, variance and counters.
- Expose authenticated `GET /tally/v1/info`, advertising `order.create` v1–v4,
  register v1 and the store's tax-rounding strategy.
- Lock stock-level rows in a stable order for POS sales and Vendure's
  order-driven stock writes. Support multi-location allocation, shortage
  warnings and stock top-up recovery. Direct stock-level writes and an admin's
  absolute stock set remain outside the strategy lock.
- Require strict RFC 3339 client times with `Z` or an offset, from
  `2020-01-01T00:00:00Z` through the server clock plus 24 hours; replay committed
  results before validating new time bounds. Preserve the client's sale time.
- Include migrations `TallyPos1790648006022` (ledger, order/line fields and
  indexes), `TallyPosVp2a1790720000000` (recovery fields), and
  `TallyPosRegister1790800000000` (register tables and nullable ledger order id).

<!-- Sources: docs/adr/0002-order-path-vendure-plugin.md; docs/adr/0003-register-commands.md; packages/vendure-plugin/src/migrations/; git log packages/vendure-plugin (43c67cd, 67e6477, dd873d7, aca6df3, e40c093, 8a4751b). -->
