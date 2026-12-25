import crypto from "node:crypto";
import type { Provider } from "./types";

function safeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), "utf8");
  const bufB = Buffer.from(b.toLowerCase(), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function safeUtf8Equal(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signOutboxPayload(
  secret: string,
  timestampSec: number,
  rawBody: Buffer | string,
): string {
  const hmac = crypto.createHmac("sha256", secret);
  hmac.update(`${timestampSec}.`, "utf8");
  hmac.update(rawBody);
  return `sha256=${hmac.digest("hex")}`;
}

export function verifyOutboxSignature(
  secret: string,
  timestampHeader: string | null | undefined,
  signatureHeader: string | null | undefined,
  rawBody: Buffer | string,
  options?: { maxAgeSeconds?: number; nowSec?: number },
): boolean {
  if (!timestampHeader || !signatureHeader) return false;
  const ts = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(ts) || ts <= 0) return false;

  const maxAge = options?.maxAgeSeconds ?? 300;
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > maxAge) return false;

  const expected = signOutboxPayload(secret, ts, rawBody);
  return safeHexEqual(expected, signatureHeader);
}

/**
 * Verifies inbound provider signatures against exact raw request bytes.
 * Returns null when the source has no signing_secret configured.
 */
export function verifyInboundSignature(
  provider: Provider,
  signingSecret: string | null,
  headers: Record<string, string>,
  rawBody: Buffer,
): boolean | null {
  if (!signingSecret) return null;

  if (provider === "stripe") {
    const header = headers["stripe-signature"];
    if (!header) return false;
    let timestamp: string | null = null;
    const v1Sigs: string[] = [];
    for (const part of header.split(",")) {
      const [k, v] = part.split("=", 2).map((s) => s.trim());
      if (k === "t" && v) timestamp = v;
      if (k === "v1" && v) v1Sigs.push(v);
    }
    if (!timestamp || v1Sigs.length === 0) return false;
    const expected = crypto
      .createHmac("sha256", signingSecret)
      .update(`${timestamp}.`, "utf8")
      .update(rawBody)
      .digest("hex");
    return v1Sigs.some((sig) => safeHexEqual(sig, expected));
  }

  if (provider === "shopify") {
    const header = headers["x-shopify-hmac-sha256"];
    if (!header) return false;
    const expected = crypto
      .createHmac("sha256", signingSecret)
      .update(rawBody)
      .digest("base64");
    return safeUtf8Equal(header.trim(), expected);
  }

  if (provider === "github") {
    const header = headers["x-hub-signature-256"];
    if (!header) return false;
    const expected = `sha256=${crypto
      .createHmac("sha256", signingSecret)
      .update(rawBody)
      .digest("hex")}`;
    return safeHexEqual(header.trim(), expected);
  }

  return verifyOutboxSignature(
    signingSecret,
    headers["x-outbox-timestamp"],
    headers["x-outbox-signature"],
    rawBody,
  );
}
