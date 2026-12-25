import crypto from "node:crypto";
import type { Pool } from "pg";
import { getEnvInt } from "../db/env";
import { getPool, withTransaction } from "../db/pool";
import { extractWebhookMetadata } from "./extract";
import { normalizeAndRedactHeaders } from "./headers";
import { verifyInboundSignature } from "./signing";
import type { Provider, SourceRow } from "./types";

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MB

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`Request body exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export class SourceNotFoundError extends Error {
  readonly sourceSlug: string;
  constructor(sourceSlug: string) {
    super(`Webhook source not found or disabled: ${sourceSlug}`);
    this.name = "SourceNotFoundError";
    this.sourceSlug = sourceSlug;
  }
}

export function getMaxBodyBytes(): number {
  return getEnvInt("OUTBOX_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES, 1);
}

/**
 * Reads a Web ReadableStream with a strict streaming byte cap so spoofed or missing
 * Content-Length headers cannot exhaust container memory.
 */
export async function readBodyWithLimit(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number = getMaxBodyBytes(),
): Promise<Buffer> {
  if (!stream) return Buffer.alloc(0);

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Payload exceeds maximum allowed size");
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

export interface IngestWebhookInput {
  sourceSlug: string;
  headers: Headers | Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  maxBodyBytes?: number;
  pool?: Pool;
}

export interface IngestWebhookResult {
  eventId: string;
  duplicate: boolean;
  deliveriesCreated: number;
  isValidJson: boolean;
  signatureVerified: boolean | null;
}

/**
 * Persists an inbound webhook event and fans out delivery jobs to all enabled
 * subscribed endpoints inside a single PostgreSQL transaction.
 */
export async function ingestWebhook(
  input: IngestWebhookInput,
): Promise<IngestWebhookResult> {
  const maxBytes = input.maxBodyBytes ?? getMaxBodyBytes();
  if (input.rawBody.byteLength > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }

  const pool = input.pool ?? getPool();
  const sourceRes = await pool.query<
    Pick<SourceRow, "id" | "slug" | "provider" | "signing_secret">
  >(
    `SELECT id, slug, provider, signing_secret
     FROM sources
     WHERE slug = $1 AND enabled = true`,
    [input.sourceSlug],
  );
  if (sourceRes.rowCount === 0) {
    throw new SourceNotFoundError(input.sourceSlug);
  }
  const source = sourceRes.rows[0];

  const redactedHeaders = normalizeAndRedactHeaders(input.headers);
  const contentType = redactedHeaders["content-type"] || "application/json";
  const bodySha256 = crypto
    .createHash("sha256")
    .update(input.rawBody)
    .digest("hex");

  let parsedJson: unknown = null;
  let isValidJson = false;
  if (input.rawBody.byteLength > 0) {
    try {
      parsedJson = JSON.parse(input.rawBody.toString("utf8"));
      isValidJson = true;
    } catch {
      parsedJson = null;
      isValidJson = false;
    }
  }

  const metadata = extractWebhookMetadata(
    source.provider as Provider,
    redactedHeaders,
    parsedJson,
  );
  const signatureVerified = verifyInboundSignature(
    source.provider as Provider,
    source.signing_secret,
    redactedHeaders,
    input.rawBody,
  );

  return withTransaction(async (client) => {
    const insertRes = await client.query<{ id: string }>(
      `INSERT INTO webhook_events (
         source_id, external_event_id, event_type, customer_key,
         content_type, headers, raw_body, body_size_bytes, body_sha256,
         is_valid_json, signature_verified, simulator_batch_id
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (source_id, external_event_id)
         WHERE external_event_id IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [
        source.id,
        metadata.externalEventId,
        metadata.eventType,
        metadata.customerKey,
        contentType,
        JSON.stringify(redactedHeaders),
        input.rawBody,
        input.rawBody.byteLength,
        bodySha256,
        isValidJson,
        signatureVerified,
        metadata.simulatorBatchId,
      ],
    );

    if (insertRes.rowCount === 0) {
      const existing = await client.query<{
        id: string;
        is_valid_json: boolean;
        signature_verified: boolean | null;
      }>(
        `SELECT id, is_valid_json, signature_verified
         FROM webhook_events
         WHERE source_id = $1 AND external_event_id = $2`,
        [source.id, metadata.externalEventId],
      );
      if (existing.rowCount === 0) {
        throw new Error("Duplicate webhook conflict occurred but row not found");
      }
      return {
        eventId: existing.rows[0].id,
        duplicate: true,
        deliveriesCreated: 0,
        isValidJson: existing.rows[0].is_valid_json,
        signatureVerified: existing.rows[0].signature_verified,
      };
    }

    const eventId = insertRes.rows[0].id;

    const fanoutRes = await client.query(
      `INSERT INTO deliveries (
         webhook_event_id, endpoint_id, status, attempts_remaining, next_attempt_at
       )
       SELECT $1, s.endpoint_id, 'pending', e.max_attempts, now()
       FROM subscriptions s
       JOIN endpoints e ON e.id = s.endpoint_id
       WHERE s.source_id = $2
         AND e.enabled = true
       ON CONFLICT (webhook_event_id, endpoint_id) DO NOTHING`,
      [eventId, source.id],
    );

    return {
      eventId,
      duplicate: false,
      deliveriesCreated: fanoutRes.rowCount ?? 0,
      isValidJson,
      signatureVerified,
    };
  }, pool);
}
