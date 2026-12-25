import type { Pool } from "pg";
import { getEnvInt } from "../db/env";
import { getPool, withTransaction } from "../db/pool";
import { signOutboxPayload } from "./signing";
import type { EndpointRow, OutageSummary } from "./types";
import {
  SsrfBlockedError,
  assertSafeOutboundUrl,
  resolveProbeUrl,
  type LookupFn,
} from "./url-safety";

export function getOutageFailureThreshold(): number {
  return getEnvInt("OUTBOX_OUTAGE_THRESHOLD", 3, 1);
}

export async function getOpenOutages(pool: Pool = getPool()): Promise<OutageSummary[]> {
  const res = await pool.query<{
    id: string;
    endpoint_id: string;
    endpoint_name: string;
    endpoint_url: string;
    started_at: Date;
    resolved_at: Date | null;
    duration_seconds: string;
    trigger_reason: string;
    last_error: string | null;
    last_probe_at: Date | null;
    last_probe_status: number | null;
    last_probe_error: string | null;
    webhooks_involved: string;
    distinct_customers_impacted: string;
    unattributed_webhooks: string;
    held_count: string;
    retrying_count: string;
  }>(`
    SELECT
      o.id,
      o.endpoint_id,
      e.name AS endpoint_name,
      e.url AS endpoint_url,
      o.started_at,
      o.resolved_at,
      EXTRACT(EPOCH FROM (COALESCE(o.resolved_at, now()) - o.started_at))::float8 AS duration_seconds,
      o.trigger_reason,
      o.last_error,
      o.last_probe_at,
      o.last_probe_status,
      o.last_probe_error,
      COUNT(DISTINCT d.webhook_event_id)::int AS webhooks_involved,
      COUNT(DISTINCT w.customer_key) FILTER (WHERE w.customer_key IS NOT NULL)::int AS distinct_customers_impacted,
      COUNT(DISTINCT d.webhook_event_id) FILTER (WHERE w.customer_key IS NULL)::int AS unattributed_webhooks,
      COUNT(d.id) FILTER (WHERE d.status = 'held')::int AS held_count,
      COUNT(d.id) FILTER (WHERE d.status = 'retrying')::int AS retrying_count
    FROM outages o
    JOIN endpoints e ON e.id = o.endpoint_id
    LEFT JOIN deliveries d ON d.outage_id = o.id
    LEFT JOIN webhook_events w ON w.id = d.webhook_event_id
    WHERE o.resolved_at IS NULL
    GROUP BY o.id, e.id
    ORDER BY o.started_at ASC
  `);

  return res.rows.map((r) => ({
    id: r.id,
    endpoint_id: r.endpoint_id,
    endpoint_name: r.endpoint_name,
    endpoint_url: r.endpoint_url,
    started_at: r.started_at,
    resolved_at: r.resolved_at,
    duration_seconds: Number(r.duration_seconds),
    trigger_reason: r.trigger_reason,
    last_error: r.last_error,
    last_probe_at: r.last_probe_at,
    last_probe_status: r.last_probe_status,
    last_probe_error: r.last_probe_error,
    webhooks_involved: Number(r.webhooks_involved),
    distinct_customers_impacted: Number(r.distinct_customers_impacted),
    unattributed_webhooks: Number(r.unattributed_webhooks),
    held_count: Number(r.held_count),
    retrying_count: Number(r.retrying_count),
  }));
}

export class OutageNotFoundError extends Error {
  constructor(outageId: string) {
    super(`Outage not found: ${outageId}`);
    this.name = "OutageNotFoundError";
  }
}

export class OutageAlreadyResolvedError extends Error {
  constructor(outageId: string) {
    super(`Outage already resolved: ${outageId}`);
    this.name = "OutageAlreadyResolvedError";
  }
}

export interface RecoverOutageResult {
  ok: boolean;
  outageResolved: boolean;
  probeStatus: number | null;
  probeLatencyMs: number;
  probeError: string | null;
  released: number;
}

/**
 * Single-click "Check & re-deliver" flow:
 * 1. Sends exactly one signed POST probe (outbox.ping) without holding a DB connection.
 * 2. If non-2xx or network/SSRF error, records probe details and leaves events held.
 * 3. If 2xx, resolves the outage, resets consecutive_failures, enables recovery_mode
 *    (so the worker drains events strictly one at a time), and releases held/retrying
 *    deliveries for this outage without resetting monotonic attempt_count.
 */
export async function recoverOutage(
  outageId: string,
  options: {
    pool?: Pool;
    fetchFn?: typeof fetch;
    allowPrivateHosts?: boolean;
    lookupFn?: LookupFn;
  } = {},
): Promise<RecoverOutageResult> {
  const pool = options.pool ?? getPool();
  const fetchFn = options.fetchFn ?? fetch;

  const rowRes = await pool.query<{
    outage_id: string;
    resolved_at: Date | null;
    endpoint_id: string;
    endpoint_url: string;
    probe_url: string | null;
    signing_secret: string;
    max_attempts: number;
    timeout_ms: number;
    is_simulated: boolean;
  }>(
    `SELECT
       o.id AS outage_id,
       o.resolved_at,
       e.id AS endpoint_id,
       e.url AS endpoint_url,
       e.probe_url,
       e.signing_secret,
       e.max_attempts,
       e.timeout_ms,
       e.is_simulated
     FROM outages o
     JOIN endpoints e ON e.id = o.endpoint_id
     WHERE o.id = $1`,
    [outageId],
  );

  if (rowRes.rowCount === 0) {
    throw new OutageNotFoundError(outageId);
  }
  const row = rowRes.rows[0];
  if (row.resolved_at !== null) {
    throw new OutageAlreadyResolvedError(outageId);
  }

  const targetRawUrl = resolveProbeUrl({
    id: row.endpoint_id,
    url: row.endpoint_url,
    probe_url: row.probe_url,
    is_simulated: row.is_simulated,
  });

  const timestampSec = Math.floor(Date.now() / 1000);
  const probeBody = Buffer.from(
    JSON.stringify({
      type: "outbox.ping",
      endpoint_id: row.endpoint_id,
      outage_id: row.outage_id,
      timestamp: new Date(timestampSec * 1000).toISOString(),
    }),
    "utf8",
  );
  const signature = signOutboxPayload(row.signing_secret, timestampSec, probeBody);

  const startedAt = Date.now();
  let probeStatus: number | null = null;
  let probeError: string | null = null;
  let probeOk = false;

  try {
    const safeUrl = await assertSafeOutboundUrl(targetRawUrl, {
      isSimulated: row.is_simulated,
      endpointId: row.endpoint_id,
      allowPrivateHosts: options.allowPrivateHosts,
      lookupFn: options.lookupFn,
    });

    const response = await fetchFn(safeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Outbox-Event-Type": "outbox.ping",
        "X-Outbox-Delivery-Id": `probe_${row.outage_id}`,
        "X-Outbox-Timestamp": String(timestampSec),
        "X-Outbox-Signature": signature,
      },
      body: probeBody,
      redirect: "manual",
      signal: AbortSignal.timeout(row.timeout_ms),
    });

    probeStatus = response.status;
    // Drain body so socket returns cleanly to the pool.
    await response.arrayBuffer().catch(() => {});

    if (response.status >= 200 && response.status < 300) {
      probeOk = true;
    } else if (response.status >= 300 && response.status < 400) {
      probeError = `Unexpected redirect status ${response.status} (redirects are blocked)`;
    } else {
      probeError = `Probe returned HTTP ${response.status}`;
    }
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      probeError = err.message;
    } else if (err instanceof Error && err.name === "TimeoutError") {
      probeError = `Probe timed out after ${row.timeout_ms}ms`;
    } else {
      probeError = err instanceof Error ? err.message : String(err);
    }
  }

  const probeLatencyMs = Date.now() - startedAt;

  if (!probeOk) {
    await pool.query(
      `UPDATE outages
       SET last_probe_at = now(),
           last_probe_status = $2,
           last_probe_error = $3
       WHERE id = $1`,
      [row.outage_id, probeStatus, probeError],
    );

    return {
      ok: false,
      outageResolved: false,
      probeStatus,
      probeLatencyMs,
      probeError,
      released: 0,
    };
  }

  const released = await withTransaction(async (client) => {
    const epRes = await client.query<Pick<EndpointRow, "id" | "max_attempts">>(
      `SELECT id, max_attempts FROM endpoints WHERE id = $1 FOR UPDATE`,
      [row.endpoint_id],
    );
    const maxAttempts = epRes.rows[0]?.max_attempts ?? row.max_attempts;

    await client.query(
      `UPDATE outages
       SET resolved_at = now(),
           last_probe_at = now(),
           last_probe_status = $2,
           last_probe_error = NULL
       WHERE id = $1 AND resolved_at IS NULL`,
      [row.outage_id, probeStatus],
    );

    // Release held/retrying events belonging to this outage; keep attempt_count monotonic!
    const releaseRes = await client.query(
      `UPDATE deliveries
       SET status = 'pending',
           attempts_remaining = $2,
           next_attempt_at = now(),
           recovery_pending = true,
           locked_by = NULL,
           locked_until = NULL,
           lease_token = NULL,
           updated_at = now()
       WHERE outage_id = $1
         AND status IN ('held', 'retrying')`,
      [row.outage_id, maxAttempts],
    );
    const count = releaseRes.rowCount ?? 0;

    await client.query(
      `UPDATE endpoints
       SET consecutive_failures = 0,
           recovery_mode = CASE WHEN $2 > 0 THEN true ELSE recovery_mode END,
           updated_at = now()
       WHERE id = $1`,
      [row.endpoint_id, count],
    );

    return count;
  }, pool);

  return {
    ok: true,
    outageResolved: true,
    probeStatus,
    probeLatencyMs,
    probeError: null,
    released,
  };
}
