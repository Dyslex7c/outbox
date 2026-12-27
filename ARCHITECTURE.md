# Architecture Notes (Outbox)

## Event path (arrival to delivery)

```mermaid
flowchart LR
  S["Stripe / Shopify / GitHub\nor Built-in Simulator"] -->|"POST /in/:source"| W["outbox-web\n(Railway, Next.js App Router)"]
  U["Operator UI\n(Desktop / Phone)"] --> W
  W -->|"BEGIN tx:\ninsert event + fan-out deliveries\nCOMMIT before 2xx"| PG[("PostgreSQL 17\n(Render Singapore)\ndurable store + lease queue")]
  WK["outbox-worker\n(Railway, node dist/worker.js)"] -->|"FOR UPDATE SKIP LOCKED\nper-endpoint cap + lease_token"| PG
  WK -->|"Parallel HTTP POST\n+ X-Outbox-* headers"| R1["Healthy Recipient"]
  WK -->|"Backoff / hold / outage"| R2["Failing or Slow Recipient"]
  WK -.->|"railway.internal HTTP"| SIM["/sim/receiver/:endpointId\non outbox-web"]
```

1. `POST /in/[source]` streams the raw request body with a hard **1 MB cap** (which returns `413` if exceeded), verifies inbound HMAC signatures when a source secret is configured, redacts `authorization`, `proxy-authorization`, `cookie`, and `set-cookie`, and extracts `external_event_id`, `event_type`, and `customer_key`.
2. Inside **one Postgres transaction**, it inserts into `webhook_events` (which dedupes via a partial unique index on `(source_id, external_event_id)`) and fans out one `deliveries` row per subscribed endpoint. It returns **`202 Accepted` only after `COMMIT`** (`200` on duplicate, or `503` if Postgres is unavailable so the provider can retry).
3. `outbox-worker` runs as a **separate always-on process** (`node dist/worker.js` on Railway), which means a worker crash or slow downstream app can never block inbound webhook ingestion. It polls Postgres, claims due rows while respecting per-endpoint concurrency limits, performs HTTP `POST` calls without holding any DB connection open, records the attempt, and updates delivery and outage state in a short transaction. Simulator targets use Railway private networking (`INTERNAL_SIM_BASE_URL=http://outbox-web.railway.internal:3000`), which keeps internal simulator traffic off the public internet.

Live production runs on `https://outbox-web-production.up.railway.app` (Railway `outbox-web` + `outbox-worker` connected over TLS `?sslmode=verify-full` to Render Free PostgreSQL 17 in Singapore).

## Data model (7 tables)

- `sources`: inbound providers (`slug`, `provider`, optional `signing_secret`).
- `endpoints`: recipients (`url`, optional `probe_url`, `max_concurrency`, `max_attempts`, `timeout_ms`, `is_simulated`, `simulator_mode`, `consecutive_failures`, `recovery_mode`).
- `subscriptions`: `(source_id, endpoint_id)` fan-out routing table, which maps incoming sources to their target endpoints.
- `webhook_events`: immutable raw bytes (`raw_body BYTEA`), redacted `headers JSONB`, `body_sha256`, `is_valid_json`, `signature_verified`, `customer_key`, and `simulator_batch_id`.
- `deliveries`: one row per `(webhook_event_id, endpoint_id)` with `status` (`pending | leased | retrying | delivered | held`), monotonic `attempt_count`, `attempts_remaining`, `next_attempt_at`, `locked_by`, `locked_until`, `lease_token`, `outage_id`, and `recovery_pending`.
- `delivery_attempts`: append-only log keyed by `(delivery_id, attempt_number)`, which stores `http_status`, `latency_ms`, `error_kind`, `error_message`, and the first 2 KB of the response body.
- `outages`: at most one open row per endpoint (`UNIQUE (endpoint_id) WHERE resolved_at IS NULL`), which tracks `started_at`, `resolved_at`, `trigger_reason`, and the last probe result. Event and distinct-customer counts are computed live from `deliveries` joined with `webhook_events`, so counters can never drift.

## Crash mid-delivery (leasing + fencing)

- Claiming sets `status = 'leased'`, `locked_until = now() + 30s` (which is longer than `timeout_ms`), and a fresh random `lease_token` UUID.
- On completion (success or failure), the worker writes inside a transaction guarded by `WHERE id = $1 AND lease_token = $2`. If a worker stalled past its lease and another worker reclaimed the row, the stale write would be safely ignored instead of corrupting state.
- `sweepExpiredExhaustedLeases` moves rows whose lease expired with `attempts_remaining = 0` cleanly to `held` (recording `error_kind = 'lease_expired'`), which ensures a poison payload can never loop forever.
- Lock ordering is always `endpoints` before `deliveries`, which prevents deadlocks.
- On `SIGTERM` / `SIGINT`, `worker.ts` stops claiming new work and waits for in-flight HTTP calls to finish before closing the pool, so active deliveries can complete cleanly during deploys.

## Duplicate delivery (at-least-once semantics)

**Yes, a recipient can receive the same event more than once**, for example, if the worker crashes or loses network right after the recipient returned `200 OK` (before the DB commit could complete), or when an operator manually replays a delivered event.

Every outbound delivery attaches stable headers so the receiving app will be able to deduplicate safely:
- `X-Outbox-Delivery-Id` (which stays stable across retries and replays of the same `(event, endpoint)`)
- `X-Outbox-Event-Id`
- `X-Outbox-Event-Type`
- `X-Outbox-Attempt` (monotonic attempt counter)
- `X-Outbox-Timestamp` + `X-Outbox-Signature` (HMAC-SHA256 over timestamp + raw body)

Receiving apps should store processed `X-Outbox-Delivery-Id` values in a unique DB column or idempotency key table and return `2xx` on repeats, which keeps their handlers idempotent.

## Slow-app isolation (stopping head-of-line blocking)

- `claimDeliveries` partitions rows by `endpoint_id` using `ROW_NUMBER()` and subtracts currently active `leased` rows from that endpoint's `max_concurrency` (or `1` when `recovery_mode = true`), which stops any single endpoint from monopolizing the worker.
- With `OUTBOX_WORKER_MAX_IN_FLIGHT=12` and default `max_concurrency=4`, one slow `5s` recipient can hold at most `4` worker slots, which leaves `8` slots free for healthy recipients.
- Outbound `fetch` uses `AbortSignal.timeout(endpoint.timeout_ms)` (default `10s`) and `redirect: "manual"`, and DB connections are released **before** any HTTP call or simulator `setTimeout(5000)`, so slow network calls would never starve the Postgres pool.
- Verified locally (`evt_slow_demo_1`): with `Warehouse` set to `Slow 5s`, `Analytics` (`10ms`) and `Orders` (`22ms`) delivered in `0.85-0.86s` total while `Warehouse` remained leased and finished at `5.87s`, which confirmed that healthy endpoints can still drain without waiting.

## What breaks first at 100x traffic (and known live tradeoffs)

1. **Cross-region Postgres RTT (visible live today):** On the free-tier split (`Railway` compute talking to `Render` PostgreSQL in Singapore over the public internet), healthy P95 delivery latency currently measures around `2.0s` to `3.45s` even when the simulated receiver responds instantly. Moving compute and Postgres into the same private region/VPC would remove most of that overhead.
2. **Single Postgres table polling & connection pool:** Frequent `FOR UPDATE SKIP LOCKED` scans and 3s UI polling against one small instance would saturate CPU/IOPS and pool connections first. To fix this, we can add `LISTEN/NOTIFY` or a dedicated broker (SQS/Kafka/NATS) for hot dispatch while keeping Postgres as the audit and system of record, partition `deliveries` and `delivery_attempts` by time, and run read replicas so `/events` can be served without hitting the primary.
3. **Multi-worker concurrency overshoot:** `active_leases` counting in `claimDeliveries` is exact for 1 worker replica (the current production setup), which means it can briefly overshoot `max_concurrency` if we run 2+ concurrent workers. To handle that, we would add per-endpoint shard assignment, advisory locks, or a Redis/token-bucket limiter.
4. **Storage growth (`raw_body` + `delivery_attempts`):** At 100x traffic, 1 MB bodies would fill a free-tier 1 GB Postgres instance quickly. We can fix this by storing large payloads in object storage (S3/R2) keyed by `body_sha256` and pruning old delivered attempt snippets on a schedule so the database stays lean.
5. **Outbound DNS rebinding (TOCTOU):** `url-safety.ts` validates DNS resolution before calling `fetch()`, which resolves DNS again under the hood. Pinning the validated IP via a custom `undici` dispatcher (or routing outbound traffic through an isolated egress proxy) would close that window.
6. **Single shared worker pool under extreme bursts:** Separating worker pools by destination tier or latency class (fast vs slow/recovering) would ensure bursts of slow traffic can never compete for the same process memory or sockets.
