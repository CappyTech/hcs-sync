# hcs-sync

**KashFlow ↔ MongoDB sync adapter for hcs-app.** A dedicated, backend-focused service (with an admin dashboard) that owns the entire KashFlow REST API integration and mirrors accounting data into a shared MongoDB **REST namespace**. The main business app, [hcs-app](https://github.com/CappyTech/hcs-app), reads that namespace and knows nothing about KashFlow internals.

Each company's deployment runs it alongside its own hcs-app. It is deliberately **KashFlow-specific and replaceable** — swapping accounting providers means rewriting this service, not hcs-app.

> For deeper architecture and module notes see [AGENTS.md](AGENTS.md). For the design rationale of each capability, see the walkthrough below.

---

## Table of Contents

- [Tech Stack](#tech-stack)
- [App Structure](#app-structure)
- [Application Lifecycle](#application-lifecycle)
- [Feature Walkthrough](#feature-walkthrough)
- [Routes](#routes)
- [Development Deployment](#development-deployment)
- [Production Deployment](#production-deployment)
- [Testing](#testing)
- [License](#license)

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| Runtime | Node.js 24+ **ESM** |
| Web framework | Express 4 |
| Views | EJS + Tailwind CSS 3 (built locally to `src/server/public/styles.css`) |
| Database | MongoDB via a single Mongoose 9 connection (writes to the shared **REST namespace**) |
| Accounting API | KashFlow REST v2 via Axios (`src/kashflow/`) |
| Scheduling | `node-cron` + `cron-parser` + `cronstrue` (human-readable schedules) |
| Auth & security | SSO JWT cookie issued by hcs-app (`jsonwebtoken`), shared-secret machine API key, Cloudflare Turnstile, Helmet/CSP with per-request nonce, double-submit CSRF (`csrf`), `express-rate-limit` |
| Logging | Pino (+ `pino-pretty` for dev) |
| Tests | Vitest + Supertest |
| Delivery | Docker (multi-stage) · Caddy (auto-HTTPS, at the edge) · Tailscale (private networking) · GitHub Container Registry |

Shared Mongoose schemas come from [`@cappytech/hcs-schemas`](https://github.com/CappyTech/hcs-schemas), keeping the REST-namespace contract identical to what hcs-app expects.

---

## App Structure

```
src/
  config.js                 # All env config, centralised
  server/
    index.js                # Entry point: builds the app, listens, loads the cron schedule
    app.js                  # createApp(): middleware in order + routes (does not listen)
    buildInfo.js            # Version/commit/branch for the footer
    syncController.js       # Run state (isRunning, last counts, log buffer), triggerSync, cron config, dedup
    notify.js               # Run change summary + Discord alerts
    middleware/             # auth (SSO guard, admin, API key), csrf, requestLog, locals (template helpers + CSP nonce)
    routes/                 # dashboard, auth (login/logout), settings, history, debug (+ /pull, /api/pull)
    cron.js                 # Cron scheduler start/stop + health
    runStore.js             # Persisted run history, logs, change records, revert
    settingsStore.js        # DB-backed runtime settings (cron schedule, etc.)
    progress.js             # Live run progress state (for dashboard polling)
    models/
      kashflow.js           # Mongoose models for the REST namespace (schema contract)
      Run.js                # Sync run history schema
      Settings.js           # Runtime settings schema
    views/tailwindcss/      # EJS templates (dashboard, history, settings, login, logs, debug)
    styles/input.css        # Tailwind source
    public/                 # Built styles.css, client JS (theme toggle, UI helpers)
  kashflow/
    client.js               # Axios wrappers for KashFlow REST endpoints
    sessionService.js       # KashFlow session token: env token or username/password login, caching, lockout backoff
  sync/
    run.js                  # Full sync orchestration (fetch → diff → upsert)
    upsert.js               # Upsert engine: payload → pipeline update, batched writes + audit
    entities.js             # Synced-entity registry derived from each model's syncConfig
    pull.js                 # Single-entity pull/debug (dashboard + machine API)
  db/
    mongoose.js             # The one MongoDB connection (models, plus getMongoDb() for raw collections)
    mongo.js                # Index management
    dedup.js                # Deduplication + UUID backfill
  util/
    logger.js               # Pino logger
    deepDiff.js             # Stable stringify + deep diff for change detection

Dockerfile                  # Multi-stage build (CSS builder → production image)
docker-compose.yml          # Production stack (Tailscale sidecar + hcs-sync)
.env.example                # Documented environment template
```

---

## Application Lifecycle

[`src/server/index.js`](src/server/index.js) is the entry point. On boot it:

1. Builds the app with [`createApp()`](src/server/app.js), which computes build identity (version/commit/branch) for the footer and:
   - registers middleware, in this order: template locals, CSP nonce + Helmet, cookie parsing, request logging (Pino, with abort detection), the **SSO auth guard**, EJS, body parsing, `no-store` static asset serving, and **CSRF** double-submit protection;
   - mounts the routers in [`routes/`](src/server/routes) (dashboard, auth, settings, history, debug/pull/machine API).
2. Starts listening, then loads runtime settings from MongoDB (falling back to env) and **applies the cron schedule**.

`createApp()` does not listen, so the app can be built without starting a server.

Sync runs are single-flight (`isRunning` guard) and tracked in `runStore`, with live progress exposed for dashboard polling.

---

## Feature Walkthrough

Each capability from three angles: **Dev** (how it's built), **User** (what an admin experiences), **Business Owner** (why it matters).

### 1 — KashFlow → MongoDB Sync
- **Dev.** [`sync/run.js`](src/sync/run.js) fetches each entity from KashFlow via the Axios client, computes a stable content hash, and upserts into MongoDB with an aggregation-pipeline update that only bumps `updatedAt` when data actually changes. Concurrency pools (`CONCURRENCY`/`DETAIL_CONCURRENCY`) parallelise list + detail fetches. Entities (20): **Customers, Suppliers, Invoices, Quotes, Purchases, Projects, Nominals, VAT rates, Bank accounts, Bank transactions, Bank reconciliations, Journals, Products, Purchase orders, Quote categories, Purchase order categories, Currencies, Countries, Accounting periods, VAT returns**, each declared by its model's `syncConfig` (see [`models/kashflow.js`](src/server/models/kashflow.js)).
- **User.** One service keeps the business app's accounting data current without anyone touching KashFlow directly.
- **Business Owner.** Live, queryable accounting data feeding CIS, finance, and project dashboards — without paying for or being locked into KashFlow's own reporting, and isolated so a provider change doesn't ripple through the whole platform.

### 2 — Incremental vs Full Refresh
- **Dev.** Incremental entities stop early once they reach the previously synced maximum; a full traversal runs automatically every `FULL_REFRESH_HOURS` and can be forced once. After a full refresh, unseen documents are soft-deleted when enabled. Suppliers traverse all pages and enrich list items with detail fetches to capture detail-only fields.
- **User.** Routine syncs are fast (only new/changed records); periodic full refreshes catch deletions and back-fill.
- **Business Owner.** Fresh data with low API load and cost, plus a safety-net full reconciliation so the mirror doesn't silently drift from KashFlow.

### 3 — Scheduled (Cron) Syncs
- **Dev.** [`cron.js`](src/server/cron.js) uses `node-cron`; the effective schedule comes from DB settings (preferred) or env. `cron-parser` computes the next run, `cronstrue` renders it in plain English. When cron is enabled, manual dashboard runs are blocked (409) to avoid overlap.
- **User.** Set "every hour at :00" in the Settings page and forget it; the dashboard shows the next scheduled run and cron health.
- **Business Owner.** Hands-off, reliable data freshness with a visible health signal — no one has to remember to press a button.

### 4 — Admin Dashboard & Live Progress
- **Dev.** EJS dashboard at `/` renders status, last counts, cron health/next-run, and last error. `progress.js` exposes live state polled via `/status`; logs are streamed in-memory (capped at 500) and persisted per run.
- **User.** A single screen to see what synced, when, how many records, and whether anything failed — plus live progress while a run is in flight.
- **Business Owner.** Operational transparency — you can confirm the books are syncing and spot failures immediately, rather than discovering stale data downstream.

### 5 — Sync History, Change Audit & Revert
- **Dev.** [`runStore.js`](src/server/runStore.js) persists each run, its logs, and per-entity change records (with before/after diffs and count deltas). `/history` and `/history/:id` drill into a run, including the actual Mongo documents inserted (tagged with `createdByRunId`) and an `audit_log` trail. `/history/:id/revert/:changeId` supports reverting a recorded change.
- **User.** Inspect exactly what changed in any past run, drill into the affected records, and roll back a specific change if needed.
- **Business Owner.** A defensible audit trail of every automated write to the accounting mirror — important for financial data integrity and troubleshooting disputes.

### 6 — Single-Entity Pull & Debug
- **Dev.** [`sync/pull.js`](src/sync/pull.js) fetches and upserts one KashFlow entity by Number/Code, building the write with the same [`upsert.js`](src/sync/upsert.js) engine as the full sync; unlike the full sync it always stamps `detailSyncedAt`. Exposed via `/pull` (dashboard), `/api/pull` (hcs-app, API-key auth) and `/debug` (fetch + report without committing assumptions), for every entity whose `syncConfig` declares a `lookupField`.
- **User.** When one record looks wrong, refresh just that record instead of waiting for a full sync.
- **Business Owner.** Fast, surgical correction of a single invoice/supplier without the cost or delay of a full re-sync.

### 7 — Machine-to-Machine API (`POST /api/pull`)
- **Dev.** Key-authenticated (`X-Sync-Api-Key`, timing-safe compared) equivalent of the "Pull & Sync" button. Exempt from the SSO cookie guard and CSRF (protected by the API key instead), rate-limited. Body: `{ entityType, entityId }`.
- **User.** Invisible — it's how hcs-app triggers a re-pull (e.g. right after marking a project Complete in KashFlow) so the dashboards stay consistent.
- **Business Owner.** The two internal systems stay in lock-step automatically; an action in the main app is reflected in the synced data within seconds.

### 8 — Deduplication & UUID Backfill
- **Dev.** [`db/dedup.js`](src/db/dedup.js) (run via `POST /dedup`, rate-limited, blocked during a sync) removes duplicate documents and backfills UUIDs, with a full per-action audit log and a result banner on return.
- **User.** A one-click maintenance tool to clean up duplicate records.
- **Business Owner.** Keeps the accounting mirror clean and uniquely keyed, preventing double-counting in downstream finance reports.

### 9 — Authentication & Security
- **Dev.** UI is gated by an SSO JWT cookie (`hcs_sso`) **issued by hcs-app** and verified here (HS256, audience `hcs-sync`, issuer `hcs-app`). `GET /login` sends the browser to hcs-app's `GET /sso/hcs-sync` handoff, which signs the user in there (or reuses their hcs-app session), sets the cookie on the shared parent domain and sends them back, so passwords and 2FA are only ever typed into hcs-app. Set `HCS_SYNC_LOGIN_MODE=form` to use hcs-sync's own form instead, which proxies credentials to hcs-app's `/api/sso/token` with the shared `HCS_SYNC_API_KEY` behind Cloudflare Turnstile; local dev without an API key uses the form automatically. admin-only routes check `role === 'admin'`. Layered defences: Helmet CSP with per-request nonce, double-submit CSRF, `trust proxy` limited to loopback + Docker bridge, request-ID sanitisation against log injection, and tiered rate limiters (login/sync/pull/dedup).
- **User.** Log in with the same credentials and 2FA as the main app — one identity, no separate account.
- **Business Owner.** Centralised identity and strong defence-in-depth around a system that can read and rewrite accounting data, lowering breach and tampering risk.

### 10 — Fetch-Only / Degraded Modes
- **Dev.** If MongoDB isn't configured, sync runs in fetch-only mode and settings fall back to env. The service warns if Mongo points at `localhost` from inside Docker, and `/cron/health` returns 503 when the schedule is on and the sync is broken: no cron job, no successful run within the stale window (`CRON_HEALTH_STALE_MS`; unset or 0 = three times the longest gap between scheduled runs, 3 hours for hourly; below 0 = off), or the last `CRON_HEALTH_FAILURE_THRESHOLD` runs (default 3; 0 = off) all failed. One failed run never flips it. The body gives `status`, `reason`, `lastSuccessAt` and `consecutiveFailures`, never the run error. `/health` always answers 200 (the deploy step polls it).
- **User.** The service still starts and is diagnosable even when partially misconfigured.
- **Business Owner.** Resilient operations and clear health signals reduce downtime and speed up fixing config mistakes.

### 11 — Staffology Payroll (optional)
- **Dev.** The API key is entered in hcs-app (Settings → Connections → Staffology). Before each run `src/staffology/settings.js` reads it from `GET {HCS_APP_BASE_URL}/api/sync/staffology-config` with the shared `X-Sync-Api-Key` and holds it in memory only. `STAFFOLOGY_API_KEY` in this service's env overrides that. With a key from either place, `src/staffology/` runs after every KashFlow run (and from **Sync Staffology now** on the dashboard, admin, `POST /staffology/run`). It reads employees and pay run entries (HTTP Basic, key as password) for the current tax year plus `STAFFOLOGY_YEARS_BACK`, and upserts them on `(Source, ExternalId)` into the `payrollemployees` / `payrollpayrunentries` collections (hcs-schemas 3.1.0) in their **own database**, `STAFFOLOGY_DB_NAME` (default `staffology`). Periods whose stored entries are all closed are not fetched again, apart from the latest. It has its own state, so a Staffology failure never fails the KashFlow run. A failed pull (a thrown run, a failed step, or hcs-app not answering for the key) posts one Discord alert on the first failure of a streak and one when it next succeeds, nothing in between. No NI numbers, dates of birth, addresses or bank details are stored. Every HTTP attempt to Staffology (retries included) is logged to `staffologyapilogs` in the same database: method, path, query, status, timing and error, never the body or the key. Rows expire after `STAFFOLOGY_API_LOG_DAYS` (default 30). hcs-app shows them at `/payroll/staffology/api-logs`.
- **User.** hcs-app shows each week's pay next to approved attendance.
- **Business Owner.** Payroll stays in Staffology. hcs-app can now check it against the hours that were actually approved.

---

## Routes

| Route | Auth | Purpose |
|-------|------|---------|
| `GET /` | SSO | Dashboard (status, counts, cron health, last error) |
| `GET /login` | public | Redirect to hcs-app's sign-in handoff (or the form when `HCS_SYNC_LOGIN_MODE=form`) |
| `POST /login` | public | Form login via hcs-app + Turnstile, rate-limited; form mode only |
| `GET /logout` | public | Clear the SSO cookie (host-only and shared-domain); shows a signed-out page |
| `GET /health` | public | Liveness + cron health JSON |
| `GET /cron/health` | public | Cron health (503 when stale, failing or not running) — container healthcheck and uptime monitors |
| `GET /status` | SSO | Live run progress (dashboard polling) |
| `GET /logs`, `GET /logs.json` | admin | Recent in-memory logs |
| `GET /settings`, `POST /settings/cron` | admin | View / edit cron schedule (DB-backed) |
| `POST /run` | admin | Trigger a manual sync (blocked when cron enabled), rate-limited |
| `POST /dedup`, `GET /dedup/status` | admin | Dedup + UUID backfill, rate-limited |
| `GET /history`, `GET /history/:id` | admin | Run history + drilldown (Mongo docs, audit trail) |
| `POST /history/:id/revert/:changeId` | admin | Revert a recorded change |
| `GET /debug`, `POST /debug` | admin | Fetch + report a single entity, rate-limited |
| `POST /pull` | admin | Pull & upsert a single entity, rate-limited |
| `POST /api/pull` | **API key** | Machine-to-machine single-entity pull (`X-Sync-Api-Key`) |
| `GET /static/*` | public | Static assets (`no-store`) |

---

## Development Deployment

Requires **Node.js 24+**. MongoDB is optional (without it, sync runs fetch-only).

```bash
cp .env.example .env        # configure KashFlow creds, Mongo, SSO, Turnstile
npm install
npm run dev                 # builds CSS, then runs the server under nodemon
```

The server listens on `PORT` (default `3000`). Useful local toggles:

- `SKIP_TURNSTILE=true` — bypass the login CAPTCHA in dev.
- `COOKIE_SECURE=false` — allow the SSO/CSRF cookies over plain HTTP.
- `PINO_PRETTY=1` and `LOG_LEVEL=debug` — human-readable, verbose logs.
- Leave `MONGO_*` unset to run in fetch-only mode.

KashFlow auth accepts either a session token (`SESSION_TOKEN`/`KASHFLOW_SESSION_TOKEN`) or `USERNAME`/`PASSWORD` (+ `MEMORABLE_WORD`). A session token bypasses password login and avoids `PasswordExpired` failures.

After changing Tailwind classes, rebuild CSS:

```bash
npm run build:css
```

---

## Production Deployment

Production runs the published GHCR image behind Caddy, with all traffic routed through a Tailscale sidecar ([`docker-compose.yml`](docker-compose.yml)).

```bash
cp .env.example .env         # set KashFlow, Mongo, SSO secret, API key, Turnstile, TS_AUTHKEY
docker network create hcs-net   # external network (one-time, shared with the rest of the stack)
docker compose up -d
```

Key details:

- **Image:** `ghcr.io/cappytech/hcs-sync:latest` with `pull_policy: always`.
- **Networking:** the app shares the **Tailscale** container's network namespace, so the edge **Caddy** must proxy to `tailscale:3000` (not `hcs-sync:3000`). Caddy terminates HTTPS automatically; HSTS is handled at the edge while CSP is enforced in-app.
- **Health:** Docker healthcheck hits `GET /cron/health`.
- **Auth wiring:** set `HCS_APP_BASE_URL` (may be hcs-app's internal address; set `HCS_APP_PUBLIC_URL` when that is an internal address, since there is no built-in default), `HCS_SSO_JWT_SECRET` (must match hcs-app), and `HCS_SYNC_API_KEY` (shared secret for `POST /api/pull`, and for the login handshake in form mode). In production set `HCS_SSO_COOKIE_DOMAIN` to the shared parent domain (e.g. `.example.co.uk`) so logout clears the cookie hcs-app's handoff set; hcs-app must allow this host in its `HCS_SSO_RETURN_HOSTS` (default: the host of its `HCS_SYNC_BASE_URL`). `HCS_SYNC_PUBLIC_URL` overrides the return address sent to hcs-app if the request origin isn't the public one. `COMPANY_NAME` (and optionally `COMPANY_SHORT_NAME`) labels the dashboard and Discord alerts; icons come from hcs-app's `/brand/icon-*.png`.
- **State:** the `tailscale_state` volume persists tailnet auth across restarts.

The container is built from a multi-stage [`Dockerfile`](Dockerfile): stage 1 compiles Tailwind CSS; stage 2 produces a slim `node:24-alpine` image (`npm ci --omit=dev`, `dumb-init` as PID 1, `tailscaled` baked in, `NODE_ENV=production`, listening on port `3000`).

---

## Testing

```bash
npm run lint        # ESLint
npm test            # Vitest (unit + Supertest HTTP tests)
npm run test:watch  # watch mode
```

---

## License

**MIT** — see [`package.json`](package.json). © Heron Constructive Solutions LTD.
</content>
