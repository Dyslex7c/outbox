# Outbox

A calm, lightweight webhook reliability tool built with **Next.js (App Router, TypeScript)**, **PostgreSQL** as the durable message store/queue, and a standalone **`worker.ts`** delivery process.

> **Status:** Phase 1 & Phase 2 complete (PostgreSQL schema, idempotent seed, raw-byte ingest, simulated receiver, standalone worker, outage detection/recovery, REST API routes, and 4 responsive UI screens at `/`, `/events`, `/events/[id]`, and `/simulator`).

## Architecture

- **`outbox-web`** (Next.js App Router, Node runtime):
  - `POST /in/[source]` — reads exact raw bytes (streaming 1 MB cap → `413`), verifies inbound HMAC signatures when configured, redacts `Authorization`/`Cookie` headers, and atomically records the event + fans out `deliveries` rows in one PostgreSQL transaction (`202 Accepted` only after `COMMIT`; `200` on duplicates; `503` on DB failure).
  - `POST /sim/receiver/[endpointId]` — built-in simulator target supporting `healthy`, `error_500`, `error_429` (`Retry-After: 5`), and `slow_5s` (releases DB connection before sleeping).
  - `GET /api/healthz` — database liveness check.
  - `POST /api/outages/[id]/recover` — single-click **Check & re-deliver**: sends one signed `POST` (`outbox.ping`) probe and, only on HTTP `2xx`, resolves the outage and enables sequential `recovery_mode` (concurrency `1`) so held events drain one at a time.
- **`outbox-worker`** (`worker.ts`, bundled to `dist/worker.js`):
  - Separate always-on process sharing `src/db/` and `src/lib/` (no `next/*` imports).
  - Claims due rows with `FOR UPDATE OF d SKIP LOCKED`, per-endpoint `max_concurrency` caps (preventing slow/failing recipients from starving healthy ones), and fencing tokens (`lease_token`) so stale/crashed workers cannot overwrite newer attempts.
  - Opens an outage after **3 consecutive failed attempts** to a recipient and auto-resolves on HTTP `2xx`.
  - Handles `SIGTERM`/`SIGINT` gracefully by draining in-flight deliveries before closing the DB pool.

## Quickstart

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

## Security Notes

- `OUTBOX_ADMIN_PASSWORD` is **optional** (leave empty for a public demo with synthetic data). When set, also set a random `OUTBOX_SESSION_SECRET` (minimum 16 chars).
- Sensitive inbound headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`) are replaced with `[redacted]` on ingest while signature headers remain intact.
- Outbound delivery and outage probes validate URLs against loopback, RFC1918, link-local/metadata, CGNAT, reserved, NAT64/6to4, and IPv4-mapped IPv6 addresses, and disable HTTP redirects (`redirect: "manual"`). Simulated endpoints are restricted strictly to their own `/sim/receiver/<endpointId>` route.
- Never commit `.env` or real signing secrets. `docker-compose.yml` binds PostgreSQL to `127.0.0.1:5432` for local development only.

## Environment Variables

See [`.env.example`](./.env.example) for the full list (`DATABASE_URL`, `DB_POOL_MAX`, `OUTBOX_ADMIN_PASSWORD`, `OUTBOX_SESSION_SECRET`, `APP_BASE_URL`, `INTERNAL_SIM_BASE_URL`, `OUTBOX_MAX_BODY_BYTES`, `OUTBOX_OUTAGE_THRESHOLD`, `OUTBOX_WORKER_*`).

## Deployment Notes

One `Dockerfile` builds both `outbox-web` (`node server.js`, port `3000`) and `outbox-worker` (`node dist/worker.js`, no public port). Run `node dist/src/db/migrate.js` as a release step before starting both services. On free tiers, pick a host that keeps background workers awake (avoid sleeping-only worker tiers).
