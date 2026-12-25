import type { Provider } from "./types";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ExtractedWebhookMetadata {
  externalEventId: string | null;
  eventType: string | null;
  customerKey: string | null;
  simulatorBatchId: string | null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed.slice(0, 256) : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function getNested(obj: Record<string, unknown> | null, path: string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    const rec = asObject(cur);
    if (!rec) return undefined;
    cur = rec[key];
  }
  return cur;
}

export function extractWebhookMetadata(
  provider: Provider,
  headers: Record<string, string>,
  parsedJson: unknown,
): ExtractedWebhookMetadata {
  const json = asObject(parsedJson);

  const rawBatch = asNonEmptyString(headers["x-simulator-batch"]);
  const simulatorBatchId = rawBatch && UUID_RE.test(rawBatch) ? rawBatch : null;

  if (provider === "stripe") {
    return {
      externalEventId:
        asNonEmptyString(json?.id) ??
        asNonEmptyString(headers["idempotency-key"]) ??
        asNonEmptyString(headers["x-event-id"]),
      eventType: asNonEmptyString(json?.type),
      customerKey:
        asNonEmptyString(getNested(json, ["data", "object", "customer"])) ??
        asNonEmptyString(getNested(json, ["data", "object", "customer_email"])) ??
        asNonEmptyString(headers["x-customer-id"]),
      simulatorBatchId,
    };
  }

  if (provider === "shopify") {
    return {
      externalEventId:
        asNonEmptyString(headers["x-shopify-webhook-id"]) ??
        asNonEmptyString(json?.id) ??
        asNonEmptyString(headers["idempotency-key"]),
      eventType:
        asNonEmptyString(headers["x-shopify-topic"]) ??
        asNonEmptyString(json?.topic),
      customerKey:
        asNonEmptyString(getNested(json, ["customer", "id"])) ??
        asNonEmptyString(getNested(json, ["customer", "email"])) ??
        asNonEmptyString(json?.email) ??
        asNonEmptyString(headers["x-customer-id"]),
      simulatorBatchId,
    };
  }

  if (provider === "github") {
    return {
      externalEventId:
        asNonEmptyString(headers["x-github-delivery"]) ??
        asNonEmptyString(json?.delivery_id) ??
        asNonEmptyString(headers["idempotency-key"]),
      eventType: asNonEmptyString(headers["x-github-event"]),
      customerKey:
        asNonEmptyString(getNested(json, ["sender", "login"])) ??
        asNonEmptyString(getNested(json, ["repository", "owner", "login"])) ??
        asNonEmptyString(headers["x-customer-id"]),
      simulatorBatchId,
    };
  }

  return {
    externalEventId:
      asNonEmptyString(headers["idempotency-key"]) ??
      asNonEmptyString(headers["x-event-id"]) ??
      asNonEmptyString(json?.event_id) ??
      asNonEmptyString(json?.id),
    eventType:
      asNonEmptyString(headers["x-event-type"]) ??
      asNonEmptyString(json?.type) ??
      asNonEmptyString(json?.event_type),
    customerKey:
      asNonEmptyString(json?.customer_id) ??
      asNonEmptyString(json?.customer_key) ??
      asNonEmptyString(headers["x-customer-id"]),
    simulatorBatchId,
  };
}
