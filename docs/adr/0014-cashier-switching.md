# Cashier switching (M7): who is selling, on both kinds of till

Status: Accepted (front desk ruling, 2026-12-13, on the M7 facts brief, and on Astra's review, 2026-12-14; no code until this ADR is merged). Amendment 1 (verified attribution, #975 item 4): Accepted, front desk, 2026-12-15, with three changes
Date: 2026-12-14

## Context

**Today a till sells under its sign-in.** The till's actor comes from `tillIdentity(session)` (`apps/pos/lib/session.ts`):
- On a **password till**, the actor is the administrator's email.
- On a **device-key till**, it is the device's name from `/tally/v1/info`, else "Device key".

That actor stamps several records:
- every sale's `cashierRef`, which the plugin stores as `Order.customFields.tallyCashierRef`;
- every refund's `cashierRef`, kept in the refund metadata;
- the register's `openedBy` and `closedBy`;
- the receipt, the X report and the hand-over slip.

The till reports and the Orders filter read `cashierRef` back.

**One person per sign-in.** "Hand the till to" (`apps/pos/lib/hand-over.tsx`) signs the till out and leaves the register session open. The next person types their full credentials. Nothing is saved for them, and there is no PIN. A device-key till stamps every sale with the device's name, so on a shared key nobody can tell who sold what.

**WCPOS 2.0.0 has this feature.** Its "Hand the till to" lists the cashiers saved on the device, then *Another account…*, and reloads as the person chosen (wiki `support/permissions/switching-cashiers.md`; `architecture/client/register-sessions/cashier-sheet.md`). `docs/V2-PARITY.md` said WCPOS lacks it; this ADR's PR corrects that row.

The facts behind this ADR, with sources, are in the M7 facts brief (`~/agent/handoff/vendurepos-m7-cashier-brief/brief.md`, 2026-12-13). The front desk's answers to its twelve questions are this ADR's decisions.

## Decision

### 1. A cashier is a Vendure Administrator, on both kinds of till

- A cashier is always a Vendure Administrator who may use the till. There are no till-local names: a name nobody proved is not an identity.
- M7 covers password tills and device-key tills.
- The **device name is the till's label, not a person.** On a device-key till a cashier is optional in M7: with none chosen, the till sells under the device name as it does today. A "require a cashier" setting is a later row and is not built.

### 2. What proves who is selling

**Password till.** A switch is a real sign-in as the next administrator:
- a new Vendure session for them, with the outgoing administrator's session logged out, as hand-over does today. That logout is best effort: `logout()` (`apps/pos/lib/logout.ts`) gives up after a wait and answers `failed`, and the till clears its local session either way. So a switch does not prove the outgoing session was revoked on the server; it ends when Vendure expires it;
- the till keeps a list of the cashiers who have signed in on this device: email, display name and last sign-in time, **never a token**;
- the next person picks themselves from that list, or *Another account…*, and types their password.

**Device-key till.** The device credential stays, and the person proves who they are with their own Vendure username and password. One new plugin route checks them, modelled on `POST /tally/v1/register-approvals` (ADR 0008, `register-approval.service.ts`):
- **How it checks:** the native password check approvals use. Approvals call `NativeAuthenticationStrategy.authenticate` in an admin context (`register-approval.service.ts`, its `native()` helper). That runs Vendure's `verifyUserPassword`, never logs anyone in, and does a dummy password check for an unknown identifier, so the time taken does not tell an unknown name from a wrong password. No session is minted.
- **Caller:** checked before any credential. The caller must be a device-key session with the till's own permission in the request's channel: the one `/tally/v1/info` checks, `TallyPosSell` or `CreateOrder`. The approvals route also admits password sessions; this route does not.
- **Rate limits:** the same limits as approvals, per device and per identifier (`MAX_APPROVAL_FAILURES_PER_ACTOR` / `_PER_IDENTIFIER` over `APPROVAL_FAILURE_WINDOW_MS`, `service/constants.ts`). As in approvals, an attempt is reserved in a transaction before the password work. The route has **its own failure counters**: the same thresholds and window as approvals, never shared with them. So failed cashier sign-ins on a till can never lock a manager out of approving (front desk, 2026-12-14). Slice (c) tests:
  - concurrent attempts;
  - variants of one identifier (case, spaces);
  - several keys aimed at one person;
  - that failures here leave approvals' counters untouched.
- **Allowed through:** an administrator who has the till's permission, or `SuperAdmin`, **in the till's channel**. Being found through an admin context does not make someone a member of the channel; the channel's permissions are read from the user, as approvals do.
- **Refused:** an unknown identifier, a customer account, a wrong password, a deleted administrator (Vendure marks both Administrator and User deleted, and the native lookup skips a deleted User), and an administrator without that permission in that channel.
  - Every refusal returns the same status, body and headers. Unlike approvals (ADR 0008), the route does not answer 401 for bad credentials and 403 for a missing permission: here a 403 would confirm that the password was right.
  - Slice (c) also decides, and tests, unverified and non-native accounts, and a store that has removed native admin sign-in.
- **Returns:** the administrator's id, identifier and display name, and their POS permissions in the till's channel. It returns no token and no proof, so a replayed response authorises nothing on the server.
- **On the till:** only the local actor changes; the device key keeps every request.

**No PIN in M7.** A PIN later would be one more way to sign in as that same administrator, as the wiki says WCPOS plans, never a second identity. If one is built, the direction is a plugin route that checks a hashed value kept in an `Administrator` custom field, not a custom Vendure `AuthenticationStrategy`. That is recorded here as direction only.

### 3. Who may be switched to

- Anyone who may use the till, judged by the same permission the info route checks, in the till's channel.
- A hand-over has no manager gate. Manager approval stays where it is: `register-approvals`.

### 4. What the cashier sees: `useCashier`

**Today.** TallyUI's `useCashier(connector, context)` reads `connector.cashier(context)`. A connector without `cashier()`, or a `cashier()` that resolves `null`, allows every known permission except the opt-in `editProducts` (`can`, `@tallyui/pos` 6.27.0). While the read is in flight, or after it fails, everything is denied. `@tallyui/connector-vendure` 6.27.0 has no `cashier()`, and the app does not call `useCashier`.

So today the till's screens are gated only by what the server refuses. For example, the Customers door is hidden when a probe read answers 403 (`useCustomersReadable`, `apps/pos/lib/customer-list.ts`).

**M7.** The app gives its connector a `cashier()`. Wrapping the connector app-side is enough; no TallyUI change is needed.
- **Password till.** `cashier()` reads the signed-in administrator's permissions in the till's channel. A switch makes a new session, so `useCashier` follows the next person.
- **Device-key till.** `cashier()` returns the permissions the route returned for the chosen cashier. With no cashier chosen it resolves `null`, so the screens stay as they are today. `useCashier` re-reads only when `connector` or `context` changes identity, so a change of cashier must give it a new connector or context.
- **The mapping.** Vendure answers with channel permission strings (`session-permissions.ts`, `/tally/v1/info`). TallyUI keeps only names in its own cashier vocabulary (`CASHIER_PERMISSIONS`) and drops the rest. So slice (b)'s spec names the mapping from Vendure permissions to TallyUI's cashier permissions, including `SuperAdmin`, and slice (d) uses the same mapping.

On a device-key till this gates **the screen only**:
- The server still enforces the device key's own permissions on every request.
- A cashier whose permissions hide a button cannot press it, but the key could still make that request.
- Manager approval stays `register-approvals`, which checks the manager's own password and permission.

### 5. Sales, parked sales and unsent sales across a switch (as WCPOS v2)

**The open sale and parked sales** stay with the outgoing cashier and wait for them. This came with slice (b); before it, hand-over signed out without parking the open sale, and the tabs and the Parked sheet showed every parked sale.
- A switch first parks the open sale under the outgoing cashier.
- Sign out parks it the same way. Since TallyUI 6.50.0 a cart with no payment is also kept as a live draft, which would otherwise open in the next cashier's cart.
- Sign out on the receipt parks nothing: the sale is finished and stored. A live draft it left behind is removed at the next sign-in.
- A hung sale switch or park never keeps a cashier signed in (#831, Front desk 2026-12-20). If the park has not finished after 10 seconds, or another sale switch has hung, Sign out goes ahead without it.
- A cart that was never parked still waits for its own cashier (#1187). The park can be skipped by a hung switch, a store money hold, a killed tab or a session that ended by itself. Each live draft therefore carries the cashier who rang it (`parkedBy`, stamped as it is written). When a till opens, live drafts of other cashiers become parked sales of their own cashier before the sale screen may restore one (`apps/pos/lib/live-draft-owner.ts`). Another cashier then needs a take-over, as for any parked sale. This is app-owned until TallyUI's restore checks the cashier itself (TallyUI#2500).
  - A live draft with no cashier, written by an older build, opens for whoever signs in next, as before.
  - A cart that stays on screen follows the till, not the person. On a device-key till a session end or a register close ends the chosen cashier even when the park is refused, for example over a taken payment. The cart then stays on screen, and its live draft is stamped with the till's identity from the next write on. The finished sale's `cashierRef` follows the same rule.
  - If that step cannot finish because storage hangs, the till sells and signs out, but keeps no live draft.
- The tabs and the Parked sheet then show `parkedFor(parked, cashierRef)`. That function also keeps a sale with no `parkedBy` for everyone, so sales parked before M7 stay visible to all cashiers.

**Unsent sales keep their original `cashierRef`.** This holds on a password till as follows:
- **The orders database is per store, not per person.** It is keyed by store URL and channel (`ordersDatabaseName`, `apps/pos/lib/orders-db.ts`), and a sign-out removes only the catalogue database.
- **Each sale keeps the cashier it was sold under.** TallyUI's `PosOrder` stores `cashierRef` when the sale is made, and the order.create envelope is built from that stored field (`@tallyui/pos` 6.27.0 `dist/index.js:886`), not from the current session.
- **The plugin takes the payload's `cashierRef` as given.** It checks only its length (`service/value-ranges.ts`) and writes it to `tallyCashierRef` (`service/order-create.service.ts`). Nothing compares it with the session's user.

**So the answer to the desk's question is yes.** On a password till, the first cashier's unsent sales are sent under the next person's token and still carry the first cashier's `cashierRef`. Today's hand-over already does this. The switch therefore does **not** wait for the journal to empty.

Limits to that answer:
- The next person must sign in to the same store and channel, since that is what keys the orders database.
- The server judges each sale with the next person's permissions. A sale the first cashier could make, such as a tax-exempt one, can be refused if the next person lacks the permission. It is then refused like any other sale, and its refusal shows on the till.

What this means for records:
- Vendure's own session for that request belongs to the next person.
- The till's attribution (`tallyCashierRef`, which reports and the Orders filter use) names the cashier who made the sale.
- That attribution is **asserted by the till, on both kinds of till, even for a sale sent at once.** The server proves neither who sold nor that a password was checked at the switch.

The switch is **locked** while a sale is saving, while the register is closing, and while a payment is held: the same locks as sign-out (`signOutLockReason`). The confirm shows TallyUI's `switchWarnings` for `SwitchKind` `'cashier'`.

### 6. The register session

- It stays open across a switch.
- `openedBy` is kept, and `closedBy` is whoever closes it.
- The hand-over slip stays optional, as today. A blind till still offers it, printed without the expected figures (`handover-slip.ts`).

### 7. What `cashierRef` holds

- **On both kinds of till,** it is the administrator's identifier (their Vendure username, which is their email for a native admin).
- **The display name is looked up for display,** never stored as the key.
- **The identifier is stable only while the email is.** Vendure changes `User.identifier` when an administrator's email changes, and reports group by the stored string, so an email change splits that person's history in two. The same is true of an old device-name row that happens to match a person's identifier. M7 accepts both and records them; storing the administrator's id beside the identifier would fix it, and is left to a later row.
- **No migration.** Old device-name rows stay readable as history and keep filtering by their stored value.
- On a device-key till with no cashier chosen, the sale carries the device name as today.

### 8. Offline

There is no switching offline on either kind of till in M7. The switch says "Needs the store to switch".

### 9. Where the work lives

The work is app work on the TallyUI 6.27.0 pieces that already exist (`SwitchKind`, `switchWarnings`, `parkedFor`, `useCashier`), plus the one plugin route. There is no TallyUI ask unless a slice finds a real gap, and that goes to the front desk as a question.

### Slices, one PR each

| Slice | What |
|---|---|
| (a) | This ADR and the V2-PARITY "Switching cashiers" row (docs only). |
| (b) | Password till: the saved-cashier list on this device (emails, names, times, never tokens) and the switch sheet with its warnings. |
| (c) | The plugin route of §2. It is security work: a pool Opus re-derive attacks it before READY, on the list under Consequences. |
| (d) | The device-key cashier layer on that route. |
| (g) | A manager takes over another cashier's parked sale (#970), Amendment 2. |

Out of scope: a PIN, an idle lock, a "require a cashier" setting, offline switching, and any migration.

## Consequences

**Password till**
- Switching costs a password, as WCPOS 2.0.4 does once it checks the next login.
- The saved list carries no credential, so a lost device holds no one's session beyond the one signed in.

**Device-key till**
- `tallyCashierRef` on a device-key till says what the till asserted after a password check at switch time. The server does not verify it per request.
- The server's own guarantees are unchanged: the key's permissions bound what the till can do, and manager approval proves the manager.
- Reports by cashier therefore trust the till. They already do on every till today, because the server stores whatever `cashierRef` the till sends (§5).

**Reports and records**
- Reports and the Orders filter gain people's identifiers alongside old device names.
- Display names are looked up at read time, so a renamed administrator shows under the new name without rewriting history.

**Plugin**
- The plugin gains one route that verifies a password without logging in. It is a new password oracle beside approvals, with differences that matter:
  - It needs no open register session.
  - It returns an identity and permissions rather than a single-use proof.
  - It must not split its refusals the way approvals do.
- Slice (c)'s review attacks it before release, on:
  - enumeration (status, body, headers and timing);
  - rate limits and their counters;
  - the wrong channel;
  - a deleted or non-native administrator;
  - a key without the till permission;
  - replay;
  - password redaction in logs;
  - transport, since the app allows plain HTTP to a private-LAN store (`store-url.ts`).
- Vendure 3.8 records a session's `apiType`. Once the plugin moves to 3.8, the route also checks `ctx.session.apiType === 'admin'`, as the Vendure auth guide advises for plugin REST routes.

**Plan**
- `docs/PLAN.md` is a copy of TallyUI's `docs/vendure/PLAN.md`, so its M7 section is written there and re-copied here, not edited in this repo.

## Amendment 1: the store verifies who sold on a device-key till (#975 item 4)

Status: Accepted, front desk, 2026-12-15, with three changes, all written in below: no warning for a missing id (point 5); verified check rows are kept (point 7); what verified does not mean (Consequences). The desk ruling of 2026-12-14 ("GO, spec first") asked for this amendment before any code.

Corrected 2026-12-15 (front desk): TallyUI's own order.create 14 is a custom line's `virtual` and `downloadable` (TallyUI ADR-099), so `cashierCheckId` is order.create **15**. order.refund 3 is unchanged. The numbers below are the corrected ones; the plugin accepts TallyUI's 14 and ignores its two flags.

### Context

Under the Consequences above, `tallyCashierRef` on a device-key till is only what the till asserted. The check route (`POST /tally/v1/cashier-checks`, slice (c)) already writes one `tally_cashier_check` row per attempt: `id` (a random UUID), `channelId`, `requestedBy` (the key's user, `ctx.activeUserId`), `targetIdentifier` (the SHA-256 hex of the name as typed, trimmed and lower-cased; #974) and `verifiedAt`. It never returns that id. The route answers with the administrator's id, identifier, name and permissions, which prove nothing to the server later (§2).

### Decision

**1. The check hands the till its id.** A successful check answers with a `checkId` beside today's fields. The row gains `administratorId`, set in the same update as `verifiedAt`, so the row says which administrator was proven and not only what was typed. `/info` advertises `cashierCheck: { v: 2 }`. The app's `cashierCheckAdvertised` already accepts `v: 2` (`apps/pos/lib/cashier-check.test.ts`).

**2. order.create and order.refund carry it.** order.create v15 and order.refund v3 add an optional `cashierCheckId`. The till sends the id of the check that chose the cashier stamped in that command's `cashierRef`. It sends no id when it sells under the device name.

**3. The store accepts the id only when all of these hold**, read in the command's own transaction:
- the row exists and `verifiedAt` is set;
- `requestedBy` is the calling key's user, so another key, or a password session, can never use an id it saw;
- `channelId` is the command's channel;
- the administrator in `administratorId` still exists, is not deleted, and still has `TallyPosSell`, `CreateOrder` or `SuperAdmin` in that channel. That is the same test the check applied, made again, so a cashier removed since the check is no longer verified;
- the command's `cashierRef` equals that administrator's current identifier, compared case-insensitively;
- **the bound:** the sale's or refund's own time (`payload.createdAt`, which already passes the plugin's client-time stage) is no earlier than `verifiedAt` minus 5 minutes of clock skew, and **no later than 12 hours after `verifiedAt`**.

**Why 12 hours, measured from the sale's time.**
- Twelve hours covers one long shift. The app already ends the chosen cashier when the register closes (#975 item 5, app#979), so one check rarely needs to cover two shifts.
- The sale's time is measured, not the server's receipt, so a sale made offline and sent the next morning is still verified. Its check was fresh when the person stood at the till.
- A till that backdates `createdAt` gains nothing it could not already claim with the same key: the id is bound to that key, and the window is anchored on the server's `verifiedAt`.
- The value is a named constant in `service/constants.ts` with this reasoning in its comment.
- A till that keeps one cashier chosen past 12 hours re-checks them. That is app work (a prompt as the bound nears) and a later row; until it lands, such sales fall back as in point 5.

**4. What the store records.**

On the order:
- Two new `Order` custom fields, both readonly and `public: false`:
  - `tallyCashierAdministratorId`: the proven administrator's id;
  - `tallyCashierCheckId`: the check that proved them, so an auditor can trace the password check behind a sale.
- `tallyCashierRef` stays as sent; reports keep grouping by it.

On a refund:
- The refund metadata gains `cashierAdministratorId` and `cashierCheckId`.

What the administrator id fixes:
- It gives verified rows the stable key §7 left to a later row. An email change no longer splits a verified cashier's history.
- Reports may group verified rows by it later. This amendment only records it.

**5. A missing or refused id falls back to today's behaviour. It never refuses the command.**
- **The command is accepted.** `tallyCashierRef` is stored as sent and the administrator field stays empty, exactly as on a till today.
- **A missing id is normal and draws no warning** (front desk, 2026-12-15). A v15 order.create or v3 order.refund with no `cashierCheckId` is a sale or refund under the device name, as today.
- **Only a refused id warns.** The response carries `cashier_check_refused` with a reason, as `register_session_unknown` does today. The reason is one of `unknown`, `other_key`, `other_channel`, `administrator_gone`, `cashier_mismatch` or `expired`.
- **A bad id never costs a sale** (front desk, 2026-12-15). Only a `cashierCheckId` that is not a string, is empty or is over 255 characters (TallyUI core's bound) is refused `invalid_payload`. A `cashierCheckId` containing U+0000 or a lone surrogate is refused `invalid_payload` too, as any string field of a command is. Any other string that names no passed check, of any length up to 255, is applied with the warning and reason `unknown`.
- **The order history notes the refusal** for an admin to read.

Why fall back rather than refuse:
- **The money has already moved.** An order.create records a sale whose money the till has already taken: cash in the drawer, a card captured at the terminal. Refusing it would not undo the sale. It would push a paid sale into the outbox's admin-rejected state and keep it out of the store, Stripe reconciliation and reports. That trades a wrong attribution for a missing sale, which is worse.
- **A refund behaves the same way.** Refusing a refund because a check expired would leave a customer at the counter unpaid over a staffing record.
- **The rule stays honest.** Verified means `tallyCashierAdministratorId` is set. An empty field means the till's word, as everywhere today.
- **A store that wants to forbid unverified sales** needs a "require a cashier" setting. That stays out of scope (§1, slices) and would be enforced on the till before the sale, not by refusing it afterwards.

**6. Contract versions and older parts.**

| Till app | Plugin | What happens |
|---|---|---|
| older (no id; order.create ≤ 14, order.refund ≤ 2) | new | The plugin keeps accepting every older version (`ORDER_CREATE_VERSIONS`, `ORDER_REFUND_VERSIONS`). Sales are stored as today, with no administrator. No warning is sent for versions without the field, so older tills see no new noise. |
| new | older (advertises order.create ≤ 14, cashierCheck v1) | Slice (f) sends the id, and the v15 / v3 commands, only when `/info` advertises order.create 15, order.refund 3 and cashierCheck v2. Otherwise it sends exactly what it sends today, and sales are stored as today. |
| new | new, password till | The till sends no id (the session itself is an administrator). This amendment changes nothing for password tills: §5 sends one cashier's unsent sales under the next person's session, so the session user cannot be recorded as the seller. |
| new | new, device-key till | Verified, as in points 3 and 4. |

**7. Migration.** One plugin migration:
- adds the two nullable `Order` columns;
- adds a nullable `administratorId` to `tally_cashier_check`.

Old check rows have no `administratorId`, so they never verify anything: a till simply checks its cashier again. No existing order is rewritten; old rows stay unverified history (§7's "no migration" holds for the data, only the schema grows).

Two smaller changes go with it:
- **Retention (front desk, 2026-12-15):** a verified `tally_cashier_check` row that an order or a refund references is never pruned, since it is the record behind that sale's attribution. The cleanup in issue #974 removes only **unverified** rows (`verifiedAt` null) older than the failure window (`CASHIER_CHECK_FAILURE_WINDOW_MS`). This amendment builds no cleanup; #974 does, under this rule.
- **Order of release:** the plugin releases first, as one-way (schema and contracts), and the app pin follows.

### Consequences

- **What verified means, and what it does not (front desk, 2026-12-15):** verified means this administrator passed a password check on this key, in this channel, within 12 hours of the sale. It does not mean they stood at the till for that sale.
  - A till can still send a stopped cashier's id: Stop, a hand-over, a session end and a register close end the cashier on the till, but none of them revokes the check id on the store.
  - Revoking an id on Stop is not part of this amendment.
- **Where the risk stays:** a till with a stolen key can still assert any `cashierRef`. It can no longer make that sale look verified without a fresh password check for that person.
- **Slices, one PR each, after the desk accepts this:**
  - (e) plugin: the check row column, `checkId`, cashierCheck v2, order.create v15 (merged as v14 in app#981, renumbered to 15 before any release) and order.refund v3 checks, the custom fields, the warnings and the migration, with a test for each row of point 3 and each refusal reason;
  - (f) app: send `cashierCheckId` on both commands once the TallyUI pin carries order.create v15 and order.refund v3, with an e2e proving a verified sale and a fallback.
- **Combination table:** order.create and order.refund are money-path commands, so slice (e)'s spec carries the combination table (verified / each refusal × create / refund × old / new version). Each row is proven to accept the command.

## Amendment 2: a manager takes over another cashier's parked sale (#970)

- **Date:** 2026-12-17
- **Status:** Accepted for slice (g). The plugin half merged as app#1055 (desk ruling of 2026-12-16 on the take-over key).

### Context

Since slice (b), a parked sale on a till with the cashier layer is shown only to the cashier who parked it (§5). When that cashier never comes back, nobody else can resume or discard it. That includes a sale that holds a payment, which the Z still counts through its draft.

Sales parked before app#971 under a mixed-case email are stranded the same way. They were stamped with the email as typed (`Ann@Example.com`), and `parkedFor` compares the lower-cased identity, so the sale matches no one.

The plugin (app#1055) records a take-over on `POST /tally/v1/register-approvals` with the body `{ parkedSale: { draftId, parkedBy, parkedAt }, takenBy, username, password }`. A manager's password and the store's approve-variance permission are checked. `/tally/v1/info` advertises `parkedTakeover: { v: 1 }`.

### Decision

- **Who sees what.** The Parked sheet stays `parkedFor(parked, cashierRef)`. Next to the Parked button, the till shows **Other cashiers (N)** when some parked sales are stamped for another `parkedBy`.
  - Every stamped draft that is not the current cashier's counts, so the mixed-case stamps are listed too.
  - The button is shown only where §5 filters parked sales by cashier.
- **The sheet.** It lists each such sale: who parked it (the stamp as stored), when, items, total, and whether it holds a payment. Each row offers **Take over**.
- **Take over.**
  1. The till reads `/tally/v1/info` fresh. Without `parkedTakeover` v1 it refuses, with a line saying the store's plugin must be updated.
  2. A manager signs in on the sheet.
  3. The till posts the draft's triple with `takenBy` set to the current `cashierRef`.
- **Re-stamp only from a matching 200 (desk addendum, 2026-12-16).** The till re-stamps the draft only from a 200 whose `takeover.takenBy` is the current `cashierRef` and whose `draftId`, `parkedBy` and `parkedAt` equal the draft in hand. The draft must still hold that same triple when the till writes.
  - The re-stamp sets `parkedBy` to the current `cashierRef` and a fresh `parkedAt`, so a later take-over of the same draft is a new park instance and needs a new approval. That covers the A→B, B→A, A→B cycle.
  - The draft's data and payments are not otherwise touched.
- **A 409 is read-only.** A `takeover_recorded` answer shows who took it over and which manager approved it. The till re-stamps nothing.
- **A sale that holds a payment** is taken over like any other. The new cashier resumes it and finishes or voids the payment there. Discarding it stays refused (`discardParkedSale`). Discard with approval waits for its own row (TallyUI 6.41.0 `discardWithApproval`).
- **Offline** there is no take-over. The request fails and the sheet says the store could not be reached, as approvals do.

### Consequences

- The take-over is recorded at the store; the re-stamp is local to this till's drafts (`order_drafts` is a local collection, never replicated).
- The till trusts its own `cashierRef` for `takenBy`, as §7 already does for sales. The store proves the manager, not the taker.
- Once the store has recorded a take-over, a retry needs no manager. The store answers the same triple from the same taker with 200 before it reads any password. This is how a till recovers from an answer it lost or dropped (the sheet was closed, the connection failed) and then re-stamps. It grants nothing new: the store has already approved that taker for that sale. Closing the sheet aborts the request, but an approval the store has already recorded stays recorded. The sheet still asks for a username and password on such a retry, and the store ignores them, so filled-in fields are no proof a manager was present; the store's record of who approved is.
- The store also answers a triple taken by someone else (409, with the taker and the approving manager's display name) before it checks the password or the rate limit. Anyone at that till who types any username and password can therefore read both. The triple is local to the till, and the till already lists other cashiers' stamps, so this tells that till little it could not see. The till never writes from that answer.
- A device-key till with no cashier chosen offers no take-over. The taker would be the device's name, and the sale would then belong to no person.
- Slice (g) is one-way (auth). The plugin release notes owe the `parkedTakeover` flag.
