CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Inbound providers (Stripe, Shopify, GitHub, custom)
CREATE TABLE sources (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  provider       TEXT NOT NULL DEFAULT 'generic'
                   CHECK (provider IN ('stripe', 'shopify', 'github', 'generic')),
  signing_secret TEXT,
  enabled        BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Delivery recipients (real external URLs or built-in simulated receivers)
CREATE TABLE endpoints (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                 TEXT UNIQUE,
  name                 TEXT NOT NULL,
  url                  TEXT NOT NULL,
  probe_url            TEXT,
  signing_secret       TEXT NOT NULL,
  max_concurrency      INT NOT NULL DEFAULT 4 CHECK (max_concurrency BETWEEN 1 AND 32),
  max_attempts         INT NOT NULL DEFAULT 6 CHECK (max_attempts BETWEEN 1 AND 20),
  timeout_ms           INT NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
  is_simulated         BOOLEAN NOT NULL DEFAULT false,
  simulator_mode       TEXT CHECK (simulator_mode IN ('healthy', 'error_500', 'error_429', 'slow_5s')),
  consecutive_failures INT NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  recovery_mode        BOOLEAN NOT NULL DEFAULT false,
  enabled              BOOLEAN NOT NULL DEFAULT true,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Fan-out routing: one source -> many endpoints independently
CREATE TABLE subscriptions (
  source_id   UUID NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  endpoint_id UUID NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, endpoint_id)
);

-- 4. Immutable inbound webhook record (exact raw bytes preserved; sensitive headers redacted)
CREATE TABLE webhook_events (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id          UUID NOT NULL REFERENCES sources(id),
  external_event_id  TEXT,
  event_type         TEXT,
  customer_key       TEXT,
  content_type       TEXT NOT NULL DEFAULT 'application/json',
  headers            JSONB NOT NULL,
  raw_body           BYTEA NOT NULL,
  body_size_bytes    INT NOT NULL CHECK (body_size_bytes >= 0),
  body_sha256        TEXT NOT NULL,
  is_valid_json      BOOLEAN NOT NULL DEFAULT true,
  signature_verified BOOLEAN,
  simulator_batch_id UUID,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX webhook_events_source_ext_uq
  ON webhook_events (source_id, external_event_id)
  WHERE external_event_id IS NOT NULL;
CREATE INDEX webhook_events_received_idx
  ON webhook_events (received_at DESC, id DESC);
CREATE INDEX webhook_events_customer_idx
  ON webhook_events (customer_key)
  WHERE customer_key IS NOT NULL;
CREATE INDEX webhook_events_sim_batch_idx
  ON webhook_events (simulator_batch_id)
  WHERE simulator_batch_id IS NOT NULL;

-- 5. Outages: at most one open outage per endpoint (opened after 3 consecutive failed attempts)
CREATE TABLE outages (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint_id       UUID NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at       TIMESTAMPTZ,
  trigger_reason    TEXT NOT NULL,
  last_error        TEXT,
  last_probe_at     TIMESTAMPTZ,
  last_probe_status INT,
  last_probe_error  TEXT
);

CREATE UNIQUE INDEX outages_open_endpoint_uq
  ON outages (endpoint_id)
  WHERE resolved_at IS NULL;

-- 6. Durable delivery queue: one row per (webhook_event, endpoint)
CREATE TABLE deliveries (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_event_id   UUID NOT NULL REFERENCES webhook_events(id) ON DELETE CASCADE,
  endpoint_id        UUID NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  outage_id          UUID REFERENCES outages(id) ON DELETE SET NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending', 'leased', 'retrying', 'delivered', 'held')),
  attempt_count      INT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  attempts_remaining INT NOT NULL CHECK (attempts_remaining >= 0),
  next_attempt_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by          TEXT,
  locked_until       TIMESTAMPTZ,
  lease_token        UUID,
  recovery_pending   BOOLEAN NOT NULL DEFAULT false,
  last_http_status   INT,
  last_latency_ms    INT,
  last_error         TEXT,
  delivered_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (webhook_event_id, endpoint_id)
);

CREATE INDEX deliveries_claim_idx
  ON deliveries (endpoint_id, next_attempt_at, id)
  WHERE status IN ('pending', 'retrying');
CREATE INDEX deliveries_lease_expiry_idx
  ON deliveries (locked_until)
  WHERE status = 'leased';
CREATE INDEX deliveries_outage_idx
  ON deliveries (outage_id)
  WHERE outage_id IS NOT NULL;
CREATE INDEX deliveries_event_idx
  ON deliveries (webhook_event_id);
CREATE INDEX deliveries_recovery_idx
  ON deliveries (endpoint_id)
  WHERE recovery_pending = true AND status IN ('pending', 'retrying', 'leased');
CREATE INDEX deliveries_created_desc_idx
  ON deliveries (created_at DESC, id DESC);

-- 7. Append-only attempt history
CREATE TABLE delivery_attempts (
  id               BIGSERIAL PRIMARY KEY,
  delivery_id      UUID NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt_number   INT NOT NULL CHECK (attempt_number >= 1),
  http_status      INT,
  latency_ms       INT NOT NULL CHECK (latency_ms >= 0),
  error_kind       TEXT,
  error_message    TEXT,
  response_snippet TEXT,
  attempted_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (delivery_id, attempt_number)
);

CREATE INDEX delivery_attempts_delivery_idx
  ON delivery_attempts (delivery_id, attempt_number DESC);
