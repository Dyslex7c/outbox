import crypto from "node:crypto";

export const SESSION_COOKIE_NAME = "outbox_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function isAuthEnabled(): boolean {
  const password = process.env.OUTBOX_ADMIN_PASSWORD;
  return typeof password === "string" && password.length > 0;
}

function getSessionSecret(): string {
  const secret = process.env.OUTBOX_SESSION_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error(
      "OUTBOX_SESSION_SECRET (min 16 chars) is required when OUTBOX_ADMIN_PASSWORD is set",
    );
  }
  return secret;
}

export function verifyAdminPassword(candidate: string): boolean {
  const expected = process.env.OUTBOX_ADMIN_PASSWORD;
  if (!expected) return true;
  return crypto.timingSafeEqual(sha256(candidate), sha256(expected));
}

export function createSessionToken(nowMs: number = Date.now()): string {
  const exp = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined | null,
  nowMs: number = Date.now(),
): boolean {
  if (!isAuthEnabled()) return true;
  if (!token) return false;

  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  if (!payload || !sig) return false;

  const expectedSig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");

  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length) return false;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return false;

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as { exp?: unknown };
    return (
      typeof parsed.exp === "number" &&
      parsed.exp > Math.floor(nowMs / 1000)
    );
  } catch {
    return false;
  }
}
