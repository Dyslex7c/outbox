import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  createSessionToken,
  isAuthEnabled,
  verifyAdminPassword,
  verifySessionToken,
} from "../src/lib/auth";
import { calculateBackoffMs, parseRetryAfterMs } from "../src/lib/backoff";
import { normalizeAndRedactHeaders, redactHeaders } from "../src/lib/headers";
import {
  signOutboxPayload,
  verifyInboundSignature,
  verifyOutboxSignature,
} from "../src/lib/signing";
import { formatShortTime, formatTimestamp } from "../src/components/format";
import {
  SsrfBlockedError,
  assertSafeOutboundUrl,
  isBlockedIp,
} from "../src/lib/url-safety";

describe("auth (optional OUTBOX_ADMIN_PASSWORD)", () => {
  it("disables auth when OUTBOX_ADMIN_PASSWORD is unset or empty", () => {
    const prevPw = process.env.OUTBOX_ADMIN_PASSWORD;
    delete process.env.OUTBOX_ADMIN_PASSWORD;
    try {
      assert.equal(isAuthEnabled(), false);
      assert.equal(verifySessionToken(null), true);
      assert.equal(verifySessionToken("anything"), true);
    } finally {
      if (prevPw !== undefined) process.env.OUTBOX_ADMIN_PASSWORD = prevPw;
    }
  });

  it("verifies password and signed session tokens when enabled", () => {
    const prevPw = process.env.OUTBOX_ADMIN_PASSWORD;
    const prevSec = process.env.OUTBOX_SESSION_SECRET;
    process.env.OUTBOX_ADMIN_PASSWORD = "demo-secret-password";
    process.env.OUTBOX_SESSION_SECRET = "super-secret-session-key-123456";
    try {
      assert.equal(isAuthEnabled(), true);
      assert.equal(verifyAdminPassword("demo-secret-password"), true);
      assert.equal(verifyAdminPassword("wrong"), false);
      assert.equal(verifySessionToken(null), false);
      const token = createSessionToken(1_700_000_000_000);
      assert.equal(verifySessionToken(token, 1_700_000_001_000), true);
      assert.equal(verifySessionToken(`${token}x`, 1_700_000_001_000), false);
      assert.equal(
        verifySessionToken(token, 1_700_000_000_000 + 8 * 86400 * 1000),
        false,
      );
    } finally {
      if (prevPw === undefined) delete process.env.OUTBOX_ADMIN_PASSWORD;
      else process.env.OUTBOX_ADMIN_PASSWORD = prevPw;
      if (prevSec === undefined) delete process.env.OUTBOX_SESSION_SECRET;
      else process.env.OUTBOX_SESSION_SECRET = prevSec;
    }
  });
});

describe("headers redaction", () => {
  it("redacts Authorization and Cookie headers while preserving signature headers", () => {
    const headers = normalizeAndRedactHeaders({
      Authorization: "Bearer test_token_123",
      "Proxy-Authorization": "Basic abc",
      Cookie: "session=xyz",
      "Set-Cookie": "session=new",
      "Stripe-Signature": "t=1,v1=deadbeef",
      "X-Custom": ["a", "b"],
    });
    assert.equal(headers.authorization, "[redacted]");
    assert.equal(headers["proxy-authorization"], "[redacted]");
    assert.equal(headers.cookie, "[redacted]");
    assert.equal(headers["set-cookie"], "[redacted]");
    assert.equal(headers["stripe-signature"], "t=1,v1=deadbeef");
    assert.equal(headers["x-custom"], "a, b");

    const redacted = redactHeaders({ Authorization: "secret", Accept: "application/json" });
    assert.equal(redacted.Authorization, "[redacted]");
    assert.equal(redacted.Accept, "application/json");
  });
});

describe("url-safety (SSRF protection)", () => {
  it("blocks private, loopback, link-local, metadata, and IPv4-mapped IPv6 addresses", () => {
    for (const ip of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "224.0.0.1",
      "::",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::127.0.0.1",
      "2002:7f00:0001::",
    ]) {
      assert.equal(isBlockedIp(ip), true, `expected ${ip} to be blocked`);
    }
    assert.equal(isBlockedIp("93.184.216.34"), false);
    assert.equal(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946"), false);
  });

  it("blocks localhost, internal hostnames, non-http schemes, creds, and private DNS", async () => {
    for (const bad of [
      "http://localhost:3000/hook",
      "http://127.0.0.1:8080/hook",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:3000/hook",
      "http://service.internal/hook",
      "ftp://example.com/hook",
      "https://user:pass@example.com/hook",
    ]) {
      await assert.rejects(() => assertSafeOutboundUrl(bad), SsrfBlockedError);
    }

    await assert.rejects(
      () =>
        assertSafeOutboundUrl("https://evil.example.com/hook", {
          lookupFn: async () => [{ address: "10.0.0.5", family: 4 }],
        }),
      SsrfBlockedError,
    );

    const ok = await assertSafeOutboundUrl("https://public.example.com/hook", {
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    assert.equal(ok.hostname, "public.example.com");
  });

  it("allows simulated endpoints ONLY at their exact /sim/receiver/<endpointId> path", async () => {
    const endpointId = "11111111-1111-4111-8111-111111111111";
    const ok = await assertSafeOutboundUrl(
      `http://localhost:3000/sim/receiver/${endpointId}`,
      {
        isSimulated: true,
        endpointId,
        allowedSimBaseUrl: "http://localhost:3000",
      },
    );
    assert.equal(ok.pathname, `/sim/receiver/${endpointId}`);

    await assert.rejects(
      () =>
        assertSafeOutboundUrl("http://169.254.169.254/latest/meta-data/", {
          isSimulated: true,
          endpointId,
          allowedSimBaseUrl: "http://localhost:3000",
        }),
      SsrfBlockedError,
    );
    await assert.rejects(
      () =>
        assertSafeOutboundUrl("http://localhost:3000/api/healthz", {
          isSimulated: true,
          endpointId,
          allowedSimBaseUrl: "http://localhost:3000",
        }),
      SsrfBlockedError,
    );
  });
});

describe("signing and backoff", () => {
  it("signs and verifies Outbox and provider HMAC signatures against exact raw bytes", () => {
    const secret = "whsec_test_123";
    const raw = Buffer.from('{ "a": 1,  "b": 2 }', "utf8");
    const ts = 1_700_000_000;

    const sig = signOutboxPayload(secret, ts, raw);
    assert.equal(
      verifyOutboxSignature(secret, String(ts), sig, raw, { nowSec: ts + 5 }),
      true,
    );
    assert.equal(
      verifyOutboxSignature(secret, String(ts), sig, Buffer.from('{"a":1,"b":2}'), {
        nowSec: ts + 5,
      }),
      false,
    );
    assert.equal(
      verifyOutboxSignature(secret, String(ts), sig, raw, { nowSec: ts + 999 }),
      false,
    );

    const stripeHex = crypto
      .createHmac("sha256", secret)
      .update(`${ts}.`)
      .update(raw)
      .digest("hex");
    assert.equal(
      verifyInboundSignature(
        "stripe",
        secret,
        { "stripe-signature": `t=${ts},v1=${stripeHex}` },
        raw,
      ),
      true,
    );

    const shopifyB64 = crypto
      .createHmac("sha256", secret)
      .update(raw)
      .digest("base64");
    assert.equal(
      verifyInboundSignature(
        "shopify",
        secret,
        { "x-shopify-hmac-sha256": shopifyB64 },
        raw,
      ),
      true,
    );

    const ghHex = `sha256=${crypto
      .createHmac("sha256", secret)
      .update(raw)
      .digest("hex")}`;
    assert.equal(
      verifyInboundSignature("github", secret, { "x-hub-signature-256": ghHex }, raw),
      true,
    );
  });

  it("computes bounded full-jitter backoff and parses Retry-After", () => {
    assert.equal(
      calculateBackoffMs(1, { baseMs: 5000, capMs: 60000, random: () => 0.9999 }),
      4999,
    );
    assert.equal(
      calculateBackoffMs(10, { baseMs: 5000, capMs: 60000, random: () => 1 }),
      60000,
    );
    assert.equal(parseRetryAfterMs("5"), 5000);
    assert.equal(parseRetryAfterMs("9999", 0, 30000), 30000);
    const future = new Date(1_700_000_010_000).toUTCString();
    assert.equal(parseRetryAfterMs(future, 1_700_000_000_000), 10000);
    assert.equal(parseRetryAfterMs("not-a-date"), null);
  });

  it("formats short times and timestamps deterministically in UTC", () => {
    const iso = "2026-12-25T14:21:05.987Z";
    assert.equal(formatShortTime(iso), "14:21:05");
    assert.equal(formatTimestamp(iso), "2026-12-25 14:21:05");
    assert.equal(formatShortTime(null), "—");
    assert.equal(formatShortTime("invalid"), "—");
  });
});
