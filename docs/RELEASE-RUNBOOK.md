# VendurePOS release runbook

**Nothing in this runbook is run until the Front desk says so.** The Vercel tester
deploy was done on 2026-10-01, on the Front desk's ruling; custom-domain DNS remains pending;
npm publication of the plugin follows the section below.

## Plugin releases

1. **0.1.0 (manual, once).** On `main`, an npm owner of the `vendurepos` org
   publishes by hand from `packages/vendure-plugin`:

   ```sh
   npm ci
   npm run build
   npm pack --dry-run
   ```

   Review the file list: `dist/`, `LICENSE`, `README.md`, `package.json`, nothing else.
   Then publish; npm asks for a 2FA one-time password (`--otp=<code>`), so this is Paul's:

   ```sh
   npm publish --access public
   ```

   Tag that commit `plugin-v0.1.0` and push the tag. The release workflow sees
   0.1.0 already on npm and exits green without publishing.
2. **Trusted publisher (once, after 0.1.0 exists on npm), on npmjs.com:**
   `@vendurepos/plugin` → Settings → Trusted Publisher → GitHub Actions:
   Organization or user `vendurepos`, Repository `app`, Workflow filename
   `release-plugin.yml`, Environment left empty. Save. On the same Settings page,
   under Publishing access, choose "Require two-factor authentication and disallow tokens"
   so only the workflow (and 2FA humans) can publish. No `NPM_TOKEN` secret exists or is needed.
3. **Every later release:** a PR bumps `version` in `packages/vendure-plugin/package.json`
   and moves the `CHANGELOG.md` entry from unreleased to the version with its date.
   After it merges, tag the merge commit on `main` and push the tag:

   ```sh
   git tag plugin-vX.Y.Z <merge-commit-sha>
   git push origin plugin-vX.Y.Z
   ```

   The `Release plugin` workflow checks the tag equals `plugin-v` + the package.json
   version and that the commit is on `main`, then typechecks, builds and publishes
   with provenance. A tag that fails either check fails the run and publishes nothing.

<!-- Sources: .github/workflows/release-plugin.yml; packages/vendure-plugin/package.json. -->

## Local storage gates (app#25)

The `@tallyui` 3.0.0-next.0 bump (1d94da6, PR #66, merged 2026-09-30; 3.0.0
itself followed in PR #106) moved the till's local storage to RxDB 17.5.0. That change goes one way only: a till that has run
a 17.5 build and is then rolled back to an older build shows no orders until it
is upgraded again.

- **Never roll a release back across that bump.** No deploy, Vercel instant
  rollback included, may serve a build from before 1d94da6. No web or native
  build before it was ever deployed or distributed (`apps/pos/vercel.json`
  arrived on 2026-10-01, and the repo has no native build config), so no till
  has run the older storage.
- **TallyUI/tallyui#242 is the storage release gate:** no app release on the
  17.5 storage until #242 proves the upgrade on browser OPFS, iOS and Android.
  For the web app the upgrade proof is moot, since no web till ever held the
  older storage. #242 is still open, so it still gates the first native
  (iOS, Android) release.
  A later `@tallyui` bump that changes the storage again carries the same gate
  and a carry-over test for every collection the app owns (written by the
  released build, opened by the new one, whole documents compared, on web and
  native).
- That bump shipped together with TallyUI #261's `notice$` wiring and one
  connector instance per store session (TallyUI #307), as that release gate
  required.
- **Rolling back the 6.24.0 pin (app#827) has its own gate.** Under 6.24.0,
  a parked sale's saved draft JSON gains a top-level `parkedBy`. The drafts
  schema version did not change, so an older build opens those drafts without
  migrating them. Before any deploy that serves a build pinned below 6.24.0,
  Vercel instant rollback included, prove that 6.23.1 reads a parked sale
  carrying `parkedBy`. The proof: park a sale on a 6.24.0 build, open the same
  database on the 6.23.1 build, then check that the sale is listed, resumes and
  sells. Until that proof is recorded here, roll forward instead.

## First native (iOS, Android) release checklist

Every item has to be proven on a device build with Hermes before the first native release.

- **TallyUI/tallyui#242.** This is the storage upgrade proof (see above).
- **Date locale (#897, app#934).** `dateLocale` (`apps/pos/lib/language-setting.ts`) was verified only in Node (ICU 79.1) and in Chromium 153. Check on both iOS and Android:
  - with an English till, a de-DE device prints `14 Dec 2026, 14:05` (en-DE);
  - a vi-VN device falls back to en-150 and also prints `14 Dec 2026, 14:05`;
  - a zh-Hant-HK device keeps en-HK.

  If Hermes resolves en-DE to bare `en` (US order), every foreign device gets en-150. That is still day-first, but it must be recorded here.

## Vercel web app

The production address is `https://app.vendurepos.com`. The alias
`https://vendurepos.vercel.app` serves the same production deployment.
Project `vendurepos` is in the WCPOS team (CLI scope `wcpos`) and is
Git-linked to `vendurepos/app`.

Vercel builds every push to `main` and nothing else. The ignored build step is
`if [ "$VERCEL_GIT_COMMIT_REF" = "main" ]; then exit 1; else exit 0; fi`.
On a PR, "Canceled by Ignored Build Step" is expected.
The root directory is `apps/pos`, Node is `22.x`, and the output directory is
`dist`. The install and build commands are:

```sh
bash -o pipefail -c 'pnpm install --frozen-lockfile 2>&1 | grep -vi accesstoken'
bash -o pipefail -c 'pnpm build:web 2>&1 | grep -vi accesstoken'
```

Both commands filter `accesstoken` because rxdb-premium's install and build can
print the licence token. `RXDB_PREMIUM` is a sensitive project variable that
supplies the licence the install needs. It never goes in a repo file.
The project also sets `ENABLE_EXPERIMENTAL_COREPACK`.

Read deploy state with `vercel ls vendurepos --scope wcpos --prod`.

The future demo site at `demo.vendurepos.com` (VA9) will use a separate Vercel
project. It must build with `pnpm build:web:demo`. That script in
`apps/pos/package.json` gives Metro its own `TMPDIR`, because Metro's shared
transform cache is not keyed by `EXPO_PUBLIC_VENDUREPOS_DEMO`. A normal build
could otherwise come out as the demo.

`apps/pos/vercel.json` leaves `cleanUrls` disabled. Vercel serves existing files.
A missing code file (anything under `/_expo/` or `/assets/`, or a `.js` or `.wasm`
file at the root) answers 404 with `Cache-Control: no-store`; every other unmatched
path gets `/index.html`. Only files that exist under `/_expo/static/` get the
year-long `immutable` header. That rule sits in the `hit` phase of `routes` because
only that phase runs after a file was found; a plain `headers` rule also marks the 404.
The first route applies the meta CSP plus `frame-ancestors 'none'` to every response, including the SQLite
worker's own response, with `nosniff` and `strict-origin-when-cross-origin`.
The worker needs `'wasm-unsafe-eval'` in that response policy to compile SQLite.
After a production deploy, verify `/`, a deep link and `/tallyui-sqlite-worker.js` return
200 with the CSP header including `'wasm-unsafe-eval'`; `sqlite3.wasm` must be
served as `application/wasm`. Then check the caching on both hosts:

```sh
# A name that does not exist: 404 and no-store
curl -sI https://app.vendurepos.com/_expo/static/js/web/no-such-file.js
curl -sI https://demo.vendurepos.com/_expo/static/js/web/no-such-file.js
# Print the entry file each page names, then ask for it in place of entry-NAME.js: 200 and immutable
curl -s https://app.vendurepos.com/ | grep -o '/_expo/static/js/web/entry-[^"]*\.js'
curl -sI https://app.vendurepos.com/_expo/static/js/web/entry-NAME.js
curl -s https://demo.vendurepos.com/ | grep -o '/_expo/static/js/web/entry-[^"]*\.js'
curl -sI https://demo.vendurepos.com/_expo/static/js/web/entry-NAME.js
```

Then follow the [quick-start](QUICKSTART.md) against a tester's store to a sale.
<!-- Sources: docs/PLAN.md §2 and VA8; apps/pos/vercel.json; apps/pos/public/index.html; apps/pos/scripts/serve-web.ts; the Vercel project settings (vercel api /v9/projects/vendurepos). -->
