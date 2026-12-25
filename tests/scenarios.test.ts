import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { runMigrations } from "../src/db/migrate";
import { createPool } from "../src/db/pool";
import { seedDatabase } from "../src/db/seed";
import {
  claimDeliveries,
  finishDeliveryFailure,
  finishDeliverySuccess,
  replayDeliveries,
} from "../src/lib/deliveries";
import { PayloadTooLargeError, ingestWebhook } from "../src/lib/ingest";
import { getOpenOutages, recoverOutage } from "../src/lib/outages";
import { verifyOutboxSignature } from "../src/lib/signing";
import { OutboxWorker } from "../worker";

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
  startedAt: number;
  finishedAt: number;
}

interface MockServer {
  url: string;
  requests: RecordedRequest[];
  maxConcurrent: number;
  setHandler(
    fn: (
      req: RecordedRequest,
      res: http.ServerResponse,
    ) => Promise<void> | void,
  ): void;
  close(): Promise<void>;
}

async function startMockServer(): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let handler: (
    req: RecordedRequest,
    res: http.ServerResponse,
  ) => Promise<void> | void = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    const startedAt = Date.now();
    inFlight += 1;
    if (inFlight > maxConcurrent) maxConcurrent = inFlight;

    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const record: RecordedRequest = {
        method: req.method ?? "POST",
        url: req.url ?? "/",
        headers: req.headers,
        rawBody: Buffer.concat(chunks),
        startedAt,
        finishedAt: startedAt,
      };
      requests.push(record);
      try {
        await handler(record, res);
      } catch {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end("handler error");
        }
      } finally {
        record.finishedAt = Date.now();
        inFlight -= 1;
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/webhook`,
    requests,
    get maxConcurrent() {
      return maxConcurrent;
    },
    setHandler(fn) {
      handler = fn;
    },
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("Outbox Phase 1 integration scenarios", () => {
  let pool: Pool;
  let serverA: MockServer;
  let serverB: MockServer;
  let serverC: MockServer;
  let ordersId: string;
  let analyticsId: string;
  let warehouseId: string;

  before(async () => {
    pool = createPool(undefined, 10);
    await runMigrations(pool);
    serverA = await startMockServer();
    serverB = await startMockServer();
    serverC = await startMockServer();
  });

  after(async () => {
    await pool.query(
      "TRUNCATE delivery_attempts, deliveries, outages, webhook_events RESTART IDENTITY CASCADE",
    );
    await pool.query(
      "UPDATE endpoints SET is_simulated = true, simulator_mode = 'healthy', consecutive_failures = 0, recovery_mode = false, max_concurrency = 4, max_attempts = 6, timeout_ms = 10000",
    );
    await seedDatabase(pool);
    await Promise.all([serverA.close(), serverB.close(), serverC.close()]);
    await pool.end();
  });

  beforeEach(async () => {
    serverA.requests.length = 0;
    serverB.requests.length = 0;
    serverC.requests.length = 0;
    serverA.setHandler((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
    serverB.setHandler((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
    serverC.setHandler((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });

    await pool.query(
      "TRUNCATE delivery_attempts, deliveries, outages, webhook_events RESTART IDENTITY CASCADE",
    );
    await pool.query(
      "UPDATE endpoints SET consecutive_failures = 0, recovery_mode = false, simulator_mode = 'healthy', max_concurrency = 4, max_attempts = 6, timeout_ms = 10000",
    );

    const seeded = await seedDatabase(pool);
    ordersId = seeded.endpoints.find((e) => e.slug === "orders-app")!.id;
    analyticsId = seeded.endpoints.find((e) => e.slug === "analytics-job")!.id;
    warehouseId = seeded.endpoints.find((e) => e.slug === "warehouse-sync")!.id;

    // Point seeded endpoints at local test HTTP servers as non-simulated endpoints
    // (worker tests pass allowPrivateHosts: true strictly inside test harness).
    await pool.query(
      "UPDATE endpoints SET is_simulated = false, url = $2 WHERE id = $1",
      [ordersId, serverA.url],
    );
    await pool.query(
      "UPDATE endpoints SET is_simulated = false, url = $2 WHERE id = $1",
      [analyticsId, serverB.url],
    );
    await pool.query(
      "UPDATE endpoints SET is_simulated = false, url = $2 WHERE id = $1",
      [warehouseId, serverC.url],
    );
  });

  it("seed script is idempotent and creates 3 sources, 3 recipients, and 9 subscriptions", async () => {
    const second = await seedDatabase(pool);
    assert.equal(second.sources.length, 3);
    assert.equal(second.endpoints.length, 3);
    assert.equal(second.subscriptionsCreated, 0);

    const counts = await pool.query<{
      sources: string;
      endpoints: string;
      subscriptions: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM sources)::text AS sources,
        (SELECT COUNT(*) FROM endpoints WHERE slug IN ('orders-app','analytics-job','warehouse-sync'))::text AS endpoints,
        (SELECT COUNT(*) FROM subscriptions)::text AS subscriptions
    `);
    assert.deepEqual(counts.rows[0], {
      sources: "3",
      endpoints: "3",
      subscriptions: "9",
    });
  });

  it("Scenario 1: commits atomically in a transaction, ignores duplicates, redacts headers, and delivers to all 3 recipients", async () => {
    // 1a. Verify transaction rollback leaves zero orphan rows if fan-out fails.
    await pool.query(`
      CREATE OR REPLACE FUNCTION outbox_test_fail_delivery()
      RETURNS TRIGGER AS $$
      BEGIN
        RAISE EXCEPTION 'simulated fan-out failure';
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_outbox_test_fail_delivery
      BEFORE INSERT ON deliveries
      FOR EACH ROW EXECUTE FUNCTION outbox_test_fail_delivery();
    `);
    try {
      await assert.rejects(
        () =>
          ingestWebhook({
            sourceSlug: "stripe",
            headers: { "content-type": "application/json" },
            rawBody: Buffer.from(
              JSON.stringify({
                id: "evt_rollback_1",
                type: "payment_intent.succeeded",
                data: { object: { customer: "cus_001" } },
              }),
            ),
            pool,
          }),
        /simulated fan-out failure/,
      );
      const afterRollback = await pool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM webhook_events",
      );
      assert.equal(afterRollback.rows[0].cnt, "0");
    } finally {
      await pool.query(
        "DROP TRIGGER IF EXISTS trg_outbox_test_fail_delivery ON deliveries",
      );
      await pool.query("DROP FUNCTION IF EXISTS outbox_test_fail_delivery()");
    }

    // 1b. Body cap rejects oversized payloads.
    await assert.rejects(
      () =>
        ingestWebhook({
          sourceSlug: "stripe",
          headers: {},
          rawBody: Buffer.alloc(1024, "x"),
          maxBodyBytes: 512,
          pool,
        }),
      PayloadTooLargeError,
    );

    // 1c. Raw bytes preserved (including odd whitespace), sensitive headers redacted, duplicate ignored.
    const rawBody = Buffer.from(
      '{  "id": "evt_dup_1", "type": "payment_intent.succeeded", "data": { "object": { "customer": "cus_42" } } }',
      "utf8",
    );
    const first = await ingestWebhook({
      sourceSlug: "stripe",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test_token_secret",
        cookie: "session=supersecret",
      },
      rawBody,
      pool,
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.deliveriesCreated, 3);

    const dup = await ingestWebhook({
      sourceSlug: "stripe",
      headers: { "content-type": "application/json" },
      rawBody,
      pool,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.eventId, first.eventId);
    assert.equal(dup.deliveriesCreated, 0);

    const storedEvent = await pool.query<{
      headers: Record<string, string>;
      raw_body: Buffer;
    }>("SELECT headers, raw_body FROM webhook_events WHERE id = $1", [
      first.eventId,
    ]);
    assert.equal(storedEvent.rows[0].headers.authorization, "[redacted]");
    assert.equal(storedEvent.rows[0].headers.cookie, "[redacted]");
    assert.deepEqual(storedEvent.rows[0].raw_body, rawBody);

    // 1d. Deliver to all 3 recipients independently with exact raw bytes and valid signature.
    const worker = new OutboxWorker({
      workerId: "test-w1",
      pool,
      allowPrivateHosts: true,
      pollMs: 50,
    });
    await worker.runOnce();
    await worker.waitForInFlight(5_000);

    assert.equal(serverA.requests.length, 1);
    assert.equal(serverB.requests.length, 1);
    assert.equal(serverC.requests.length, 1);
    assert.deepEqual(serverA.requests[0].rawBody, rawBody);
    assert.equal(serverA.requests[0].headers["x-outbox-event-id"], first.eventId);

    const epSecret = (
      await pool.query<{ signing_secret: string }>(
        "SELECT signing_secret FROM endpoints WHERE id = $1",
        [ordersId],
      )
    ).rows[0].signing_secret;
    assert.equal(
      verifyOutboxSignature(
        epSecret,
        serverA.requests[0].headers["x-outbox-timestamp"] as string,
        serverA.requests[0].headers["x-outbox-signature"] as string,
        serverA.requests[0].rawBody,
      ),
      true,
    );

    const deliveredCount = await pool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM deliveries WHERE status = 'delivered'",
    );
    assert.equal(deliveredCount.rows[0].cnt, "3");
  });

  it("Scenario 2: worker crash takeover via lease expiry and fencing token rejects stale worker writes", async () => {
    const ingested = await ingestWebhook({
      sourceSlug: "shopify",
      headers: {
        "x-shopify-webhook-id": "sh_crash_1",
        "x-shopify-topic": "orders/paid",
      },
      rawBody: Buffer.from(
        JSON.stringify({ id: "sh_crash_1", customer: { email: "buyer@example.com" } }),
      ),
      pool,
    });

    // Worker A (separate child process) claims a single Orders delivery then gets SIGKILLed before committing.
    const crashScript = `
      import { createPool } from "./src/db/pool";
      import { claimDeliveries } from "./src/lib/deliveries";
      const pool = createPool();
      const rows = await claimDeliveries({
        workerId: "child-crash-worker",
        limit: 1,
        leaseSeconds: 1,
        endpointIds: [${JSON.stringify(ordersId)}],
        pool,
      });
      console.log(JSON.stringify({ id: rows[0].id, leaseToken: rows[0].lease_token, attemptCount: rows[0].attempt_count }));
      // Keep running without committing until killed.
      setTimeout(() => process.exit(0), 10000);
    `;

    const child = spawn("node", ["--import", "tsx", "-e", crashScript], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const childLine = await new Promise<string>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
        if (stdout.includes("\n")) {
          resolve(stdout.trim().split("\n")[0]);
        }
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (!stdout.includes("\n")) {
          reject(new Error(`Crash child exited early (${code}): ${stderr}`));
        }
      });
    });

    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));

    const claimedByDeadWorker = JSON.parse(childLine) as {
      id: string;
      leaseToken: string;
      attemptCount: number;
    };
    assert.equal(claimedByDeadWorker.attemptCount, 1);

    // Wait for lease to expire (1s).
    await sleep(1_250);

    // Worker B takes over and delivers cleanly.
    const workerB = new OutboxWorker({
      workerId: "worker-b",
      pool,
      allowPrivateHosts: true,
      endpointIds: [ordersId],
      pollMs: 50,
    });
    const taken = await workerB.runOnce();
    assert.equal(taken, 1);
    await workerB.waitForInFlight(5_000);

    assert.equal(serverA.requests.length, 1);
    assert.equal(serverA.requests[0].headers["x-outbox-event-id"], ingested.eventId);

    // Now simulate the dead/stalled Worker A waking up late with its old fencing token.
    const staleSuccess = await finishDeliverySuccess({
      deliveryId: claimedByDeadWorker.id,
      endpointId: ordersId,
      leaseToken: claimedByDeadWorker.leaseToken,
      attemptNumber: claimedByDeadWorker.attemptCount,
      httpStatus: 200,
      latencyMs: 12,
      responseSnippet: "late ghost",
      pool,
    });
    assert.equal(staleSuccess.applied, false);
    assert.equal(staleSuccess.reason, "stale_lease_token");

    const staleFailure = await finishDeliveryFailure({
      deliveryId: claimedByDeadWorker.id,
      endpointId: ordersId,
      leaseToken: claimedByDeadWorker.leaseToken,
      attemptNumber: claimedByDeadWorker.attemptCount,
      httpStatus: 500,
      latencyMs: 12,
      errorKind: "http_error",
      errorMessage: "late ghost error",
      responseSnippet: null,
      pool,
    });
    assert.equal(staleFailure.applied, false);
    assert.equal(staleFailure.reason, "stale_lease_token");

    const dRow = await pool.query<{ status: string; attempt_count: number }>(
      "SELECT status, attempt_count FROM deliveries WHERE id = $1",
      [claimedByDeadWorker.id],
    );
    assert.equal(dRow.rows[0].status, "delivered");
    assert.equal(dRow.rows[0].attempt_count, 2);

    const attempts = await pool.query<{ attempt_number: number }>(
      "SELECT attempt_number FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number ASC",
      [claimedByDeadWorker.id],
    );
    assert.deepEqual(
      attempts.rows.map((r) => r.attempt_number),
      [2],
    );
  });

  it("Scenario 3: slow/stalled recipient never delays a healthy recipient", async () => {
    await pool.query(
      "UPDATE endpoints SET max_concurrency = 2 WHERE id = $1",
      [ordersId],
    );
    // Orders is slow (2.5s per request)
    serverA.setHandler(async (_req, res) => {
      await sleep(2_500);
      res.writeHead(200);
      res.end("slow ok");
    });

    for (let i = 0; i < 6; i += 1) {
      await ingestWebhook({
        sourceSlug: "github",
        headers: {
          "x-github-delivery": `gh_slow_${i}`,
          "x-github-event": "push",
        },
        rawBody: Buffer.from(JSON.stringify({ sender: { login: `dev_${i}` } })),
        pool,
      });
    }

    const worker = new OutboxWorker({
      workerId: "parallel-worker",
      pool,
      maxInFlight: 6,
      allowPrivateHosts: true,
      endpointIds: [ordersId, analyticsId],
      pollMs: 50,
    });
    const loop = worker.start();
    const start = Date.now();

    try {
      await waitFor(async () => {
        const res = await pool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM deliveries WHERE endpoint_id = $1 AND status = 'delivered'",
          [analyticsId],
        );
        return Number(res.rows[0].cnt) === 6;
      }, 2_000);

      const healthyElapsedMs = Date.now() - start;
      assert.ok(
        healthyElapsedMs < 1_500,
        `expected healthy Analytics deliveries to finish fast, took ${healthyElapsedMs}ms`,
      );

      // Slow Orders recipient must still have undelivered items in progress.
      const slowDone = await pool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM deliveries WHERE endpoint_id = $1 AND status = 'delivered'",
        [ordersId],
      );
      assert.equal(Number(slowDone.rows[0].cnt), 0);
    } finally {
      worker.stop();
      await loop;
    }
  });

  it("Scenario 4: re-delivery creates zero duplicate delivery rows and attempt_count increases monotonically", async () => {
    const ingested = await ingestWebhook({
      sourceSlug: "stripe",
      headers: { "content-type": "application/json" },
      rawBody: Buffer.from(
        JSON.stringify({
          id: "evt_replay_1",
          type: "invoice.paid",
          data: { object: { customer: "cus_rep" } },
        }),
      ),
      pool,
    });

    const deliveryId = (
      await pool.query<{ id: string }>(
        "SELECT id FROM deliveries WHERE webhook_event_id = $1 AND endpoint_id = $2",
        [ingested.eventId, ordersId],
      )
    ).rows[0].id;

    const worker = new OutboxWorker({
      workerId: "replay-worker",
      pool,
      allowPrivateHosts: true,
      endpointIds: [ordersId],
      baseBackoffMs: 100,
      pollMs: 30,
    });

    // Attempt 1: 200 OK
    await worker.runOnce();
    await worker.waitForInFlight(3_000);

    // Replay -> Attempt 2: 500 error (single failure does NOT open an outage)
    serverA.setHandler((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    const replay1 = await replayDeliveries({ deliveryIds: [deliveryId], pool });
    assert.equal(replay1.replayed, 1);

    await worker.runOnce();
    await worker.waitForInFlight(3_000);

    // Replay -> Attempt 3: 200 OK
    serverA.setHandler((_req, res) => {
      res.writeHead(200);
      res.end("recovered");
    });
    const replay2 = await replayDeliveries({ deliveryIds: [deliveryId], pool });
    assert.equal(replay2.replayed, 1);

    await worker.runOnce();
    await worker.waitForInFlight(3_000);

    // Exactly 1 delivery row exists for (event_id, endpoint_id), and every outbound
    // request carried the exact same X-Outbox-Delivery-Id.
    const rowCount = await pool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM deliveries WHERE webhook_event_id = $1 AND endpoint_id = $2",
      [ingested.eventId, ordersId],
    );
    assert.equal(rowCount.rows[0].cnt, "1");
    assert.equal(serverA.requests.length, 3);
    assert.ok(
      serverA.requests.every((r) => r.headers["x-outbox-delivery-id"] === deliveryId),
    );
    assert.deepEqual(
      serverA.requests.map((r) => r.headers["x-outbox-attempt"]),
      ["1", "2", "3"],
    );

    const attempts = await pool.query<{ attempt_number: number; http_status: number }>(
      "SELECT attempt_number, http_status FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number ASC",
      [deliveryId],
    );
    assert.deepEqual(attempts.rows, [
      { attempt_number: 1, http_status: 200 },
      { attempt_number: 2, http_status: 500 },
      { attempt_number: 3, http_status: 200 },
    ]);
  });

  it("Outage detection opens after 3 consecutive failures, probes with signed POST, and drains one at a time", async () => {
    serverA.setHandler((_req, res) => {
      res.writeHead(500);
      res.end("down");
    });

    for (let i = 0; i < 4; i += 1) {
      await ingestWebhook({
        sourceSlug: "stripe",
        headers: { "content-type": "application/json" },
        rawBody: Buffer.from(
          JSON.stringify({
            id: `evt_outage_${i}`,
            type: "charge.failed",
            data: { object: { customer: i < 2 ? "cus_alpha" : "cus_beta" } },
          }),
        ),
        pool,
      });
    }

    const worker = new OutboxWorker({
      workerId: "outage-worker",
      pool,
      allowPrivateHosts: true,
      endpointIds: [ordersId],
      baseBackoffMs: 100,
      pollMs: 40,
      maxInFlight: 1, // step one delivery at a time to verify exact threshold
    });

    // Failure #1 -> NO outage
    await worker.runOnce();
    await worker.waitForInFlight(3_000);
    assert.equal((await getOpenOutages(pool)).length, 0);

    // Failure #2 -> NO outage
    await worker.runOnce();
    await worker.waitForInFlight(3_000);
    assert.equal((await getOpenOutages(pool)).length, 0);

    // Failure #3 -> Outage OPENED and earlier retrying rows swept into held!
    await worker.runOnce();
    await worker.waitForInFlight(3_000);
    let open = await getOpenOutages(pool);
    assert.equal(open.length, 1);
    const outageId = open[0].id;
    assert.equal(open[0].held_count, 3);
    assert.equal(open[0].distinct_customers_impacted, 2);

    // Failure #4 joins the same open outage as held
    await worker.runOnce();
    await worker.waitForInFlight(3_000);
    open = await getOpenOutages(pool);
    assert.equal(open.length, 1);
    assert.equal(open[0].webhooks_involved, 4);
    assert.equal(open[0].held_count, 4);

    // Check & re-deliver while endpoint is STILL 500 -> signed POST probe sent, outage stays open.
    serverA.requests.length = 0;
    const failedProbe = await recoverOutage(outageId, {
      pool,
      allowPrivateHosts: true,
    });
    assert.equal(failedProbe.ok, false);
    assert.equal(failedProbe.outageResolved, false);
    assert.equal(failedProbe.released, 0);
    assert.equal(serverA.requests.length, 1);
    assert.equal(serverA.requests[0].method, "POST");
    assert.equal(serverA.requests[0].headers["x-outbox-event-type"], "outbox.ping");
    assert.ok(serverA.requests[0].headers["x-outbox-signature"]);

    // Flip receiver healthy with a 60ms delay so concurrent overlap would show maxConcurrent > 1.
    const drainServer = await startMockServer();
    try {
      await pool.query("UPDATE endpoints SET url = $2 WHERE id = $1", [
        ordersId,
        drainServer.url,
      ]);
      drainServer.setHandler(async (_req, res) => {
        await sleep(60);
        res.writeHead(200);
        res.end("up");
      });

      const okProbe = await recoverOutage(outageId, {
        pool,
        allowPrivateHosts: true,
      });
      assert.equal(okProbe.ok, true);
      assert.equal(okProbe.outageResolved, true);
      assert.equal(okProbe.released, 4);
      assert.equal(drainServer.requests.length, 1); // 1 probe request

      const epAfterProbe = await pool.query<{ recovery_mode: boolean }>(
        "SELECT recovery_mode FROM endpoints WHERE id = $1",
        [ordersId],
      );
      assert.equal(epAfterProbe.rows[0].recovery_mode, true);

      // Now run a high-concurrency worker (maxInFlight = 8) — recovery_mode must still drain ONE AT A TIME!
      const drainWorker = new OutboxWorker({
        workerId: "drain-worker",
        pool,
        allowPrivateHosts: true,
        endpointIds: [ordersId],
        maxInFlight: 8,
        pollMs: 20,
      });
      const loop = drainWorker.start();
      try {
        await waitFor(async () => {
          const cnt = await pool.query<{ c: string }>(
            "SELECT COUNT(*)::text AS c FROM deliveries WHERE endpoint_id = $1 AND status = 'delivered'",
            [ordersId],
          );
          return Number(cnt.rows[0].c) === 4;
        }, 5_000);
      } finally {
        drainWorker.stop();
        await loop;
      }

      assert.equal(drainServer.maxConcurrent, 1);
      const epDone = await pool.query<{ recovery_mode: boolean; consecutive_failures: number }>(
        "SELECT recovery_mode, consecutive_failures FROM endpoints WHERE id = $1",
        [ordersId],
      );
      assert.equal(epDone.rows[0].recovery_mode, false);
      assert.equal(epDone.rows[0].consecutive_failures, 0);
    } finally {
      await drainServer.close();
    }
  });
});
