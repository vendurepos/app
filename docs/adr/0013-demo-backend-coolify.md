# A hosted demo store: one image, seeded once, reset from a golden copy

Status: Proposed
Date: 2026-12-11

## Context

app.vendurepos.com has no store to sign in to. #827 shipped without a check against a real backend, and testers need their own Vendure to try the till. demo.vendurepos.com stays the simulated in-browser demo and is not affected.

On 2026-12-11 the front desk approved the proposal (`~/agent/handoff/vendurepos-demo-store/proposal.md`, items 1, 2 and 4):
- Item 1, the store reading its hosted settings from the environment, merged as app#835.
- This ADR is item 2.
- Item 3, the Coolify resources, is the desk's.

The store runs on the VPS that also hosts WCPOS production. On 2026-09-24 a worker's demo containers took over production hostnames on the shared `coolify` network. Every choice below is made with that in mind.

## Decision

### One image per commit

**Build.** `deploy/demo-backend/Dockerfile` packs `@vendurepos/plugin` and installs it into `dev/vendure-store` from the same commit, the way `scripts/e2e.sh` does. The plugin a tester meets is exactly the one CI tested.

**Runtime.** The image runs as `node` under `tini`. It includes `psql` and has a Shop API health check.

**Publishing.** The `Demo backend image` workflow builds and smokes the image on every PR that touches the store, the plugin or `deploy/demo-backend`. On `main`, after the smoke passes, a second job rebuilds the image from the same commit and pushes `ghcr.io/vendurepos/demo-backend:<sha>`. The pushed bytes are a rebuild, not the smoked image, so the smoke vouches for the commit rather than the exact layers. There is no `latest` tag: a deploy is the desk naming a sha in Coolify. Nothing is built on the VPS.

**Pulling.** A new GHCR package is private. Before the first deploy, the desk either makes `demo-backend` public (the image holds no secrets: every credential comes from Coolify at run time) or gives Coolify a pull token scoped to `read:packages`.

### Start: seed once, keep a golden copy

`start.sh` runs these steps in order:
1. It refuses (exit 2) before any database call when:
   - the database name is not `vendurepos_demo`;
   - the host is not the demo host;
   - the superadmin username is unset or `superadmin`;
   - the tester settings fail the rules `seed-hosted.ts` applies (below).

   Checking the tester settings before seeding means a bad tester password cannot leave a seeded store with no tester.
2. It waits for Postgres.
3. It runs the server guard (below).
4. If `vendurepos_demo` is missing, it restores it from `vendurepos_demo_golden` when the golden copy exists (a reset that failed after its drop). Otherwise it creates an empty database. So reseeding from empty always means dropping both databases.
5. On an empty database, it runs the dev store's seed with the hosted settings, then copies the result to `vendurepos_demo_golden`.
6. On a seeded database, it refuses to start in two cases:
   - **The golden copy is missing.** The first boot did not finish, and the fix is to reseed from empty. `reset.sh` refuses without a golden copy, so the desk drops the database by hand with the container stopped: `psql -d postgres -c 'DROP DATABASE vendurepos_demo'`. The next start seeds afresh. The smoke drops the golden copy and proves the server does not come up.
   - **A `superadmin` user exists.** Vendure never changes an existing superadmin's password, so a database seeded with dev credentials stays insecure whatever Coolify says. Its golden copy has the same superadmin, so the fix is to drop both databases with the container stopped (`DROP DATABASE vendurepos_demo`, then `DROP DATABASE vendurepos_demo_golden`). The next start then reseeds from empty.

The store's own hosted guard (app#835) also refuses dev defaults for the superadmin password, cookie secret, API debug, database password and CORS list.

### Reset: condition (b)

`reset.sh` is run by `docker exec` from a Coolify scheduled task, nightly at a time the desk picks. It:
- names only `vendurepos_demo` and `vendurepos_demo_golden`, as constants. It never takes a database name from the environment.
- refuses (exit 2), before any database call, when `VENDURE_DB_NAME` is not `vendurepos_demo`, when `VENDURE_DB_HOST` is not the demo host, or when `DATABASE_URL` is set. The store reads only the split `VENDURE_DB_*` settings, so those are what "DATABASE_URL host/db" means here.
- forces its own `PGHOST`, `PGDATABASE` and the rest, so inherited libpq variables cannot redirect it.
- **guards the server:** it lists the server's non-template databases and refuses if any is outside {`postgres`, `vendurepos_demo`, `vendurepos_demo_golden`}. It also refuses if the golden copy is missing, or if the `postgres` database holds any table. The count reads `pg_class`, not `information_schema`, which shows only the tables the role may read. A server holding anything else is not the demo's own Postgres, whatever its name. `start.sh` runs the same guard, without the golden-copy check.
- runs `DROP DATABASE vendurepos_demo WITH (FORCE)`, then `CREATE DATABASE vendurepos_demo TEMPLATE vendurepos_demo_golden`. Then it signals PID 1, and the container's restart policy brings the server back on the fresh copy.
- retries the `CREATE` once after a two-second pause if it fails. If the retry fails too, it still signals PID 1 and exits 1, so the server does not stay up on a dropped database. On the restart, `start.sh` finds the demo database missing beside its golden copy and restores it from that copy. It never reseeds over it, so a restart cannot serve a half-seeded store.

`deploy/demo-backend/test/reset.test.ts` proves each refusal with a stub `psql` that logs every call. The wrong database, wrong host and `DATABASE_URL` cases make no call at all. The foreign-database, tables-in-`postgres` and missing-golden cases query the server and issue no `DROP`. An inherited `PGDATABASE=wcpos` never reaches a statement. Six mutations of the guard each fail their test. The restore cases use a `psql` stub whose `CREATE` fails once or twice: one failure is retried and exits 0, and two failures restart and exit 1. Stubs for `sleep` and `kill` (a shell function and a PATH file) mean no test pauses or signals a real PID 1. `test/start.test.ts` does the same for `start.sh`: each tester-setting refusal makes no database call, each server refusal and the half-seeded refusal never seed or start, the fresh and seeded paths run in the right order, and a demo missing beside its golden copy is restored from that copy without seeding. `smoke.sh` repeats the wrong-database refusal against a real Postgres and checks that the demo database survives it.

**The demo host is exact.** The constant in `start.sh`, `reset.sh`, `smoke.sh` and the Dockerfile's `VENDURE_DB_HOST` is `jo4egtgpi9ee9bp3eradpr9t`, the uuid the desk read from Coolify after creating `vpdemo-postgres` in project `vendurepos-demo` on 2026-12-11. Coolify names each database container by its uuid, and the house rule forbids aliases on the shared network, so the uuid is the database's only DNS name there. Deleting and recreating `vpdemo-postgres` gives it a new uuid and requires a new one-way PR changing the constant in all four places before the backend can start or reset. The CI smoke gives its throwaway Postgres this name as a network alias on its own network. A guard that matched a pattern would be weaker than one that matches a name.

### The dashboard is not served: condition (c)

The image does not build the Vendure dashboard, so `/dashboard` shows only Vendure's default page. Nothing in a tester's flow needs it:
- the till signs in through the Admin and Shop APIs with an administrator login or a device key;
- variance approval and refunds take manager credentials at the till.

The desk administers the store through the Admin API with the superadmin. If a tester flow ever needs the dashboard, that is a new decision, made with an allowlist in front of it.

### The till after a reset: condition (a)

The desk asked for a test of whether a reset clears the till. The existing e2e tests answer it: **it does not.**
- An expired session (401 or 403) asks the user to sign in again in place and keeps the cart and the till's orders (`apps/pos/e2e/sign-in.spec.ts:357`, `:1738`). A session revoked on the store stops the catalogue with a notice (`:314`) but removes nothing.
- Only a manual sign-out removes the catalogue, and nothing removes the orders database, which is keyed by store URL and channel token.

That is right for a dropped session, because those orders may hold unsent sales. A reset, though, also rolls the sequences back, so a kept order's server id can later name someone else's sale.

This is the app bug the desk's condition names, filed as app#836. Its proposed fix is a store identity in the plugin's `/info` that `reset.sh` rotates. On a change, the till holds unsent sales for a decision and drops the rest. That fix is a separate ruling. Until it lands, a tester who sold before a reset should sign out and in again.

### Accounts and secrets

**The superadmin.** The username and password are Coolify secret variables, also kept in the keychain under service `vendurepos-demo`. Vendure looks the username up on every boot. If no user (soft-deleted ones included) has that identifier, it creates a superadmin, so **changing the username in Coolify creates a second superadmin**. The password is used only when the account is created; after that, the stored hash is what counts.

This differs from the proposal, which kept the password out of Coolify. Vendure's bootstrap reads it from the config, and the image seeds itself on first start, so it must be there for that boot. Once the golden copy exists, the desk may replace the Coolify password with any non-default string; the database keeps the original. The username must never change.

All demo secrets are ASCII. The scripts trim ASCII whitespace and count bytes, while the store's own checks trim Unicode whitespace and count characters. With ASCII secrets the two agree.

**The cookie secret and database password** are Coolify secret variables.

**The tester administrator** is seeded on the first boot by `seed-hosted.ts`, before the golden copy, so every reset keeps it. Its credentials come from `VENDURE_DEMO_TESTER_USERNAME` and `VENDURE_DEMO_TESTER_PASSWORD`, which are Coolify secrets copied to `~/agent/private/vendurepos-demo.md`. `start.sh` refuses to start without them. It also refuses when the password is under 12 characters, when the password equals the username, or when the username belongs to the superadmin.

The tester's only role is the plugin's `vendurepos-pos-till`. `hosted-check.ts` runs on every smoke, before and after a reset, and proves that the tester's permissions on the POS channel are exactly the plugin's `POS_TILL_PERMISSIONS` plus `Authenticated`, nothing more or less.

`seed-hosted.ts` creates the role with a copy of the plugin's `tallyEnsurePosTillRole` logic, because that function lives behind an Admin API resolver. The equality check catches any drift between the copy and the plugin's list. The smoke signs the tester in but does not sell as the tester. The plugin smoke sells as the superadmin.

The tester sells but cannot refund or approve a variance. A manager login for those flows is a later call.

**No device key is seeded.** A key is shown only once, and the container log is not a place for a secret. A device-key test creates one through the Admin API with the superadmin, and the next reset removes it.

### Resources (item 3, the desk's)

| Resource | Setting |
|---|---|
| Backend | `vpdemo-backend` from `ghcr.io/vendurepos/demo-backend:<sha>`, restart policy `always` (the reset depends on it) |
| Database | `vpdemo-postgres` on `postgres:16-alpine`, never a production tag, with no published port; hostname jo4egtgpi9ee9bp3eradpr9t (its uuid) |
| Domain | `demo-api.vendurepos.com` |
| Limits | memory and CPU set by the desk |
| Rollback | stop and delete the two `vpdemo-` resources |

**Measured.** After a full smoke on Docker Desktop (arm64), with first-boot seed, plugin smoke sales, reset, restart and a second smoke:

| Container | Memory | CPU |
|---|---|---|
| Postgres | 124–129 MiB | 5–7 % |
| Backend | 318–327 MiB | 15–16 % |

The workflow measures the same numbers on each CI run. The image is about 1.3 GB, built locally with the legacy builder, which ignores `Dockerfile.dockerignore`.

## Consequences

After each app.vendurepos.com or demo-backend deploy, someone runs `pnpm e2e:hosted-store` by hand with the tester login from `~/agent/private/vendurepos-demo.md`. The check signs in, parks and resumes a sale, takes payment in cash and reads the order back through the Admin API. It does not run in CI. The runner refuses trace, debug, UI and headed runs and deletes Playwright's output on exit so the login is never recorded.

- **Every merge that touches the store or the plugin proves the hosted image boots, seeds, sells, resets and refuses.** A deploy is a commit the workflow has already smoked; the pushed image is a rebuild of it.
- **A reset ends every session.** Signed-in tills get 401 and are asked to sign in again. Until app#836, their local orders outlive the server's.
- **The guard is only as exact as its host constant.** Pointing the backend at another server takes a code change and a review, not a Coolify edit.
- **Nothing in local dev or CI's dev-store runs changes.** The new files sit under `deploy/`. The one store change corrects `seed:check`, which had expected 30 products since ea455877 and missed the plugin's TALLY-CUSTOM-ITEM product; the dev flows never ran it.
