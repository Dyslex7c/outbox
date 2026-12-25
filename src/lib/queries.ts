import crypto from "node:crypto";
import type { Pool } from "pg";
import { getPool, withTransaction } from "../db/pool";
import { redactHeaders } from "./headers";
import type { DeliveryStatus, OutageSummary, Provider, SimulatorMode } from "./types";

export const MAX_DISPLAY_BODY_BYTES = 65_536; // 64 KB cap for event detail payload display

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export type TimeWindow = "15m" | "1h" | "24h" | "7d" | "all";

export function windowToSinceDate(window: string | null | undefined): Date | null {
  const now = Date.now();
  switch (window) {
    case "15m":
      return new Date(now - 15 * 60_000);
    case "1h":
      return new Date(now - 60 * 60_000);
    case "24h":
      return new Date(now - 24 * 60 * 60_000);
    case "7d":
      return new Date(now - 7 * 24 * 60 * 60_000);
    default:
      return null;
  }
}

export function encodeCursor(createdAt: Date | string, id: string): string {
  const iso = createdAt instanceof Date ? createdAt.toISOString() : createdAt;
  return Buffer.from(`${iso}|${id}`, "utf8").toString("base64url");
}

export function decodeCursor(
  cursor: string | null | undefined,
): { createdAt: string; id: string } | null {
  if (!cursor) return null;
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const sep = raw.indexOf("|");
    if (sep === -1) return null;
    const createdAt = raw.slice(0, sep);
    const id = raw.slice(sep + 1);
    if (!isUuid(id) || Number.isNaN(Date.parse(createdAt))) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

export interface DeliveryListFilter {
  status?: DeliveryStatus | null;
  sourceId?: string | null;
  endpointId?: string | null;
  outageId?: string | null;
  batchId?: string | null;
  q?: string | null;
  window?: string | null;
}

export interface DeliveryListItem {
  id: string;
  webhook_event_id: string;
  external_event_id: string | null;
  event_type: string | null;
  customer_key: string | null;
  source_id: string;
  source_slug: string;
  source_name: string;
  endpoint_id: string;
  endpoint_name: string;
  endpoint_is_simulated: boolean;
  outage_id: string | null;
  status: DeliveryStatus;
  attempt_count: number;
  max_attempts: number;
  attempts_remaining: number;
  next_attempt_at: string;
  last_http_status: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

function buildDeliveryWhere(filter: DeliveryListFilter): {
  clauses: string[];
  values: unknown[];
} {
  const clauses: string[] = [];
  const values: unknown[] = [];

  if (filter.status) {
    values.push(filter.status);
    clauses.push(`d.status = $${values.length}`);
  }
  if (filter.sourceId && isUuid(filter.sourceId)) {
    values.push(filter.sourceId);
    clauses.push(`w.source_id = $${values.length}::uuid`);
  }
  if (filter.endpointId && isUuid(filter.endpointId)) {
    values.push(filter.endpointId);
    clauses.push(`d.endpoint_id = $${values.length}::uuid`);
  }
  if (filter.outageId && isUuid(filter.outageId)) {
    values.push(filter.outageId);
    clauses.push(`d.outage_id = $${values.length}::uuid`);
  }
  if (filter.batchId && isUuid(filter.batchId)) {
    values.push(filter.batchId);
    clauses.push(`w.simulator_batch_id = $${values.length}::uuid`);
  }
  const since = windowToSinceDate(filter.window);
  if (since) {
    values.push(since.toISOString());
    clauses.push(`d.created_at >= $${values.length}::timestamptz`);
  }
  const q = filter.q?.trim();
  if (q) {
    values.push(`%${q}%`);
    const p = `$${values.length}`;
    clauses.push(
      `(w.id::text ILIKE ${p} OR w.external_event_id ILIKE ${p} OR w.customer_key ILIKE ${p} OR w.event_type ILIKE ${p} OR d.id::text ILIKE ${p})`,
    );
  }

  return { clauses, values };
}

export async function listDeliveries(
  input: DeliveryListFilter & {
    cursor?: string | null;
    limit?: number;
    pool?: Pool;
  },
): Promise<{
  items: DeliveryListItem[];
  totalMatching: number;
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const pool = input.pool ?? getPool();
  const limit = Math.min(100, Math.max(1, input.limit ?? 50));
  const { clauses, values } = buildDeliveryWhere(input);

  const countWhere = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM deliveries d
     JOIN webhook_events w ON w.id = d.webhook_event_id
     ${countWhere}`,
    values,
  );
  const totalMatching = Number.parseInt(countRes.rows[0]?.cnt ?? "0", 10);

  const pageClauses = [...clauses];
  const pageValues = [...values];
  const decoded = decodeCursor(input.cursor);
  if (decoded) {
    pageValues.push(decoded.createdAt, decoded.id);
    pageClauses.push(
      `(d.created_at, d.id) < ($${pageValues.length - 1}::timestamptz, $${pageValues.length}::uuid)`,
    );
  }

  pageValues.push(limit + 1);
  const limitParam = `$${pageValues.length}`;
  const pageWhere =
    pageClauses.length > 0 ? `WHERE ${pageClauses.join(" AND ")}` : "";

  const rowsRes = await pool.query<{
    id: string;
    webhook_event_id: string;
    external_event_id: string | null;
    event_type: string | null;
    customer_key: string | null;
    source_id: string;
    source_slug: string;
    source_name: string;
    endpoint_id: string;
    endpoint_name: string;
    endpoint_is_simulated: boolean;
    outage_id: string | null;
    status: DeliveryStatus;
    attempt_count: number;
    max_attempts: number;
    attempts_remaining: number;
    next_attempt_at: Date;
    last_http_status: number | null;
    last_latency_ms: number | null;
    last_error: string | null;
    delivered_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT
       d.id,
       d.webhook_event_id,
       w.external_event_id,
       w.event_type,
       w.customer_key,
       w.source_id,
       s.slug AS source_slug,
       s.name AS source_name,
       d.endpoint_id,
       e.name AS endpoint_name,
       e.is_simulated AS endpoint_is_simulated,
       d.outage_id,
       d.status,
       d.attempt_count,
       e.max_attempts,
       d.attempts_remaining,
       d.next_attempt_at,
       d.last_http_status,
       d.last_latency_ms,
       d.last_error,
       d.delivered_at,
       d.created_at,
       d.updated_at
     FROM deliveries d
     JOIN webhook_events w ON w.id = d.webhook_event_id
     JOIN sources s ON s.id = w.source_id
     JOIN endpoints e ON e.id = d.endpoint_id
     ${pageWhere}
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT ${limitParam}`,
    pageValues,
  );

  const hasMore = rowsRes.rows.length > limit;
  const sliced = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows;

  const items: DeliveryListItem[] = sliced.map((r) => ({
    ...r,
    next_attempt_at: r.next_attempt_at.toISOString(),
    delivered_at: r.delivered_at ? r.delivered_at.toISOString() : null,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  }));

  const last = sliced[sliced.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(last.created_at, last.id) : null;

  return { items, totalMatching, hasMore, nextCursor };
}

/**
 * Bulk replays deliveries matching either explicit deliveryIds or a filter set.
 * Never inserts duplicate delivery rows and never resets monotonic attempt_count.
 * Skips unexpired leased rows so active worker attempts are not corrupted.
 *
 * When 2+ rows are replayed for the same endpoint, reuses outage recovery pacing
 * (recovery_pending = true + endpoints.recovery_mode = true) so the worker drains
 * that endpoint strictly one delivery at a time instead of slamming it in parallel.
 */
export async function replayDeliveriesBySelection(
  input: {
    deliveryIds?: string[];
    allMatching?: boolean;
    filter?: DeliveryListFilter;
    pool?: Pool;
  },
): Promise<{ replayed: number; deliveryIds: string[]; pacedEndpointIds: string[] }> {
  const pool = input.pool ?? getPool();
  const clauses: string[] = [
    `(d.status <> 'leased' OR d.locked_until < now())`,
  ];
  const values: unknown[] = [];

  if (input.deliveryIds && input.deliveryIds.length > 0) {
    const validIds = input.deliveryIds.filter(isUuid);
    if (validIds.length === 0) {
      return { replayed: 0, deliveryIds: [], pacedEndpointIds: [] };
    }
    values.push(validIds);
    clauses.push(`d.id = ANY($${values.length}::uuid[])`);
  } else if (input.allMatching && input.filter) {
    const built = buildDeliveryWhere(input.filter);
    for (const c of built.clauses) {
      // Re-index $1..$k placeholders to follow existing values array.
      const shifted = c.replace(/\$(\d+)/g, (_m, n: string) => {
        return `$${Number.parseInt(n, 10) + values.length}`;
      });
      clauses.push(shifted);
    }
    values.push(...built.values);
  } else {
    throw new Error("Provide deliveryIds or set allMatching=true");
  }

  const whereSql = clauses.join(" AND ");

  return withTransaction(async (client) => {
    // Lock target endpoints first to match global endpoints -> deliveries lock ordering.
    const matchedEndpointsRes = await client.query<{ endpoint_id: string }>(
      `SELECT DISTINCT d.endpoint_id
       FROM deliveries d
       JOIN webhook_events w ON w.id = d.webhook_event_id
       WHERE ${whereSql}
       ORDER BY d.endpoint_id ASC`,
      values,
    );

    if (matchedEndpointsRes.rowCount === 0) {
      return { replayed: 0, deliveryIds: [], pacedEndpointIds: [] };
    }

    const candidateEndpointIds = matchedEndpointsRes.rows.map((r) => r.endpoint_id);
    await client.query(
      `SELECT id FROM endpoints WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
      [candidateEndpointIds],
    );

    const res = await client.query<{ id: string; endpoint_id: string }>(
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
         AND ${whereSql}
       RETURNING d.id, d.endpoint_id`,
      values,
    );

    // Group replayed rows by endpoint; bulk replays (> 1 row per endpoint)
    // reuse outage recovery's sequential drain (recovery_mode + recovery_pending).
    const idsByEndpoint = new Map<string, string[]>();
    for (const row of res.rows) {
      const list = idsByEndpoint.get(row.endpoint_id) ?? [];
      list.push(row.id);
      idsByEndpoint.set(row.endpoint_id, list);
    }

    const pacedEndpointIds: string[] = [];
    const pacedDeliveryIds: string[] = [];
    for (const [endpointId, ids] of idsByEndpoint) {
      if (ids.length > 1) {
        pacedEndpointIds.push(endpointId);
        pacedDeliveryIds.push(...ids);
      }
    }

    if (pacedEndpointIds.length > 0) {
      await client.query(
        `UPDATE deliveries
         SET recovery_pending = true
         WHERE id = ANY($1::uuid[])`,
        [pacedDeliveryIds],
      );
      await client.query(
        `UPDATE endpoints
         SET recovery_mode = true,
             updated_at = now()
         WHERE id = ANY($1::uuid[])`,
        [pacedEndpointIds],
      );
    }

    return {
      replayed: res.rowCount ?? 0,
      deliveryIds: res.rows.map((r) => r.id),
      pacedEndpointIds,
    };
  }, pool);
}

export interface EventDetailAttempt {
  id: string;
  attempt_number: number;
  http_status: number | null;
  latency_ms: number;
  error_kind: string | null;
  error_message: string | null;
  response_snippet: string | null;
  attempted_at: string;
}

export interface EventDetailDelivery {
  id: string;
  endpoint_id: string;
  endpoint_name: string;
  endpoint_url: string;
  endpoint_is_simulated: boolean;
  endpoint_simulator_mode: SimulatorMode | null;
  outage_id: string | null;
  status: DeliveryStatus;
  attempt_count: number;
  max_attempts: number;
  attempts_remaining: number;
  next_attempt_at: string;
  last_http_status: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
  attempts: EventDetailAttempt[];
}

export interface EventDetail {
  id: string;
  source_id: string;
  source_slug: string;
  source_name: string;
  source_provider: Provider;
  external_event_id: string | null;
  event_type: string | null;
  customer_key: string | null;
  content_type: string;
  headers: Record<string, string>;
  body_preview: string;
  body_size_bytes: number;
  body_truncated: boolean;
  body_max_display_bytes: number;
  body_sha256: string;
  is_valid_json: boolean;
  signature_verified: boolean | null;
  simulator_batch_id: string | null;
  received_at: string;
  deliveries: EventDetailDelivery[];
}

export async function getEventDetail(
  eventId: string,
  pool: Pool = getPool(),
): Promise<EventDetail | null> {
  if (!isUuid(eventId)) return null;

  const evRes = await pool.query<{
    id: string;
    source_id: string;
    source_slug: string;
    source_name: string;
    source_provider: Provider;
    external_event_id: string | null;
    event_type: string | null;
    customer_key: string | null;
    content_type: string;
    headers: Record<string, string>;
    body_preview_buf: Buffer;
    body_size_bytes: number;
    body_sha256: string;
    is_valid_json: boolean;
    signature_verified: boolean | null;
    simulator_batch_id: string | null;
    received_at: Date;
  }>(
    `SELECT
       w.id,
       w.source_id,
       s.slug AS source_slug,
       s.name AS source_name,
       s.provider AS source_provider,
       w.external_event_id,
       w.event_type,
       w.customer_key,
       w.content_type,
       w.headers,
       substring(w.raw_body FROM 1 FOR $2) AS body_preview_buf,
       w.body_size_bytes,
       w.body_sha256,
       w.is_valid_json,
       w.signature_verified,
       w.simulator_batch_id,
       w.received_at
     FROM webhook_events w
     JOIN sources s ON s.id = w.source_id
     WHERE w.id = $1`,
    [eventId, MAX_DISPLAY_BODY_BYTES],
  );

  if (evRes.rowCount === 0) return null;
  const ev = evRes.rows[0];

  const delRes = await pool.query<{
    id: string;
    endpoint_id: string;
    endpoint_name: string;
    endpoint_url: string;
    endpoint_is_simulated: boolean;
    endpoint_simulator_mode: SimulatorMode | null;
    outage_id: string | null;
    status: DeliveryStatus;
    attempt_count: number;
    max_attempts: number;
    attempts_remaining: number;
    next_attempt_at: Date;
    last_http_status: number | null;
    last_latency_ms: number | null;
    last_error: string | null;
    delivered_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT
       d.id,
       d.endpoint_id,
       e.name AS endpoint_name,
       e.url AS endpoint_url,
       e.is_simulated AS endpoint_is_simulated,
       e.simulator_mode AS endpoint_simulator_mode,
       d.outage_id,
       d.status,
       d.attempt_count,
       e.max_attempts,
       d.attempts_remaining,
       d.next_attempt_at,
       d.last_http_status,
       d.last_latency_ms,
       d.last_error,
       d.delivered_at,
       d.created_at,
       d.updated_at
     FROM deliveries d
     JOIN endpoints e ON e.id = d.endpoint_id
     WHERE d.webhook_event_id = $1
     ORDER BY e.name ASC, d.created_at ASC`,
    [eventId],
  );

  const deliveryIds = delRes.rows.map((d) => d.id);
  const attemptsByDelivery = new Map<string, EventDetailAttempt[]>();

  if (deliveryIds.length > 0) {
    const attRes = await pool.query<{
      id: string;
      delivery_id: string;
      attempt_number: number;
      http_status: number | null;
      latency_ms: number;
      error_kind: string | null;
      error_message: string | null;
      response_snippet: string | null;
      attempted_at: Date;
    }>(
      `SELECT
         id::text,
         delivery_id,
         attempt_number,
         http_status,
         latency_ms,
         error_kind,
         error_message,
         response_snippet,
         attempted_at
       FROM delivery_attempts
       WHERE delivery_id = ANY($1::uuid[])
       ORDER BY attempt_number DESC`,
      [deliveryIds],
    );

    for (const a of attRes.rows) {
      const list = attemptsByDelivery.get(a.delivery_id) ?? [];
      list.push({
        id: a.id,
        attempt_number: a.attempt_number,
        http_status: a.http_status,
        latency_ms: a.latency_ms,
        error_kind: a.error_kind,
        error_message: a.error_message,
        response_snippet: a.response_snippet,
        attempted_at: a.attempted_at.toISOString(),
      });
      attemptsByDelivery.set(a.delivery_id, list);
    }
  }

  return {
    id: ev.id,
    source_id: ev.source_id,
    source_slug: ev.source_slug,
    source_name: ev.source_name,
    source_provider: ev.source_provider,
    external_event_id: ev.external_event_id,
    event_type: ev.event_type,
    customer_key: ev.customer_key,
    content_type: ev.content_type,
    headers: redactHeaders(ev.headers ?? {}),
    body_preview: ev.body_preview_buf
      ? ev.body_preview_buf.toString("utf8")
      : "",
    body_size_bytes: ev.body_size_bytes,
    body_truncated: ev.body_size_bytes > MAX_DISPLAY_BODY_BYTES,
    body_max_display_bytes: MAX_DISPLAY_BODY_BYTES,
    body_sha256: ev.body_sha256,
    is_valid_json: ev.is_valid_json,
    signature_verified: ev.signature_verified,
    simulator_batch_id: ev.simulator_batch_id,
    received_at: ev.received_at.toISOString(),
    deliveries: delRes.rows.map((d) => ({
      ...d,
      next_attempt_at: d.next_attempt_at.toISOString(),
      delivered_at: d.delivered_at ? d.delivered_at.toISOString() : null,
      created_at: d.created_at.toISOString(),
      updated_at: d.updated_at.toISOString(),
      attempts: attemptsByDelivery.get(d.id) ?? [],
    })),
  };
}

export interface EndpointWithStats {
  id: string;
  slug: string | null;
  name: string;
  url: string;
  probe_url: string | null;
  max_concurrency: number;
  max_attempts: number;
  timeout_ms: number;
  is_simulated: boolean;
  simulator_mode: SimulatorMode | null;
  consecutive_failures: number;
  recovery_mode: boolean;
  enabled: boolean;
  open_outage_id: string | null;
  delivered_count: number;
  retrying_count: number;
  held_count: number;
  pending_count: number;
  leased_count: number;
  p95_latency_ms: number | null;
  last_delivered_at: string | null;
  subscribed_source_ids: string[];
  batch?: {
    total: number;
    delivered: number;
    retrying: number;
    held: number;
    pending: number;
    leased: number;
  };
}

export async function listEndpointsWithStats(options?: {
  batchId?: string | null;
  pool?: Pool;
}): Promise<EndpointWithStats[]> {
  const pool = options?.pool ?? getPool();
  const validBatchId =
    options?.batchId && isUuid(options.batchId) ? options.batchId : null;

  const res = await pool.query<{
    id: string;
    slug: string | null;
    name: string;
    url: string;
    probe_url: string | null;
    max_concurrency: number;
    max_attempts: number;
    timeout_ms: number;
    is_simulated: boolean;
    simulator_mode: SimulatorMode | null;
    consecutive_failures: number;
    recovery_mode: boolean;
    enabled: boolean;
    open_outage_id: string | null;
    delivered_count: string;
    retrying_count: string;
    held_count: string;
    pending_count: string;
    leased_count: string;
    p95_latency_ms: number | null;
    last_delivered_at: Date | null;
    subscribed_source_ids: string[] | null;
  }>(`
    SELECT
      e.id,
      e.slug,
      e.name,
      e.url,
      e.probe_url,
      e.max_concurrency,
      e.max_attempts,
      e.timeout_ms,
      e.is_simulated,
      e.simulator_mode,
      e.consecutive_failures,
      e.recovery_mode,
      e.enabled,
      o.id AS open_outage_id,
      COUNT(d.id) FILTER (WHERE d.status = 'delivered')::text AS delivered_count,
      COUNT(d.id) FILTER (WHERE d.status = 'retrying')::text AS retrying_count,
      COUNT(d.id) FILTER (WHERE d.status = 'held')::text AS held_count,
      COUNT(d.id) FILTER (WHERE d.status = 'pending')::text AS pending_count,
      COUNT(d.id) FILTER (WHERE d.status = 'leased')::text AS leased_count,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY d.last_latency_ms)
        FILTER (WHERE d.last_latency_ms IS NOT NULL AND d.status = 'delivered') AS p95_latency_ms,
      MAX(d.delivered_at) AS last_delivered_at,
      ARRAY(
        SELECT s.source_id::text FROM subscriptions s WHERE s.endpoint_id = e.id ORDER BY s.source_id
      ) AS subscribed_source_ids
    FROM endpoints e
    LEFT JOIN outages o ON o.endpoint_id = e.id AND o.resolved_at IS NULL
    LEFT JOIN deliveries d ON d.endpoint_id = e.id
    GROUP BY e.id, o.id
    ORDER BY e.is_simulated DESC, e.name ASC
  `);

  const batchMap = new Map<
    string,
    {
      total: number;
      delivered: number;
      retrying: number;
      held: number;
      pending: number;
      leased: number;
    }
  >();

  if (validBatchId) {
    const bRes = await pool.query<{
      endpoint_id: string;
      total: string;
      delivered: string;
      retrying: string;
      held: string;
      pending: string;
      leased: string;
    }>(
      `SELECT
         d.endpoint_id,
         COUNT(d.id)::text AS total,
         COUNT(d.id) FILTER (WHERE d.status = 'delivered')::text AS delivered,
         COUNT(d.id) FILTER (WHERE d.status = 'retrying')::text AS retrying,
         COUNT(d.id) FILTER (WHERE d.status = 'held')::text AS held,
         COUNT(d.id) FILTER (WHERE d.status = 'pending')::text AS pending,
         COUNT(d.id) FILTER (WHERE d.status = 'leased')::text AS leased
       FROM deliveries d
       JOIN webhook_events w ON w.id = d.webhook_event_id
       WHERE w.simulator_batch_id = $1::uuid
       GROUP BY d.endpoint_id`,
      [validBatchId],
    );
    for (const b of bRes.rows) {
      batchMap.set(b.endpoint_id, {
        total: Number(b.total),
        delivered: Number(b.delivered),
        retrying: Number(b.retrying),
        held: Number(b.held),
        pending: Number(b.pending),
        leased: Number(b.leased),
      });
    }
  }

  return res.rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    url: r.url,
    probe_url: r.probe_url,
    max_concurrency: r.max_concurrency,
    max_attempts: r.max_attempts,
    timeout_ms: r.timeout_ms,
    is_simulated: r.is_simulated,
    simulator_mode: r.simulator_mode,
    consecutive_failures: r.consecutive_failures,
    recovery_mode: r.recovery_mode,
    enabled: r.enabled,
    open_outage_id: r.open_outage_id,
    delivered_count: Number(r.delivered_count),
    retrying_count: Number(r.retrying_count),
    held_count: Number(r.held_count),
    pending_count: Number(r.pending_count),
    leased_count: Number(r.leased_count),
    p95_latency_ms:
      r.p95_latency_ms !== null ? Math.round(Number(r.p95_latency_ms)) : null,
    last_delivered_at: r.last_delivered_at
      ? r.last_delivered_at.toISOString()
      : null,
    subscribed_source_ids: r.subscribed_source_ids ?? [],
    ...(validBatchId
      ? {
          batch: batchMap.get(r.id) ?? {
            total: 0,
            delivered: 0,
            retrying: 0,
            held: 0,
            pending: 0,
            leased: 0,
          },
        }
      : {}),
  }));
}

export interface SourceWithStats {
  id: string;
  slug: string;
  name: string;
  provider: Provider;
  has_signing_secret: boolean;
  enabled: boolean;
  ingest_path: string;
  event_count: number;
  subscribed_endpoint_ids: string[];
  created_at: string;
}

export async function listSourcesWithStats(
  pool: Pool = getPool(),
): Promise<SourceWithStats[]> {
  const res = await pool.query<{
    id: string;
    slug: string;
    name: string;
    provider: Provider;
    has_signing_secret: boolean;
    enabled: boolean;
    event_count: string;
    subscribed_endpoint_ids: string[] | null;
    created_at: Date;
  }>(`
    SELECT
      s.id,
      s.slug,
      s.name,
      s.provider,
      (s.signing_secret IS NOT NULL AND s.signing_secret <> '') AS has_signing_secret,
      s.enabled,
      COUNT(w.id)::text AS event_count,
      ARRAY(
        SELECT sub.endpoint_id::text FROM subscriptions sub WHERE sub.source_id = s.id ORDER BY sub.endpoint_id
      ) AS subscribed_endpoint_ids,
      s.created_at
    FROM sources s
    LEFT JOIN webhook_events w ON w.source_id = s.id
    GROUP BY s.id
    ORDER BY s.name ASC
  `);

  return res.rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    provider: r.provider,
    has_signing_secret: r.has_signing_secret,
    enabled: r.enabled,
    ingest_path: `/in/${r.slug}`,
    event_count: Number(r.event_count),
    subscribed_endpoint_ids: r.subscribed_endpoint_ids ?? [],
    created_at: r.created_at.toISOString(),
  }));
}

export async function listResolvedOutages(
  limit = 10,
  pool: Pool = getPool(),
): Promise<OutageSummary[]> {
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
  }>(
    `SELECT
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
     WHERE o.resolved_at IS NOT NULL
     GROUP BY o.id, e.id
     ORDER BY o.resolved_at DESC
     LIMIT $1`,
    [limit],
  );

  return res.rows.map((r) => ({
    ...r,
    duration_seconds: Number(r.duration_seconds),
    webhooks_involved: Number(r.webhooks_involved),
    distinct_customers_impacted: Number(r.distinct_customers_impacted),
    unattributed_webhooks: Number(r.unattributed_webhooks),
    held_count: Number(r.held_count),
    retrying_count: Number(r.retrying_count),
  }));
}

export async function createEndpointRecord(input: {
  name: string;
  url: string;
  probeUrl: string | null;
  isSimulated: boolean;
  simulatorMode: SimulatorMode | null;
  maxConcurrency: number;
  maxAttempts: number;
  timeoutMs: number;
  subscribeSourceIds: string[];
  appBaseUrl: string;
  pool?: Pool;
}): Promise<{ id: string; url: string; signing_secret_prefix: string }> {
  const pool = input.pool ?? getPool();
  const baseUrl = input.appBaseUrl.replace(/\/+$/, "");
  const signingSecret = `whsec_${crypto.randomBytes(24).toString("hex")}`;

  return withTransaction(async (client) => {
    const ins = await client.query<{ id: string; url: string }>(
      `INSERT INTO endpoints (
         name, url, probe_url, signing_secret, is_simulated, simulator_mode,
         max_concurrency, max_attempts, timeout_ms
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, url`,
      [
        input.name,
        input.isSimulated ? "pending://placeholder" : input.url,
        input.isSimulated ? null : input.probeUrl,
        signingSecret,
        input.isSimulated,
        input.isSimulated ? (input.simulatorMode ?? "healthy") : null,
        input.maxConcurrency,
        input.maxAttempts,
        input.timeoutMs,
      ],
    );

    const row = ins.rows[0];
    let finalUrl = row.url;
    if (input.isSimulated) {
      finalUrl = `${baseUrl}/sim/receiver/${row.id}`;
      await client.query(`UPDATE endpoints SET url = $2 WHERE id = $1`, [
        row.id,
        finalUrl,
      ]);
    }

    const validSourceIds = input.subscribeSourceIds.filter(isUuid);
    for (const sourceId of validSourceIds) {
      await client.query(
        `INSERT INTO subscriptions (source_id, endpoint_id)
         VALUES ($1::uuid, $2::uuid)
         ON CONFLICT (source_id, endpoint_id) DO NOTHING`,
        [sourceId, row.id],
      );
    }

    return {
      id: row.id,
      url: finalUrl,
      signing_secret_prefix: `${signingSecret.slice(0, 12)}...`,
    };
  }, pool);
}

export async function createSourceRecord(input: {
  name: string;
  slug: string;
  provider: Provider;
  signingSecret: string | null;
  subscribeEndpointIds: string[];
  pool?: Pool;
}): Promise<{ id: string; slug: string; ingest_path: string }> {
  const pool = input.pool ?? getPool();

  return withTransaction(async (client) => {
    const ins = await client.query<{ id: string; slug: string }>(
      `INSERT INTO sources (name, slug, provider, signing_secret)
       VALUES ($1, $2, $3, $4)
       RETURNING id, slug`,
      [input.name, input.slug, input.provider, input.signingSecret],
    );
    const row = ins.rows[0];

    const validEndpointIds = input.subscribeEndpointIds.filter(isUuid);
    for (const endpointId of validEndpointIds) {
      await client.query(
        `INSERT INTO subscriptions (source_id, endpoint_id)
         VALUES ($1::uuid, $2::uuid)
         ON CONFLICT (source_id, endpoint_id) DO NOTHING`,
        [row.id, endpointId],
      );
    }

    return {
      id: row.id,
      slug: row.slug,
      ingest_path: `/in/${row.slug}`,
    };
  }, pool);
}
