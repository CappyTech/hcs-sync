# Changelog

All notable changes to hcs-sync will be documented here. Format follows [Keep a Changelog](https://keepachangelog.com/). Versioning follows [Semantic Versioning](https://semver.org/).

## [0.26.0] - 2026-12-21

### Added
- **Staffology pull failures reach Discord.** A failed pull (the run throws, a step fails, or hcs-app does not answer for the key) posts a red "Staffology pull failed" alert, in the same style as a failed KashFlow run, and a "Staffology pull recovered" alert the next time it works. Only the first failure of a streak alerts, so a pull that fails every hour does not repeat.
- **`CRON_HEALTH_FAILURE_THRESHOLD`** (default 3; 0 turns it off): `/cron/health` answers 503 once this many scheduled runs in a row have failed.
- The settings page's schedule health card shows the last successful run, failed runs in a row and the stale window.

### Changed
- **`/cron/health` now tells the truth about a broken sync.** With the schedule on it answers 503 when no job is running, when the last few runs all failed, or when there has been no successful run within the stale window. Before, a schedule whose runs failed every time still answered 200. One failed run never flips it. The body gives `status`, `reason`, `lastSuccessAt`, `consecutiveFailures`, `staleWindowMs` and `failureThreshold`, and no longer includes the last run's error or id. It still answers 200 when the schedule is off. `/health` still always answers 200, but its `cron` field now carries the same trimmed view, so the public page no longer shows the last run's error text either.
- **`CRON_HEALTH_STALE_MS` now has a default.** Unset or 0 means three times the longest gap between scheduled runs (3 hours for the default hourly schedule), counted from the last successful run, or from when the scheduler started if there has been none. Above 0 sets the window in ms; below 0 turns the stale check off. Before, 0 turned it off and the window was measured from any cron activity, successful or not.

## [0.25.0] - 2026-12-15

### Added
- **Payment methods are synced.** On each run, both of KashFlow's lists (`GET /paymentmethods/invoice` and `/paymentmethods/purchase`) go into the new `paymentmethods` collection, from `@cappytech/hcs-schemas` 3.5.0. Each row is tagged with the list it came from (`Type`) and keyed on `Type` + `Id`. This lets hcs-app show a payment's method by name instead of the bare Id that `PaymentLines[].Method` holds. Like the other reference lists, a failed fetch is logged as a warning and doesn't stop the run.

## [0.24.3] - 2026-12-15

### Added
- **Debug → Response Shapes can now sample payment methods.** KashFlow stores only the Id of the payment method on each invoice and purchase payment (`PaymentLines[].Method`). The names come from `GET /paymentmethods/{type}`, but KashFlow's Swagger doesn't say what `type` is. The new `paymentMethods` capture tries the likely values and records the answer, or the HTTP status, for each one. Read-only: it only sends GET requests to KashFlow. This is the first step towards showing method names in hcs-app.

## [0.24.2] - 2026-12-15

### Fixed
- **Run pages no longer scroll sideways.** The before/after values under "Field changes" were inline boxes, so their width limit did nothing and a long value stretched the whole page. They now wrap inside their column (scrolling down if very tall), the field-changes table scrolls inside its own card if it is still too wide, and long log messages wrap.

## [0.24.1] - 2026-12-15

### Changed
- **Dashboard tidy, still dark by default.** One set of shared building blocks (buttons, cards, badges, tables) for every page. Buttons follow hcs-app's rule: green for the main action, red for anything destructive, plain for the rest — so Run sync is green, Remove duplicates (was the orange "Dedup & UUID Backfill") is red, and the Staffology, Debug and run-page buttons are plain or green instead of blue, green, orange and grey.
- **Dashboard:** four status cards (sync state and last run, next run, schedule health, schedule) replace three thin ones and the separate Cron panel. Progress bars use one green instead of seven colours. The records table uses plain labels ("Bank transactions", not `bankTransactions`) and folds the removed and fetched tallies into their collection's row instead of listing `customersSoftDeleted` and friends as rows of their own.
- **History:** each run leads with when it started, how long it took and a short summary of what changed ("Invoices: 2 added, 3 changed"); the run ID is shortened and moved to the end. The run page is headed by its date, with the ID beneath.
- **Settings:** schedule health is shown as labelled values (on, schedule, time zone, next run, job running, last runs, problems) instead of a raw JSON dump, which stays behind a "Raw health data" toggle.
- **Logs:** every row has the same shape — time, level badge, message, then "Record counts" or "Details" toggles — instead of a mix of pills, accordions and links.
- **Top nav:** the site name on the left, pages with readable labels beside their icons, theme and Log out on the right; on phones the pages get their own row. History and Logs tables fold the status under the time on phones.

### Fixed
- The "Details" button on each change on a run page never opened (it relied on Flowbite's script, which the page does not load). It is now a plain expandable section.

## [0.24.0] - 2026-12-11

### Added
- `POST /api/staffology/pull`: runs the Staffology sync now and waits for it, so hcs-app can show a fresh open pay run. Guarded by the sync API key, like `/api/bank/pull`. It is the same read-only sync that follows every KashFlow run; nothing new is fetched. Refused (409) while a Staffology sync is already running or when Staffology is not configured. The answer carries counts and error messages only.
- Each Staffology employee's default pay multiplier (`PayAmountMultiplier`, the hours or days put in a new pay run) is now copied, so hcs-app can say what a run will hold before it is opened. Needs `@cappytech/hcs-schemas` 3.4.0.

## [0.23.1] - 2026-12-11

### Fixed
- **A bank pull wrote nothing: KashFlow ignores the start date on the bank transaction listing and sends the whole account.** The first live pull was refused on every account by the "ignored the date filter" guard, after fetching everything. A pull now asks for the lines newest first, a page of 200 at a time, and stops at the first page with nothing dated in the window (15 pages at most per account).
- If nothing recent comes back for an account that already has recent lines stored, the order was not honoured either: the account is reported ("KashFlow did not return its newest lines first") and nothing is written for it.

## [0.23.0] - 2026-12-11

### Added
- **Pull recent bank lines on demand: `POST /api/bank/pull`.** Key-authenticated with `X-Sync-Api-Key`, like `/api/pull`, for hcs-app's "Pull live from KashFlow" button. Body `{ accountId?, days? }`: one bank account or all of them, lines dated in the last 60 days by default (120 at most). Lines are stored exactly as the scheduled run stores them.
- A pull only adds and updates. It never hides a line: lines removed in KashFlow are still dealt with by the scheduled run alone, after its grace period.
- Refused with 409 while a sync run or another bank pull is in progress; a run that starts during a pull waits for it before its bank stage. One account failing is reported and the others are still pulled. If KashFlow returns mostly older lines than asked for, or nothing at all for dates it already has lines for, nothing is written for that account and it is reported.

### Changed
- The scheduled run and the pull write bank lines through one shared function (`src/sync/bankLines.js`).
## [0.22.1] - 2026-12-11

### Security
- **Mongoose 8 → 9, which brings the MongoDB driver from 6 to 7.** Clears the critical advisories on the driver (SRV validation, reply exposure after a timeout, OIDC environment confusion) that no Mongoose 8 release fixes. `npm audit --omit=dev` is clean again.

### Changed
- No code change was needed: hcs-sync uses no schema hooks and writes through the native `bulkWrite`. Checked against a real MongoDB 8 on the new driver: upsert, unchanged re-run, change, audit entries, the bank sweep, index creation, run history and settings.

## [0.22.0] - 2026-12-07

### Changed
- **hcs-app now owns a supplier's CIS rate and references once someone sets them there.** hcs-app's Edit CIS Details writes `WithholdingTaxRate` and `WithholdingTaxReferences` and stamps `CISDetailsSetAt`. While that marker is set, a sync (full, incremental or a single pull) keeps those two fields as they are, and the audit log no longer reports a different KashFlow value as a change. While it is empty, KashFlow's values fill them exactly as before, so a supplier nobody has edited is unchanged. Before this, the next sync could overwrite an hcs-app edit.
- New `syncConfig.appOwned` (`{ marker, fields }`) for "the platform takes these over once it sets them". `CISDetailsSetAt` and `CISDetailsSetBy` are also in the supplier's `protectedFields`, so a sync never writes them.
- `@cappytech/hcs-schemas` 3.3.0 adds the marker fields.

## [0.21.4] - 2026-12-06

### Fixed
- A blank sweep grace window (e.g. `BANK_SWEEP_GRACE_MS=` in a compose file) read as 0, which soft-deletes a record the first time it is missing from KashFlow. Blank or non-numeric values of the grace windows, `STALE_DETAIL_TOLERANCE_MS`, `FRESHNESS_GAP_THRESHOLD` and `STAFFOLOGY_YEARS_BACK` now fall back to their defaults; an explicit `0` still means 0.

## [0.21.3] - 2026-12-06

### Fixed
- Tests that could not fail now test the real code:
  - `isMongoAuthError` ran zero assertions; it is now exported and tested directly.
  - Logger redaction is proven on a real log line (`createLogger(stream)`; the default logger is unchanged).
  - KashFlow token TTL expiry is tested with fake timers instead of clearing the cache.
  - A failed bank account fetch never sweeps that account: now asserted on the real pipeline instead of the source text.
  - Removed tests that only checked values built inside the test, and corrected comments that wrongly said deepDiff walks stored keys at the top level.

## [0.21.1] - 2026-12-06

### Security
- cross-spawn 7.1.2 (lockfile only, Dependabot).

## [0.21.0] - 2026-12-05

### Added
- **Staffology API log.** Every HTTP attempt hcs-sync makes to Staffology, retries included, is written to a new `staffologyapilogs` collection in the Staffology database: time, run ID, trigger, method, path, query, status, duration and error message. Response bodies (payroll data) and the API key are never logged. Writes are buffered per run and best-effort, so a log failure never fails a sync. Rows expire after `STAFFOLOGY_API_LOG_DAYS` (new optional env, default 30) via a TTL index. hcs-app 6.173.0 shows the log. Each Staffology run result now carries a `runId`.

### Security
- mongoose 8.24.12 and minimatch 11.0.10 (lockfile only), for GHSA-25v4-hrwm-qj9f, GHSA-xfcm-rmv3-crmq and GHSA-3924-r96c-gp9w; these failed the CI audit.

## [0.20.0] - 2026-11-27

### Added
- **Pay run entries keep their basic pay options.** Each Staffology `payrollPayRunEntry` now stores `PayBasis`, `BaseHourlyRate`, `BaseDailyRate`, `PayAmount` and `PayAmountMultiplier` from the entry's `payOptions`: the rate actually paid that period and the hours or days paid at it, so hcs-app can price each attendance day at the rate it was really paid. Previously only the extra regular pay lines were kept. These are the hcs-schemas 3.2.0 fields; the payroll models are `strict: false`, so they are written even with 3.1.0 installed.

### Changed
- A closed pay period already stored is only skipped when every stored entry has at least one of the new pay option fields set. Periods stored by 0.19.0 lack them, so the first run after upgrading fetches every closed period in range once more (still GET-only) and fills them in; later runs skip them as before.

## [0.19.0] - 2026-11-27

### Added
- **Staffology payroll sync (optional, read-only).** The API key is entered in hcs-app (Settings → Connections → Staffology, hcs-app 6.157.0+) and read from `GET /api/sync/staffology-config` with the shared `HCS_SYNC_API_KEY` before every run, held in memory only. `STAFFOLOGY_API_KEY` in this service's env overrides it. If hcs-app can't be asked, that Staffology run is skipped and the panel says why. With a key, employees and pay run entries are pulled after every KashFlow run, and from a new admin **Sync Staffology now** button (`POST /staffology/run`). They go into their own Mongo database (`STAFFOLOGY_DB_NAME`, default `staffology`) as the hcs-schemas 3.1.0 `payrollEmployee` / `payrollPayRunEntry` entities, not into the KashFlow database. Closed periods already stored are skipped after the first run. Runs on its own state, so a Staffology failure never fails a KashFlow run. Dashboard panel shows the last run, counts and any error. New optional env: `STAFFOLOGY_API_KEY`, `STAFFOLOGY_EMPLOYER_ID`, `STAFFOLOGY_DB_NAME`, `STAFFOLOGY_YEARS_BACK`, `STAFFOLOGY_BASE_URL`.

### Changed
- Requires `@cappytech/hcs-schemas` 3.1.0.

## [0.18.0] - 2026-11-27

### Added
- **`COMPANY_NAME` / `COMPANY_SHORT_NAME`** (optional, the same keys hcs-app uses) name the company in the dashboard title, footer, web app manifest and Discord alerts ("<short name> | Sync — Completed"). Unset, everything reads "HCS Sync".

### Changed
- **No company is hard-coded any more.** The favicon, footer logo and manifest icons come from hcs-app's `/brand/icon-*.png` (hcs-app 6.155.0+) at its public address, so they follow the logo uploaded under Admin → Branding. The footer, "forgot password" and "create an account" links all point at the configured hcs-app; the footer no longer shows a company or VAT number. The image CSP allows that origin only.
- The web app manifest is generated per request at the same `/static/manifest.json` address.
- The Discord User-Agent is now `hcs-sync/1.0`.

### Removed
- **The built-in hcs-app address.** `HCS_APP_BASE_URL` has no default, and `appPublicUrl()` no longer falls back to a fixed address when `HCS_APP_BASE_URL` is an internal service name. Sign-in shows "Sign-in is not set up" (503) instead of guessing.

**Upgrade:** before deploying, set `HCS_APP_PUBLIC_URL` to hcs-app's public address wherever `HCS_APP_BASE_URL` is an internal one (like `http://hcs-app:5000`), or sign-in stops working. Add `COMPANY_NAME` (and optionally `COMPANY_SHORT_NAME`) to the sync env.

## [0.17.8] - 2026-11-26

### Added
- **"Sign in with a passkey" on the login form** (`HCS_SYNC_LOGIN_MODE=form`). A passkey only works on hcs-app's own address, so the button goes through hcs-app's sign-in handoff and comes back signed in, the same way redirect mode (the default) does. It shows only when there is an hcs-app to reach (`HCS_SYNC_API_KEY` set), not with the local dev bypass. Since hcs-app 6.154.1, an account with passkeys and no authenticator app is refused on the password form and told to use this button.

## [0.17.7] - 2026-11-18

### Added
- **Purchases and suppliers deleted from KashFlow are now marked deleted**, as quotes, invoices, projects and customers already are.
  - **Purchases are swept per supplier**, from the existing per-supplier purchase listing, checked on `Number` (purchases still key on `Id`, but every list row carries `Number`). A stored purchase its supplier's listing no longer returns gets `missingSince`, then `deletedAt` once still missing after `PURCHASE_SWEEP_GRACE_MS` (24 hours by default, because a purchase is a financial record). One that comes back has both cleared. A supplier is never swept if its listing failed or listed a purchase with no `Number`, and nothing is swept when no supplier listed anything.
  - **Suppliers are swept like customers.** Stored suppliers are compared with KashFlow's complete supplier list by `Code`. One the list no longer returns gets `missingSince`, then `deletedAt` after `SUPPLIER_SWEEP_GRACE_MS` (24 hours by default). A stored supplier with a blank code is never swept, and nothing is swept when the list has no codes.
  - **A deleted supplier's purchases follow it.** Stored purchases whose `SupplierCode` matches no listed supplier (compared trimmed and case-insensitively) are swept as absent with the purchase grace period. As for customers, this stands down if more than 5 unknown codes appear in one run.
  - The run counts gain `purchasesSoftDeleted` and `suppliersSoftDeleted`, both kept out of change alerts.
- **Run detail page:** a "Completed with warnings" box (lagging collections, failed lists, bank accounts not fetched, unchecked collections) and a Freshness table (highest stored number against KashFlow's next, with the gap).
- `FRESHNESS_GAP_THRESHOLD` (default 5) and `STALE_DETAIL_TOLERANCE_MS` (default 1 hour).

### Fixed
- **A run that silently saves nothing, or silently fails part of its fetch, now alerts.** For nine months no quote was saved and projects sat at 200 while every run reported success.
  - After each run, the highest stored quote, invoice, project and purchase `Number` (soft-deleted docs ignored) is compared with KashFlow's next free number. A gap above `FRESHNESS_GAP_THRESHOLD` makes the run "completed with warnings" and posts to Discord. A failed next-number read is a warning, never a run failure.
  - Best-effort lists that fail to fetch (journals, products, purchase orders, VAT returns, currencies and others) were only visible in the container log. They now make the run "completed with warnings", are named in the Discord alert, and are stored in the run summary (`failedFetches`, `freshness`, `warnings`).
- **Runs cut off by a restart or deploy no longer show as "running" forever.** On start-up, any run still marked running that began before the process started is set to **interrupted**, with a finish time and the message "Interrupted: the service restarted during this run". One log line is written and no Discord alert is sent. The history and run pages show the status in amber.
- **The Debug page no longer reports `STALE_DETAIL` for freshly synced records.** A new record's `syncedAt` is routinely seconds ahead of its `detailSyncedAt`. The diagnosis now fires only when the gap is longer than `STALE_DETAIL_TOLERANCE_MS`.

### Changed
- The deleted-customer sweep and the new deleted-supplier sweep share one routine (`sweepDeletedParents`). Customer behaviour is unchanged.

## [0.17.6] - 2026-11-18

### Added
- **Customers deleted from KashFlow, and what they leave behind, are now marked deleted.** The per-customer sweeps only visit customers KashFlow still lists. Project 41301 "Test Job" belonged to TEST01, which was deleted with it, so neither was ever checked. After the detail phases, each run now:
  - **Sweeps customers.** It compares the stored customers with KashFlow's complete customer list, by `Code`. A stored customer the list no longer returns gets `missingSince`, then `deletedAt` after `CUSTOMER_SWEEP_GRACE_MS` (24 hours by default). A stored customer with a blank code is never swept, and nothing is swept when the list has no codes.
  - **Sweeps orphaned documents.** Stored quotes, invoices and projects whose `CustomerCode` matches no listed customer are swept as absent, each with its own grace period. Codes are compared trimmed and case-insensitively, because KashFlow pads them. If more than 5 unknown codes appear in one run, this stands down: that is likelier to be a code mismatch than a spate of deletions.
- The run counts gain `customersSoftDeleted`, and orphaned documents count towards `quotesSoftDeleted`, `invoicesSoftDeleted` and `projectsSoftDeleted`. All of these are kept out of change alerts.

### Added
- **Invoices and projects that disappear from KashFlow are now marked deleted.** Until now only bank transactions and quotes were swept. Invoice 1776 and project 41301 were deleted in KashFlow but stayed live in MongoDB. Both now use the same per-customer sweep as quotes, checked on `Number`:
  - A stored invoice or project that its customer's listing no longer returns gets `missingSince` on the first run that misses it.
  - It gets `deletedAt` once it is still missing after the grace period. That is 24 hours by default (`INVOICE_SWEEP_GRACE_MS`, `PROJECT_SWEEP_GRACE_MS`), because both are rarely deleted and an invoice is a financial record.
  - One that comes back has both cleared.
- Invoices are swept per customer from the existing invoice listing.
- Projects are swept per customer from the 0.17.4 per-customer listing. A customer is never swept if its listing 404'd, or if it listed a project with no `Number`. Nothing is swept when the per-customer listing fell back to `GET /projects`. A project with no customer is never swept.
- As for quotes, nothing is swept when no customer listed anything.
- The run counts gain `invoicesSoftDeleted` and `projectsSoftDeleted`, which are kept out of change alerts.

### Fixed
- **Projects are listed per customer, so all of them sync.** The first 0.17.3 run still listed exactly 200 projects: `GET /projects` returns at most 200 rows however large `perpage` is, and ignores `page`. Projects are now listed from `GET /customers/{code}/projects` for every customer. That endpoint is paginated (`{ MetaData, Data }`, up to 100 per page). The `GET /projects` page is merged in, which keeps a recent project with no customer, and rows are de-duplicated on `Number`. A customer the endpoint 404s counts as having no projects. Any other failure falls back to the `GET /projects` page alone with a warning, because nothing sweeps projects yet. The run log records how many projects came from each source.

## [0.17.3] - 2026-11-18

### Fixed
- **The projects list was still exactly 200 after 0.17.2.** A live shape capture showed `GET /projects` returns a bare array that honours `perpage` (50 rows by default, newest first) but ignores `page`. Page 2 came back the same as page 1, so 0.17.2's repeated-page check ended the listing at 200. Projects are now requested in one page of up to 5,000 rows, against about 1,500 jobs in KashFlow. If KashFlow rejects that page size, the run retries with 200 instead of failing. The run log records how many projects were listed, and warns when the count is a round multiple of 200, which would mean KashFlow is capping the page.

## [0.17.2] - 2026-11-18

### Fixed
- **Listings stopped after their first page when KashFlow sent no `NextPageUrl`.** `listAll` only followed `MetaData.NextPageUrl`. `GET /projects` returns a bare array with no `MetaData`, so projects were capped at 200 every run. Each customer's quote listing also stopped at 200, so Plus Dane quotes after the first page (e.g. 51450, 51762) never reached MongoDB. When there is no `NextPageUrl`, `listAll` now asks for the next page by number (`page=N`, same filters) while the last page came back full or `MetaData.TotalRecords` says rows remain. When it does follow a `NextPageUrl`, it puts back any filter the link dropped (e.g. `customerCode`). It stops on a short or empty page, or on a page it has already seen (an endpoint that ignores `page`). It fails the whole listing after 1,000 pages. A failed page still fails the whole listing, as before.

## [0.17.1] - 2026-11-18

### Fixed
- **No quote has been synced since quotes were switched to `Id` keys (fd032fa, Feb 2026).** KashFlow's quote list rows and quote details carry no `Id`, and the document pipeline skipped every list row without one, so no quote detail was fetched or upserted (quotes 51450, 51685 and 51762 are in KashFlow but not in MongoDB), and the 0.17.0 sweep never ran because every customer had an "unkeyed" row. Quotes now fall back to `Number` (`fallbackKeyFields: ['Number']` on the quote `syncConfig`): a row with no `Id` is upserted on `{ Number }`. The stored quote docs have no `Id` either and were keyed on `Number` before fd032fa, so the upsert finds them and no duplicates are created. Every upsert clears the legacy `deletedAt`, so quotes wrongly soft-deleted while the sync was skipping them (e.g. quote 1) come back live once KashFlow lists them again. The missing-quote sweep checks `Number`, which every row has. A customer with a row that has no `Number` is still not swept. Invoices and purchases still key and fetch on `Id`. The manual pull (Pull & Sync) keys an `Id`-less quote on `Number` too instead of failing with `Response missing key field "Id"`.

## [0.17.0] - 2026-11-18

### Added
- **Quotes that disappear from KashFlow are now marked deleted.** KashFlow deletes a quote when it's converted to an invoice, so until now a converted quote stayed in MongoDB looking live forever. Each run already lists every customer's quotes; a stored quote that customer's listing no longer returns gets `missingSince` on the first run that misses it, and the legacy `deletedAt` once it's still missing after the grace period (`QUOTE_SWEEP_GRACE_MS`, 2 hours by default, like `BANK_SWEEP_GRACE_MS`). A quote that comes back has both cleared. A customer whose listing fails is never swept, nothing is swept when no customer listed a single quote, and a stored quote with no `Id` is never swept. The run log reports quotes waiting out the grace period and quotes soft-deleted, and the run counts gain `quotesSoftDeleted`.

### Changed
- **The bank transaction sweep now shares the new general sweep** (`sweepMissing` in `src/sync/upsert.js`). Its behaviour is unchanged.

## [0.16.1] - 2026-11-11

### Added
- **CI deploys `main` to server2.** A `deploy` job, matching hcs-app's, runs after a `main` build has pushed `:latest`: it joins the tailnet, SSHes to `server2-host` over Tailscale SSH, pulls and force-recreates `hcs-sync` in `~/docker/hcs-sync`, checks the running image's `org.opencontainers.image.revision` label is the commit just built, then waits for `/health` to answer `ok` on the public URL. It runs in the `production` environment; host, path, service and URL can be overridden with repository variables.

### Fixed
- **Sign-in sent the browser to an internal address.** The 0.16.0 login handoff redirected to `HCS_APP_BASE_URL`, which a compose stack sets to hcs-app's internal service address (`http://hcs-app:5000`) for server-to-server calls, so nobody could sign in. The handoff, the "sign out of HCS" link and the derived SSO cookie domain now use hcs-app's public address: new `HCS_APP_PUBLIC_URL`, else `HCS_APP_BASE_URL` when its host is a real domain, else `https://app.heroncs.co.uk`. Server-to-server calls still use `HCS_APP_BASE_URL`.
- The optional Tailscale step in the build job passed `oauth-client-secret`, which `tailscale/github-action@v3` ignores; it now passes `oauth-secret`.

## [0.16.0] - 2026-11-11

### Changed
- **Signing in now goes through hcs-app.** `GET /login` redirects to hcs-app's existing `GET /sso/hcs-sync` handoff, which signs the user in there (or reuses an open hcs-app session, so there is often no login screen at all), applies the same admin/accountant role check, sets `hcs_sso` on the shared parent domain and sends them back. Passwords and 2FA are only typed into hcs-app, so its lockout, password reset and Microsoft sign-in all apply. `POST /login` no longer accepts credentials in this mode.
- **`GET /logout` shows a signed-out page** instead of redirecting to `/login`, which in redirect mode would go straight back through hcs-app and sign the user in again while their hcs-app session is open. The page links to hcs-app's logout. `/logout` no longer needs a valid cookie.

### Added
- `HCS_SYNC_LOGIN_MODE` (`redirect` default, or `form`) keeps the previous form login available. Local dev with no `HCS_SYNC_API_KEY` outside production still uses the form and its dev bypass.
- `HCS_SYNC_PUBLIC_URL` optionally sets the address hcs-app sends the browser back to; by default it is the request's own origin.

### Fixed
- **Logout now clears the cookie hcs-app set.** It was cleared host-only, but a cookie set on `.heroncs.co.uk` is only removed with that domain. Logout clears both, using `HCS_SSO_COOKIE_DOMAIN` or the parent domain shared with `HCS_APP_BASE_URL` (the same rule hcs-app uses).
- A handoff that returns without a cookie hcs-sync can verify (cookie domain or `HCS_SSO_JWT_SECRET` mismatch) shows an error page instead of looping between the two apps.

## [0.15.0] - 2026-11-11

### Added
- **Shape capture for KashFlow's next free numbers.** The debug page's "Response shapes" list now offers `nextQuoteNumber`, `nextProjectNumber`, `nextInvoiceNumber`, `nextPurchaseNumber` and `nextPurchaseOrderNumber`, reading `GET /nextavailable{quote,project,invoice,purchase,purchaseorder}number`. The Swagger gives no response schema for these; the capture shows whether KashFlow sends a bare number (shown as `(value)` with the number) or an object. hcs-app's Job Register reads the quote and project ones.
- `kf.nextAvailable.get(kind)` on the KashFlow client: read-only, and limited to those five kinds.

## [0.14.3] - 2026-11-11

### Changed
- **Login page matches hcs-app's.** Green accent bar, header row with icon, compact inputs, full-width green Log in button, and green forgot-password / create-account links, in light and dark mode. Signed-out pages now get a sticky top header (HCS Sync + Theme toggle) like hcs-app's, in place of the fixed bottom theme bar; the footer sits at the bottom of the page. Turnstile, the optional TOTP field, CSRF, error messages and the POST /login target are unchanged.

## [0.14.2] - 2026-11-11

### Security
- **`npm audit` is clean again** (was 1 high, several moderate). Lockfile updates within existing ranges for axios, follow-redirects, mongoose, body-parser, qs, proxy-addr, ip-address, fast-copy, vitest/vite and source-map-js.
- **minimatch** (GHSA-g3hv-75wg-m249, affects 7.0.0 to 11.0.0): `filelist` (under ejs → jake) and `nodemon` still ask for `^10`, so overrides now force `^11.0.8` under those two only. The earlier `filelist` override pinned `^10.2.1`, which this advisory now covers too. eslint keeps its own `minimatch@3`, which isn't affected.
- **postcss-selector-parser** (GHSA-rj75-hqrm-r3gf, below 6.1.5): `@tailwindcss/typography` pins 6.0.10, so it is overridden to `^6.1.6`.
- Done without `npm audit fix --force`, which would have downgraded nodemon to 3.1.11 and @tailwindcss/typography to 0.5.4.

## [0.14.1] - 2026-09-02

### Fixed
- **A failed shape capture now says which KashFlow call failed and what it returned**, instead of a bare `Request failed with status code 400`. The `POST /debug/shape` handler now folds the axios request method/URL and the response body into the message the debug page shows — e.g. `Request failed with status code 400 (GET /vat/settings → 400): {"Error":"…"}` — and logs the same `url`, `status` and `body`. That makes an unverified endpoint self-diagnosing rather than opaque; the failing URL was already in the container logs via the client's error interceptor, but the page swallowed it.

## [0.14.0] - 2026-09-02

### Added
- **The bulk payment record can now be shape-sampled, to pin down the response shape hcs-app's new bulk-payment feature reads back.** hcs-app builds `BulkPayment_Create` (`POST /purchases/bulk/payments`) from KashFlow's incomplete Swagger, and guesses which response field carries the new bulk-payment number. The sampler cannot exercise Create — it is a write that would book a real payment — so it samples the **read** side instead: a new read-only client method `bulkPayments.get(objectType, number)` (`GET /{objectType}/bulk/payments/{number}`, BulkPayment_Get) and a `bulkPayments` shape entry.

  Bulk payments have no list endpoint and a number only exists on a purchase settled by one, so the sampler resolves a `PaymentLines.BulkPaymentNumber` from a purchase — fetching detail for up to 25 paid candidates — then GETs that one payment. It returns nothing until a bulk payment actually exists to sample, so the first real payment hcs-app books (whose create response hcs-app already logs) is what makes this capturable. Create/Update/Delete stay absent from the client — this is read-only, like the rest of it.

## [0.13.0] - 2026-09-02

### Added
- **Three more entities can now be shape-sampled, so the debug page covers anything we might need to see the shape of.** 0.12.0 wired up the ten entities the client could already reach; this adds the ones that needed new **read-only** client methods, in the same read-only spirit as the rest of the client:
  - `bankFeeds` — `GET /bankfeeds` and `GET /bankfeeds/{id}`. Its response shape is undocumented in KashFlow's Swagger, which is exactly what this sampler is for; the detail key is a best guess and is skipped if absent.
  - `vatSettings` — `GET /vat/settings`, the detailed VAT settings singleton (FRS nominals, cash accounting, MOSS, lock-transaction). Not a collection, so `list` returns the object and `buildShapeReport` shapes it directly.
  - `notes` — object-scoped (`GET /{objectType}/{objectNumber}/notes`), so there is no top-level collection. The sampler walks the first 25 purchases and shapes the first one that actually carries notes; most carry none and an empty sample shapes nothing.

  What stays out, and why: `withholding-tax` has no read endpoint (POST-only), so there is no response to shape; the reconciliation and transaction *mutation* endpoints remain absent from the client entirely (some DELETE the source bank transaction on success); and KashFlow's operational/config tags (Dashboard, Dropbox, GoCardless, Branding, SSO, ViaPost and the like) are not data we sync or document. This change only samples reads.

## [0.12.0] - 2026-09-02

### Added
- **The debug page's Response Shapes sampler now reaches every list-able KashFlow endpoint the client supports.** It offered ten entities while the client exposes twenty, so half the API surface could not be sampled to feed hcs-app's `apiDocsConfig.js`. Added `bankTransactions`, `journals`, `products`, `purchaseOrders`, `vatReturns`, `currencies`, `quoteCategories`, `purchaseOrderCategories`, `countries` and `accountingPeriods` to `SHAPE_ENDPOINTS` — the single map the debug dropdown, the `POST /debug/shape` route and the `npm run shapes` CLI all read, so no other wiring changes.

  `bankTransactions` mirrors the existing account-scoped `bankReconciliations` entry: the list resolves the first bank account that actually has rows (an empty sample shapes nothing), and the detail fetch recovers the account id the same way, since it is absent from the payload. The four list-only reference collections carry no detail fetch.

  Two things stay out on purpose. `notes` is not a top-level collection — it needs an `objectType`/`objectNumber` context — so it does not fit the sample-a-list model. The reconciliation and transaction *mutation* endpoints remain absent from the client entirely (some DELETE the source bank transaction on success); this change only samples reads.

## [0.11.4] - 2026-08-18

The 0.11.3 fix covered bank transactions, which are fetched per account and are allowed to fail one account at a time. But every *other* list is fetched through `listOrEmpty`, which catches a failure and returns `[]` — indistinguishable from KashFlow genuinely holding nothing. On 2026-08-18 the 06:07 cron posted `bankAccounts 9 → 0 (-9)`, `bankReconciliations 1 → 0 (-1)` and `vatReturns 40 → 0 (-40)`, then restored them at 08:06 and 09:05. Nothing was deleted at any point: `upsertSimpleList` no-ops on empty rows, and only bank transactions have a sweep. The three list fetches had simply failed and recovered.

### Fixed
- **A failed list fetch is now distinguished from an empty result, and no longer reported as a drop to zero.** `listOrEmpty` records the count-key of each fetch that fails into a `failedFetches` set; `run()` returns it, and the server carries the previous run's count forward for those collections before counts feed change reporting, Discord and history. So a transient failure reports no delta — and because the carried value is what gets persisted, the collection's recovery on the next run does not fire a mirror-image phantom jump either. Extracted as the pure, unit-tested helper `carryForwardFailedCounts`.
- **A failed `bankAccounts` fetch no longer zeroes its dependent phases silently.** Bank transactions and reconciliations are fetched per account and both phases are gated on a non-empty `bankAccounts` list, so when that list fails they never run and their counts read 0 for reasons unrelated to KashFlow's data. Both are now marked failed alongside `bankAccounts` so their counts are carried forward too — matching the exact 06:07 → 08:06 pattern observed.

No extra retry layer was added: the KashFlow client already retries the server-side SQL timeout for every request (four attempts since 0.11.3), and blanket-retrying unknown errors would risk masking genuine ones. The carry-forward makes any residual transient failure non-alarming and non-destructive, which is the actual goal.

## [0.11.3] - 2026-08-16

A partial run reported itself as a clean one. On 2026-08-16 the 01:00 sync posted an emerald **Completed** embed reading `bankTransactions 13955 → 5522 (-8433)`, then `+8433` at 02:00. Nothing was deleted at any point — the collection held 13,955 live rows throughout — but the only place that said so was a `warn` line in the container log.

### Fixed
- **`counts.bankTransactions` is now the stored count, not the fetch tally.** Every other entry in `counts` is a fetch tally harmlessly, because those fetches are all-or-nothing for the run. Bank transactions are fetched per account and a single account is *allowed* to fail, so the tally drops by that account's entire ledger while the collection is untouched — and `summariseRunChanges` diffs consecutive runs' counts, turning a skipped account into a phantom deletion and its recovery into a phantom insertion. The per-run fetch tally is kept as `bankTransactionsFetched`, excluded from change reporting like `bankTransactionsSoftDeleted`.

- **A skipped account now alerts, in red.** `run()` returns `partial.bankTransactions` naming the accounts it could not read; the run resolves as before, since one bad account must not abort the other twenty entities. The alert is a distinct **Completed with warnings** embed that names the accounts and states plainly that their stored transactions are unchanged — the obvious reading of a bank alert is that rows vanished, and they cannot have: the soft-delete sweep only runs after a successful, non-empty fetch. The run log records `warn` rather than `success`.

### Changed
- **The KashFlow SQL-timeout retry goes to four attempts** (2s/8s/20s/45s, was two at 2s/8s). Measured over three days of logs: 25 of these timeouts fired and 23 cleared on the first or second retry, but the 2 that exhausted the pair were both on account 611594 and both on the 01:00 run — they cluster 00:00–03:00, when KashFlow's database is evidently busiest. Each attempt costs ~30s server-side, so the worst case is ~3 minutes on one account against an hourly cron. Note this is *not* covered by `HTTP_TIMEOUT_MS` and never will be: the request completes promptly, carrying a server-side failure as a 400.

`listAll` remains all-or-nothing across pages, and that is deliberate rather than wasteful — see the comment on it. A partial page list feeds `sweepMissingBankTransactions`, which would present thousands of real rows as deleted from KashFlow.

## [0.11.2] - 2026-08-06

Both fixes here come from the same root cause: KashFlow paginates account 611594's ~8,400 transactions over ~40 requests and the order is not stable between fetches. What survived the 0.11.0 re-key was not the transfer bug returning — it was this.

### Fixed
- **A bank transaction is no longer soft-deleted on a single absence.** The sweep only ever ran after a successful, non-empty fetch, and both guards still hold — but neither covers a *partial* fetch, which throws nothing and comes back non-empty. Rows have simply gone missing between pages: `6717455` and `6717590` were soft-deleted at 10:00 on 2026-08-06 and returned an hour later, so for that hour two real ledger lines were excluded from `/bank` by hcs-app's `LIVE_BANK_LINE` filter while KashFlow still held them.

  Absence is now corroborated before it counts. `missingSince` records the first run that fails to see a row, and only a row still missing after `BANK_SWEEP_GRACE_MS` (default 2h ⇒ two consecutive hourly runs) is soft-deleted. The window is measured in **time, not runs**, so two manual runs a minute apart cannot corroborate each other. Set it to `0` for the previous delete-on-first-absence behaviour. Rows that reappear have the timer cleared — including rows already soft-deleted, whose stale timer would otherwise turn the next missed page into an instant re-deletion.

  The sweep moved out of the middle of `run()` into an exported `sweepMissingBankTransactions()`, because a guard nobody can call is a guard nobody can test.

- **`Balance` no longer churns the whole collection.** KashFlow's running balance is computed per request, and it sorts by `Date` with no tiebreak — so rows sharing a date come back in a different order each fetch and their balances are **permuted among them**. On 2026-08-06 that rewrote 196 rows across 79 documents in seven hours, every batch reporting "data changed" to Discord and writing to `audit_log`, while not one accounting fact had moved. The audit trail shows the same document cycling between the same handful of values hour after hour.

  `syncConfig.volatileFields` marks such a field. It is excluded from `_kfHash` **and** only rewritten when the hash moves — both halves are needed, since a field left out of the hash but still `$set` unconditionally changes the document anyway, and `modifiedCount` counts the write, not the hash. `bankTransaction.Balance` is the only field so marked. Nothing reads it: hcs-schemas declares it list-only and server-computed, and reconciliation works from `PaidIn`/`PaidOut` plus the account-level `BankBalance`.

  Volatile fields are also skipped in audit diffing, via `pipeline._rawVolatile`. `deepDiff` walks the union of the stored document's keys and the incoming payload's, so a field merely omitted from `_rawSet` would be reported `removed` on every run — the same noise wearing a different hat.

### Changed
- `BANK_SWEEP_GRACE_MS` (default `7200000`) added to config.
- `banktransactions` gains a sync-owned `missingSince` field, declared in hcs-sync rather than the shared schema because hcs-app never reads it. It is in `SYNC_INTERNAL_FIELDS`, so it reaches neither payload flattening nor audit diffs.

### Migration
No schema release required — `requiredSchemasVersion` stays **3.0.0** and hcs-app is unaffected.

**Expect one large run on first deploy.** Removing `Balance` from the hash changes every stored `_kfHash`, so the first sync after this ships rewrites all ~13,900 bank transactions once and reports it as a data change. Runs after that should report `0 modified` on a quiet hour. If they do not, the remaining churn is real.

## [0.11.1] - 2026-08-06

### Fixed
- **KashFlow's own SQL timeout is now retried instead of aborting an account for the whole run.** The API returns `{ Error: "-2146232060", Message: "Execution Timeout Expired. …" }` with HTTP **400** — a .NET `SqlException` surfaced verbatim. It is entirely server-side, so `HTTP_TIMEOUT_MS` does not cover it and never will: the request completes promptly, carrying a failure.

  It hits account 611594 (~8,400 transactions over ~40 paginated requests) roughly nightly, and one bad page aborted that account for the entire run — 8,413 rows silently absent from the fetch, the account an hour stale, and a Discord alert reading `13873 → 5460 (-8413)` as though the data had been deleted. Observed twice in two days, including the first run after 0.11.0 deployed.

  Two backed-off retries (2s, 8s) — not immediate, since the timeout means KashFlow's database is already struggling. Matched on the **numeric** error code, not the message prose, so a genuine 400 still fails fast.

  The soft-delete guard was never at risk here and still is not: a failed fetch skips the sweep, which is why no history was lost on any of these occasions.

### Added
- **`scripts/check-schemas-version.js`, run in CI before the build.** `@cappytech/hcs-schemas` is a git dependency, so `npm ci` installs the commit pinned in `package-lock.json` and merging schemas to its default branch changes nothing here. That step has now been missed twice — 0.10.0 shipped against schemas 2.0.0, and 0.11.0/hcs-app 6.21.0 were merged before their lockfile updates landed, publishing images pinned to 2.1.0 whose `bankTransaction` still declared the unique index on `Id` alone that those releases exist to replace. Documenting the three-step deploy prevented neither. The check compares the installed version against `requiredSchemasVersion` in package.json and fails the build with the exact fix command. It runs **before** the image is built, because the box deploys from `:latest`.

## [0.11.0] - 2026-08-05

Requires **hcs-schemas 3.0.0**. Stores both halves of an internal transfer, which the mirror has been silently merging since bank transactions were first synced.

### Fixed
- **Both halves of an internal transfer are now stored.** KashFlow returns a transfer between two company accounts in **both** accounts' transaction feeds, each rendered from that account's point of view: `PaidIn`/`PaidOut` swapped, `Balance` being that account's running balance, `Type` naming the *other* account, `TransactionType` 0 vs 6. The per-account fan-out keyed the upsert on `Id` alone, and `banktransactions` had a unique index on `Id`, so the two renderings collapsed into one document and each feed overwrote the other's version on every run.

  On the live mirror: **422 documents rewritten twice per hourly sync** — 844 modifications that could never converge, because each write invalidated the other's `_kfHash`. Accounts are synced in the order KashFlow lists them, so the main trading account (611594) wrote first and a counterparty account always wrote last: **483 lines fetched under 611594 were stored under some other account**, absent from its ledger entirely, leaving the account with the largest outstanding balance unable to reconcile. hcs-app's `bankTransferService` — written specifically to pair the two halves of a transfer — was looking for halves this merge had already destroyed, which is why it found 22 candidate pairs instead of a few hundred.

  Rows are now stamped with the account whose feed returned them and keyed on `(AccountId, Id)`. **KashFlow's own `AccountId` could not carry this**: it is identical in both feeds — it names the account the transaction was entered against, and for 105 rows here it is not even one of the nine accounts KashFlow lists. Only the feed identifies the ledger a line belongs to.

  The soft-delete sweep's `{ AccountId: accountId, Id: { $nin: seen } }` filter becomes correctly scoped as a consequence, rather than accidentally correct because there was only ever one document per `Id`.

### Changed
- `upsertSimpleList()` takes an optional `scope` merged into every filter, making the effective key a composite. Bank transactions are the only caller; everything else is unaffected.
- **Index migration, applied automatically on connect.** The legacy unique `Id_1` is downgraded to a non-unique secondary index and a unique `{ AccountId: 1, Id: 1 }` is created. This runs at startup, before any sync writes, because the second half of every pair would otherwise fail with a duplicate key error. `Id` stays indexed — it identifies the *transfer*, not the ledger line.

### Added
- `tests/bankReconciliation.test.js` — the two renderings of one transfer must hash differently (indistinguishable halves are what let them merge), one rendering must hash identically across runs (or the churn returns in a new form), and the source must both stamp `AccountId` from the loop and scope the filter to it. Those two travel together: stamping without scoping still merges the halves; scoping without stamping leaves the hash oscillating.

### Migration
Deploy **after** hcs-app has backfilled `bankAccountId` onto `bankmatches` and `statementlines`. Those hold a bare numeric `bankTransactionId`, which stops being unique the moment this release runs. The backfill is unambiguous only while one document per `Id` still exists.

## [0.10.3] - 2026-08-05

Fixes a second login-page failure with the same shape as 0.10.2's — something the layout loads unconditionally breaking the page it loads on — and stops the run summary and Discord alert under-reporting what a sync changed.

### Fixed
- **`POST /login` failed with "Invalid CSRF token" on a fresh session.** The CSRF secret is minted by any request that arrives without the cookie, and `/static` was mounted *behind* that middleware. A browser fetches `<link rel="manifest">` **without credentials** unless it carries `crossorigin="use-credentials"`, which `layout.ejs` does not set. So `GET /login` minted secret A and rendered the form with `token(A)`; the manifest fetch that followed arrived with no cookie, minted secret B, and its `Set-Cookie` overwrote A; the submitted form still held `token(A)` and failed verification against B. The message was *Invalid* rather than *Missing* precisely because both halves were present — they were just from different generations. This hit any login where the cookie was absent or expired, i.e. every fresh one. `/static` is now mounted **ahead** of the CSRF middleware, so an asset fetch can never mint or overwrite the secret; only responses that can actually carry a token issue one. The verify middleware already skips `GET`/`HEAD`/`OPTIONS`, so static loses no protection.
- **The run summary and Discord alert reported one changed collection when six had changed.** The list of collections to report was hardcoded — and duplicated in both places — as `['customers','suppliers','projects','nominals','vatRates','invoices','quotes','purchases']`, while `sync/run.js` returns **21**. `bankTransactions`, `bankAccounts`, `bankReconciliations`, `journals`, `countries`, `vatReturns`, `accountingPeriods`, `currencies` and the two category collections could never be reported whatever happened to them. Run `40d1f72a` added 17 bank transactions (13,849 → 13,866) and it was structurally invisible.
- **In-place modifications never counted as a change at all.** The test was `if (before === after) return;`, so a collection whose document count is unchanged reported nothing however many documents were rewritten. That silenced 8,690 modified bank transactions in that one run, plus modifications to `suppliers`, `vatReturns`, `bankAccounts` and `projects`. Count deltas and Mongo write stats are now both consulted; either alone under-reports.
- **`meta` was dropped twice over** — absent from `ChangeSchema` *and* from `recordChange`'s explicit field whitelist — so per-collection upserted/modified counts would have been silently discarded on the way to the database.

### Changed
- One `summariseRunChanges()` helper now backs both the run summary and the Discord alert, deriving collections from what the sync actually returns rather than a hardcoded subset. `bankTransactionsSoftDeleted` is excluded — it is a sub-tally of `bankTransactions`, not a collection in its own right. Results sort by write volume so Discord's 25-field cap keeps the significant ones, with a `+N more` overflow field and a `Totals` field. No-op runs stay silent, so a frequent cron does not become noisy.

### Added
- `tests/server.test.js` — `/static/*` must return no `Set-Cookie` (fails against the unfixed middleware order), and six cases on `summariseRunChanges` built from the real counts of run `40d1f72a`: collections outside the old hardcoded list are reported, modifications are reported when the count did not change, unchanged collections are omitted, the soft-delete tally is omitted, ordering is by write volume, and a genuine no-op stays silent.

### Known issues
- **~421 bank transactions are written twice per run and flip-flop between two representations.** An inter-account transfer appears in *both* accounts' feeds under the same transaction `Id`, presented from each account's own side, and `sync/run.js` upserts with `keyFields: ['Id']` — so the two views collide on one document and whichever account is fetched last wins. The two writes are exact inverses: `PaidIn`/`PaidOut` swap, `Balance` is the other account's running balance, and `Type` names the other account. Consequences: `/bank` sees an arbitrary side of every inter-account transfer, and this accounts for ~549,000 of the 702,797 rows in `audit_log`. The fix is a composite key mirroring the `ReconKey` (`"<AccountId>:<Id>"`) that `bankReconciliations` already uses for exactly this reason, but it is a keying and data migration affecting `bankmatches` and the `LIVE_BANK_LINE` filter, so it is deliberately **not** in this release.
- Not a defect, for the avoidance of doubt: a run that adds backdated transactions rewrites the running `Balance` of every later transaction, which is why one run showed 8,269 documents modified with `Balance` as the only changed field. Now that reporting is fixed this is visible as a normal event.

## [0.10.2] - 2026-08-05

Fixes a reload loop that made the login page impossible to use — a regression introduced by 0.10.1's own fix.

### Fixed
- **The login page reloaded itself ~6 times a second and could not be typed into.** 0.10.1 taught the dashboard poller to stop on a `401` from `/status` and `window.location.reload()` once, so an expired session lands the user on the login page. But `layout.ejs` loads `/static/app.js` on *every* page, including `/login` — and on the login page a `401` from `/status` is not an expired session, it is the normal resting state. So the poller fired immediately on load, got its `401`, and reloaded; the fresh page re-ran `app.js`, which polled, got `401`, and reloaded again. The `stopped` flag guards one page's timer but does not survive the reload it triggers, so nothing broke the cycle. Because `poll()` runs at load rather than after `POLL_MS`, each iteration took ~170ms rather than a second. Observed in production: 333 full login-page loads in 90 seconds from one browser, and not a single `POST /login` — the reload discarded the form before anyone could submit it.
- **`poll()` now starts only when the dashboard is actually on the page**, gated on `#status-badge`, the element `renderStatus` writes to. The 401-reload branch is correct behaviour for a dashboard whose session expired and wrong everywhere else; the gate is what makes the distinction. Everything 0.10.1 fixed still holds — this narrows where the poller runs, it does not revert the backoff, the `Accept: application/json` header or `redirect: 'manual'`.

### Added
- `tests/server.test.js` — both halves of that gate, since it is a load-bearing invariant split across a template and a script that cannot see each other: the login page must carry `/static/app.js` but **not** `status-badge`, and the dashboard must carry `status-badge`. Without the second test the gate could be silently disabled everywhere, and the status panel would just stop updating with nothing logged.

## [0.10.1] - 2026-08-04

Stops an open dashboard tab hammering the server once a second, forever, after its session expires.

### Fixed
- **The dashboard poller re-requested the login page every second, indefinitely.** `poll()` fetches `/status` on a 1s timer. When the SSO cookie expires the auth guard 302s that request to `/login?next=/status` — and `fetch()` follows redirects by default, so the poller received the login *page*: HTTP 200, `r.ok` true, HTML body. `r.json()` then threw, the throw landed in an empty `catch {}`, and the next poll was scheduled 1000ms later. Nothing in that loop could ever break it, so a tab left open on an expired session kept up a sustained 1 req/s against the server until someone closed it. Observed in production: ~3,300 requests in a single overnight stretch from one browser tab, all of them serving a full login page to a caller that wanted JSON.
- **The auth guard now answers JSON callers with `401` instead of redirecting them.** A redirect to an HTML page is unusable to a `fetch()` caller — it cannot tell the login page apart from a real response without parsing the body. `/status`, `/logs.json` and `/dedup/status` always get JSON, as does any request that sets `X-Requested-With: XMLHttpRequest` or asks for `application/json` without `text/html`. Browser navigations are unaffected and still redirect: they send `Accept: text/html,…,*/*`, and an expired session must land the user on the login page, not on raw JSON.
- **The poller no longer retries at a fixed 1s after a failure.** A failed or non-OK poll now backs off, doubling to a 30s ceiling and resetting on the next success, so an unreachable server does not get a steady 1/s stream from every open tab.

### Changed
- The poller sends `Accept: application/json` and `redirect: 'manual'`, and stops on `401`/`opaqueredirect` — reloading once so the user gets the login page instead of a tab that silently stops updating. `redirect: 'manual'` means the client stops looping even against a server that still redirects.

### Added
- `tests/server.test.js` — six cases on the auth guard: `/status`, `/logs.json` and `/dedup/status` unauthenticated return 401 JSON carrying the login path, an explicit JSON `Accept` and an `XMLHttpRequest` header both return 401, and a browser-style `Accept` still returns a 302 to `/login`. Five fail against the unfixed guard.

## [0.10.0] - 2026-08-04

Groundwork for bank reconciliation in hcs-app. Everything here is read-only
against KashFlow.

### Fixed
- **`syncConfig.transform` was never applied.** It was declared per model but only ever invoked by one hand-written line in the purchase detail fanout, so declaring a transform on any other model silently did nothing. It now runs inside `buildUpsertUpdate`, the single choke point every upsert passes through, and the redundant explicit call is gone. This is load-bearing rather than tidy-up: upserts go out through the native driver with every value wrapped in `$literal`, so Mongoose casting never runs and a `Date` field declaration alone stores whatever string KashFlow sent. A throwing transform is logged and the raw payload written, so one malformed row cannot abort a batch.
- **`bankTransaction.Date` was stored as a string.** The schema had declared it a `Date` since the collection existed while all 13,429 rows on disk held `"2022-03-31 12:00:00"`, which no date-range query can serve — `$gte` against a `Date` matches none of them. Now coerced via `prepareBankTransactionForUpsert`. Invoice header and payment-line dates get the same treatment (`prepareInvoiceForUpsert`), mirroring what purchases already had.
- **`mongoDetails` was overwritten once per account** in `upsertSimpleList`. The bank fan-outs call it per account, so a plain assignment left only the last account's captured filters. Reporting only.
- **Compound index creation was not idempotent.** Supplying explicit index names collided with the ones Mongoose `autoIndex` had already created under the driver's defaults, logging a conflict on every run. The names are now derived, and options match what the schema declares.

### Added
- **Bank reconciliations synced** (`bankreconciliations`), read-only, via a per-account fan-out alongside the existing bank-transaction loop. KashFlow's own reconciliation state is the only way to compare our reconciliation against theirs, and its `StartBalance`/`EndBalance` give free anchors for period sign-off. Fetched with `excludetransactions=true`: the per-reconciliation transaction array duplicates `banktransactions`, and pulling it hourly would be a lot of I/O for data already held. Note there is exactly **one** reconciliation in the live account — KashFlow's own reconciliation feature has effectively never been used here.
- **Soft-delete for bank transactions KashFlow no longer returns.** The mirror kept them forever; two such rows exist in the live data, last synced 9–10 July, sitting beside 13,427 that update normally on the same active account. Not cosmetic for reconciliation — a phantom line appears on hcs-app's worklist looking perfectly reconcilable and can be matched against a document it never paid for. The guards matter more than the feature: the sweep sits inside the same `try` as the fetch so a throw skips it, and the existing `if (!txs?.length) continue` rules out an empty response. Sweeping after a failed or empty fetch would mark an entire account's history deleted. Reappearance self-heals, because `buildUpsertUpdate` already writes `deletedAt: null` on every upsert. Accounts KashFlow does not return are never swept.
- **GET-only `bankReconciliations` client resource.** Deliberately no wrapper for the reconciliation create/update/delete endpoints, nor for `PUT /bankaccounts/{id}/transactionlist` or `POST /bankaccounts/assign-transaction-to-new-entity` — the last two **delete the source bank transaction** on success. hcs-app reconciles locally and never writes back; their absence from the client is the enforcement mechanism.
- Shape capture for reconciliations, resolving an account that actually has some (most have none, and an empty sample shapes nothing).
- Compound indexes for the reconciliation query paths on `banktransactions`, `invoices`, `purchases` and `bankreconciliations`.

### Notes
- Requires `@cappytech/hcs-schemas` ≥ 2.1.0 for the `bankReconciliation` entity. That dependency is a **branch tip**, not a version range, so a push to its `main` changes what the next image build installs here.
- Verified against a copy of the live database: 13,427 of 13,429 bank dates coerced (the two exceptions being the rows KashFlow had deleted), all 1,670 invoice payment-line dates converted, collection counts otherwise unchanged, and both reconciliation query paths index-served.

## [0.9.0] - 2026-07-23

### Changed
- **Repo is now 100% ESM.** The application source was already `"type": "module"`; the last remaining CommonJS file, `tailwind.config.js`, now uses `import`/`export default`. Verified with `npm run build:css` and the full vitest suite. Ready for `@cappytech/hcs-schemas` 2.0.0 (ESM) — the existing default import keeps working unchanged.

## [0.8.0] - 2026-07-23

### Added
- **Discord alerts for sync runs.** When `DISCORD_WEBHOOK_URL` is set, a run posts a colour-coded Discord embed on **failure** (always) and on **success that changed data** — per-entity count deltas (e.g. `invoices 10 → 13 (+3)`) and/or Mongo upserts. No-op successful runs stay silent, so a frequent cron doesn't spam the channel. The sender (`src/util/discord.js`) mirrors the host backup-alert scripts: emerald/red embeds, host in the footer, a custom `User-Agent` (Discord 403s some defaults), and one retry on HTTP 429 honouring `Retry-After`. It never throws or blocks a run — a Discord hiccup can't fail or delay a sync. Point it at a dedicated #sync-alerts webhook, separate from the backup webhook; leave `DISCORD_WEBHOOK_URL` unset to disable.

## [0.7.2] - 2026-07-10

### Fixed
- **`SupplierId` backfilled on purchase details.** KashFlow stopped including `SupplierId` in purchase responses (~May 2026; `SupplierCode` remains), leaving every purchase synced since without it — hcs-app's CIS dashboard and returns join purchases to suppliers on that field. The purchase detail phase now resolves `SupplierCode` → supplier `Id` via the suppliers list and fills the missing field; the run summary logs how many were backfilled. Existing documents heal on their next detail sync.

## [0.7.1] - 2026-07-10

### Fixed
- **Unpaid purchases were stamped with a CIS tax period from their issue date.** `preparePurchaseForUpsert` fell back to `IssuedDate` when no payment date existed, so unpaid invoices carried a `TaxYear`/`TaxMonth` stamp and were treated as paid by hcs-app's CIS dashboard (e.g. ~74 of tax month 3's 213 stamped purchases had no payment in the period). The stamp is now derived from payments only — earliest `PaymentLines` date, then `PaidDate` — and is written as explicit `null` when the purchase is unpaid, so stale issue-date stamps are cleared on the next sync run. CIS reports payments in the month they were made; an issue date must never place an invoice in a return.
- **Tax-period stamping picked the first payment line in array order and ignored `Date`-only lines.** It now selects the earliest payment across all lines and falls back to a line's `Date` when `PayDate` is missing (previously such lines fell through to the issue date).

## [0.7.0] - 2026-07-09

### Added
- **Ten new KashFlow entities are now synced**, extending 1-1 API parity (requires `@cappytech/hcs-schemas` 1.1.0):
  - **List-phase entities** (`upsert:lists`, best-effort — a failed fetch logs a warning and never breaks the run): `journals`, `products`, `purchaseorders`, `quotecategories`, `purchaseordercategories`, `currencies`, `countries`, `accountingperiods`, `vatreturns`.
  - **Bank transactions** (`banktransactions`): fetched per bank account via `GET /bankaccounts/{accountId}/transactions` in a new `banktransactions:fetch` stage after the list phase; a failing account is skipped with a warning.
  - New KashFlow client namespaces: `bankTransactions`, `journals`, `products`, `purchaseOrders`, `quoteCategories`, `purchaseOrderCategories`, `currencies`, `countries`, `accountingPeriods`, `vatReturns` (full CRUD where the API supports it).
  - Managed indexes for all new collections (unique `Id` — or `Number` for the two category collections — plus secondary `Number`/`Code` where applicable).
  - Manual **Pull & Sync / Debug** now also supports `journal`, `product`, `purchaseorder`, and `vatreturn` entity types.
  - All new entity counts included in the fetched-lists log and the final run summary.
  - New generic `upsertSimpleList` helper in `run.js` replaces the copy-pasted per-entity upsert blocks for the new entities.

## [0.6.0] - 2026-07-08

### Added
- **Bank accounts are now synced from KashFlow.** New `bankaccounts` collection populated in the `upsert:lists` phase alongside nominals and VAT rates, from `GET /bankaccounts` (archived accounts included so historical `PaymentLines.AccountId` values always resolve). New `BankAccount` model built from `@cappytech/hcs-schemas` 1.0.2, managed indexes (unique `Id`, secondary `Code`), and fetch counts in the run summary. Consumed by hcs-app's subcontractor draft page for a named payment-account selector.
- **KashFlow response-shape capture — because KashFlow's Swagger is incomplete.** New "Response Shapes" section on the Debug page (`POST /debug/shape`, admin + rate-limited): pick an entity, sample the live list + detail responses, and get an inferred field table (dotted/`[]` paths, type unions like `integer|null`, optional-field detection from sample presence, date-time string detection, truncated examples) in the same style as hcs-app's `apiDocsConfig.js` fields, with a Copy JSON button. The same capture runs headless via `npm run shapes` (writes `shapes/*.json`, gitignored; per-entity filter: `npm run shapes -- purchases bankAccounts`). Purchases sampling prefers a paid purchase so `PaymentLines` appears in the shape. Core in `src/sync/shapes.js` + `src/util/shape.js`.

## [0.5.5] - 2026-07-03

### Fixed
- **Stale PascalCase `DeletedAt` values persisted after records became active again.** The KashFlow API only includes `DeletedAt` in its response when a record is genuinely voided/deleted; for active records the field is simply absent. Because the upsert pipeline only wrote fields present in the KashFlow payload, a stale `DeletedAt` stored in MongoDB from an earlier deletion was never cleared when the record became active again. `DeletedAt: null` is now placed **before** the payload spread in `buildUpsertUpdate` so it acts as a default for active records (where KashFlow omits the field), while a genuinely-deleted record's `DeletedAt` from the KashFlow payload still overrides it via the spread.

## [0.5.4] - 2026-07-03

### Fixed
- **Run Sync / Dedup buttons did nothing when clicked — CSP violation.** The dashboard buttons used inline `onclick` attributes (`onclick="openModal(…)"`) which are blocked by the `script-src-attr: 'none'` CSP directive. All inline event handlers across `index.ejs` and `run.ejs` have been replaced with `data-modal-open`, `data-modal-close`, `data-auto-submit`, and `data-pull-entity-type/id` attributes. The `data-modal-open/close` handler in `ui-helpers.js` now delegates to `window.openModal`/`window.closeModal` (defined in `app.js`) so the full backdrop/aria behaviour is preserved. The `data-auto-submit` handler submits the enclosing form on `change`. Manual Pull buttons on the run-details page use `data-pull-entity-*` attributes handled by `app.js` event delegation.
- **16,753 soft-deleted records invisible to hcs-app.** Legacy sync runs had set a `deletedAt` timestamp on purchase, invoice, supplier, project, and quote documents. Because `deletedAt` was in Project's `protectedFields` (and not explicitly cleared for other models) the regular sync never restored these records — hcs-app filters on `deletedAt: null` and treated them as deleted. The upsert pipeline in `buildUpsertUpdate` now unconditionally sets `deletedAt: null` for every entity fetched from KashFlow, and `deletedAt` has been removed from Project's `protectedFields`. The first sync after this change will restore all affected records.

## [0.5.3] - 2026-07-03

### Changed
- **Local dev login without hcs-app.** Login previously always required the hcs-app SSO backend (`HCS_SYNC_API_KEY` + `HCS_SSO_JWT_SECRET`), so local dev failed with "Login service is not configured". Outside production, when `HCS_SYNC_API_KEY` is unset, POST /login now signs a local admin session itself (any username/password), using an ephemeral per-process JWT secret when `HCS_SSO_JWT_SECRET` is absent — sessions die with the process. Production is unchanged: with `NODE_ENV=production` the bypass never activates and a missing API key still errors.
- **Turnstile CAPTCHA is skipped automatically outside production.** Local dev has no Cloudflare keys, so every login failed with "CAPTCHA token missing" unless `SKIP_TURNSTILE=true` was set manually. The bypass now also activates when `NODE_ENV !== 'production'`; production behaviour is unchanged (the Docker image sets `NODE_ENV=production`), and the login-page banner states which condition triggered the bypass.

### Fixed
- **Footer commit SHA was blank in deployed images.** The footer and `APP_BUILD` already support showing `branch@commit`, but the Docker image has no `.git` to fall back on and neither the Dockerfile nor CI supplied the commit — the same gap hcs-app fixed in 6.6.10. The Dockerfile now takes `GIT_COMMIT`/`GIT_BRANCH` build args (exported as env) and CI passes `SHORT_SHA` and the branch name. For parity with hcs-app, the footer's `branch@commit` is now a link to the commit on GitHub (repo URL overridable via `GIT_REPO_URL`).

## [0.5.2] - 2026-07-03

### Added
- **Debug page "All fields" now shows full key/value pairs.** The collapsed expander listed only field names, hiding the values needed to diagnose issues (e.g. whether `deletedAt` is set). It now renders every field with its value — objects/arrays as truncated JSON, HTML-escaped — in a scrollable table, for both the MongoDB and KashFlow cards.
- **Debug page now surfaces the soft-delete flag.** The MongoDB card shows `deletedAt` (previously only its name appeared in the collapsed field list, hiding whether it was set), and the diagnosis reports `SOFT_DELETED` when the flag is set plus `SOFT_DELETE_MISMATCH` when the entity simultaneously exists in KashFlow. Legacy `deletedAt` values (from the removed unseen-document soft-delete feature) are invisible to the dashboard but cause downstream apps like hcs-app — which filter on `deletedAt: null` — to treat live purchases as deleted (e.g. false "Stale KashFlow Links" on the hcs-app documents overview).

### Fixed
- **Pull & Sync now clears `deletedAt`.** KashFlow returning the entity is proof it exists, but the upsert never touched the legacy soft-delete flag, so a stuck `deletedAt` survived every re-sync and could not be cleared by any current code path.

## [0.5.1] - 2026-06-25

### Changed
- **Rewrote `README.md`** into a full project overview, replacing the stale Basic-Auth/`METRICS_AUTH` documentation that no longer matches the code. Added Tech Stack, App Structure, application lifecycle, a 10-feature walkthrough (Dev / User / Business Owner perspectives), a current route table (SSO cookie auth, Turnstile, CSRF, `POST /api/pull` machine API), and split Development vs Production deployment instructions.

## [0.5.0] - 2026-06-25

### Added
- **Machine-to-machine `POST /api/pull`**: key-authenticated equivalent of the dashboard's "Pull & Sync" button, so other services (hcs-app) can refresh a single KashFlow entity into the shared REST namespace on demand. Auth is the shared `HCS_SYNC_API_KEY` sent as the `X-Sync-Api-Key` header (the same secret as the SSO token handshake). Body is `{ entityType, entityId }`. The endpoint is exempted from the SSO-cookie guard and CSRF (it is protected by the API key instead) and rate-limited via the existing `pullLimiter`.

## [0.4.7] - 2026-06-22

### Changed
- **.env.example**: documented all previously undocumented environment variables found in application code. Added a Tailscale section (`TS_AUTHKEY`, `TS_HOSTNAME`), logging variables (`LOG_LEVEL`, `PINO_PRETTY`, `RUN_LOG_MAX_ENTRIES`), and `DETAIL_CONCURRENCY`.

## [0.4.6] - 2026-06-22

### Added
- **Tailscale integration**: `tailscaled` (userspace networking) is now baked into the production image via `docker-entrypoint.sh`. If `TS_AUTHKEY` is set, the container authenticates to the tailnet on startup and accepts routes. If absent the entrypoint is a no-op.
- **docker-compose.yml**: added a `tailscale` sidecar service (`tailscale/tailscale:latest`, userspace networking). The `hcs-sync` container joins the sidecar's network namespace via `network_mode: service:tailscale`, routing all outbound traffic through Tailscale. The `tailscale_state` volume persists authentication state across restarts. Note: Caddyfile upstream must reference `tailscale:3000` rather than `hcs-sync:3000`.
- **CI (`.github/workflows/ci.yml`)**: added optional `tailscale` workflow dispatch input (boolean, default `false`). When enabled, the runner joins the tailnet via the `tailscale/github-action@v3` step using OAuth credentials (`TS_OAUTH_CLIENT_ID`, `TS_OAUTH_CLIENT_SECRET`) tagged `tag:ci-hcs-sync`, allowing builds to reach internal services.

## [0.4.5] - 2026-06-22

### Fixed
- **Dockerfile**: removed `# syntax=docker/dockerfile:1` directive. BuildKit on current GitHub Actions runners bundles a sufficiently recent frontend, so the directive was adding an unnecessary Docker Hub auth dependency that caused build failures when Docker Hub's token endpoint was unavailable (transient 520 errors).

## [0.4.4] - 2026-06-22

### Fixed
- **Layout**: removed stray `<br>` tag between `<main>` and the footer/nav block, eliminating a spurious scrollbar on the login page caused by the extra line of height in the page flow.
- **Layout**: theme toggle icon changed from `text-base` (Tailwind) to `fs-5` (Bootstrap Icons sizing utility), matching hcs-app and rendering at the correct 1.25rem size.

## [0.4.3] - 2026-06-22

### Fixed
- **Layout**: reduced `main` top padding from `pt-20` to `pt-16`, matching hcs-app. The extra 4 units was making the login card sit lower than its hcs-app equivalent and the bottom nav appear disproportionately large.

## [0.4.2] - 2026-06-22

### Changed
- **Login page**: Turnstile script now loads unconditionally (matches hcs-app). Inline error block removed — errors now surface through the shared `errorAlert` partial.
- **`errorAlert.ejs`**: extended to catch the `error` local variable (query-string errors on the login page) in addition to flash messages, without requiring server-side sessions.

## [0.4.1] - 2026-06-22

### Changed
- **Login page redesign**: login view now renders through the shared layout, gaining the footer and bottom nav (Theme toggle) consistent with all other pages. Card matches hcs-app's login style — rounded card, accent bar, same field/button layout — keeping blue colouring.

## [0.4.0] - 2026-06-11

### Security
- Admin-only access enforced on all state-changing and sensitive routes: `POST /run`, `POST /dedup`, `GET /dedup/status`, `POST /pull`, `GET/POST /debug`, `GET /settings`, `POST /settings/cron`, `GET /logs`, `GET /logs.json`. Previously any authenticated SSO user could trigger syncs, run dedup (which deletes documents), or change cron settings.

### Added
- Login form: optional two-factor code field, forwarded to hcs-app's token endpoint — required for 2FA-enrolled accounts (hcs-app ≥ 6.3.0).
- Login: structured error messages from hcs-app (account locked, 2FA required/invalid, role not permitted) are now shown instead of a generic "invalid credentials".

## [0.3.3] - 2026-06-10

### Added
- `src/server/public/manifest.json` — hcs-sync now has its own PWA manifest (name: "HCS Sync") served at `/static/manifest.json`.

### Fixed
- CSP: restored `manifest-src 'self'` directive; removed cross-origin reference to hcs-app's manifest.
- Layout: `<link rel="manifest">` now points to `/static/manifest.json` (local) instead of `app.heroncs.co.uk`.

## [0.3.2] - 2026-06-10

### Fixed
- CSP: added `https://app.heroncs.co.uk` to `imgSrc` and `manifestSrc` — fixes blocked favicon, logo image, and manifest load from hcs-app.
- CSP: added `'unsafe-inline'` to `styleSrc` — fixes blocked inline `style=` attribute on progress bars (nonces do not apply to style attributes).

## [0.3.1] - 2026-06-10

### Changed
- Footer: added HCS logo image (sourced from `app.heroncs.co.uk`) alongside the company name.

## [0.3.0] - 2026-06-10

### Changed
- Footer: aligned with hcs-app structure — added VAT number, copyright year range (2024–present), Privacy/Cookies/Terms links (pointing to `app.heroncs.co.uk/legal/...`). Blue link colour retained.

## [0.2.9] - 2026-06-10

### Fixed
- Increased `<main>` top padding from `pt-16` (64px) to `pt-20` (80px) so the fixed navbar no longer overlaps page content.

## [0.2.8] - 2026-06-10

### Fixed
- Added missing `GET /logout` route — clears the `hcs_sso` cookie and redirects to `/login`.

## [0.2.7] - 2026-06-10

### Changed
- Layout: replaced `user` check with `isAuthenticated` in `layout.ejs` (top nav + footer conditions) — matches hcs-app pattern.
- Server: `res.locals.isAuthenticated = true` now set in the auth middleware alongside `res.locals.user`.

### Removed
- Deleted legacy view tree (`src/server/views/history.ejs`, `index.ejs`, `layout.ejs`, `login.ejs`, `logs.ejs`, `run.ejs`, `pages/`, `partials/`) — the views engine has pointed to `views/tailwindcss/` for all routes; these files were unreachable dead code.

## [0.2.6] - 2026-06-10

### Changed
- CI: added `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true` env — opts into Node.js 24 for all actions ahead of the June 16th deadline.
- CI: added `timeout-minutes: 40` to prevent runaway jobs.
- CI: renamed job from `build-and-push` to `build`.
- CI: added `npm audit --omit=dev --audit-level=high` step (3-min timeout).
- CI: removed `setup-qemu-action` and dropped `linux/arm64` platform — amd64 only, matching hcs-app and halving Docker build time.

## [0.2.5] - 2026-06-10

### Removed
- Flowbite dependency — the active tailwindcss layout never used Flowbite JS (modals already handled by custom `openModal`/`closeModal` in `app.js`). Removed from `package.json`, `tailwind.config.js` content/plugins, the static route in `index.js`, and the `<script>` tag in `layout.ejs`.

## [0.2.4] - 2026-06-10

### Fixed
- `pullSingleEntity`: fixed "Cannot convert undefined or null to object" crash on Pull & Sync — `update.$set` was undefined because `buildUpsertUpdate` returns an aggregation pipeline array; corrected to `update[0].$set`.

## [0.2.3] - 2026-06-10

Initial changelog entry. Version reflects the state of the codebase at this point.
