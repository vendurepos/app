# VendurePOS quick-start

The hosted POS is live at `https://app.vendurepos.com`.
`https://vendurepos.vercel.app` serves the same build. The plugin is
published on npm as `@vendurepos/plugin`.
Start with a working Vendure 3.6+ project backed by **Postgres** (3.7.3 is the
tested version). Run store commands from that project's root.
<!-- Sources: docs/RELEASE-RUNBOOK.md; packages/vendure-plugin/package.json; packages/vendure-plugin/README.md (Requirements). -->

1. **Install the plugin:**

   ```sh
   npm install @vendurepos/plugin@0.3.0
   ```

   <!-- Sources: packages/vendure-plugin/package.json (name, version, peers); packages/vendure-plugin/CHANGELOG.md (0.2.0). -->

2. **Add `TallyPosPlugin` to your existing Vendure config.** Keep your other
   plugins and settings. This plugin has no `.init()` options:

   ```ts
   import { TallyPosPlugin } from '@vendurepos/plugin';

   // Inside your existing VendureConfig:
   plugins: [/* your existing plugins, */ TallyPosPlugin],
   ```

   It registers the order custom fields, price and stock strategies, payment
   handler, and `/tally/v1/commands` and `/tally/v1/info` routes.
   <!-- Sources: packages/vendure-plugin/src/index.ts; packages/vendure-plugin/src/plugin.ts; dev/vendure-store/src/vendure-config.ts. -->

3. **Generate and run the migration before starting the server.** Keep
   `dbConnectionOptions.synchronize: false`. With the plugin added, save this
   as `src/generate-migration.ts`, next to `src/vendure-config.ts`:

   ```ts
   import { generateMigration } from '@vendure/core';
   import { config } from './vendure-config';

   generateMigration(config, { name: 'AddVendurePos', outputDir: './src/migrations' })
     .catch(error => { console.error(error); process.exitCode = 1; });
   ```

   Run it with `npx tsx src/generate-migration.ts` (`tsx` is the TypeScript
   runner VendurePOS's own dev store uses).
   For projects scaffolded with `@vendure/create`, Vendure's CLI alternative is
   `npx vendure migrate` (generate and run interactively).
   Review the generated migration and include it in
   `config.dbConnectionOptions.migrations` (or your existing migration glob).
   Then save this as `src/run-migrations.ts` and run it with
   `npx tsx src/run-migrations.ts`:

   ```ts
   import { runMigrations } from '@vendure/core';
   import { config } from './vendure-config';

   runMigrations(config)
     .catch(error => { console.error(error); process.exitCode = 1; });
   ```

   The schema includes the command ledger, order/line custom fields and indexes,
   stock top-up recovery fields, and register/session/movement/closure tables.
   Generate against your store's current schema. Do not also run the plugin's
   bundled migrations for the same changes; the README describes that alternative.
   <!-- Sources: packages/vendure-plugin/node_modules/@vendure/core/dist/migrate.d.ts; dev/vendure-store/package.json (tsx); packages/vendure-plugin/src/config/custom-fields.ts; packages/vendure-plugin/src/migrations/1790648006022-TallyPos.ts; packages/vendure-plugin/src/migrations/1790720000000-TallyPosVp2a.ts; packages/vendure-plugin/src/migrations/1790800000000-TallyPosRegister.ts; packages/vendure-plugin/test/migration.e2e.ts. -->

4. **Enable bearer authentication.** Merge this into `authOptions`, retaining
   your credentials and other settings (and any other token methods you need):

   ```ts
   tokenMethod: ['bearer', 'cookie'],
   ```

   Sign in with a Vendure administrator whose role in the till's channel has
   `TallyPosSell`, `ReadCatalog`, `ReadSettings`, `ReadCustomer`,
   `CreateCustomer` and `ReadOrder`. `TallyPosSell` (or `CreateOrder`, which is
   broader) opens the plugin's sale routes. Without `ReadOrder` the till still
   sells, but its order history is refused. The next plugin release adds a
   `TallyPosPairDisplay` permission, which a till needs to pair a customer
   display.
   <!-- Sources: dev/vendure-store/src/vendure-config.ts; docs/DISCOVERY.md §2.5; docs/adr/0002-order-path-vendure-plugin.md §1; apps/pos/lib/sign-in.ts; apps/pos/lib/order-list.ts; packages/vendure-plugin/CHANGELOG.md (Unreleased); git show plugin-v0.3.0:packages/vendure-plugin/src/config/pos-till-role.ts. -->

   For a key per till instead, see **Optional: a device key for each till** below.

5. **Allow the POS origin through CORS.** Add `https://app.vendurepos.com`
   to the scaffold's `CORS_ORIGINS` allowlist. Its production default allows no
   origins. Also allow the exact local POS origin for testing, for example
   `http://localhost:8081`. If configuring the object directly, merge this into
   `apiOptions` and retain any other allowed origins:

   ```ts
   cors: {
     origin: ['https://app.vendurepos.com', 'http://localhost:8081'],
     credentials: true,
   },
   ```

   A store that already allows `https://vendurepos.vercel.app` keeps it for as
   long as anyone still opens the POS at that address.

   Use an object, so Vendure exposes `vendure-auth-token` for bearer sign-in.
   Origins contain no path; `localhost` and `127.0.0.1` are different origins.
   <!-- Sources: docs/DISCOVERY.md §2.5; dev/vendure-store/src/vendure-config.ts; dev/vendure-store/src/constants.ts. -->

6. **Choose tax rounding for your pricing mode (ADR-048).** These settings
   are store-wide and also affect the web shop; the plugin does not choose them
   for you. Keep `DefaultTaxLineCalculationStrategy` for line tax and the default
   money strategy. Choose the **order** tax strategy as follows:

   | Channel pricing | `taxOptions.orderTaxCalculationStrategy` |
   | --- | --- |
   | Tax-exclusive (`pricesIncludeTax: false`) | `new OrderLevelTaxCalculationStrategy()` |
   | Tax-inclusive (`pricesIncludeTax: true`) | `new DefaultOrderTaxCalculationStrategy()` |

   For a tax-exclusive store, merge this into your config:

   ```ts
   import { DefaultTaxLineCalculationStrategy, OrderLevelTaxCalculationStrategy } from '@vendure/core';

   taxOptions: {
     taxLineCalculationStrategy: new DefaultTaxLineCalculationStrategy(),
     orderTaxCalculationStrategy: new OrderLevelTaxCalculationStrategy(),
   },
   ```

   For inclusive pricing, import `DefaultOrderTaxCalculationStrategy` from
   `@vendure/core` and use it for `orderTaxCalculationStrategy` instead. The
   single-rate totals match with these pairings; multiple rates can still need
   the plugin's rounding surcharge. A store mixing pricing modes must account
   for the store-wide strategy. `/tally/v1/info` advertises the actual rounding.
   <!-- Sources: docs/DISCOVERY.md §2.4.1; docs/PLAN.md §1 (ADR-048); dev/vendure-store/src/vendure-config.ts; packages/vendure-plugin/src/service/tax-rounding.ts; packages/vendure-plugin/src/api/info.controller.ts. -->

7. **Prepare the channel and stock, then restart Vendure.** Assign the products
   and stock locations to the channel you will use, with a usable default stock
   location. Check its currency, `pricesIncludeTax`, default tax zone and enabled
   tax rates (including a zero rate where appropriate). Keep the manual
   fulfilment handler enabled. The plugin wraps your store's
   `catalogOptions.stockLocationStrategy`, so POS sales take stock where it
   allocates, across several locations if it splits a line; any quantity it
   leaves unallocated comes from the channel's default stock location. Short
   stock is topped up so the sale goes through, at the strategy's first location
   or, when it cannot cover the sale, the default location. A custom stock
   strategy must allocate each POS line in full by `PaymentSettled`, or the sale
   is refused as a store configuration problem. A per-sale `locationId` is refused.

   On server start the plugin creates or assigns the `tally-pos` payment method,
   `tally-in-store` shipping method and walk-in customer to each channel. Keep
   the POS payment method enabled and its handler/checkers intact. Restart after
   adding a channel so it receives this setup.
   <!-- Sources: packages/vendure-plugin/src/plugin.ts; packages/vendure-plugin/src/config/strategies.ts (TallyStockLocationStrategy); packages/vendure-plugin/src/service/strict-shape.ts (locationId); packages/vendure-plugin/src/service/order-create.service.ts (setupState, stock top-up, allocation check); docs/adr/0002-order-path-vendure-plugin.md §3 and Consequences 7. -->

8. **Sign in and make a sale.** Open `https://app.vendurepos.com`, then:

   1. Enter the store URL (for example `https://store.example.com`; a trailing
      `/admin-api` is accepted), your administrator email and password.
   2. Enter the optional channel token to select a channel; leave it blank for
      the default channel.
   3. For scanning, enter the name of an existing single text `ProductVariant`
      custom field, such as `barcode`; leaving it blank disables this field choice.
   4. Wait for the catalogue and settings, enter the counted opening float and
      open the register.
   5. Search for or scan a product and add it to the cart.
   6. Choose cash, or record a payment already taken on your external card
      terminal, and complete the tender. For cash, enter the amount received.
      If the till says that the sale changed after the store refused its coupon,
      do not charge the card: undo the change first. The till refuses to record a
      charge made while that text is shown; reverse such a charge on the terminal.
   7. Check the receipt and change; print the receipt through the browser if needed.
   8. Once the order has synced, check Vendure for the POS prices, settled
      `tally-pos` payment, delivered fulfilment, stock reduction and `tallySaleAt`.
   9. To try offline sales, sync first, disconnect while the POS stays open,
      sell, then reconnect and let orders drain.
   <!-- Sources: docs/PLAN.md §1; apps/pos/app/sign-in.tsx; apps/pos/lib/sign-in.ts; apps/pos/lib/store-url.ts; dev/vendure-store/src/vendure-config.ts. -->
   <!-- Sources: apps/pos/components/till-screen.tsx; apps/pos/e2e/offline.spec.ts; docs/PLAN.md §1; docs/adr/0002-order-path-vendure-plugin.md §3. -->

9. **Troubleshoot.**

   - **CORS / cannot reach the store:** check the exact POS origin in
     `CORS_ORIGINS`, the object-valued `apiOptions.cors`, and restart the server.
     Use HTTPS for a remote store. The hosted HTTPS build does **not** use the
     LAN `http:` rewrite: leave `VENDUREPOS_WEB_ALLOW_LAN_HTTP` unset. That option
     adds `http:` to `connect-src` and `img-src` only for exports served over
     plain HTTP on the same LAN; it cannot bypass HTTPS mixed-content blocking.
     <!-- Sources: docs/DISCOVERY.md §2.5; apps/pos/lib/store-url.ts; apps/pos/scripts/csp-lan-http.ts; apps/pos/public/index.html. -->
   - **401:** verify `'bearer'` in `tokenMethod`. For “Your session has ended.
     Sign in again to keep selling.” or “The store refused this sign-in. Sign in
     again below; orders are kept.”, sign in again. Check the credentials and
     channel token if sign-in or settings reads still fail.
     <!-- Sources: apps/pos/lib/catalogue-status.ts; apps/pos/lib/use-catalogue.ts; apps/pos/components/till-screen.tsx (outboxNotice); apps/pos/lib/sign-in.ts; dev/vendure-store/src/vendure-config.ts. -->
   - **Missing / old plugin:** “This store's VendurePOS plugin is missing or out
     of date. Install or update it, then this till continues.” means the store
     must advertise `order.create` v4 and register v1. Install/update the plugin,
     apply its schema changes and restart Vendure; the till retries. For “Sales
     aren't reaching the online store. Keep selling: they're saved on this till and will send by themselves.”,
     check that `/tally/v1/info` and `/tally/v1/commands` reach the plugin through
     the store's proxy. Keep queued orders while fixing the store.
     <!-- Sources: apps/pos/components/till-screen.tsx; apps/pos/lib/use-sale-settings.ts; packages/vendure-plugin/src/api/info.controller.ts; packages/vendure-plugin/src/plugin.ts. -->

## Optional: a device key for each till

A till can sign in with its own Vendure API key (Vendure 3.6+): add `'api-key'`
to the step 4 `tokenMethod` list, then create the key in the till's channel with
the Dashboard's **New POS till key** button. In plugin 0.3.0 the key's role
(`vendurepos-pos-till`) lacks `ReadOrder`: add it under Settings → Roles. The
next release adds it to the role, and the button adds it to an existing role
(the plugin's
[README](https://github.com/vendurepos/app/blob/main/packages/vendure-plugin/README.md#dashboard-a-key-for-each-till)
covers its role and the setting pnpm projects need). On the POS sign-in screen,
choose **Device key**, then paste the key and the till's channel token. The POS
shows the key's name as the till on its receipts. Signing out forgets the key on
that device; it does not revoke it. A till whose key is revoked asks for a new
one and keeps its cart.
<!-- Sources: docs/adr/0004-device-credentials.md; packages/vendure-plugin/README.md (Dashboard: a key for each till); packages/vendure-plugin/src/dashboard/index.tsx; apps/pos/app/sign-in.tsx. -->
