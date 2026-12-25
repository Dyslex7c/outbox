export type Provider = "stripe" | "shopify" | "github" | "generic";

export type SimulatorMode = "healthy" | "error_500" | "error_429" | "slow_5s";

export type DeliveryStatus =
  | "pending"
  | "leased"
  | "retrying"
  | "delivered"
  | "held";

export type ErrorKind =
  | "http_error"
  | "timeout"
  | "network_error"
  | "ssrf_blocked"
  | "redirect_blocked"
  | "lease_expired";

export interface SourceRow {
  id: string;
  slug: string;
  name: string;
  provider: Provider;
  signing_secret: string | null;
  enabled: boolean;
  created_at: Date;
}

export interface EndpointRow {
  id: string;
  slug: string | null;
  name: string;
  url: string;
  probe_url: string | null;
  signing_secret: string;
  max_concurrency: number;
  max_attempts: number;
  timeout_ms: number;
  is_simulated: boolean;
  simulator_mode: SimulatorMode | null;
  consecutive_failures: number;
  recovery_mode: boolean;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface ClaimedDelivery {
  id: string;
  webhook_event_id: string;
  endpoint_id: string;
  outage_id: string | null;
  attempt_count: number;
  attempts_remaining: number;
  lease_token: string;
  recovery_pending: boolean;
  // Endpoint metadata
  endpoint_name: string;
  endpoint_url: string;
  endpoint_signing_secret: string;
  endpoint_timeout_ms: number;
  endpoint_is_simulated: boolean;
  endpoint_max_attempts: number;
  // Event metadata
  event_type: string | null;
  content_type: string;
  raw_body: Buffer;
}

export interface OutageSummary {
  id: string;
  endpoint_id: string;
  endpoint_name: string;
  endpoint_url: string;
  started_at: Date;
  resolved_at: Date | null;
  duration_seconds: number;
  trigger_reason: string;
  last_error: string | null;
  last_probe_at: Date | null;
  last_probe_status: number | null;
  last_probe_error: string | null;
  webhooks_involved: number;
  distinct_customers_impacted: number;
  unattributed_webhooks: number;
  held_count: number;
  retrying_count: number;
}
