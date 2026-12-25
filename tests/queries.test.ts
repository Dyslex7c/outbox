import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { runMigrations } from "../src/db/migrate";
import { createPool } from "../src/db/pool";
import { seedDatabase } from "../src/db/seed";
import { ingestWebhook } from "../src/lib/ingest";
import {
  MAX_DISPLAY_BODY_BYTES,
  createEndpointRecord,
  createSourceRecord,
  getEventDetail,
  listDeliveries,
  listEndpointsWithStats,
  listSourcesWithStats,
  replayDeliveriesBySelection,
} from "../src/lib/queries";
import { OutboxWorker } from "../worker";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Outbox Phase 2 query and API backing logic", () => {
  let pool: Pool;
  let ordersId: string;
  let analyticsId: string;

  before(async () => {
    pool = createPool(undefined, 5);
    await runMigrations(pool);
  });

  after(async () => {
    await pool.query(
      "TRUNCATE delivery_attempts, deliveries, outages, webhook_events RESTART IDENTITY CASCADE",
    );
    await pool.query(
      "DELETE FROM sources WHERE slug NOT IN ('stripe', 'shopify', 'github')",
    );
    await pool.query(
      "DELETE FROM endpoints WHERE slug IS NULL OR slug NOT IN ('orders-app', 'analytics-job', 'warehouse-sync')",
    );
    await pool.query(
      "UPDATE endpoints SET is_simulated = true, simulator_mode = 'healthy', consecutive_failures = 0, recovery_mode = false, max_concurrency = 4, max_attempts = 6, timeout_ms = 10000 WHERE slug IN ('orders-app', 'analytics-job', 'warehouse-sync')",
    );
    await seedDatabase(pool);
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE delivery_attempts, deliveries, outages, webhook_events RESTART IDENTITY CASCADE",
    );
    await pool.query(
      "DELETE FROM sources WHERE slug NOT IN ('stripe', 'shopify', 'github')",
    );
    await pool.query(
      "DELETE FROM endpoints WHERE slug IS NULL OR slug NOT IN ('orders-app', 'analytics-job', 'warehouse-sync')",
    );
    await pool.query(
      "UPDATE endpoints SET is_simulated = true, simulator_mode = 'healthy', consecutive_failures = 0, recovery_mode = false, max_concurrency = 4, max_attempts = 6, timeout_ms = 10000 WHERE slug IN ('orders-app', 'analytics-job', 'warehouse-sync')",
    );
    const seeded = await seedDatabase(pool);
    ordersId = seeded.endpoints.find((e) => e.slug === "orders-app")!.id;
    analyticsId = seeded.endpoints.find((e) => e.slug === "analytics-job")!.id;
  });

  it("caps event detail body preview at 64 KB and redacts sensitive headers", async () => {
    const bigString = "a".repeat(90_000);
    const rawBody = Buffer.from(
      JSON.stringify({ id: "evt_big_1", type: "payload.huge", data: bigString }),
      "utf8",
    );
    assert.ok(rawBody.byteLength > MAX_DISPLAY_BODY_BYTES);

    const ingested = await ingestWebhook({
      sourceSlug: "stripe",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test_tok_999",
        cookie: "sid=secret_cookie",
        "x-trace": "trace-1",
      },
      rawBody,
      pool,
    });

    const detail = await getEventDetail(ingested.eventId, pool);
    assert.ok(detail);
    assert.equal(detail.body_truncated, true);
    assert.equal(detail.body_size_bytes, rawBody.byteLength);
    assert.equal(Buffer.byteLength(detail.body_preview, "utf8"), MAX_DISPLAY_BODY_BYTES);
    assert.equal(detail.headers.authorization, "[redacted]");
    assert.equal(detail.headers.cookie, "[redacted]");
    assert.equal(detail.headers["x-trace"], "trace-1");
    assert.equal(detail.deliveries.length, 3);
  });

  it("filters, paginates with keyset cursors, and replays subsets or all matching", async () => {
    const batchId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    for (let i = 0; i < 5; i += 1) {
      await ingestWebhook({
        sourceSlug: "stripe",
        headers: {
          "content-type": "application/json",
          "x-simulator-batch": batchId,
        },
        rawBody: Buffer.from(
          JSON.stringify({
            id: `evt_q_${i}`,
            type: i % 2 === 0 ? "order.paid" : "order.refunded",
            data: { object: { customer: `cus_q_${i}` } },
          }),
        ),
        pool,
      });
    }

    // Keyset pagination across 15 deliveries (5 events * 3 endpoints)
    const page1 = await listDeliveries({ limit: 6, pool });
    const page2 = await listDeliveries({ limit: 6, cursor: page1.nextCursor, pool });
    const page3 = await listDeliveries({ limit: 6, cursor: page2.nextCursor, pool });

    assert.equal(page1.totalMatching, 15);
    assert.equal(page1.hasMore, true);
    assert.equal(page2.hasMore, true);
    assert.equal(page3.hasMore, false);
    const seen = new Set([...page1.items, ...page2.items, ...page3.items].map((i) => i.id));
    assert.equal(seen.size, 15);

    // Filter by endpoint + search query
    const filtered = await listDeliveries({
      endpointId: ordersId,
      q: "order.refunded",
      batchId,
      pool,
    });
    assert.equal(filtered.totalMatching, 2);

    // Pretend those 2 are held with attempt_count = 3 and replay via allMatching
    await pool.query(
      "UPDATE deliveries SET status = 'held', attempt_count = 3 WHERE id = ANY($1::uuid[])",
      [filtered.items.map((i) => i.id)],
    );

    const replayed = await replayDeliveriesBySelection({
      allMatching: true,
      filter: { endpointId: ordersId, q: "order.refunded", status: "held", batchId },
      pool,
    });
    assert.equal(replayed.replayed, 2);
    assert.deepEqual(replayed.pacedEndpointIds, [ordersId]);

    const afterRows = await pool.query<{
      status: string;
      attempt_count: number;
      recovery_pending: boolean;
    }>(
      "SELECT status, attempt_count, recovery_pending FROM deliveries WHERE id = ANY($1::uuid[])",
      [filtered.items.map((i) => i.id)],
    );
    assert.ok(
      afterRows.rows.every(
        (r) =>
          r.status === "pending" &&
          r.attempt_count === 3 &&
          r.recovery_pending === true,
      ),
    );

    const ordersEp = await pool.query<{ recovery_mode: boolean }>(
      "SELECT recovery_mode FROM endpoints WHERE id = $1",
      [ordersId],
    );
    assert.equal(ordersEp.rows[0].recovery_mode, true);

    const epStats = await listEndpointsWithStats({ batchId, pool });
    const ordersStats = epStats.find((e) => e.id === ordersId)!;
    assert.equal(ordersStats.batch?.total, 5);
  });

  it("paces bulk replays sequentially (one at a time) using recovery_mode and leaves single-row replays unthrottled", async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    let receivedCount = 0;

    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", async () => {
        inFlight += 1;
        if (inFlight > maxConcurrent) maxConcurrent = inFlight;
        receivedCount += 1;
        await sleep(60);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
        inFlight -= 1;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      await pool.query(
        "UPDATE endpoints SET is_simulated = false, url = $2, max_concurrency = 4 WHERE id = $1",
        [ordersId, `http://127.0.0.1:${port}/webhook`],
      );

      for (let i = 0; i < 4; i += 1) {
        await ingestWebhook({
          sourceSlug: "stripe",
          headers: { "content-type": "application/json" },
          rawBody: Buffer.from(
            JSON.stringify({
              id: `evt_pace_${i}`,
              type: "order.paid",
              data: { object: { customer: `cus_p_${i}` } },
            }),
          ),
          pool,
        });
      }

      // Mark all 4 Orders deliveries as held and 1 Analytics delivery as held.
      const ordersDeliveries = await pool.query<{ id: string }>(
        "SELECT id FROM deliveries WHERE endpoint_id = $1 ORDER BY created_at ASC",
        [ordersId],
      );
      const analyticsDelivery = await pool.query<{ id: string }>(
        "SELECT id FROM deliveries WHERE endpoint_id = $1 ORDER BY created_at ASC LIMIT 1",
        [analyticsId],
      );
      await pool.query(
        "UPDATE deliveries SET status = 'held', attempt_count = 1 WHERE id = ANY($1::uuid[])",
        [[...ordersDeliveries.rows.map((r) => r.id), analyticsDelivery.rows[0].id]],
      );

      const bulkRes = await replayDeliveriesBySelection({
        deliveryIds: [
          ...ordersDeliveries.rows.map((r) => r.id),
          analyticsDelivery.rows[0].id,
        ],
        pool,
      });
      assert.equal(bulkRes.replayed, 5);
      // Only Orders (>1 row) enters recovery_mode; single Analytics row does not.
      assert.deepEqual(bulkRes.pacedEndpointIds, [ordersId]);

      const epModes = await pool.query<{ id: string; recovery_mode: boolean }>(
        "SELECT id, recovery_mode FROM endpoints WHERE id = ANY($1::uuid[])",
        [[ordersId, analyticsId]],
      );
      assert.equal(epModes.rows.find((r) => r.id === ordersId)?.recovery_mode, true);
      assert.equal(epModes.rows.find((r) => r.id === analyticsId)?.recovery_mode, false);

      // Run a high-concurrency worker targeting Orders; recovery_mode must serialize to maxConcurrent === 1.
      const worker = new OutboxWorker({
        workerId: "bulk-pace-worker",
        pool,
        allowPrivateHosts: true,
        endpointIds: [ordersId],
        maxInFlight: 8,
        pollMs: 20,
      });
      const loop = worker.start();
      try {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const done = await pool.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM deliveries WHERE endpoint_id = $1 AND status = 'delivered'",
            [ordersId],
          );
          if (Number(done.rows[0].cnt) === 4) break;
          await sleep(25);
        }
      } finally {
        worker.stop();
        await loop;
      }

      assert.equal(receivedCount, 4);
      assert.equal(maxConcurrent, 1);

      const epAfter = await pool.query<{ recovery_mode: boolean }>(
        "SELECT recovery_mode FROM endpoints WHERE id = $1",
        [ordersId],
      );
      assert.equal(epAfter.rows[0].recovery_mode, false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("creates new event sources and simulated subscribers with subscriptions", async () => {
    const src = await createSourceRecord({
      name: "Custom App",
      slug: "custom-app",
      provider: "generic",
      signingSecret: null,
      subscribeEndpointIds: [ordersId],
      pool,
    });
    assert.equal(src.ingest_path, "/in/custom-app");

    const ep = await createEndpointRecord({
      name: "Extra Sim",
      url: "",
      probeUrl: null,
      isSimulated: true,
      simulatorMode: "healthy",
      maxConcurrency: 4,
      maxAttempts: 6,
      timeoutMs: 10000,
      subscribeSourceIds: [src.id],
      appBaseUrl: "http://localhost:3000",
      pool,
    });
    assert.ok(ep.url.endsWith(`/sim/receiver/${ep.id}`));

    const sources = await listSourcesWithStats(pool);
    const createdSrc = sources.find((s) => s.id === src.id);
    assert.ok(createdSrc);
    assert.equal(createdSrc.subscribed_endpoint_ids.length, 2);
  });
});
