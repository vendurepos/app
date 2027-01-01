# @vendurepos/plugin

The VendurePOS server plugin for [Vendure](https://vendure.io). It records TallyUI's
`order.create` command (versions 1–17) as a Vendure order, in one database transaction per
command, with an idempotency ledger. The design is ADR 0002
(`docs/adr/0002-order-path-vendure-plugin.md`), proven by spike S1
(`docs/spikes/s1-order-recipe.md`).
From `order.create` 12, the server refuses `customer.taxIds`, `lines[].sku` and all `meta` except the one entry "Till clock at sale", which it keeps as a private order note. `/tally/v1/info` lists it as `tillClockAtSale: { v: 1 }`.

The plugin serves `POST /tally/v1/commands` (`X-Tally-Protocol: 1`, 1–50
commands, a 1 MiB (1,048,576-byte) body (`COMMANDS_BODY_MAX_BYTES`)) and `GET /tally/v1/info`, both behind the plugin's `TallyPosSell` permission or `Permission.CreateOrder` (either is enough). `GET /tally/v1/info` holds `permissions`: the caller's own permissions on the active channel only, the same session list Vendure enforces, `[]` when the caller has none there. A device-key till reads its role there, since Vendure's Admin `me` refuses an API key (#487). The plugin also declares `ApproveTallyPosVariance` for managers who approve a close over the variance threshold. It opens neither route, and nothing checks it until the approval route lands. It also declares `TallyPosRefund`, which the coming `order.refund` command will check. It opens neither route either, and the till role preset leaves it out: a store grants refunds to the roles it chooses. `TallyPosTaxExempt` lets a session exempt a sale from tax. Without it, `order.create` refuses a new exempt sale and `/info` answers `taxExempt: false`. It opens neither route. The till role preset leaves it out, and SuperAdmin holds it. `TallyPosResetDisplayDevice` lists a channel's customer-display devices and resets one through the Admin API; SuperAdmin holds it, and the till role preset leaves it out. medusapos ADR 0023's `UseTallyPos` is `TallyPosSell` (or `CreateOrder`) here. These permission names are public API once a role stores them, so they are never renamed.

**Rejections and events.** Every deterministic refusal is answered before the sale writes anything,
so it emits no event. A command already in the ledger always replays its recorded answer first. A
malformed or out-of-range payload (`invalid_payload`: shape, amounts, quantities, fiscal figures, a `createdAt` more than a day ahead) is refused before any claim and not stored. A late copy of a sale dated too far ahead is recorded if it arrives once that time is less than a day away. The
state-dependent facts about the sale (`unknown_variant`, `underpaid`) are stored on the command's
ledger claim. The store's setup (`store_configuration`, including the order limits
`orderItemsLimit` and `orderLineItemsLimit`, and `unsupported_currency`, which refuses any currency but the channel's default) is not stored, so the same
command applies once the store is fixed. Known limit: the till's Retry sends that same command, so the store cannot tell it from a late copy. If such a sale was settled another way, a copy that arrives after the store is fixed is still recorded. A till total that differs from Vendure's by more than
max(2, one per order line) minor units (`total_mismatch`, with the four figures in `error.data`) is
refused after the whole sale rolls back, and the server logs one warning
line for it; a smaller difference is bridged by a `POS rounding` surcharge with a `total_mismatch`
warning. That refusal is stored, like every other one the store gives because of its own data
(`coupon_invalid`, `tax_zone_mismatch`, `forbidden`, `tax_exempt_prices_include_tax`, and an
`invalid_payload` from the cash rounding check): the same command then always gets that answer, also
when a late copy of it arrives after the store was changed (#1370). A corrected sale needs a new command id. Once the sale has started writing (Vendure publishes its first event there), a
failure rolls the whole transaction back as a transient 503 and Vendure drops the events it had
emitted; the resend is checked again. A plugin bug before that point is a stored `internal_error`.

When a store's money precision p differs from its currency's ISO digits e, `order.create` sends `display` in ISO units and the payload in store units. `display.totalMinor × 10^(p−e)` must equal `payload.totalMinor`, and likewise for `taxMinor`, compared exactly by cross-multiplication when p < e. When p > e, each `cashRoundings[].minor` must be a multiple of 10^(p−e). The payload is in store units only when the till's transport scales it (TallyUI 6.33.0's `createVendureOrderTransport`); a till that sends the whole sale in ISO units there (TallyUI before 6.33.0, or a host that does not wire that transport yet) is refused `invalid_payload`. The common case is a zero-decimal currency such as JPY or KRW on Vendure's default precision 2. At p = e nothing changes.

**Needs an admin.** A sale whose stock take-back fails, or that a plugin bug stops part-way, is
kept as far as it got and marked `needs_admin` in the `tally_command` ledger; it answers 409
until an admin resolves it through the Admin API. `tallyNeedsAdminCommands` lists the waiting sales;
`tallyResolveNeedsAdmin(commandId, resolution: applied | rejected, note)` resolves one. Both need
SuperAdmin; a rejection must be sent with the sale's channel token (`vendure-token`). Either resolution takes the leftover
top-up back at the stock location recorded when it was made. Rejecting also cancels the POS
payments and the order with Vendure's own cancellation, releases its client id (kept in
`tallyRejectedClientOrderId`) and flags it `tallyRejected`. The cancellation's reason is the fixed
`Cancelled`; the admin's note goes to the till and into a private order note (`Rejected by an admin: …`),
never to the shopper; if a step fails, it is refused and
changes nothing. **An order flagged `tallyRejected` counts as never placed**: leave it out of any
register or sales figure. The till never sends a rejected sale again: the cashier hands back its
cash, and a sale that should stand is rung up as a new one, which is the sale that counts.

```graphql
mutation {
  tallyResolveNeedsAdmin(commandId: "command-id", resolution: applied, note: "checked the till") {
    id
    status
  }
}
```

## Requirements

- Vendure `^3.6.0` (tested on 3.7.3), with `@vendure/email-plugin` if you send email.
- **Postgres 11 or later only.** The ledger claim relies on Postgres semantics: `INSERT … ON CONFLICT`
  waits on another transaction's uncommitted row, and `SET LOCAL lock_timeout` bounds that
  wait. MySQL, MariaDB and SQLite are not supported.
- **Run the Vendure server with `TZ=UTC`, and keep it there.** The sale time (`tallySaleAt`) is
  stored in the server process's local time without a zone, and the sales report reads it back in the
  zone the process has now. In a zone with daylight saving, a sale in the repeated hour when clocks go
  back can fall in the wrong hour or day, and changing the server's zone later shifts every stored sale.
  Set `TZ` in the environment the process starts with, before the first POS sale. A server that has
  already taken POS sales in another zone keeps that zone: switching it would shift those sales.
  Keep the database's `timezone` setting at UTC as well, since refund times are written by Postgres
  in its session zone.

## Installation

Follow the [quick-start](https://github.com/vendurepos/app/blob/main/docs/QUICKSTART.md) for migration generation, bearer
auth, CORS, tax strategy and a first sale. Install it with
`npm install @vendurepos/plugin`.

With a strict installer (pnpm with `hoist=false`, Yarn PnP), the plugin must be able to resolve
`@nestjs/common`, `@nestjs/core` and `@nestjs/graphql` at the versions your `@vendure/core` depends on.
In a single-package project, add them to its dependencies. In a pnpm or Yarn workspace, an app package's own
dependencies are not visible to the plugin, so add them for `@vendurepos/plugin` with `packageExtensions`
instead. The plugin imports them from the host, as Vendure's own plugins do, and does not declare them:
Vendure 3.6 and 3.7 use NestJS 11, 3.8 uses NestJS 12, and a range covering one major would install a
second copy on the other.

1. Add the plugin to your Vendure config. If using the bundled migrations instead
   of generating a migration for your store, register all of them below; do not run
   both approaches for the same schema changes:

   ```ts
   import {
     TallyPosPlugin, TallyPos1790648006022, TallyPosVp2a1790720000000, TallyPosRegister1790800000000,
     TallyPosV51790900000000, TallyPosRegisterV21791000000000, TallyPosRegisterOpenVersion1791100000000,
     TallyPosDisplay1791200000000, TallyPosRegisterApproval1791300000000, TallyPosReceiptEmail1791400000000,
     TallyPosDisplayDevice1791500000000, TallyPosTaxExemptReason1791600000000, TallyPosClosureOpeningFloat1791700000000,
     TallyPosCashierCheck1791800000000, TallyPosCashierAttribution1791900000000, TallyPosClosureCountNote1792000000000,
     TallyPosParkedTakeover1792100000000, TallyPosApprovalCreatedAtTz1792200000000, TallyPosAttemptIndexes1792300000000,
     TallyPosHashedAttemptIdentifiers1792400000000, TallyPosParkedIndexBothKinds1792500000000,
     TallyPosDroppedCommands1792600000000,
     TallyPosTerminalLeg1792700000000,
     TallyPosContract71792800000000, TallyPosContract81792900000000,
     TallyPosReceiptStore1793000000000,
   } from '@vendurepos/plugin';

   export const config: VendureConfig = {
     plugins: [TallyPosPlugin /* , … */],
     dbConnectionOptions: {
       type: 'postgres',
       synchronize: false,
       migrations: [
         TallyPos1790648006022, TallyPosVp2a1790720000000, TallyPosRegister1790800000000,
         TallyPosV51790900000000, TallyPosRegisterV21791000000000, TallyPosRegisterOpenVersion1791100000000,
         TallyPosDisplay1791200000000, TallyPosRegisterApproval1791300000000, TallyPosReceiptEmail1791400000000,
         TallyPosDisplayDevice1791500000000, TallyPosTaxExemptReason1791600000000, TallyPosClosureOpeningFloat1791700000000,
         TallyPosCashierCheck1791800000000, TallyPosCashierAttribution1791900000000, TallyPosClosureCountNote1792000000000,
         TallyPosParkedTakeover1792100000000, TallyPosApprovalCreatedAtTz1792200000000, TallyPosAttemptIndexes1792300000000,
         TallyPosHashedAttemptIdentifiers1792400000000, TallyPosParkedIndexBothKinds1792500000000,
         TallyPosDroppedCommands1792600000000,
         TallyPosTerminalLeg1792700000000,
         TallyPosContract71792800000000, TallyPosContract81792900000000,
         TallyPosReceiptStore1793000000000,
         /* your own migrations */
       ],
       // …
     },
   };
   ```

   The migrations create the `tally_command` ledger, the read-only `Order` and `OrderLine`
   custom-field columns, the unique index on `tallyClientOrderId`, and plain indexes on
   `tallyRegisterId` and `tallySessionId`, recovery fields, the register tables, the customer-display tables, the receipt-email limit table and the till device-key table.
   Run them with `runMigrations(config)` before starting Vendure.
   Upgrading to `TallyPosReceiptEmail1791400000000`: run the migration before starting the new version. During a rolling deploy, instances still on the old version count receipt emails in their own memory until they stop, so the caps hold exactly only once every instance runs the new version.
   To roll back, revert the plugin version and leave the `tally_receipt_email_window` table in place: the old version ignores it. To remove the table as well, stop every instance, run this migration's `down` with the new version's package (the old package does not contain the migration), then start the old version; never drop the table by hand, or its `migrations` row stays and a later upgrade skips the migration.
   Upgrading to `TallyPosDisplayDevice1791500000000`: run the migration before starting the new version, and update the
   POS app with it. Every till-side customer-display route now needs the `X-Tally-Device-Key` that
   `POST /tally/v1/displays/device` issues, so a till on an older app is refused (`403 device_refused`) until it updates.
   Upgrading to `TallyPosTaxExemptReason1791600000000`: run the migration before starting the new version. A rollback can leave the two nullable columns in place; the old version ignores them.
   Running this migration's `down` drops both columns and deletes every recorded reason and certificate id. These are tax records, so export them first.
   From this version, an exempt sale without `taxExemptReason` is refused at every version, including an integrator's exempt sale below `order.create` 13 that 0.7.0 accepted.
   An exempt sale that 0.7.0 refused as `forbidden` and parked in Needs attention is refused again (`invalid_payload`) when resent after the upgrade because it carries no reason. Payment was already taken, so settle such sales before upgrading.
   Upgrading to `TallyPosClosureOpeningFloat1791700000000`: run the migration before starting the new version. It adds three nullable columns to `tally_register_closure`. A rollback can leave them in place; the old version ignores them. Running its `down` drops them and the opening float figures that register version 4 closures recorded.
   Upgrading to `TallyPosClosureCountNote1792000000000`: run the migration before starting the new version. It adds one nullable text column, `countNote`, to `tally_register_closure`. A rollback can leave it in place; the old version ignores it. Running its `down` drops it and every count note that register version 5 closures recorded.
   Upgrading to `TallyPosHashedAttemptIdentifiers1792400000000`: run the migration before starting the new version. It replaces the username on every manager-approval and cashier-check attempt row with its SHA-256 digest and cannot be undone; a rollback leaves the digests, so the older version counts failures per name from zero for one 15-minute window.
   Upgrading to `TallyPosParkedIndexBothKinds1792500000000`: run the migration before starting the new version. It replaces the take-over-only unique index on issued parked-sale approvals with one that covers take-overs and discards, so the database holds at most one issued approval per parked sale. The plugin never writes a second one; if the migration fails on a duplicate, a row was edited by hand. The failed migration is rolled back and the old take-over-only index stays in place, so remove the hand-edited duplicate and run the migration again. A rollback restores the take-over-only index.
   Upgrading to `TallyPosDroppedCommands1792600000000`: run the migration before starting the new version. It adds two nullable columns and a unique partial index to `tally_register_approval`, for the records of till updates a manager dropped. A rollback can leave them in place; the old version ignores them. Running its `down` deletes every dropped-till-updates record, and with it the only copy of those updates.
   Upgrading to `TallyPosTerminalLeg1792700000000`: run the migration before starting the new version, with no card payment in progress at any till. A leg collected by the old version has no ledger row: `find` answers `unknown_payment`, its uncaptured hold lapses at Stripe, and the till asks for payment again. A rollback can leave the table in place; the old version ignores it. Run `down` only with no card payment in progress: it deletes every leg record, including the closes that prevent a released leg from being charged later.
   Upgrading to `TallyPosContract71792800000000`: run the migration before starting the new version. It adds two nullable columns to `tally_register_closure`, the table `tally_register_closure_refund` (which refund each closure counted) and a partial index on the order table. Building the index reads the order table once, and no order can be written while it runs, so on a store with many orders run it outside opening hours. A rollback can leave all of it in place; the old version ignores it. Before you roll back, let every till send its sales and closures: the old version does not take `order.create` 17 or register version 7. Running its `down` deletes the record of which refund each closure counted, so after a later upgrade a refund could be taken off a second closure.
   Upgrading to `TallyPosContract81792900000000`: run the migration before starting the new version. It adds two nullable text columns, `leftOut` and `latePayments`, to `tally_register_closure`. A rollback can leave them in place; the old version ignores them. Before you roll back, let every till send its closures: the old version does not take register version 8. Running its `down` drops both columns and what register version 8 closures recorded in them.
   Upgrading to `TallyPosReceiptStore1793000000000`: run the migration before starting the new version. It adds three nullable columns to Vendure's `channel` table, for the receipt name, address and phone. A rollback can leave them in place; the old version ignores them. Running its `down` drops them and deletes the texts typed there.
   A replay is matched on the channel and the set of command ids alone: the same ids with different payloads return the record first stored, so a till never re-sends changed payloads under command ids it has already sent.

2. POS orders send no order-confirmation email. If you use `@vendure/email-plugin` (an
   optional peer dependency), install `tallyOrderConfirmationHandler` from the
   `@vendurepos/plugin/email` entry **in place of** `orderConfirmationHandler`. It is a handler
   of its own with the default's configuration, and it leaves the default handler unchanged:

   ```ts
   import { EmailPlugin, defaultEmailHandlers, orderConfirmationHandler } from '@vendure/email-plugin';
   import { tallyOrderConfirmationHandler } from '@vendurepos/plugin/email';

   EmailPlugin.init({
     handlers: defaultEmailHandlers.map(handler =>
       handler === orderConfirmationHandler ? tallyOrderConfirmationHandler : handler),
     // …
   });
   ```

   The main entry, `@vendurepos/plugin`, never loads `@vendure/email-plugin`.

On start, in the server process, the plugin gives every channel that lacks them the
`tally-pos` payment method, the `tally-in-store` shipping method and the walk-in customer.
Both methods are closed to the Shop API. A channel created later is configured at the next
start.

The plugin's order and order-line custom fields (`tallySnapshot`, `tallyPayments`, `tallyCashierRef`, the register
and session ids and the rest, all named `tally…`) are readonly and exist only on the Admin API (`public: false`). A
shopper reading a POS order through the Shop API, by its code or from their account, gets `customFields: null`.
A till refund's metadata (its cashier ref, register and session ids, client refund id and lines) is Admin API only
too: on the Shop API, every `Refund.metadata` keeps only its `public` key, as Vendure does for `Payment.metadata`.
The plugin does not start when your Vendure config declares a field with one of its names on `Channel`, `Order` or
`OrderLine` with another type, without `public: false`, or with another `list`, `unique` or `readonly` than the
plugin's; the error names the field.

Text staff type never reaches a shopper, and neither do the customer names in an order's history. On the Shop API, for a
POS order or a till refund:

- `Refund.reason` reads `Refunded`, and the refund history entry's `data.reason` reads `Refunded`.
- A cancellation history entry's `data.reason` reads `Cancelled`.
- A customer-change history entry has empty `data`: the shopper sees that the customer changed, not who. Vendure's
  entry names the previous and the new customer and carries the admin's note, so on an order moved twice the last
  customer would read both earlier customers' names and ids.

This happens when the Shop API is read; nothing stored changes. So it covers orders written before this release, and the Admin API
(the dashboard, the VendurePOS app, connector-vendure) still reads the real text. A storefront order keeps Vendure's
reasons. Private order notes stay off the Shop API, as in Vendure. The one note a shopper can see is the sale note
(below), which is meant for the customer.

Only the Shop API is filtered. Server-side code that reads the stored entities, such as your own email template
printing `refund.reason`, gets the text the cashier typed, not `Refunded`.

### The POS methods across channels

Each method is created **once**, in the default channel, and assigned to every other channel.
The default channel's Admin UI therefore lists one `tally-pos` and one `tally-in-store`, shared
by all channels, not a copy per channel. Deleting them follows Vendure's own rules:

- **`tally-pos`, deleted in the default channel:** Vendure refuses (`NOT_DELETED`, naming the
  other channels that use it) unless the deletion is forced. A forced deletion removes the method
  from every channel.
- **`tally-pos`, deleted in another channel:** Vendure removes it from that channel only.
- **`tally-in-store`, deleted in any channel:** Vendure soft-deletes a shipping method as a whole,
  so it is gone from **every** channel, the default channel included.

A channel without either method answers every new sale with `store_configuration`, before the
claim and without storing anything. The next server start creates or assigns the missing method
again, and the same commands then apply.

### Tender methods

A till can show the store's own tender tiles (cash, a card terminal, a gift voucher). For each one, create a
payment method in Settings → Payment methods with the **"Tally POS tender"** handler, choose its `tender` kind
(`cash`, `card` or `other`), add the **"Tally POS orders"** checker so the storefront never lists it, and assign it
to the channel. `GET /tally/v1/info` lists the channel's enabled ones as `paymentMethods` (`code`, `name`, `kind`);
`tally-pos` itself is never listed. A method with no `tender` value, such as one created before the arg existed,
is listed as `other`.

An `order.create` 10 payment's `methodId` records the Payment under that method. One naming no Tally POS method in
the channel, disabled, sharing its code with another method, or failing its own checker (a throw counts; no other
method's checker runs) is recorded under `tally-pos` with a `payment_method_fallback` warning, reason `unknown`,
`disabled`, `duplicate_code` or `ineligible`; the tender keeps the code. A shared code is never listed or charged. Refunds
are refused `payment_method_disabled`, or for a shared or deleted method `payment_method_unavailable`, unstored; so is an admin's rejection. For a deleted method, recreate a Tally POS method with that code to refund or reject.

Once a Tally method with code `cash` (or `external`) is enabled on the channel, new tender with that `method` is
recorded under it, even from older tills. Orders taken before then stay under `tally-pos`. Nothing is rewritten.
Reports count both.

A **Stripe Terminal** payment method (handler `tally-stripe-terminal`) is listed after the Tally methods when it is enabled on the channel, keeps its code to itself, and has no checker or the "Tally POS orders" checker. Its entry is `{ code, name, kind: 'card', capture: { mode: 'server', provider: 'stripe_terminal', hardware: { discovery: 'server', readers: [], defaultReader: null, lockToDefault: false } } }`. `/info` never calls Stripe, so `readers` is always empty; the till lists the location's readers through the terminal routes. The secret key and location id never reach `/info`. A till that cannot take a card through the plugin drops the entry and keeps its other tiles (VendurePOS since app#689; TallyUI#1741).

`POST /tally/v1/terminal/find` takes `{ clientPaymentId }`. For a recorded PaymentIntent it returns the same live state and amount from Stripe as `terminal/status` (pending, authorized, cancelled or declined). `authorized` means Stripe holds the PaymentIntent in `requires_capture` at that moment, with `amountMinor` from its `amount_capturable`, or has already captured it (`succeeded`), with `amountMinor` from its `amount_received`, which Stripe does not lower for a refund or a dispute. `order.create` verifies the PaymentIntent again under its lock before it records the payment, and refuses one whose capturable or received amount is not the payment's. When two collects for one leg race, the one that cannot record its PaymentIntent cancels it if it created it, and answers as `find` does for the PaymentIntent the leg recorded. If Stripe cannot find the recorded PaymentIntent or its leg metadata does not match, the answer is `409 store_configuration`, not proof of absence. If no PaymentIntent was recorded, `find` closes the leg and returns `404 unknown_payment`; a later collect cannot send that leg to a reader. A till must not call `find` unless `/info` advertises `terminalFind: { v: 1 }`.

When `order.create` records a sale whose card Stripe had already captured, and Stripe shows a refund or a dispute of that payment, the order gets one private note that names them. The payment itself stays `Settled` in full (#1294), so check it in Stripe before you give money back. A restricted Stripe key also needs read access to disputes, or the note says that they could not be read.

While `order.create` holds the stock rows of a sale, it reads each card payment at Stripe. For a card that Stripe had already captured, it also reads the refunds and disputes. All these waits together last at most 3,000 ms. `TallyPosPlugin.init({ stripeReadLimitMs })` sets another limit, a whole number from 1 to 4,999. It must stay below 5,000, because another sale of the same product waits 5 seconds for those rows and then fails. The default was chosen from times measured on a Stripe test account, and a live account can be slower. If the limit passes while a card payment is read, the sale is undone, that attempt charges no card, and the answer is 503. The till can send the same sale again, and it uses the same card authorization. If the limit passes while the refunds and disputes are read, the sale is saved, and the private note says that they could not be read. The charge itself, and the requests that follow a failed charge, have no limit yet (#1397).

What the limit changes when Stripe is slow: the time from the first send of one card sale until the store had it. These are test runs with a simulated Stripe that was slow for the first 20 seconds, and the sale was sent again 1 second after each 503. The card was charged once in every run.

| A read at Stripe takes | Without a limit | With the default limit |
|---|---|---|
| 2 seconds | 8.2 s | 21.7 s, after two 503 answers |
| 5 seconds | 20.2 s | 24.5 s, after one 503 answer |
| 9 seconds | 27.3 s | 22.3 s, after one 503 answer |
| 10 seconds, but only the first one | 10.2 s | 4.3 s, after one 503 answer |

A store whose Stripe is often slow may raise `stripeReadLimitMs`, up to 4,999.

### Shipping methods

`GET /tally/v1/info` lists the channel's shipping methods as `shippingMethods` with `id` (the method's code) and
`name`. It omits the plugin's own `tally-in-store` and any code shared by two or more methods. It also omits
methods with no name or with a code or name too long for the order. The till sends the
chosen id as `shipping[].methodId`, and the plugin records it in the order's `tallyShipping` custom field.
The cashier's typed amount sets the price. The chosen method's calculator and checker do not run.

### Receipt name, address and phone

An admin fills in **Receipt name**, **Receipt address** and **Receipt phone** in the Vendure dashboard, under Settings,
Channels. The receipt then starts with the name, in place of the store's web address, then the address lines, then the
phone. An empty field prints nothing, and an empty name keeps the web address. `GET /tally/v1/info` sends the three to a
signed-in till as `receiptStore`. They are not on the Shop API. They print only from a VendurePOS app version that reads
`receiptStore`; an older app ignores them.

- One address per channel: two shops on one channel print the same one.
- A reprint shows today's address, not the one on the day of the sale.
- A change reaches a till when it next reads `/tally/v1/info`, not at once. With several server processes, that can take up to 30 seconds longer.
- They do not show on the Z report, the customer display or the emailed receipt.

### Cash rounding

For a store whose smallest coin is larger than its smallest price unit, give a `cash` tender method a
**rounding increment** (minor units, for example `5`) and a **mode**: `nearest`, `up` or `down`. `/tally/v1/info` lists
both on the method, and advertises `cashRounding: { v: 1 }`. The till then rounds what it asks for in cash. It sends
the rounding in `order.create`'s `cashRoundings`, which the plugin stores as one untaxed `POS cash rounding`
surcharge, so the order's total is what the till took (docs/adr/0009-cash-rounding.md).

The plugin checks the rounding against the channel's own methods and refuses it when:

- a cash leg is not a multiple of its increment;
- the payments do not add up to the total;
- a non-cash payment carries anything but a single write-off;
- no rounding method is enabled;
- an entry reaches twice the largest enabled increment, and so does the running sum of entries through it, and, for the last entry, the entry plus every prefix of the entries before it (a reopened sale's settle may carry back its earlier picks, TallyUI#1367). An accepted sale's net rounding is at most 16 × (B − 1), with B twice the largest increment: 3.04 with cash-10, 1.44 with cash-5 only. This is `total_mismatch`: a till that voided tenders after a cash write-off can produce it (TallyUI#1365), and the sale stays in its outbox to be taken again.

A sale whose running cash rounding goes outside what its rounding mode produces (nearest (−inc/2, inc/2], up [0, inc),
down (−inc, 0]) is stored with a `cash_rounding_unexplained` warning and a private order note, so an admin can check
that sale's payments.

The refund that takes everything left on the order's lines returns the rounding; no partial refund does.

### Tax-exempt sales

`/tally/v1/info` answers `taxExempt: true` only when `TAX_EXEMPT_SUPPORT` allows it, the channel's prices exclude tax,
and the session holds `TallyPosTaxExempt` on that channel. `/info` also answers `taxExemptReason: 'required'` beside
every `taxExempt: true`. An integrator reads a `taxExempt: false` answer
together with `permissions` in the same answer. Without `TallyPosTaxExempt` there, the session may not exempt. With it,
the channel's prices include tax, or this server does not support exemption. No `taxExempt` key at all means a plugin
0.6.0 or older. `taxExemptCoupons: false` rules out coupons on exempt sales. An accepted exempt order carries zero tax.

An exempt sale is sent at `order.create` 13 with `taxExempt: true` and `taxExemptReason: { text, certificateId? }`.
Both strings must be trimmed: `text` is 1–200 UTF-16 code units and `certificateId`, if supplied, is 1–64. The plugin stores
them in the `tallyTaxExemptReason` and `tallyTaxExemptCertificateId` order custom fields. Any administrator whose role has `ReadOrder` in the channel, including the till's role, can read them. The Admin UI order page shows them. Neither reaches the
Shop API, a receipt, the order history or an error message. The plugin charges the till's amounts
as sent and never works out a net. It moves every line onto the plugin's `POS no tax` tax category. It charges fees and
shipping with no tax, whatever their `taxStatus`. The stored order's total is the untaxed subtotal.

On a channel whose prices include tax, a new exempt sale is refused as `tax_exempt_prices_include_tax`,
whatever the sale's own `pricesIncludeTax` says, before any check of the payload itself. Otherwise, without `TallyPosTaxExempt`, it is refused as
`forbidden`. Both refusals are stored. A recorded sale replays as recorded, and a new command id for a `clientOrderId` already recorded is
answered by that clientOrderId's recorded sale. Like a refund, an exempt sale rung offline is refused at sync if the
cashier has since lost the permission. The till has already taken payment by then. The sale waits in Needs attention,
and once the cashier's role holds `TallyPosTaxExempt` again, Retry sends it under a new command id and it applies. The refused command itself stays refused.

The plugin refuses a sale, unstored, as `invalid_payload` when:

- `taxExempt` is anything but `true`;
- an exempt sale at any version has no `taxExemptReason`, or a sale that is not exempt carries one;
- a `taxExemptReason` below `order.create` 13;
- the reason is not an object with a non-empty trimmed `text` of at most 200 characters and, if present, a non-empty trimmed `certificateId` of at most 64;
- an exempt sale has `pricesIncludeTax`;
- an exempt line has `taxInclusive`, or an exempt fee or shipping charge has `amountIncludesTax`;
- any tax figure on an exempt sale is not 0;
- the exempt sale carries coupons.

If the `POS no tax` category has a tax rate in the order's zone, the sale would still carry tax. The plugin refuses it
as `store_configuration`, unstored. Vendure keeps active tax rates in a cache for about 30 seconds after a rate is
deleted. Disable the rate first, then delete it.

An exempt order records the exemption in its `tallySnapshot` custom field as `"taxExempt": true`. A taxed order has no
`taxExempt` key. The field is readable in the Admin API (`order { customFields { tallySnapshot } }`), so a reprint,
the till's order read or an accountant can see that the sale was exempt. Orders sold with plugin 0.6.0 or earlier
were never exempt, since those versions refuse the field.

An exempt sale without a reason is refused at every version. Orders exempted before this version have no reason stored.

### Merchant code inside the recipe

Each command runs in one database transaction. A refusal found inside it (`underpaid`,
`insufficient_stock`, `platform_error`, `internal_error`) rolls the transaction back and is
stored as final; the till may then retry the sale under a new command id. Merchant code that runs
inside that transaction — custom order-process hooks, blocking event handlers, custom
strategies — must therefore not write outside the transaction or call outside systems (email,
payment providers, webhooks, other databases). Otherwise such a side effect survives the
rollback, and a `platform_error` or a retry can follow a side effect that has already happened.

POS lines keep the till's price; every other order line is priced by your configured
`orderItemPriceCalculationStrategy`, which the plugin wraps and whose `init` and `destroy` it
forwards.

### Optional: an index for POS customer lookups

A sale with an email finds its customer with `LOWER("emailAddress") = LOWER($1)` among customers
that are not deleted, so customers stored with any case match. Vendure has no index for that, so
each such lookup is a sequential scan of the `customer` table. Walk-in sales (no email) skip it
after the first walk-in sale in each process.
The plugin never adds an index to Vendure's own table itself (ADR 0002, ruling 16). Add this one
yourself when the store has **more than about 50,000 customers**, or when POS sales with an email
are visibly slow:

```sql
CREATE INDEX CONCURRENTLY "IDX_customer_email_lower" ON "customer" (lower("emailAddress")) WHERE "deletedAt" IS NULL;
```

`CONCURRENTLY` builds the index without blocking writes to `customer`, and so it must run
**outside a transaction**: run it on its own in `psql`, not inside a migration that TypeORM wraps in
a transaction. If it fails part-way, it leaves an `INVALID` index; drop that and run it again. To
remove the index:

```sql
DROP INDEX CONCURRENTLY IF EXISTS "IDX_customer_email_lower";
```

Vendure's `generateMigration` (tested with Vendure 3.7.3 and TypeORM 0.3.31) does not see this
expression index, so it neither drops nor re-adds it. On start, the server process logs one warning when `customer` holds more than
50,000 rows (the planner's estimate) and has no `lower("emailAddress")` index.

### Dashboard: a key for each till

With Vendure's React Dashboard, the API keys page (Settings → API keys) gains **New POS till key**.
It creates or extends the `vendurepos-pos-till` role, creates a named key with it, and shows the key once. The role sells through the plugin, reads the catalogue, the store settings, customers and orders, and creates and edits customers (never deletes them); extending an existing role adds what it lacks and keeps the merchant's own additions.

A role made from the preset before `UpdateCustomer` was in it (plugin 0.3.x and earlier) gains it the next time **New POS till key** runs, or add Update customer to the role under Settings → Roles. Until then the till shows no Edit on a customer.

The key works only in the channel the Dashboard is in when you create it (Vendure's API keys are channel-aware), so switch to the till's channel first. The dialog names it.

Rotate and delete stay on Vendure's own key page. The till signs in with the key only when
`authOptions.tokenMethod` includes `'api-key'` (ADR 0004).

Sales → **POS sales to resolve** lists the till sales kept for an admin (`needs_admin`) and keeps or cancels each one, with a note.
The page and its nav item are SuperAdmin only, as the `tallyNeedsAdminCommands` and `tallyResolveNeedsAdmin` calls behind them are.

With npm, the Dashboard build finds the button by itself. With pnpm, the Dashboard looks for
plugins inside `node_modules/.pnpm` and misses it, so point `vendureDashboardPlugin` at the
project's `node_modules` (tested with Vendure 3.7.3):

```ts
vendureDashboardPlugin({
  // ...
  pluginPackageScanner: { nodeModulesRoot: path.resolve(__dirname, 'node_modules') },
}),
```

### order.create version 5: fees, shipping and custom lines

- Fees are Vendure Surcharges (`TALLY-FEE`).
- One shipping charge per order is recorded as the order's shipping line; a second is refused (`shipping_single`).
- Custom lines are order lines on the plugin's disabled "POS custom item" product (SKU `TALLY-CUSTOM-ITEM`), with the till's name on the line.
- "POS no tax" is a plugin-owned tax category for untaxed lines.
- `taxClass` is matched to a tax category by name, then id. Without one, the store's **default** category is used. If none is marked default, the fee is refused, so mark one in Settings → Tax categories.
- Run the bundled migration `TallyPosV51790900000000`, or generate your own, before starting 0.3.0.

### order.create versions 6 and 7: the sale note

Version 7 adds the sale's `note` (at most 1000 characters). It is written to the order as one public order note,
which the order's history in the Admin shows. It is the note meant for the customer: the order's customer, and an
anonymous `orderByCode` within 2 hours of the sale, read it in the order's Shop API history. Version 6's Any picks are refused as `invalid_payload`.
Its regular prices and line attributes are accepted for display and change no amount.

### Coupons

When `/tally/v1/info` advertises `coupons: true`, the till can price codes through `POST /tally/v1/coupons/price`.
From `order.create` version 6, send up to 10 codes in `coupons` with their IDs and discounts, and receipt amounts in
`display.coupons`. Version 9 adds optional allocations in `coupons[].lines`. Only the matching Vendure promotions apply.
The sale counts against their usage limits. A refund does not restore a use.
Walk-in sales without a customer count toward the promotion's total limit. The per-customer limit does not apply
because Vendure does not count all walk-ins as one customer.

The server refuses a code that is invalid or no longer applies with `coupon_invalid`, and a discount that differs
beyond the rounding allowance with `total_mismatch`. The till can send the sale again without the code, applying
the amount as its own discount. A sale with fees can be refused because Vendure may count a fee in an order-percentage discount.

**Known limit: a storefront order and a till sale that take a coupon's last use at the same moment (#1265).** The coupon can
then be used once more than its limit. It needs a Vendure server that records till sales at REPEATABLE READ or SERIALIZABLE,
and a storefront checkout that completes while the till sale is already being recorded. At READ COMMITTED, Postgres's default,
the till sees the storefront's use. This was found by reading the source; nobody has reproduced it. The plugin does not close
the gap, because that would mean writing to the coupon in your storefront's checkout, where shoppers could then get errors.

### order.create version 14: a custom line's virtual and downloadable flags

Version 14 (TallyUI ADR-099) lets a custom line carry `virtual: true` and `downloadable: true`. Each must be `true` when sent; any other value is refused as `invalid_payload`. The plugin stores and acts on neither: a custom line takes no stock, its tax comes from `taxStatus` and `taxClass` only, and Vendure has no virtual or downloadable product flag, so a v14 sale is priced, taxed and stocked exactly as without them. `/tally/v1/info` lists no `customLineFacts` (ADR-099: absent means the store records none), so a TallyUI till does not add the flags when it first sends a sale; the plugin still accepts them so any valid v14 command applies. Version 15 adds `cashierCheckId` (see "Check a cashier on a device-key till").

### order.create versions 16 and 17: the session that took a payment

Version 16 (TallyUI ADR-091) allows a fractional line quantity where the store declares it. This plugin declares nothing, so a fraction stays refused at every version. Version 17 (TallyUI ADR-107) is 16 plus the optional `payments[].sessionId`: the till session that took the payment, when it is not the session of the order. A till sends it for a sale that was partly paid before the register was closed and finished after it. It must be a string of 1 to 36 characters; anything else, or a `sessionId` on a payment below version 17, is refused `invalid_payload`. A session the store does not hold is no error, and the payment then counts in no session until that session is opened. What it does to the figures is under "Register version 7".

### Register version 2: resume, take-over and unknown sessions

The plugin implements register contract versions 1 to 8. `/tally/v1/info` lists `"register": [1, 2, 3, 4, 5, 6, 7, 8]` on channels that advertise store money units and omits 6 elsewhere. Versions 3 to 8 are below. The design is ADR 0006 (`docs/adr/0006-register-v2.md`), after TallyUI ADR-078.

- Every open records the till's `deviceId`; a version 2 open also records `deviceName`.
- **Resume.** A version 2 open from the till that holds the register's live session resumes that session instead of opening a new one. The id the till sent becomes a permanent alias: later commands and orders naming it act on the live session, and its sales count in the live figures.
- **Take-over.** A version 2 open with `supersedes` naming the live session takes the register over, in one transaction under the register's lock. Naming anything else is refused `register_session_already_open` with the live session's details. The old session is refused every later command with `register_session_superseded`, whatever the command's version (TallyUI#515, #333).
- **Unknown sessions.** An `order.create` naming a session the store does not hold is applied, with the warning `register_session_unknown`. The order keeps the id, and a session opened later under it counts the sale.
- Run the bundled migration `TallyPosRegisterV21791000000000`, or generate your own, before a till sends register version 2. Its `down` is safe only on a store that never served a version 2 open (ADR 0006, Consequences).
- Run `TallyPosRegisterOpenVersion1791100000000` before a till sends register version 2; sessions opened before it answer a v1 command on a taken-over session with `register_session_closed`.

### Register version 3: a manager approves a close over the variance threshold

Off by default. Set `TallyPosPlugin.init({ registerApproval: { thresholdMinor } })` only once your tills run a VendurePOS app version that asks a manager for approval; until then a close over the threshold cannot complete. Run the bundled migration `TallyPosRegisterApproval1791300000000`, or generate your own, first.

- With the option set, `GET /tally/v1/info` holds `registerApproval: { thresholdMinor }`. A version 3 closure whose cash variance is over the threshold (either way) is refused `register_approval_required` with `{ sessionId, thresholdMinor, variance }`. The variance is the server's: counted cash minus the server's expected figure for the closure. That is the float, the synced movements the closure lists, this session's payments on the received sales it lists and its held payments, less its refunds (see "Register version 7"). It is not the till's own expected figure. On a store whose money precision is finer than its currency's ISO digits, the gate rounds that variance half away from zero to whole ISO units before comparing it with `thresholdMinor` (#911); the variance it stores and returns stays exact.
- **The manager's proof.** `POST /tally/v1/register-approvals` with `{ sessionId, variance, username, password }`, sent by the till's cashier, checks a Dashboard administrator's credentials without logging them in. The administrator needs `ApproveTallyPosVariance` (or SuperAdmin) on the session's channel. It answers 200 `{ approval, approvedBy, approvedByName, expiresAt }`. A till may send `{ sessionId, counted, username, password }` instead, with `counted` in store units (`cash`, `external`, non-negative integers): the store computes the variance from `counted` and its own live expected for the session by the close's formula, binds the proof to it and never returns it (#1012; `GET /tally/v1/info` advertises `registerApprovalCounted: { v: 1 }`). The refusals are:
  - 401 `approval_invalid_credentials`, the same answer for an unknown user and a wrong password;
  - 403 `approval_forbidden`;
  - 404 `approval_session_unknown`;
  - 409 `approval_session_closed`, once the session is superseded or has a closure;
  - 429 `approval_rate_limited`, after 5 failures from one cashier or 10 for one username in 15 minutes;
  - 400 `invalid_payload`.
- **A parked sale taken over (#970).** The same route with `{ parkedSale: { draftId, parkedBy, parkedAt }, takenBy, username, password }`, and no `sessionId`, records a manager's approval for one cashier to take over a sale another cashier parked. `draftId` is the till's draft id (at most 64 characters); `parkedBy` and `takenBy` are the two cashiers' stamps, which must differ. `parkedAt` is the till's exact `toISOString()` timestamp for this park. It answers 200 `{ takeover: { draftId, parkedBy, parkedAt, takenBy, approvedBy, approvedByName, takenAt } }`. A take-over is single use per park instance (draft, stamp and park time). A retry from the same taker gets the original record back; a different taker gets 409 `takeover_recorded` with `data: { takenBy, approvedByName, takenAt }` from that record. Neither checks the credentials or stores a row. Re-parking requires fresh manager approval. The 401, 403, 429 and 400 refusals are the proof's, and failed take-overs and failed proofs count against the same rate limits. No proof is issued, so a take-over can never approve a closure. The store keeps the record on `tally_register_approval`, with `kind` `parked_takeover`. `GET /tally/v1/info` advertises `parkedTakeover: { v: 1 }`, whatever the `registerApproval` option says; a till must not offer a take-over without it.
- **A parked sale discarded (U11).** Send `{ parkedDiscard: { draftId, parkedBy, parkedAt }, sessionId, discardedBy, username, password }` to record a manager's approval to discard a parked sale that holds payments. As for a proof, the till's session must be open at the store (404 if unknown, 409 if closed). The 200 answer is `{ discard: { draftId, parkedBy, parkedAt, sessionId, discardedBy, approvedBy, approvedByName, discardedAt } }`. Repeating the same triple returns the stored record without checking credentials, even after the session closes. This is deliberate: the replay answers only a signed-in till (`TallyPosSell` or `CreateOrder`) of the same channel that names the exact parked sale (draft id, parker and park time). It returns the stored record to any such till, whoever recorded the discard, before the session check and the rate limits, and it issues no proof and stores nothing. Discard after take-over gets 409 `takeover_recorded`; take-over after discard gets 409 `discard_recorded`. The 401, 403, 429 and 400 refusals and failure rate limits are shared with the proof. No proof is issued. The store records `kind` `parked_discard`, with `takenBy` holding the asking cashier (`discardedBy`). A till must not offer a discard with approval unless `GET /tally/v1/info` advertises `parkedDiscard: { v: 1 }`.
- **A held refund given up (tallyui#3250).** The same route with `{ refundRelease, releasedBy, username, password }`, and no `sessionId`, records a manager's decision that a till refund is over. `refundRelease` is the refund's `order.refund` command exactly as the till sent it. Every request needs the sign-in, a repeated one too. Before it agrees, the store asks Stripe about every card of the sale. It refuses with 409 `refund_paid` when Stripe holds money for the refund, `refund_unreadable` when a card cannot be read and the request does not confirm it (next point), `refund_recorded` when the refund is in Vendure, and `refund_mismatch` when the store has another request under that id. 503 `refund_busy` means the refund is being worked on at that moment. The 200 answer is `{ release: { commandId, clientRefundId, releasedBy, approvedBy, approvedByName, releasedAt, stripe } }`, where `stripe` is `nothing_paid`, `not_readable` or `no_card`. Repeating it returns the first record, unless one of the refusals above applies by then: a repeat asks Stripe again too. From then on every copy of the command is answered `rejected` with the code `released_by_manager` and never pays. The 401, 403, 429 and 400 refusals and the failure limits are shared with the proof; the four 409s and the 503 do not count as failures. The store records `kind` `refund_release`. A till must not offer it unless `GET /tally/v1/info` advertises `refundRelease`, at any version.
- **A release while a card cannot be read (#1323).** With `unreadConfirmed: true` beside `refundRelease`, which needs `refundRelease: { v: 2 }` in `/info`, the manager can end the refund although the store cannot read every card of the sale. The answer then says `stripe: 'not_readable'`: nobody knows whether Stripe paid it. A till must say so before it sends the field, and that the customer may already have part or all of the refund by card. The refund's total is not the card's share of it, and after a change of Stripe account the old one must be looked at. The store still refuses with `refund_paid` when a card it can read was paid, and with `refund_recorded`. It writes a private note on the order. When every card can be read after all, this is an ordinary release.
- **The next refund after such a release (#1323).** Before a refund that would pay nothing to a card, the store asks Stripe again. If Stripe can be read, no approval is needed: a refund that was paid is recorded first, and otherwise the refund goes ahead. The store keeps no mark that Stripe was read, so if it cannot be read again later, the next such refund needs an approval. If Stripe cannot be read, the answer is `refund_approval_required`, final for that refund, with `{ orderId, givenUpMinor, refunds }`, and a manager must approve a new one. An approval does not help when a card cannot be read that could be read at the release, or when the unread card has a refund in Vendure that Stripe did not settle. The answer is then 503, or `payment_method_unavailable` when Stripe no longer has the payment of the sale's only card. The till sends `{ refundInDoubt: { orderId, totalMinor, givenUpMinor }, refundedBy, username, password }` to the same route: the total of the new refund, and the released amount from the refusal. The 200 answer is `{ refundApproval: { orderId, totalMinor, givenUpMinor, approvedBy, approvedByName, expiresAt } }`. **The approval is for one refund of that total on that order, once, within 15 minutes, and any till may use it.** The refund itself does not name it. Who approved is kept, and written on the order in a private note when the refund is paid. 404 `approval_order_unknown` and 409 `refund_approval_not_needed` do not count as failures; the permission and the failure limits are those of the release.
- The till resends the closure with `approval`. The proof is good for 15 minutes, once, for that session and that variance. Otherwise the closure is refused `register_approval_invalid` with `reason` `unknown`, `used`, `expired`, `session_mismatch` or `variance_mismatch`. The store keeps only the proof's hash.
- **A refused closure is approved by its id.** For a closure refused `register_approval_required` or `register_approval_invalid`, the till sends `{ sessionId, closureId, username, password }`. The store binds the proof to the variance it stored with the newest refusal of that closure, and never returns it. Without such a refusal the answer is 404 `approval_request_unknown`. The data of `register_approval_invalid` is `{ reason, sessionId, closureId }` for every caller; the stored command also holds the variance (#1338). A `register_approval_invalid` refusal from before that has no variance. An updated VendurePOS till then asks once more with the variance it worked out itself. If the store's variance is another one, the closure is refused once more, now with the store's variance kept, and the next approval by closure id works.
- A version 3 closure's `approvedBy` is the approving administrator's user id, never a name the till sends, and the register read shows `approvalVerified: true`. Every other closure reads `approvalVerified: false`: older ones, version 1 and 2 ones (whose `approvedBy` is the till's unverified label), and version 3 ones under the threshold or with the option off.
- **New sessions open at version 3 (#334).** While the option is set, a version 1 or 2 `register.session.open` that would create a session, a take-over included, is refused `unsupported_version` with `{ register: 3 }`. Nothing is stored, so the same command can be resent at version 3. A version 1 or 2 open that resumes the till's own live session still applies, and an open stored before the option was set replays as stored.
- **Known limits (#332).** A session that was already open at version 1 or 2 when the option was set finishes at its own version: closed at version 1 or 2, it is not held to the threshold, and its close reads `approvalVerified: false` (a version 3 closure of it is held). To find those sessions, follow this order:
  1. Set the option. Until it is set, a till can still open or take over a session at version 1 or 2.
  2. Read each register's live session `openVersion`. `GET /tally/v1/registers` lists at most 100 registers, newest session first, and only the active channel's. Read a register past that cap by its id with `GET /tally/v1/registers/:id`, and read each channel your tills use: send that channel's `vendure-token`, with a credential that works in that channel.
  3. For every session whose `openVersion` is below 3 or `null`, either take it over from another till at version 3 or close it at version 3. A version 3 open from the till that holds the session resumes it and leaves `openVersion` as it was. Do not close such a session at version 1 or 2, because that close is not held.

  A session already moved to `closed` whose closure is not yet submitted appears in neither read and cannot be taken over. Its closure at version 1 or 2 is not held. The server's expected figure counts only the sales, movements and held payments the closure lists, and of a listed sale only this session's payments. An approval request that ends in 403, or whose credential check throws, still counts as a failure toward the rate limits.
- **Known limit: a part-paid sale that is left over a register close, from a till below `order.create` 17 or register version 7 (#1344).** Such a till does not say which session took a payment, so the store counts all payments of an order in the session of the order. Measured with a float of 11.00, a 10.00 sale, 6.00 in cash before the close and 4.00 after it, and a correct count each time: the store expects 11.00 and 21.00 where the drawer holds 17.00 and 15.00. The variances are +6.00 and -6.00. Over the threshold both closures are refused `register_approval_required` and need a manager. At or under it, or with the option off, both are stored with the wrong expected figure and variance. The two cancel out. A sale can be left partly paid by a reload or restart during the payment, by opening another sale from Orders during it, by Back after a part was paid on a card reader, or by reopening a refused sale with money still to collect. If a sale is partly paid, finish it before you close the register; the till warns "A sale is partly paid" on the count. A till that sends both versions has right figures in both closures (see "Register version 7").

### Check a cashier on a device-key till

`POST /tally/v1/cashier-checks` takes `{ username, password }`. It checks a verified administrator's native password and their `TallyPosSell`, `CreateOrder` or `SuperAdmin` permission in the till's channel. Success returns `{ checkId, id, identifier, name, permissions }`, with no token, proof or new session. `/tally/v1/info` advertises `cashierCheck: { v: 2 }` when native admin sign-in is configured.

A till sends a passed check's `checkId` as `cashierCheckId` on `order.create` version 15 and `order.refund` version 3 (ADR 0014 Amendment 1). The plugin accepts it only when the check passed on the same till key and channel, its administrator still exists and holds `TallyPosSell`, `CreateOrder` or `SuperAdmin` there, its name matches the command's `cashierRef` (case ignored), and the sale's `createdAt` is at most 5 minutes before the check and at most 12 hours after it. An accepted id stores the administrator's database id and the check id: on a sale in the private Order custom fields `tallyCashierAdministratorId` and `tallyCashierCheckId`, on a refund as `cashierAdministratorId` and `cashierCheckId` in the refund's metadata. A refused id never refuses the command. It is applied under `cashierRef` alone, with the warning `{ code: 'cashier_check_refused', cashierCheckId, reason }` (reason `unknown`, `other_key`, `other_channel`, `administrator_gone`, `cashier_mismatch` or `expired`) and a private order note. A command without the id gets no warning. A `cashierCheckId` that is not a string, is empty or is over 255 characters (TallyUI core's own bound) is refused `invalid_payload` and nothing is stored; any other string that names no passed check, whatever its length, is a refused id with reason `unknown`, so a bad check id never costs a sale. A `cashierCheckId` containing U+0000 or a lone surrogate is refused `invalid_payload` too, as any string field of a command is. An accepted id shows that this cashier's password was checked on that till, not that they stood at it, and signing the cashier out on the till revokes nothing.

Every refused credential or ineligible account gets the same 401 `cashier_check_refused`. After 5 failures from one key or 10 for one username in 15 minutes, the route answers 429 `cashier_check_rate_limited`. Its counters are separate from register approvals. Without native admin sign-in it answers 404 `cashier_check_unavailable`; a password session with till permission gets 403 `cashier_check_device_only`.

### Register version 4: the closure's opening float

Version 4 is version 3 with one addition: `register.closure.submit` may carry `openingFloat: { countedMinor, expectedMinor?, varianceMinor? }`. This is the till's own count of the float at the start of the session, its expected float and the difference between them, as the till froze them when it closed. TallyUI 6.11.0 and later send version 4 when `/info` lists it. The other four register commands are the same at version 4 as at version 3, and version 3's approval rules apply to a version 4 closure unchanged. Run the bundled migration `TallyPosClosureOpeningFloat1791700000000`, or generate your own, first.

- `countedMinor` is required in `openingFloat` and must be a safe integer of 0 or more. `expectedMinor` is optional with the same rule. `varianceMinor` is optional and may be negative. An unknown key, a figure that breaks its rule, or an `openingFloat` that is not an object is refused `invalid_payload` and nothing is stored. An `openingFloat` at version 1 to 3 is refused the same way.
- The closure row stores the three figures as sent, or `null` for each one the till left out. The plugin does not check them against the session's `countedFloatMinor` or against each other, and they change no expected figure, variance or approval.
- The register read does not return them yet.

### Register version 5: the closure's count note

Version 5 is version 4 with one addition: `register.closure.submit` may carry `countNote`, the cashier's free-text note on the count (#983). TallyUI 6.30.0 and later send version 5 when `/info` lists it. The other four register commands are the same at version 5 as at version 4, and the approval and opening float rules apply to a version 5 closure unchanged. Run the bundled migration `TallyPosClosureCountNote1792000000000`, or generate your own, first.

- `countNote` is optional. When present it must be a string that is not blank after trimming and is at most 1000 code points long. Anything else, or a `countNote` at version 1 to 4, is refused `invalid_payload` and nothing is stored. A lone surrogate anywhere in a register command, the note included, is refused the same way.
- The closure row stores the note cleaned as TallyUI cleans it: control characters other than the line feed are removed, then the note is trimmed. A note with nothing left is stored as `null`. The note changes no figure, variance or approval.
- The register read returns it as each closure's `countNote`.

### Register version 7: the refunds and the held payments a closure counted

Version 7 (TallyUI ADR-107, ADR-080 amendment 8) is version 5 with two additions: `register.closure.submit` may carry `refundIds` and `heldPayments`. It says nothing about money units: the amounts are in the same unit as `counted`. The other four register commands are the same at version 7 as at version 5, and the approval, opening float and count note rules apply to a version 7 closure unchanged. Run the bundled migration `TallyPosContract71792800000000`, or generate your own, first.

- `refundIds` lists the client refund ids of the till refunds that the drawer was counted against. The closure's `expected` then takes off exactly those, at the amounts and methods that Vendure recorded, whichever session made them. `[]` means none. Without the list, the closure takes off the refunds its own session made, as before.
- **One refund counts in one closure.** The first stored closure that names a refund has it, also when two closures arrive at the same moment. A closure that names it later leaves it out, and so does a later closure without a list. The refund then shows in that closure's variance.
- An id that the store does not know is no error. It is left out, and it shows in the variance.
- `heldPayments` lists the payments that were in the drawer on sales not yet finished: `{ clientPaymentId, method, amountMinor }` each. They are added to `expected`. When a listed sale has a payment with the same `clientPaymentId`, that payment counts once, at the closure's amount, because the drawer was counted against it.
- An id is a string of 1 to 64 characters, and a `clientPaymentId` stands in the list once. `amountMinor` is a positive integer. An extra or missing key, or either list below version 7, is refused `invalid_payload` and nothing is stored.
- The counted form of `POST /tally/v1/register-approvals` takes both lists beside `counted`. It starts from the open session's live figure, so it can differ from the closure (see the known limits). With `variance` or `closureId` they are refused.
- The register read does not return the two lists.

**Which payments count in which session, at every closure version.** A payment counts in the session it names, or in the session of its order when it names none. A closure counts those of its own on the orders in its `orderIds`. The live figure of an open session counts those of its own on all orders the store has, so a payment finished in a later session is there too. A payment held on a parked sale reaches the store only with the closure. A payment that names no session, on an order that names none either, counts in the closure that lists the order, and not in a live figure. `salesCount` counts the orders of the session, not the payments. A payment id counts once in a closure.

**Known limits.**
- While tills change to version 7, a refund can come off two closures: an earlier one without a list, and a later one that names it. The later one is right.
- A refund that no closure names, and that no closure without a list counted, is in no expected figure.
- A sale that is refused after the close, and never sent again, leaves its held payment in the closure that took it.
- **A counted approval can differ from the closure.** The live figure counts a payment that names this session on any order the store has; the closure counts it only when it lists the order or holds the payment. The closure is then refused `register_approval_invalid` with `variance_mismatch`, and a new counted approval gives the same figure. An approval by `closureId` works. The same happens with a payment that names no session on an order that names none: the closure counts it and the live figure does not.
- The store takes the closure's word for its held payments, as it does for `orderIds`. It does not check a held amount against the sale that follows.

### Register version 8: what a closure left out, and its late card payments

Version 8 (TallyUI 6.58.0, #1378) is version 7 with two optional additions: `register.closure.submit` may carry `leftOut` and `latePayments`. It says nothing about money units: the amounts are in the same unit as `counted`. The other four register commands are the same at version 8 as at version 7. Run the bundled migration `TallyPosContract81792900000000`, or generate your own, first.

- `leftOut` is `{ orderIds, paymentIds }`: the sales and the payments that the till left out of this closure. A payment is left out when the till did not know its outcome yet, or knew that it had failed.
- `latePayments` lists the card payments of earlier sessions that were settled after their own closure, and that this closure shows: `{ clientOrderId, clientPaymentId, sessionId, state, amountMinor }` each, with `saleCount` and `taxRates` when the sale itself counts here. `state` is `captured` or `failed`.
- **The store keeps both as sent, and no figure reads them.** `expected`, `variance`, the approval threshold and the approval proof are the same with and without them.
- The store does not look the ids up. An id it does not know is no error.
- An id is a string of 1 to 64 characters, and stands once in its list; in `latePayments` that holds for `clientPaymentId`. An amount may be negative, and is 0 only with `saleCount`. A wrong shape, or either field below version 8, is refused `invalid_payload` and nothing is stored.
- The register read returns both, also to a caller without `ApproveTallyPosVariance`: they hold ids and card amounts of earlier sessions, not the figures of this drawer.

### Money units per channel

A POS channel sells only its default currency: `order.create` refuses a sale in any other currency, even one the channel offers, with `unsupported_currency`. Every money unit and register figure below is therefore the default currency's.

Register contract 6 has version 5's exact fields. Every money figure is in the store's units: for example, at precision 2 a float of ¥10,000 is sent and stored as `1000000`. The plugin does not convert it.

`GET /tally/v1/info` adds `moneyUnits: 'store'` and lists register versions 1–8 when the store precision equals the channel currency's ISO digits. All eight versions then use identical numbers. When the precision is finer, the channel advertises only if it has no session (open or closed) whose `openVersion` is null or below 6. Otherwise, or when the precision is coarser or the digits cannot be determined, `/info` omits `moneyUnits` and lists versions 1–5, 7 and 8.

On an advertising channel with finer precision, new commands below version 6 are refused with `unsupported_version` and `{ register: 6 }`: update the till to TallyUI 6.33.0 or later. A non-advertising channel refuses version 6 with `unsupported_version` and `{ register: 8 }`. Neither refusal is stored; previously recorded commands still replay.

TallyUI 6.33.0 is not enough on its own to make such a store work. Two gaps remain:
- **No VendurePOS till yet.** The VendurePOS till app refuses to sign in to a store whose precision differs from its currency's digits until its remaining money conversions ship (vendurepos/app#1004).
- **Some refunds are refused.** TallyUI up to and including 6.34.0 works out a till refund's total wrongly there when the sale has a till discount or a rounding line (TallyUI #2431). The till refuses the refund, or the plugin refuses it as `amount_mismatch`. Nothing is refunded.

At server startup, each finer-precision channel with legacy sessions gets one error line naming its code, currency, precision and counts of register sessions, closures and POS orders. It keeps register contracts 1–5, 7 and 8 without `moneyUnits` until that data is migrated. The plugin rewrites nothing.

`POST /tally/v1/terminal/collect` `amountMinor` is always hundredths (Stripe minor = ISO minor = Vendure raw): the plugin refuses card collection on any store whose precision is not 2 or whose currency is not two-decimal, so the till sends it unconverted.
Vendure also assigns every order to the default channel, so on a default channel the line's POS-order count includes every channel's POS orders.

### Known difference: tax-inclusive prices on an exact half-cent net

On a tax-inclusive channel using `per_line_items`, a line's exact net can fall halfway between two minor units. At 12 %, a gross of 14 gives an exact net of 14 / 1.12 = 12.5.
Vendure's `netPriceOf` uses floating-point division and gets 12.499999999999998, which rounds to net 12 and leaves tax 2. The till rounds the exact half up to net 13, leaving tax 1.

For each such line at quantity 1, Vendure shows one minor unit more tax and one less net than the till. The total is the same, so the plugin adds no rounding bridge. Of the gross prices from 1 to 5000, 136 differ at 12 %; none differ at 7, 10, 19, 20 or 25 %.

The receipt keeps the till's net and tax; the dashboard shows Vendure's. One such line gives only `figures_mismatch`. Two or more at the same rate usually also give `tax_rate_mismatch`. Either way, the order is applied and the sale appears under "Needs attention" on the till. Whether to change this is undecided (vendurepos/app#533).

### Store epoch: GET /tally/v1/info storeEpoch

`storeEpoch` is a UUID shared by all tills for this store. Vendure keeps it under the settings store key `tallyPos.storeEpoch`.
A database restore script should delete that row right after the restore. The next `/tally/v1/info` read mints a new epoch.
At sign-in, a till that previously saw this store under a different epoch clears that store's local data.

Run `DELETE FROM settings_store_entry WHERE key = 'tallyPos.storeEpoch';` only after replacing the database. Deleting that row on a live store makes every till clear its local data for this store at its next sign-in.
Rolling back below this plugin version or removing the plugin for more than 7 days lets Vendure's weekly orphaned settings cleanup delete the row. After re-upgrading, the next read mints a new epoch and tills clear their local data at sign-in.

### Store time: GET /tally/v1/info storeTime

`storeTime` is the server's time when it answers, in UTC, as ISO 8601 with milliseconds (`2026-12-31T09:15:02.417Z`). A till can compare its own clock with it before it opens a register.
An answer with status 200 carries `Cache-Control: no-store`. A proxy or CDN in front of the store must not cache this route: an old time makes a right clock look wrong.

### Register read: GET /tally/v1/registers/:id

A till or back office reads one register of the active channel, to show or reprint past Z reports from the server. The route needs the same permission as the command route (`TallyPosSell` or `CreateOrder`) and writes nothing.

- The answer is `{ version: 1, register, counters, session, closures }`. `session` is the live session, or `null` when none is open. `closures` is `{ items, totalItems, skip, take }`, newest first, each item with the figures frozen at `register.closure.submit`.
- A live `session` carries `openVersion`: the register contract version of the `register.session.open` that created it. It is `null` for a session stored before the plugin kept the version, which the store treats as version 1. Each live session in `GET /tally/v1/registers` carries it too. Both are additive at version 1.
- Each closure item also carries `countNote`: the note a version 5 closure sent, cleaned, or `null`. Like `expected`, `variance` and `tillExpected`, it is left out for a caller without `ApproveTallyPosVariance`, because a cashier's note on the count usually names the shortfall.
- Each closure item also carries `leftOut` and `latePayments`, exactly as a version 8 closure sent them, or `null`. The amounts in `latePayments` are in the closure's own unit, the same as its `counted`. TallyUI 6.58.0 does not read either field and does not convert these amounts; a client that shows them must convert them on a channel whose `/info` says `moneyUnits: 'store'`, where the store's units differ from the currency's, and nowhere else. Both are additive at version 1.
- Each closure item also carries `countedFloatMinor` (its session's opening float), `paidInMinor` and `paidOutMinor`: the `paid_in` and `paid_out` movements in its `movementIds` that its `expected` counted, skipping each one voided by a void in that same list. The three fields are additive at version 1.
- A live `session` also carries `movements`, every movement of the session oldest first (`id`, `type`, `amountMinor`, `reason`, `voids`, `createdAt`, `createdBy`), and `paidInMinor` and `paidOutMinor` over all of them under the closure item's rule, all additive at version 1.
- `skip` (default 0) and `take` (default 20, at most 100) page the closures. Any other value answers 400 `invalid_query`.
- A register the channel does not hold, including another channel's, answers 404 `register_not_found`.
- `/tally/v1/info` does not list the route. A plugin without it answers 404 with Vendure's own body.
- A live `session` also carries `failedRefunds`: card refunds that Stripe failed after the session counted them, oldest first, as `{ refundId, method, amountMinor, observedAt, orderCode }`. `orderCode` is the Vendure order code of the sale the refund belongs to, so a till can name the order to retry or pay out. `expected` still counts them as refunded, and `observedAt` is the time the plugin saw the failure. It is additive at version 1 and is not on `GET /tally/v1/registers`.

### Prices paid after a till discount

The Admin query `tallyPaidItemPrices(orderId: ID!)` (`ReadOrder`) answers, for each item of a till order with its own till discount, `orderLineId`, `quantity` sold, `priceWithTax` before that discount and `paidWithTax`, both for one item.

### Items left to refund

The Admin query `tallyRefundItemsLeft(orderId: ID!)` (`ReadOrder`) answers, for each item of a till order, `orderLineId`, `quantityLeft` (how many `order.refund` still accepts), `uncertain`, `quantity`, `lineTotalWithTax`, `cancelled`, `refundAsAmount` and `discountQuantity`. `/tally/v1/info` lists it as `refundItemsLeft: { v: 1 }`.

Vendure's dashboard names an item on every payment that a refund is split over. The plugin counts such an item once: the larger of what one payment's dashboard refunds name and what the refunds together paid for. The same stored refunds can also mean two items: each refunded for a part of its price, or the first one paid back as an amount after its refund failed. `uncertain` is then `true`, and someone should check the order before refunding more.

"Return to stock" in the dashboard's refund window cancels the items before it refunds them, which lowers the line's quantity. The plugin adds them back when the refund names the same item, quantity and reason and starts within a minute of the cancel. `quantity` and `lineTotalWithTax` are the line's quantity and price with those items; use them in place of the order line's own. An item that was cancelled without such a refund is in `cancelled`. The till cannot refund it, because the customer may have been paid back as an amount; if not, refund it in the dashboard. Clear "Return to stock" there when the whole line is cancelled already, or Vendure stops the refund. An amount that is refunded without choosing items is never counted as an item, so the till can still offer that item.

A till discount belongs to all items it was given on, also to one that was cancelled later. `discountQuantity` is that number of items. What an item cost is `lineTotalWithTax ÷ quantity` less `discount ÷ discountQuantity`; round only the total. On an order that was edited in Vendure, also when only its address was, it is the quantity now, because an edit pays an item back at its price before the discount. **Known limits:** after an item of a line was cancelled, the refunds of that line can be a cent or two off, up or down, on stores that keep prices without tax and on lines with a coupon. If the store then refuses the last refund, it says what is left. For an order that was edited and also had an item cancelled, the till pays too little, and for a sale from before the link between discount and item (#460) with several items on it, too; refund the rest there as an amount.

`refundAsAmount` is `true` in two cases where the count can be one too few. A card refund that fails after it was accepted keeps its items: they still count as refunded, and only the money is owed (ADR 0010). When it is paid again together with its item, that item counts twice. And on an order that an admin edited after the sale, items that the dashboard returned to stock are not added back. When the edit itself took items off and paid them back, they are counted twice (#1440). The mark is on every item of an edited order that a counted dashboard refund names, also when its count is right, so check the order's refunds first. If the item was not paid back yet, refund it as an amount without choosing the item. An amount does not put the item back into stock, so an admin does that by hand. A line in the data of the `quantity_exceeds` refusal has `refundAsAmount: true` in the same cases. One case has no mark (#1437): an admin raised the quantity of an item after the sale, and one was cancelled later without a refund that counts. The till then offers one too few and `cancelled` does not show it. Refund that one as an amount.

### Refunds that stay Pending

A card processor can accept a refund and pay it out later (ADR 0010). The plugin adds a refund process to `paymentOptions.refundProcess` that allows Pending → Pending, so such a refund stays `Pending` until it is known. If you set your own list, keep `defaultRefundProcess` in it. The process also re-reads each refund row under a lock on every transition, under any payment handler. A transition whose stored state has moved on, such as a second admin settling a refund already settled, is refused: `Refund <id> is Settled now, not Pending; reload the order before changing it`.

Stripe Terminal refunds (handler `tally-stripe-terminal`, registered since 0.11.0) are the only ones the plugin itself leaves `Pending`. For them:

- The Admin mutation `tallyReconcilePendingRefunds(orderId: ID!)` (`UpdateOrder`) reads the order's `Pending` refunds at Stripe and settles or fails them. It answers one row per refund with `id`, `state`, `needsAttention` (still `Pending` after 45 days) and `checked` (false when Stripe could not be read, or its refund list lacks the refund or shows a status the plugin does not handle). It also records refunds made in Stripe that Vendure does not have (next section).
- An Admin read of a `Pending` refund's `state` does the same for its order first, once per order per request.
- The ScheduledTask `tally-reconcile-pending-refunds` does it hourly for at most 25 payments, oldest check first. It also records refunds made in Stripe (next section); those payments come first and take at most 10 of the 25. Vendure runs scheduled tasks only with a scheduler such as `DefaultSchedulerPlugin`, and by default in the worker.

### Refunds made in Stripe

A refund of a till's Stripe Terminal payment that was made in the Stripe dashboard gets a refund on the order in Vendure (ADR 0015). The plugin only records it and never moves money.

- **When.** Before a refund of the order, at a till or in the Vendure dashboard, when the Admin mutation `tallyReconcilePendingRefunds(orderId: ID!)` runs, and hourly by the ScheduledTask `tally-reconcile-pending-refunds`. The task reads all refunds of the last 7 days from Stripe, once for each secret key and at most the newest 1,000, and looks only for those that Vendure lacks. It skips a payment, with a warning, when no channel of its order has exactly one Stripe Terminal method that fits it: one with the payment's code or, when no method has that code any more, the only one in the channel. A payment whose code now belongs to a method that is not Stripe Terminal is skipped without a warning. A store without a scheduler has only the first two, so its reports count such a refund only after one of them.
- **What.** One refund per Stripe refund, with Stripe's amount, no items, no till session and a private note. It is `Settled`, or `Pending` until Stripe finishes it. It is dated when it is recorded; `metadata.stripeCreatedAt` holds Stripe's date and `metadata.tallyFoundAtStripe` marks the row.
- **Not recorded:** a refund that would take the payment's refunds above what was paid (the order gets a note instead), one in another currency than the order or with a status the plugin does not know, any on a store whose money precision is not 2, and any while the database connection is above READ COMMITTED. All but the first leave a warning in the server's log. A refund the plugin made for a till whose row is missing is left for that till for 24 hours (next point). None of these is counted by the rule below: the card it was made on still refuses refunds. Another card of the order refuses them at the till, but not in the dashboard (above READ COMMITTED every dashboard refund to a card fails anyway). When a payment has more than 100 refunds in Stripe, nothing is recorded and every card refund of its order fails.
- **A till refund that Vendure lost.** Stripe paid a till's refund, but Vendure never recorded it, for example because the server stopped at that moment. For 24 hours it is left for the till, which records it with its items and its session when it sends the refund again. After that, or at once when a manager has released the refund while Stripe could not be read (#1323), the plugin records it like a refund made in Stripe, with the till's refund id. It has no items and no session, and the note says to check the items and any part that was not paid to the card. When the till sends it again later, nothing more is paid. The answer is `refund_recorded` for `order.refund` versions 4 and 5, with the amount over all cards of the order in `refundedMinor` (or 503 while Vendure has only a part of the refund and another card of the order cannot be read at Stripe), and `invalid_payload` for versions 1 to 3 or when Stripe has failed the refund since. A refund that a manager released keeps its answer `released_by_manager`.
- **The next refund.** At the till, `order.refund` versions 4 and 5 must carry `foundRefundsMinor`, the total of these refunds on the order, `Failed` ones left out. Without it, or with another amount, the answer is `found_refunds_unconfirmed`, and its data holds the plugin's total. Versions 1 to 3 cannot carry it: a refund to a card is refused with `payment_method_unavailable`, and one that takes only cash goes through. In the Vendure dashboard a card refund becomes `Failed` with the reason, and so does every further one of the order until 30 seconds after the last one that was stopped for this; the next one goes through. In rare cases it goes through sooner: when the server or the browser needs more than 30 seconds between two cards of one refund dialog. A dashboard refund of a cash payment is not stopped.
- **Look at the refund's state.** Vendure's refund dialog reports success even when a refund is `Failed`. Open the refund on the order: its state is `Failed`, and `stripeRefundError` in its metadata gives the reason.
- **When another card cannot be read.** Before a dashboard refund to a card, the plugin reads the refunds of every card of the order. When Stripe cannot give those of another card, for example because that card was charged by another Stripe account, the refund becomes `Failed`. The reason says whether trying again can help; if not, make the refund in Stripe. When Stripe does not answer for the card being refunded, the dashboard shows an error instead and the refund is not recorded.
- **Settled by hand.** A refund with an unknown outcome that an admin settled under another reference counts as recorded, but later refunds of that same card are still refused with `refund_mismatch`. Make them in Stripe.

### Refunds from an old view of the order (#1495)

`order.refund` version 5 requires `seenRefundIds`. Send the Vendure ids of all refunds in every state on the order when the till opened the refund sheet. Send `[]` if there were none.

The store checks the list while it holds the order lock. It counts every refund except a `Failed` one without `tallyFailedObservedAt`. Refunds the plugin found in Stripe use the separate `foundRefundsMinor` check above.

If a refund is missing from the list, the store pays nothing more. It checks what Stripe already paid for this command.

- Nothing paid means the store refuses the command with `refunds_changed`. Read the order again before starting a new refund.
- If Stripe paid the whole refund, the store records it with its items.
- If Stripe paid only part, the store holds the refund for a manager (`held_at_stripe`). This includes a cash share still due.

A till sending versions 1 to 4 can still refund from an old view. Two cashiers who each read the latest order can still both refund.

### When a refund is over for good

A till that did not get the answer to a refund sends it again. If that second answer is a refusal, the till cannot know whether the first request paid. So the plugin keeps the refusal and says when it is final (tallyui#3250).

- **What is kept.** `refunds_changed`, `quantity_exceeds`, `amount_mismatch`, `nothing_to_refund`, `discount_unlinked`, `rounding_exceeds_rest`, `not_till_order`, `no_open_session`, `found_refunds_unconfirmed`, `refund_approval_required` and `platform_error`, which no repair in the store could turn into a payment, and `forbidden`. The same command then always gets that refusal and never pays, unless Stripe already has part of the refund. A corrected refund needs a new command id and a new `clientRefundId`. The other refusals are not final: the same command can pay once the store is repaired.
- **A refund refused because the cashier may not refund (`forbidden`) is entered again** by someone who may (#1305). Sending the refused one again does not pay it, whoever is signed in, unless Stripe already has part of it: then the same command pays the rest, once.
- **A refusal that is not final still stops an older request (#1366).** The plugin keeps `payment_method_disabled`, `payment_method_unavailable`, `order_state` and `invalid_payload` with a mark of their own. If an earlier request with the same command is still running when one of them is given, also when the command still waits behind another one in that request, it finds the mark, pays nothing and gives the same refusal. A new send of the command can pay. When the plugin cannot keep the refusal, the till is told to try again. Such a refusal never carries `released: true`.
- **`released: true`.** The answer carries this mark when the refund is over for good. A cash refund, and a refund of a sale without a Stripe Terminal card, get it at once. A refund to a card gets it when the refusal is an hour old, every card of the sale can be read and neither Stripe nor Vendure has the refund. `refund_approval_required` carries it at once, unless Vendure already has the refund. **So a sale paid by card can stay held at the till for up to an hour after a lost answer, unless a manager releases the refund.** The hour is measured with the database's clock.
- **Held refunds.** When Stripe already has the refund's money and Vendure cannot record it, the answer is 409 `needs_admin` with the reason `held_at_stripe`. The plugin now keeps that too: a cashier without the refund right gets the same 409, not `forbidden`. When a cashier with the right sends it again, the plugin tries again. If the refund fits by then, it is recorded and nothing more is paid. If Stripe has failed it, the refund ends as a refusal and its hour starts then.
- **A manager can end it sooner** with `refundRelease` on `POST /tally/v1/register-approvals` (above).

Known limits:

- A refund that reaches Stripe more than an hour after the refusal, or after a manager's release, is outside this rule. The till may have paid the customer again by then. The hourly task records it.
- A refund with `destination: original_method`, on a sale with a card that cannot be read, gets the mark only when a manager releases it, or when its refusal is `refund_approval_required`. This includes a card that was charged by another Stripe account.
- The store can say only what Stripe shows at that moment. A manager who approves a refund without looking in Stripe can still pay the customer twice.
- When Stripe paid one card of a refund and another card of the sale cannot be read, the refund stays held, and a manager cannot release it. The customer may have only a part of the money. The till cannot pay the rest until the card can be read.
- After a release while a card could not be read, a refund that pays nothing to a card is refused, with an approval too, as long as an unread card has a refund in Vendure that Stripe did not settle. Refund that sale in the Vendure dashboard, after looking in the Stripe account that took the payment.
- The approval for a refund after such a release is asked only at the till. A refund made in the Vendure dashboard is not stopped.
- A refund that Stripe has paid is never released. When Vendure cannot record it either, it stays held at the till. The customer already has what Stripe paid, so do not pay that again. Each "Check again" tries to record it, and never pays it again. If that keeps failing, leave the entry and correct the books by hand.
- A release needs the command as it was last sent, its version included.
- When another till or the Dashboard refunds the same order while the first request is still running, the plugin has not heard of that request yet and cannot stop it. Both can pay when the order has enough money left.
- A copy of a refund that only reaches the store after one of the refusals that are not final looks the same as a new send, and can pay. So does a copy that is running on a server while another server, still on 0.19.0 or older, gives the refusal, because an older version leaves no mark. If a new refund was made in the meantime, both can pay when the order has enough money left. The current POS app is not exposed: it makes no other refund of an order while one has no final answer.
- After going back to 0.19.0, a refusal that is not final reads as a kept one: that refund stays refused, and the cashier enters it again. It never reads as paid.
- Held refunds are not in the Vendure admin's list of held sales.
- A held refund that the hourly task has recorded answers `refund_recorded` to a till that sends version 4 or 5. Versions 1 to 3 keep getting 409.
- Tills on an older app drop their record of a refund on any `rejected` answer, with or without the mark.

### Refunds made in the Vendure dashboard

When you change, cancel or refund an order, a second change to the same order waits: usually up to 5 seconds, and at most
about 10 when several changes wait. This applies to web orders too, even when two admins refund different items.
If the order is still busy, the second change is refused.
If a card payment of the order is busy, a refund is refused without waiting for the card. In both cases the message says
that nothing was paid back. Reload the order and try again. When a change lowers the price of an order and you
give no refund amount, you may be asked to enter the amount of each refund (#1399).

A dashboard refund of a till payment is recorded as `Failed`, with the reason in its metadata, when it would pay out more than
was paid, when it names more of an item than is left to refund (#1391), or when the payment was cancelled (#1278).
Nothing is refunded on that payment. A cancelled payment can no
longer be refunded. Cancel a payment only when its money was not taken: the sales report then leaves the sale and the refunds on
that payment out, and lists the sale under `notPaid` (#1298). **Known limit:** when a payment on a delivered sale is cancelled by
mistake, Vendure's default order process has no way back; the sale cannot be paid again from the dashboard.

The dashboard can say that a refund was processed when it failed (#1392). The refund's state and the reason are in the payment's
details on the order page. When one part of a refund over several payments failed, check the
refunds of all payments of the order first. Only if the customer is still owed money, refund what is owed, and no more
than that part, from that part's own payment or, if it has too little left, from another one (#1279).

The dashboard splits one refund over several payments and names every item on each of them. So the plugin counts an item by the
share of its price that was paid back: 6.00 on the card and 4.00 in cash for a mug that cost 10.00 are one mug. A refund that
takes an item above what was sold is refused, also when the first refund was on another payment (#1404). The price is what the
customer paid for the item, with tax and after discounts. A till discount that is not linked to its item (sales from before #460)
is not taken off. When a refund is refused for this and the customer is still owed money, refund the rest as an amount without
choosing items. **Known limits:**

- The dashboard adds shipping to the amounts without naming it, so the shipping of the order is allowed once on top of the items.
  A second refund of an item that costs no more than the shipping is therefore not refused.
- One item of which several were sold can, over two payments, get up to its price on each of them.
- When an amount that names items is split over two payments, the second part can be refused.

**More than the customer paid for the items (#1414).** The refund window proposes the price before a till discount: for a mug of
9.52 that the customer got for 4.76 it proposes 9.52. A refund that names items and asks for more than the customer paid for them,
plus the shipping of the order, is refused with a message that names the price paid. No money moves and no refund is recorded.

- The **Till discounts** block on the order page shows what the customer paid for each discounted item. Choose the items and the
  shipping first, then tick **Override** and enter that price, plus the shipping if you refund it. A later change of the items
  puts the proposed amount back.
- If **Return to stock** was ticked, the items are already back in stock after the refusal. Clear that box before you try again.
- To pay back more as goodwill, refund an amount without choosing items.
- **Known limits:** a till discount that is not linked to its item is not taken off, so the price before the discount can still be
  paid back; the block says when that is so. A fee or a cash rounding that is added to the amount of chosen items is refused:
  refund it without choosing items. When an admin adds more of a discounted item to an order that is not yet delivered, the price
  paid is the average of all of them.

**Known limit: a coupon-only change of an order.** When an admin changes only the coupons of an order and its refund
is `Failed`, Vendure still saves the change and marks it settled. Make that refund by hand from the order.

**Known limit: a refund paid before an error.** A payment provider can pay the refund and Vendure can still lose the record.
The database connection can drop, the server can stop or another plugin's event handler can fail. A second gateway of the
store can fail after the first one paid. The store's own refund process can refuse a state change. A till sale can hold the same
coupon that the change newly adds. The message warns the admin when the database stops the change, or when a refund of it was
already recorded. A provider that pays and then answers with an error keeps its own text. **Check the payment provider before you
try again.** The task records a lost Stripe Terminal card refund from Stripe about an hour later.

### Sales report: GET /tally/v1/reports/sales

The active channel's POS sales and refunds in a time range, every figure but discounts a SQL aggregate in integer minor units.

- The caller needs both `TallyPosSell` and `ReadOrder`; with only one it gets 403 `forbidden`. The till role preset has both.
- `from` (inclusive) and `to` (exclusive) are ISO date-times with an offset, at most 366 days apart. `registerId` (optional) narrows the report to one register. `timezone` (an IANA zone, default `UTC`) sets only the day buckets. A bad parameter answers 400 `invalid_query`.
- Only orders in the channel's default currency count, so totals never mix currencies; the answer names that currency.
- A refund counts on the date it was made, which may be outside its sale's range. Figures are gross; no net-of-refunds figure is given.
- The answer's top-level keys are `version` (1), `from`, `to`, `timezone`, `currencyCode`, `registerId`, `orders` (count, sales, tax, discounts), `refunds` (count, total), `byMethod`, `byDay`, `unsettled` and `notPaid`.
- `unsettled` (every version): orders excluded from sales because at least one unsettled Stripe Terminal leg may have charged the card. Both `unsettled` and `notPaid` follow the report's filters: `orderCount` and `salesMinor` count whole orders, while `receivedMinor` and `received` give their settled payments in total and by method. `note` explains the exclusion, or is null when the count is zero.
- `notPaid` (every version): orders excluded because a payment on them was cancelled, whatever its method, or a card hold was released (`Error`), and their settled payments do not cover the order (#1298). A Stripe leg that may have charged the card keeps the order under `unsettled`. For an order that is itself `Cancelled`, `salesMinor` counts the payments the till sent, because Vendure takes the goods out of the total of such an order; a fee, a discount, cash rounding or shipping stays in it.
- `notPaid.orders` (every version): the newest 20 of these orders, each with `code` and `amountMinor`. `orderCount` counts all of them. The POS app shows them in Reports, in the printed summary and in the CSV.
- A refund on a cancelled payment is not in the refund figures: no money was taken for it. **Known limit:** when a sale has a settled and a cancelled payment and is left out, a refund on its settled payment is still in the refund figures. On either line, `received` ties to the register: the order's settled legs count in the register's expected amounts and appear here by method.
- `discounts` is gross, the tax-inclusive amount the till took off, summed per POS discount from its tax lines. On a store using Vendure's `OrderLevelTaxCalculationStrategy`, which rounds tax once per rate group, Discounts can differ from what came off the order total by up to 1 minor unit per tax rate in the order.
- `/tally/v1/info` does not list the route. Its shape is this plugin's own until TallyUI has a report contract.
- `GET /tally/v1/reports/sales/v4` (same permissions; v2's query, which adds `cashierId`) answers v3's report with `version` 4 and `cashRounding` (TallyUI ADR-094, docs/adr/0009-cash-rounding.md):
  - `salesMinor` and `orderCount`: the cash rounding on the range's sales and how many carry one;
  - `unexplainedOrderCount`: the range's sales stored with a `cash_rounding_unexplained` warning. This includes a sale whose entries net to 0 and so carries no rounding, so it can exceed `orderCount`;
  - `refundedMinor` and `refundCount`: the cash rounding returned by the range's refunds, read from each refund's `tallyCashRoundingMinor` metadata. A refund without that key (a Vendure-dashboard refund) returns the sale's rounding when its sale has no keyed refund and it is the first refund at which the sale's non-failed refunds, over all payments and all time, add up to its settled payments (#513). A partial dashboard refund returns none;
  - `netMinor`: `salesMinor − refundedMinor`.

  All are signed minor units, and already inside `orders.salesMinor` and `refunds.totalMinor`.
- `GET /tally/v1/reports/sales/v5` (same permissions and query as v4) answers v4's report with `version` 5 and `cashiers` (vendurepos/app#643), one row per till cashier with a sale in the range:
  - `cashierId`: the order's `tallyCashierRef`, null for sales rung with no cashier or an empty cashierRef;
  - `orderCount`: the cashier's counted sales;
  - `salesMinor`: gross, the same per-order total as `orders.salesMinor`, so the rows add up to it.

  Refunds are not netted. Rows are sorted by sales, highest first, then by cashier id, the null cashier last.

  And `brands` (vendurepos/app#645), one row per brand with a sold line in the range: `facetValueId` and `name` of the product's value in the public facet coded `brand` (the lowest id when a product has several); `quantity`; `salesMinor`, the products' line basis, so a brand's row is the sum of its products' rows. A product with no brand value counts in no row. Rows are sorted by sales, then name, then facet value id.
- `GET /tally/v1/reports/sales/v6` (same permissions and query as v5) answers v5's report with `version` 6 and `online` (vendurepos/app#641): `orderCount` and `salesMinor` of the channel's orders with no `tallyClientOrderId`, placed in the range (`orderPlacedAt`), not `Cancelled`, in the channel's currency. That is storefront orders, and dashboard draft orders once placed. `salesMinor` is the same per-order total as `orders.salesMinor`; refunds are not netted. `online` is null when the query names `registerId` or `cashierId`, since an online order has neither. These orders are in no other figure. On a store that splits orders across sellers (a custom `OrderSellerStrategy`), a checkout counts once in each channel (vendurepos/app#784). The default channel, and any channel that shares the default channel's seller, sees the aggregate order: the count and total of the whole checkout. A seller channel (any channel but the default one whose seller is not the default channel's seller, including a channel with no seller) sees only its own seller orders, its own share, wherever the checkout was placed, and never an aggregate order. A seller order that a strategy assigns to a channel of the default seller counts in no channel; its takings count only in the default channel, through the aggregate order. So a seller never sees another seller's takings in its Online figure (vendurepos/app#789). A cancelled checkout is in no view, even though Vendure leaves its seller orders uncancelled. A store with no `OrderSellerStrategy` is unchanged.
- `GET /tally/v1/reports/sales/v7` (same permissions and query as v6) answers v6's report with `version` 7 and `refundRows`, the entries that `refunds.count` and `refunds.totalMinor` are made of:
  - `kind`: `refund`, or `correction` for a card refund that failed or never reached Stripe after the report had counted it. A refund made in the range whose failure was also seen in it has both rows. A refund that failed at once was never counted and has no row;
  - `id`, `orderId`, `orderCode` and `reason` (the refund's stored text, null when it has none);
  - `amountMinor`: the refund's total, with a minus on a correction. The `refund` rows number `refunds.count`, and all rows add up to `refunds.totalMinor`;
  - `at`: the refund's date in Vendure, or when the failure was seen. A refund made in Stripe is dated when it was recorded.

  Rows are sorted by `at`, then `id`, a refund before its correction. `refundRows` is null when the range has more than 500 rows; it is never a part of the list. **Known limits:** the rows are read after the totals, so a refund made between the two reads can be in one and not in the other: compare them before you show the list. A pending card refund looks like any other row, as it does in the figures.

### Receipt email: POST /tally/v1/orders/:code/receipt-email

A cashier's explicit request (12.1a), not ADR 0002's automatic confirmation: set `TallyPosPlugin.init({ receiptEmail: true })` and install `tallyReceiptEmailHandler` from `@vendurepos/plugin/email` beside `tallyOrderConfirmationHandler` in `EmailPlugin`'s handlers; `GET /tally/v1/info` then holds `receiptEmail: { v: 1 }`. It renders with your existing order-confirmation template, subject `Receipt for order #<code>`. The body is `{ emailAddress? }`; without it, the order customer's email is used. `emailAddress` is one plain address only: no list, display name, quotes, line break, encoded words or IP addresses. Answers: 202 `{ queued: true, emailAddress }` (each request sends one email), 404 `receipt_email_disabled`, 403 `forbidden` (the user lacks `ReadOrder`), 400 `invalid_payload`, 404 `order_not_found`, 409 `not_till_order`, 422 `no_recipient` (a walk-in sale and no address, or a stored email that is not one plain address), 429 `rate_limited` (more than `perUserPerMinute` requests from one user in a minute, refusals included; default 20), 429 `order_send_limit` (the order already had `perOrder` receipts sent in the 30 days from its first; default 3), 429 `user_daily_limit` (the user already had `perUserPerDay` receipts sent; default 500) and 429 `channel_daily_limit` (the channel already had `perChannelPerDay` receipts sent, by all its users together; default 1000). Each daily window is 24 hours from its first send, and only accepted sends count towards these three caps; each of their 429s carries `retryAt`, the time a send can next pass. A cap of 0 refuses every send, and its 429 has no `retryAt`, as no send will ever pass; to turn the route off, use `receiptEmail: false`. Override the caps with `TallyPosPlugin.init({ receiptEmail: { perOrder: 3, perUserPerMinute: 20, perUserPerDay: 500, perChannelPerDay: 1000 } })` (the defaults). The per-minute count is kept in memory, per server process; the per-order and daily counts are kept in the database, so they hold across restarts and across server instances. It changes no customer or order.

### Stock edit: POST /tally/v1/variants/:id/stock

The till's stock edit (10.2): it sets a variant's saleable stock only while the store's figure still equals the one the till showed, under the same stock lock as a sale. It needs `UpdateCatalog` or `UpdateProduct`, as Vendure's `updateProductVariants` does. `:id` is the Admin API's variant id. The body is strictly `{ expectedSaleable, saleable }`, both whole numbers from 0 to 2,147,483,647 (Postgres int4). Saleable is `max(stockOnHand − stockAllocated − threshold, 0)`, the threshold being the global `outOfStockThreshold` unless the variant opts out; on-hand is written as `saleable + stockAllocated + threshold` through Vendure's own stock adjustment.

| Status | Body | When |
|---|---|---|
| 200 | `{ saleable, stockOnHand }` | written, or nothing to change |
| 400 | `invalid_payload` | a bad body |
| 403 | Vendure's own FORBIDDEN | no `UpdateCatalog` or `UpdateProduct` |
| 404 | `variant_not_found` | the variant is not in the active channel |
| 409 | `stock_level_not_single` | the variant does not have exactly one stock level at the active channel's stock locations |
| 409 | `stock_changed` `{ code, message, saleable }` | the figure changed; `saleable` is the store's current figure |
| 503 | `stock_busy` | a sale held the stock past the lock timeout; nothing is written |

`/tally/v1/info` does not list the route; a plugin without it answers 404 with Vendure's own body, which has no `code`.

### Product edit: /tally/v1/products/:id/edit

The till's product edit (10.2n, TallyUI/tallyui#2031): TallyUI's `ProductEdit` contract, which connector-vendure passes through unchanged. `:id` and `variantId` are Admin API ids, and only a product and variant in the active channel are found. The routes accept `TallyPosSell`, `CreateOrder`, `UpdateCatalog` or `UpdateProduct`; without `UpdateCatalog` or `UpdateProduct` the read answers `{ snapshot: null }` and a write is refused `forbidden`, never with Vendure's own 403.

- `GET …/edit[?variantId=<id>]` answers `200 { snapshot }`. A product target has `name` (in the request's language) and `status` (`enabled` or `disabled`; disabled leaves the till), and, when the product has exactly one variant in the channel, that variant's keys. A variant target has only the variant's keys: `sku` (Vendure's empty SKU reads as `null`), `basePrice` (the channel's default currency and tax basis), `stockOnHand` (on-hand, not saleable, only with exactly one stock level at the channel's locations) and `manageStock` (`on`, `off` or `inherit`).
- `readOnly` gives the reasons for `categories` (collections are filter-based in Vendure) and `meta` (custom fields are edited in the Vendure Admin). There is no `salePrice`.
- `POST …/edit` with `{ variantId?, change }` writes one field. `change` is `{ field, from, to }` (with `basis` for `basePrice` and `locationId` for `stockOnHand`). The record is locked (stock as a sale locks it), the value is read fresh and compared:

| Answer | When |
|---|---|
| 200 `{ status: 'saved', snapshot }` | written through Vendure's own services |
| 200 `{ status: 'already', snapshot }` | the store already holds `to`; nothing is written |
| 200 `{ status: 'conflict', snapshot }` | the store's value is not `from`; the price basis or stock location changed; or the fresh target no longer has the field (a name sent to a variant, a variant key sent to a product with several variants); nothing is written. As TallyUI's `decideProductEdit`, `already` is decided first, then `conflict`, and a status outside the options only after both |
| 200 `{ status: 'refused', code }` | `forbidden`, `invalid` (bad body, a read-only field, an empty or NUL-holding SKU or name, a status outside the options) or `not_found` |
| 404 | `product_not_found` or `variant_not_found` (the read only) |
| 503 | `busy`: a sale or another edit held the record past the lock timeout, or the write deadlocked with an Admin edit; nothing is written |

`/tally/v1/info` holds `productEdit: { v: 1 }` when the plugin serves these routes; a plugin without them leaves it out and answers 404 with Vendure's own body, which has no `code`.

### Customer display: pairing and signalling

A till can pair a customer display on a second device (TallyUI ADR-085). The till-side routes under
`/tally/v1/displays` need the `TallyPosPairDisplay` permission and nothing else: `TallyPosSell` and `CreateOrder`
do not open them. The display-side routes under `/tally/v1/display` are public and carry the display's own token. All
state is in Postgres, so any server instance answers any call.

- The till role preset (`tallyEnsurePosTillRole`) holds `TallyPosPairDisplay` from this version. A role created from
  the preset before it does not gain the permission: add it under Settings → Roles in the Vendure admin, or with the
  `updateRole` mutation, or by running `tallyEnsurePosTillRole` again, which adds the preset's permissions to the
  existing role.
- Failed claims are limited per source address, which is Express's `req.ip`. A server behind a proxy or load balancer
  must set `trust proxy` to the number of proxies in front of the server (for example `apiOptions.trustProxy: 1`)
  or to their addresses, never `true`: `true` takes the left-most `X-Forwarded-For`, which the client writes, so
  every guess would count as a new source. Without it every display shares the proxy's address as one source,
  which is stricter, never looser.
- `POST /tally/v1/displays/device` with `X-Tally-Device-Id` answers `200 { "deviceKey": "…" }` once per channel and
  device id; a repeat is `403 device_refused`. A device id that already had displays before this version adopts its
  displays at its first register, once. Every other till route needs `X-Tally-Device-Key` beside
  `X-Tally-Device-Id`; a missing, malformed or wrong key is `403 device_refused`. Only the key's SHA-256 is stored.
  A device that owns no display, code or pending pairing and makes no till call for over 30 days is dropped, and its
  id registers again.
- An admin reset unsticks a till whose key was lost. The Admin API's `tallyDisplayDevices` (no keys, tokens or codes)
  and `tallyResetDisplayDevice(deviceId)` need `TallyPosResetDisplayDevice` in the device's channel, so send that
  channel's `vendure-token`. A reset deletes the device with its displays, codes and pending pairings: the till's next
  call is `403 device_refused`, its register then gets a new key, and its displays must be paired again. A reset is
  logged with the admin's user id. An unknown id answers `NOT_DELETED`.
- A database fault on these routes answers `500` with no `code`, and the till keeps its key. Only `403 device_refused`
  makes a till drop its key and register again. The key travels in the `X-Tally-Device-Key` header, so an
  `errorHandlers` entry or proxy that records request headers should redact it.
- `GET /tally/v1/info` advertises `customerDisplay: { v: 1, snapshot: 1, iceServers? }`. Set the ICE servers with
  `TallyPosPlugin.init({ customerDisplay: { iceServers: [{ urls: 'stun:stun.example.com:3478' }] } })`; without the
  option the till uses its default STUN servers, and `[]` means LAN only.
- Anything in `iceServers`, static TURN credentials included, is visible to whoever can reach `/info`, so use
  short-lived TURN credentials or STUN only.

## Development

The package is standalone npm, not part of the pnpm workspace.

```sh
npm ci
npm run db:up       # Postgres 16 and Mailpit in a stack derived from this worktree's path
npm run typecheck
npm run build       # dist/, with the main and ./email entries
npm test            # vitest, one worker
npm run db:down     # removes the containers and the volume
```

`npm run db:up` derives a Compose project and ports from the absolute package directory, and
records the chosen stack in the ignored `.test-stack.env`, which the tests read. `db:down` uses
that recorded stack and removes the file after stopping it, so overrides do not need to be kept
for `db:down`. `scripts/test-stack.sh env` prints the values without starting it.
`db:up` with a different `PLUGIN_TEST_PROJECT` refuses while the recorded stack is running; run `npm run db:down` first.
The key is the path's `cksum`; the offset is `key % 100`.

| Environment variable | Stack default |
| --- | --- |
| `PLUGIN_TEST_PROJECT` | `vendurepos-plugin-${key}` |
| `PLUGIN_TEST_PG_PORT` | `5400 + offset`; advance past 5432 and 5442–5445, and past any port already listening on the host, wrapping 5499 to 5400 |
| `PLUGIN_TEST_SMTP_PORT` | `11000 + offset` |
| `PLUGIN_TEST_MAILPIT_PORT` | `18000 + offset` |
| `PLUGIN_TEST_SERVER_PORT` | `13000 + offset` |

Tests resolve each port from the environment, then `.test-stack.env`, then the CI/no-file defaults:
Postgres 5445, SMTP 1045, Mailpit API 8045 and Vendure server 3050. CI keeps its fixed services.
If paths hash to colliding ports, all four ports advance together to the first free offset.
To override the chosen stack, export values before `npm run db:up`, for example:

```sh
export PLUGIN_TEST_PROJECT=plugin-review PLUGIN_TEST_PG_PORT=5499
export PLUGIN_TEST_SMTP_PORT=11099 PLUGIN_TEST_MAILPIT_PORT=18099 PLUGIN_TEST_SERVER_PORT=13099
```

Build before `npm test`: `test/email-smtp.e2e.ts` imports `@vendurepos/plugin/email` from `dist/`, as a
store does, and sends through Mailpit. The dev store (`dev/vendure-store`) installs this package from
`dist/` too, so build it before that store's `npm ci`; the store's scripts do so when `dist/` is stale.
