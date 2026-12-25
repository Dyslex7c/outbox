import type { Pool } from "pg";
import { getPool, withTransaction } from "../db/pool";
import { calculateBackoffMs, parseRetryAfterMs } from "./backoff";
import { getOutageFailureThreshold } from "./outages";
import { signOutboxPayload } from "./signing";
import type { ClaimedDelivery, DeliveryStatus, ErrorKind } from "./types";
import {
  SsrfBlockedError,
  assertSafeOutboundUrl,
  resolveOutboundUrl,
  type LookupFn,
} from "./url-safety";

const MAX_RESPONSE_SNIPPET_BYTES = 2048;

function truncateSnippet(buf: Uint8Array): string | null {
  if (buf.byteLength === 0) return null;
  const slice = buf.subarray(0, MAX_RESPONSE_SNIPPET_BYTES);
  const text = Buffer.from(slice).toString("utf8").trim();
  return text.length > 0 ? text : null;
}

function classifyTriggerReason(
  errorKind: ErrorKind,
  httpStatus: number | null,
): string {
  if (httpStatus !== null) return `http_${httpStatus}`;
  return errorKind;
}

/**
 * Reclaims expired leases that have exhausted attempts_remaining so a poison
 * message that repeatedly crashes the worker moves cleanly to 'held'.
 * Always locks endpoints before deliveries to keep lock ordering deadlock-free.
 */
export async function sweepExpiredExhaustedLeases(
  pool: Pool = getPool(),
  outageThreshold: number = getOutageFailureThreshold(),
): Promise<number> {
  const candidates = await pool.query<{
    id: string;
    endpoint_id: string;
    attempt_count: number;
  }>(
    `SELECT id, endpoint_id, attempt_count
     FROM deliveries
     WHERE status = 'leased'
       AND locked_until < now()
       AND attempts_remaining = 0
     ORDER BY endpoint_id ASC, id ASC
     LIMIT 50`,
  );

  let swept = 0;
  for (const row of candidates.rows) {
    const didSweep = await withTransaction(async (client) => {
      const epRes = await client.query<{ consecutive_failures: number }>(
        `SELECT consecutive_failures FROM endpoints WHERE id = $1 FOR UPDATE`,
        [row.endpoint_id],
      );
      if (epRes.rowCount === 0) return false;

      const dRes = await client.query<{
        id: string;
        attempt_count: number;
        outage_id: string | null;
      }>(
        `SELECT id, attempt_count, outage_id
         FROM deliveries
         WHERE id = $1
           AND status = 'leased'
           AND locked_until < now()
           AND attempts_remaining = 0
         FOR UPDATE`,
        [row.id],
      );
      if (dRes.rowCount === 0) return false;

      const delivery = dRes.rows[0];
      const newFailures = epRes.rows[0].consecutive_failures + 1;

      await client.query(
        `INSERT INTO delivery_attempts (
           delivery_id, attempt_number, http_status, latency_ms, error_kind, error_message
         )
         VALUES ($1, $2, NULL, 0, 'lease_expired', 'Worker lease expired after final attempt')
         ON CONFLICT (delivery_id, attempt_number) DO NOTHING`,
        [delivery.id, delivery.attempt_count],
      );

      let outageId = delivery.outage_id;
      const openRes = await client.query<{ id: string }>(
        `SELECT id FROM outages WHERE endpoint_id = $1 AND resolved_at IS NULL`,
        [row.endpoint_id],
      );
      if (openRes.rowCount && openRes.rowCount > 0) {
        outageId = openRes.rows[0].id;
        await client.query(
          `UPDATE outages SET last_error = $2 WHERE id = $1`,
          [outageId, "Worker lease expired after final attempt"],
        );
      } else if (newFailures >= outageThreshold) {
        const created = await client.query<{ id: string }>(
          `INSERT INTO outages (endpoint_id, trigger_reason, last_error)
           VALUES ($1, 'lease_expired', 'Worker lease expired after final attempt')
           ON CONFLICT (endpoint_id) WHERE resolved_at IS NULL
           DO UPDATE SET last_error = EXCLUDED.last_error
           RETURNING id`,
          [row.endpoint_id],
        );
        outageId = created.rows[0].id;
        await client.query(
          `UPDATE deliveries
           SET status = 'held', outage_id = $2, updated_at = now()
           WHERE endpoint_id = $1 AND status = 'retrying' AND attempt_count > 0`,
          [row.endpoint_id, outageId],
        );
      }

      await client.query(
        `UPDATE deliveries
         SET status = 'held',
             outage_id = COALESCE($2, outage_id),
             locked_by = NULL,
             locked_until = NULL,
             lease_token = NULL,
             last_error = 'Worker lease expired after final attempt',
             recovery_pending = false,
             updated_at = now()
         WHERE id = $1`,
        [delivery.id, outageId],
      );

      await client.query(
        `UPDATE endpoints
         SET consecutive_failures = $2,
             recovery_mode = CASE WHEN $2 >= $3 THEN false ELSE recovery_mode END,
             updated_at = now()
         WHERE id = $1`,
        [row.endpoint_id, newFailures, outageThreshold],
      );

      return true;
    }, pool);

    if (didSweep) swept += 1;
  }

  return swept;
}

export interface ClaimDeliveriesOptions {
  workerId: string;
  limit: number;
  leaseSeconds: number;
  pool?: Pool;
  /** Optional filter used by tests or dedicated endpoint workers */
  endpointIds?: string[];
}

/**
 * Atomically claims due deliveries (including expired leases with remaining attempts)
 * using FOR UPDATE SKIP LOCKED with strict per-endpoint concurrency isolation.
 * When endpoints.recovery_mode = true, effective concurrency for that endpoint is 1
 * so recovered events drain strictly one at a time.
 */
export async function claimDeliveries(
  options: ClaimDeliveriesOptions,
): Promise<ClaimedDelivery[]> {
  if (options.limit <= 0) return [];
  const pool = options.pool ?? getPool();
  const hasEndpointFilter =
    Array.isArray(options.endpointIds) && options.endpointIds.length > 0;

  const claimedIdsRes = await pool.query<{ id: string }>(
    `WITH active_leases AS (
       SELECT endpoint_id, COUNT(*) AS in_flight
       FROM deliveries
       WHERE status = 'leased'
         AND locked_until > now()
       GROUP BY endpoint_id
     ),
     candidates AS (
       SELECT
         d.id,
         d.next_attempt_at,
         d.created_at,
         ROW_NUMBER() OVER (
           PARTITION BY d.endpoint_id
           ORDER BY
             CASE WHEN d.recovery_pending THEN 0 ELSE 1 END ASC,
             d.next_attempt_at ASC,
             d.created_at ASC,
             d.id ASC
         ) AS rn,
         GREATEST(
           (CASE WHEN e.recovery_mode THEN 1 ELSE e.max_concurrency END) - COALESCE(a.in_flight, 0),
           0
         ) AS free_slots
       FROM deliveries d
       JOIN endpoints e ON e.id = d.endpoint_id
       LEFT JOIN active_leases a ON a.endpoint_id = d.endpoint_id
       WHERE e.enabled = true
         AND ($4::boolean = false OR d.endpoint_id = ANY($5::uuid[]))
         AND (
           (d.status IN ('pending', 'retrying') AND d.next_attempt_at <= now())
           OR (d.status = 'leased' AND d.locked_until < now() AND d.attempts_remaining > 0)
         )
     ),
     locked AS (
       SELECT d.id
       FROM deliveries d
       JOIN candidates c ON c.id = d.id
       WHERE c.rn <= c.free_slots
         AND (
           (d.status IN ('pending', 'retrying') AND d.next_attempt_at <= now())
           OR (d.status = 'leased' AND d.locked_until < now() AND d.attempts_remaining > 0)
         )
       ORDER BY c.rn ASC, c.next_attempt_at ASC, c.created_at ASC, d.id ASC
       LIMIT $1
       FOR UPDATE OF d SKIP LOCKED
     )
     UPDATE deliveries d
     SET status = 'leased',
         locked_by = $2,
         locked_until = now() + make_interval(secs => $3),
         lease_token = gen_random_uuid(),
         attempt_count = d.attempt_count + 1,
         attempts_remaining = GREATEST(d.attempts_remaining - 1, 0),
         updated_at = now()
     FROM locked
     WHERE d.id = locked.id
     RETURNING d.id`,
    [
      options.limit,
      options.workerId,
      options.leaseSeconds,
      hasEndpointFilter,
      hasEndpointFilter ? options.endpointIds : [],
    ],
  );

  if (claimedIdsRes.rowCount === 0) return [];
  const ids = claimedIdsRes.rows.map((r) => r.id);

  const detailRes = await pool.query<ClaimedDelivery>(
    `SELECT
       d.id,
       d.webhook_event_id,
       d.endpoint_id,
       d.outage_id,
       d.attempt_count,
       d.attempts_remaining,
       d.lease_token,
       d.recovery_pending,
       e.name AS endpoint_name,
       e.url AS endpoint_url,
       e.signing_secret AS endpoint_signing_secret,
       e.timeout_ms AS endpoint_timeout_ms,
       e.is_simulated AS endpoint_is_simulated,
       e.max_attempts AS endpoint_max_attempts,
       w.event_type,
       w.content_type,
       w.raw_body
     FROM deliveries d
     JOIN endpoints e ON e.id = d.endpoint_id
     JOIN webhook_events w ON w.id = d.webhook_event_id
     WHERE d.id = ANY($1::uuid[])
       AND d.locked_by = $2
       AND d.status = 'leased'
     ORDER BY d.next_attempt_at ASC, d.created_at ASC, d.id ASC`,
    [ids, options.workerId],
  );

  return detailRes.rows;
}

export interface HttpDeliveryOutcome {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  errorKind: ErrorKind | null;
  errorMessage: string | null;
  responseSnippet: string | null;
  retryAfterHeader: string | null;
}

export async function sendDeliveryHttp(
  claimed: ClaimedDelivery,
  options: {
    fetchFn?: typeof fetch;
    allowPrivateHosts?: boolean;
    lookupFn?: LookupFn;
  } = {},
): Promise<HttpDeliveryOutcome> {
  const fetchFn = options.fetchFn ?? fetch;
  const rawUrl = resolveOutboundUrl({
    id: claimed.endpoint_id,
    url: claimed.endpoint_url,
    is_simulated: claimed.endpoint_is_simulated,
  });

  const startedAt = Date.now();
  try {
    const safeUrl = await assertSafeOutboundUrl(rawUrl, {
      isSimulated: claimed.endpoint_is_simulated,
      endpointId: claimed.endpoint_id,
      allowPrivateHosts: options.allowPrivateHosts,
      lookupFn: options.lookupFn,
    });

    const timestampSec = Math.floor(Date.now() / 1000);
    const signature = signOutboxPayload(
      claimed.endpoint_signing_secret,
      timestampSec,
      claimed.raw_body,
    );

    const headers: Record<string, string> = {
      "Content-Type": claimed.content_type || "application/json",
      "X-Outbox-Delivery-Id": claimed.id,
      "X-Outbox-Event-Id": claimed.webhook_event_id,
      "X-Outbox-Attempt": String(claimed.attempt_count),
      "X-Outbox-Timestamp": String(timestampSec),
      "X-Outbox-Signature": signature,
    };
    if (claimed.event_type && /^[\x20-\x7E]+$/.test(claimed.event_type)) {
      headers["X-Outbox-Event-Type"] = claimed.event_type;
    }

    const bodyBytes = new Uint8Array(claimed.raw_body);
    const response = await fetchFn(safeUrl, {
      method: "POST",
      headers,
      body: bodyBytes,
      redirect: "manual",
      signal: AbortSignal.timeout(claimed.endpoint_timeout_ms),
    });

    const respBuf = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const latencyMs = Date.now() - startedAt;
    const snippet = truncateSnippet(respBuf);

    if (response.status >= 200 && response.status < 300) {
      return {
        ok: true,
        httpStatus: response.status,
        latencyMs,
        errorKind: null,
        errorMessage: null,
        responseSnippet: snippet,
        retryAfterHeader: null,
      };
    }

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        httpStatus: response.status,
        latencyMs,
        errorKind: "redirect_blocked",
        errorMessage: `Unexpected redirect status ${response.status} (redirects are blocked)`,
        responseSnippet: snippet,
        retryAfterHeader: null,
      };
    }

    return {
      ok: false,
      httpStatus: response.status,
      latencyMs,
      errorKind: "http_error",
      errorMessage: `HTTP ${response.status}`,
      responseSnippet: snippet,
      retryAfterHeader: response.headers.get("retry-after"),
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    if (err instanceof SsrfBlockedError) {
      return {
        ok: false,
        httpStatus: null,
        latencyMs,
        errorKind: "ssrf_blocked",
        errorMessage: err.message,
        responseSnippet: null,
        retryAfterHeader: null,
      };
    }
    if (err instanceof Error && err.name === "TimeoutError") {
      return {
        ok: false,
        httpStatus: null,
        latencyMs,
        errorKind: "timeout",
        errorMessage: `Request timed out after ${claimed.endpoint_timeout_ms}ms`,
        responseSnippet: null,
        retryAfterHeader: null,
      };
    }
    return {
      ok: false,
      httpStatus: null,
      latencyMs,
      errorKind: "network_error",
      errorMessage: err instanceof Error ? err.message : String(err),
      responseSnippet: null,
      retryAfterHeader: null,
    };
  }
}

export interface FinishSuccessResult {
  applied: boolean;
  reason?: "stale_lease_token";
  outageResolved: boolean;
  releasedFromOutage: number;
}

/**
 * Commits a successful HTTP 2xx delivery guarded by the fencing lease_token.
 * Resets endpoint consecutive_failures and resolves any open outage (draining
 * any held rows from that outage one at a time via recovery_mode = true).
 */
export async function finishDeliverySuccess(input: {
  deliveryId: string;
  endpointId: string;
  leaseToken: string;
  attemptNumber: number;
  httpStatus: number;
  latencyMs: number;
  responseSnippet: string | null;
  pool?: Pool;
}): Promise<FinishSuccessResult> {
  const pool = input.pool ?? getPool();

  return withTransaction(async (client) => {
    // Lock endpoint first to match sweepExpiredExhaustedLeases/recoverOutage lock order.
    const epRes = await client.query<{
      max_attempts: number;
      recovery_mode: boolean;
    }>(
      `SELECT max_attempts, recovery_mode
       FROM endpoints
       WHERE id = $1
       FOR UPDATE`,
      [input.endpointId],
    );
    if (epRes.rowCount === 0) {
      return {
        applied: false,
        reason: "stale_lease_token",
        outageResolved: false,
        releasedFromOutage: 0,
      };
    }
    const endpoint = epRes.rows[0];

    // Fencing-token check: rejects stale workers whose lease expired and was reclaimed.
    const dRes = await client.query<{ id: string }>(
      `SELECT id
       FROM deliveries
       WHERE id = $1
         AND status = 'leased'
         AND lease_token = $2
       FOR UPDATE`,
      [input.deliveryId, input.leaseToken],
    );
    if (dRes.rowCount === 0) {
      return {
        applied: false,
        reason: "stale_lease_token",
        outageResolved: false,
        releasedFromOutage: 0,
      };
    }

    await client.query(
      `INSERT INTO delivery_attempts (
         delivery_id, attempt_number, http_status, latency_ms, response_snippet
       )
       VALUES ($1, $2, $3, $4, $5)`,
      [
        input.deliveryId,
        input.attemptNumber,
        input.httpStatus,
        Math.max(0, Math.round(input.latencyMs)),
        input.responseSnippet,
      ],
    );

    await client.query(
      `UPDATE deliveries
       SET status = 'delivered',
           locked_by = NULL,
           locked_until = NULL,
           lease_token = NULL,
           recovery_pending = false,
           last_http_status = $2,
           last_latency_ms = $3,
           last_error = NULL,
           delivered_at = now(),
           updated_at = now()
       WHERE id = $1`,
      [input.deliveryId, input.httpStatus, Math.max(0, Math.round(input.latencyMs))],
    );

    // Resolve any open outage on this endpoint upon HTTP 2xx.
    const resolvedOutageRes = await client.query<{ id: string }>(
      `UPDATE outages
       SET resolved_at = now()
       WHERE endpoint_id = $1
         AND resolved_at IS NULL
       RETURNING id`,
      [input.endpointId],
    );

    let outageResolved = false;
    let releasedFromOutage = 0;

    if (resolvedOutageRes.rowCount && resolvedOutageRes.rowCount > 0) {
      outageResolved = true;
      const outageId = resolvedOutageRes.rows[0].id;
      const rel = await client.query(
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
        [outageId, endpoint.max_attempts],
      );
      releasedFromOutage = rel.rowCount ?? 0;
    }

    // Turn off sequential recovery_mode once all recovery_pending deliveries finish.
    let nextRecoveryMode = endpoint.recovery_mode;
    if (releasedFromOutage > 0) {
      nextRecoveryMode = true;
    } else if (endpoint.recovery_mode) {
      const remaining = await client.query(
        `SELECT 1
         FROM deliveries
         WHERE endpoint_id = $1
           AND recovery_pending = true
           AND status IN ('pending', 'retrying', 'leased')
         LIMIT 1`,
        [input.endpointId],
      );
      if (remaining.rowCount === 0) {
        nextRecoveryMode = false;
      }
    }

    await client.query(
      `UPDATE endpoints
       SET consecutive_failures = 0,
           recovery_mode = $2,
           updated_at = now()
       WHERE id = $1`,
      [input.endpointId, nextRecoveryMode],
    );

    return {
      applied: true,
      outageResolved,
      releasedFromOutage,
    };
  }, pool);
}

export interface FinishFailureResult {
  applied: boolean;
  reason?: "stale_lease_token";
  newStatus?: DeliveryStatus;
  outageOpened: boolean;
  outageId: string | null;
  consecutiveFailures?: number;
}

/**
 * Commits a failed delivery attempt guarded by the fencing lease_token.
 * Opens an outage only when consecutive_failures reaches outageThreshold (default 3),
 * and sweeps currently retrying deliveries for that endpoint into 'held' under the outage.
 */
export async function finishDeliveryFailure(input: {
  deliveryId: string;
  endpointId: string;
  leaseToken: string;
  attemptNumber: number;
  httpStatus: number | null;
  latencyMs: number;
  errorKind: ErrorKind;
  errorMessage: string;
  responseSnippet: string | null;
  retryAfterHeader?: string | null;
  outageThreshold?: number;
  baseBackoffMs?: number;
  capBackoffMs?: number;
  random?: () => number;
  pool?: Pool;
}): Promise<FinishFailureResult> {
  const pool = input.pool ?? getPool();
  const threshold = input.outageThreshold ?? getOutageFailureThreshold();

  return withTransaction(async (client) => {
    const epRes = await client.query<{
      consecutive_failures: number;
      recovery_mode: boolean;
    }>(
      `SELECT consecutive_failures, recovery_mode
       FROM endpoints
       WHERE id = $1
       FOR UPDATE`,
      [input.endpointId],
    );
    if (epRes.rowCount === 0) {
      return { applied: false, reason: "stale_lease_token", outageOpened: false, outageId: null };
    }
    const endpoint = epRes.rows[0];

    const dRes = await client.query<{
      id: string;
      attempt_count: number;
      attempts_remaining: number;
      outage_id: string | null;
    }>(
      `SELECT id, attempt_count, attempts_remaining, outage_id
       FROM deliveries
       WHERE id = $1
         AND status = 'leased'
         AND lease_token = $2
       FOR UPDATE`,
      [input.deliveryId, input.leaseToken],
    );
    if (dRes.rowCount === 0) {
      return { applied: false, reason: "stale_lease_token", outageOpened: false, outageId: null };
    }
    const delivery = dRes.rows[0];

    await client.query(
      `INSERT INTO delivery_attempts (
         delivery_id, attempt_number, http_status, latency_ms,
         error_kind, error_message, response_snippet
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.deliveryId,
        input.attemptNumber,
        input.httpStatus,
        Math.max(0, Math.round(input.latencyMs)),
        input.errorKind,
        input.errorMessage,
        input.responseSnippet,
      ],
    );

    const newFailures = endpoint.consecutive_failures + 1;
    let outageId: string | null = delivery.outage_id;
    let outageOpened = false;

    const openRes = await client.query<{ id: string }>(
      `SELECT id FROM outages WHERE endpoint_id = $1 AND resolved_at IS NULL`,
      [input.endpointId],
    );

    let newStatus: DeliveryStatus;
    let nextAttemptDelayMs: number | null = null;
    let nextRecoveryMode = endpoint.recovery_mode;

    if (openRes.rowCount && openRes.rowCount > 0) {
      outageId = openRes.rows[0].id;
      await client.query(
        `UPDATE outages SET last_error = $2 WHERE id = $1`,
        [outageId, input.errorMessage],
      );
      newStatus = "held";
      nextRecoveryMode = false;
    } else if (newFailures >= threshold) {
      const triggerReason = classifyTriggerReason(input.errorKind, input.httpStatus);
      const created = await client.query<{ id: string }>(
        `INSERT INTO outages (endpoint_id, trigger_reason, last_error)
         VALUES ($1, $2, $3)
         ON CONFLICT (endpoint_id) WHERE resolved_at IS NULL
         DO UPDATE SET last_error = EXCLUDED.last_error
         RETURNING id`,
        [input.endpointId, triggerReason, input.errorMessage],
      );
      outageId = created.rows[0].id;
      outageOpened = true;
      newStatus = "held";
      nextRecoveryMode = false;

      // Hold earlier retrying deliveries from the same failure streak under this outage.
      await client.query(
        `UPDATE deliveries
         SET status = 'held',
             outage_id = $2,
             recovery_pending = false,
             updated_at = now()
         WHERE endpoint_id = $1
           AND id <> $3
           AND status = 'retrying'
           AND attempt_count > 0`,
        [input.endpointId, outageId, input.deliveryId],
      );
    } else if (delivery.attempts_remaining > 0) {
      newStatus = "retrying";
      const retryAfterMs =
        input.httpStatus === 429
          ? parseRetryAfterMs(input.retryAfterHeader, Date.now(), input.capBackoffMs)
          : null;
      nextAttemptDelayMs =
        retryAfterMs ??
        calculateBackoffMs(delivery.attempt_count, {
          baseMs: input.baseBackoffMs,
          capMs: input.capBackoffMs,
          random: input.random,
        });
    } else {
      newStatus = "held";
    }

    if (newStatus === "retrying" && nextAttemptDelayMs !== null) {
      await client.query(
        `UPDATE deliveries
         SET status = 'retrying',
             outage_id = $2,
             locked_by = NULL,
             locked_until = NULL,
             lease_token = NULL,
             last_http_status = $3,
             last_latency_ms = $4,
             last_error = $5,
             next_attempt_at = now() + make_interval(secs => $6),
             updated_at = now()
         WHERE id = $1`,
        [
          input.deliveryId,
          outageId,
          input.httpStatus,
          Math.max(0, Math.round(input.latencyMs)),
          input.errorMessage,
          nextAttemptDelayMs / 1000,
        ],
      );
    } else {
      await client.query(
        `UPDATE deliveries
         SET status = 'held',
             outage_id = $2,
             locked_by = NULL,
             locked_until = NULL,
             lease_token = NULL,
             recovery_pending = false,
             last_http_status = $3,
             last_latency_ms = $4,
             last_error = $5,
             updated_at = now()
         WHERE id = $1`,
        [
          input.deliveryId,
          outageId,
          input.httpStatus,
          Math.max(0, Math.round(input.latencyMs)),
          input.errorMessage,
        ],
      );
    }

    if (nextRecoveryMode) {
      const remaining = await client.query(
        `SELECT 1
         FROM deliveries
         WHERE endpoint_id = $1
           AND recovery_pending = true
           AND status IN ('pending', 'retrying', 'leased')
         LIMIT 1`,
        [input.endpointId],
      );
      if (remaining.rowCount === 0) {
        nextRecoveryMode = false;
      }
    }

    await client.query(
      `UPDATE endpoints
       SET consecutive_failures = $2,
           recovery_mode = $3,
           updated_at = now()
       WHERE id = $1`,
      [input.endpointId, newFailures, nextRecoveryMode],
    );

    return {
      applied: true,
      newStatus,
      outageOpened,
      outageId,
      consecutiveFailures: newFailures,
    };
  }, pool);
}

/**
 * Re-queues existing deliveries without inserting duplicate delivery rows and
 * without resetting monotonic attempt_count. Unexpired leased rows are skipped.
 */
export async function replayDeliveries(input: {
  deliveryIds?: string[];
  status?: DeliveryStatus;
  endpointId?: string;
  sourceId?: string;
  outageId?: string;
  pool?: Pool;
}): Promise<{ replayed: number; deliveryIds: string[] }> {
  const pool = input.pool ?? getPool();
  const conditions: string[] = [
    `(d.status <> 'leased' OR d.locked_until < now())`,
  ];
  const values: unknown[] = [];

  if (input.deliveryIds && input.deliveryIds.length > 0) {
    values.push(input.deliveryIds);
    conditions.push(`d.id = ANY($${values.length}::uuid[])`);
  }
  if (input.status) {
    values.push(input.status);
    conditions.push(`d.status = $${values.length}`);
  }
  if (input.endpointId) {
    values.push(input.endpointId);
    conditions.push(`d.endpoint_id = $${values.length}::uuid`);
  }
  if (input.sourceId) {
    values.push(input.sourceId);
    conditions.push(`w.source_id = $${values.length}::uuid`);
  }
  if (input.outageId) {
    values.push(input.outageId);
    conditions.push(`d.outage_id = $${values.length}::uuid`);
  }

  // Require at least one explicit selector so an empty body cannot accidentally replay everything.
  if (values.length === 0) {
    throw new Error("replayDeliveries requires at least one delivery selector");
  }

  const res = await pool.query<{ id: string }>(
    `UPDATE deliveries d
     SET status = 'pending',
         attempts_remaining = e.max_attempts,
         next_attempt_at = now(),
         locked_by = NULL,
         locked_until = NULL,
         lease_token = NULL,
         updated_at = now()
     FROM endpoints e, webhook_events w
     WHERE e.id = d.endpoint_id
       AND w.id = d.webhook_event_id
       AND ${conditions.join(" AND ")}
     RETURNING d.id`,
    values,
  );

  return {
    replayed: res.rowCount ?? 0,
    deliveryIds: res.rows.map((r) => r.id),
  };
}
