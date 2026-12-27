# Outbox

A calm, lightweight webhook reliability tool built with **Next.js (App Router, TypeScript)**, **PostgreSQL** as the durable message store/queue, and a standalone **`worker.ts`** delivery process.

- **Live demo:** https://outbox-web-production.up.railway.app
- **Simulator:** https://outbox-web-production.up.railway.app/simulator
- **Events log:** https://outbox-web-production.up.railway.app/events
- **Health check:** https://outbox-web-production.up.railway.app/api/healthz
- **Demo login:** None required (synthetic demo data only).
- **Demo video:** https://youtu.be/M41GBXqUaGY
- **Rough hours spent:** ~9 hours

## Related Docs

- [PRODUCT.md](./PRODUCT.md): problem framing, outage grouping feature, rejected ideas, and UI changes from v1.
- [ARCHITECTURE.md](./ARCHITECTURE.md): flow diagram, 7-table schema, lease/fencing crash recovery, slow-app isolation, and 100x bottlenecks.

## What's Inside

- **`outbox-web`** (Next.js App Router, Node runtime):
  - `POST /in/[source]`: streams raw bytes (1 MB cap -> `413`), verifies optional HMAC signatures, redacts `Authorization`/`Cookie` headers, and atomically records the event + fans out `deliveries` rows in one PostgreSQL transaction (`202 Accepted` only after `COMMIT`; `200` on duplicates; `503` on DB failure).
  - `POST /sim/receiver/[endpointId]`: built-in simulator target supporting `healthy`, `error_500`, `error_429` (`Retry-After: 5`), and `slow_5s` (releases DB connection before sleeping).
  - `GET /api/healthz`: database liveness check.
  - `POST /api/outages/[id]/recover`: single-click **Check & re-deliver**: sends one signed `POST` (`outbox.ping`) probe and, only on HTTP `2xx`, resolves the outage and enables sequential `recovery_mode` (concurrency `1`) so held events drain one at a time.
  - REST APIs for outages, keyset-paginated deliveries, staggered bulk replay (`POST /api/deliveries/replay`), event detail, endpoints, and sources.
- **`outbox-worker`** (`worker.ts`, bundled to `dist/worker.js`):
  - Separate always-on process sharing `src/db/` and `src/lib/` (no `next/*` imports).
  - Claims due rows with `FOR UPDATE OF d SKIP LOCKED`, per-endpoint `max_concurrency` caps (preventing slow/failing recipients from starving healthy ones), and fencing tokens (`lease_token`).
  - Opens an outage after **3 consecutive failed attempts** to a recipient and auto-resolves on HTTP `2xx`.
  - Handles `SIGTERM`/`SIGINT` gracefully by draining in-flight deliveries before closing the DB pool.
- **4 responsive UI screens** (`/`, `/events`, `/events/[id]`, `/simulator`), tested at both `1280x800` desktop and `390x844` phone width with zero console or hydration errors.

## Quickstart (Local)

```bash
cp .env.example .env
npm install
docker compose up -d --wait
npm run build
npm run db:migrate
npm run db:seed       # idempotent: creates Stripe, Shopify, GitHub + Orders, Analytics, Warehouse
npm test
```

Run the app and worker in separate terminals:

```bash
npm run dev           # Next.js routes on http://localhost:3000
npm run worker        # Standalone delivery worker (or npm run worker:dev)
```

## Environment Variables

See [`.env.example`](./.env.example) for defaults:

- `DATABASE_URL`: PostgreSQL connection string (append `?sslmode=verify-full` for TLS-required hosts like Render Postgres).
- `DB_POOL_MAX`: max pool size per process (default `5`).
- `APP_BASE_URL`: public HTTPS URL used for simulated receiver display links.
- `INTERNAL_SIM_BASE_URL`: private internal base URL used by `outbox-worker` to call `/sim/receiver/[endpointId]` (e.g. `http://outbox-web.railway.internal:3000` on Railway).
- `OUTBOX_ADMIN_PASSWORD` / `OUTBOX_SESSION_SECRET`: optional shared-passcode gate (unset on the public synthetic demo).
- `OUTBOX_MAX_BODY_BYTES`: inbound payload cap (default `1048576` / 1 MB).
- `OUTBOX_OUTAGE_THRESHOLD`: consecutive failures required to open an outage (default `3`).
- `OUTBOX_WORKER_MAX_IN_FLIGHT`, `OUTBOX_WORKER_LEASE_SECONDS`, `OUTBOX_WORKER_POLL_MS`, `OUTBOX_WORKER_IDLE_POLL_MS`: worker tuning.

## Deployment (Live Setup)

One multi-stage `Dockerfile` builds both `outbox-web` (`node server.js`, port `3000`) and `outbox-worker` (`node dist/worker.js`, no public port).

- **Database:** Render Free PostgreSQL 17 (`singapore`, 1 GB, no sleep, expires `2027-01-24`). External TLS verified with `?sslmode=verify-full`.
- **Compute:** Railway (`outbox-web` + `outbox-worker` as two separate always-on services talking over private networking).
- **Migrations & seed:** Run `node dist/src/db/migrate.js && node dist/src/db/seed.js` with `DATABASE_URL` and `APP_BASE_URL` set.

## Security Notes

- Sensitive inbound headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`) are replaced with `[redacted]` on ingest while signature headers remain intact.
- Outbound delivery and outage probes validate URLs against loopback, RFC1918, link-local/metadata, CGNAT, reserved, NAT64/6to4, and IPv4-mapped IPv6 addresses, and disable HTTP redirects (`redirect: "manual"`). Simulated endpoints are restricted strictly to their own `/sim/receiver/<endpointId>` route.
- Never commit `.env` or real signing secrets. `docker-compose.yml` binds PostgreSQL to `127.0.0.1:5432` for local development only.

## Known Problems & Tradeoffs

- **Cross-region DB latency:** On the live free-tier split (Railway compute talking to Render Postgres in Singapore over the public internet), healthy P95 delivery latency measures around `2.0s` to `3.45s`. Placing compute and Postgres in the same private VPC removes most of that overhead.
- **DNS rebinding (TOCTOU):** `src/lib/url-safety.ts` validates DNS resolution before `fetch()`, which resolves DNS a second time. A production build should pin the validated IP via a custom `undici` dispatcher.
- **Single-worker concurrency precision:** `active_leases` counting in `claimDeliveries` is exact with 1 worker replica (current live setup) and can briefly overshoot `max_concurrency` if scaled to 2+ workers.
- **Unused legacy helper:** `replayDeliveries()` in `src/lib/deliveries.ts` does not enable `recovery_mode` pacing; the live HTTP route (`POST /api/deliveries/replay`) uses `replayDeliveriesBySelection()` in `src/lib/queries.ts`, which does pace replays sequentially.
- **No automated storage pruning yet:** `raw_body` and `delivery_attempts` grow unbounded within the 1 GB free-tier Postgres limit.
- **No per-attempt response headers:** Only status code, latency, error details, and the first 2 KB of response body are persisted (stated explicitly in the UI).
- **Open public demo & free-tier lifespan:** Auth is disabled for frictionless evaluation using fake data only. The Render Free Postgres database expires on `2027-01-24` (30 days from creation, covering the 14-day eval window).
- **Simulator burst depends on browser tab:** The `Send 100 webhooks (10s)` button fires real `POST /in/:source` requests from the browser at ~10 req/s; closing the tab mid-burst stops remaining sends.
