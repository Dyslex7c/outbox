import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { loadDotEnv } from "./env";
import { createPool, withTransaction } from "./pool";

const SEED_SOURCES = [
  { slug: "stripe", name: "Stripe", provider: "stripe" },
  { slug: "shopify", name: "Shopify", provider: "shopify" },
  { slug: "github", name: "GitHub", provider: "github" },
] as const;

const SEED_RECIPIENTS = [
  { slug: "orders-app", name: "Orders" },
  { slug: "analytics-job", name: "Analytics" },
  { slug: "warehouse-sync", name: "Warehouse" },
] as const;

export interface SeedResult {
  sources: Array<{ id: string; slug: string; name: string }>;
  endpoints: Array<{ id: string; slug: string; name: string; url: string }>;
  subscriptionsCreated: number;
}

export async function seedDatabase(
  pool: Pool,
  options?: { baseUrl?: string },
): Promise<SeedResult> {
  loadDotEnv();
  const rawBase =
    options?.baseUrl ?? process.env.APP_BASE_URL ?? "http://localhost:3000";
  const baseUrl = rawBase.replace(/\/+$/, "");

  return withTransaction(async (client) => {
    const sources: Array<{ id: string; slug: string; name: string }> = [];
    for (const s of SEED_SOURCES) {
      const res = await client.query<{ id: string; slug: string; name: string }>(
        `INSERT INTO sources (slug, name, provider)
         VALUES ($1, $2, $3)
         ON CONFLICT (slug) DO UPDATE
           SET name = EXCLUDED.name,
               provider = EXCLUDED.provider
         RETURNING id, slug, name`,
        [s.slug, s.name, s.provider],
      );
      sources.push(res.rows[0]);
    }

    const endpoints: Array<{ id: string; slug: string; name: string; url: string }> =
      [];
    for (const ep of SEED_RECIPIENTS) {
      const secret = `whsec_sim_${crypto.randomBytes(24).toString("hex")}`;
      const inserted = await client.query<{
        id: string;
        slug: string;
        name: string;
      }>(
        `INSERT INTO endpoints (
           slug, name, url, signing_secret, is_simulated, simulator_mode,
           max_concurrency, max_attempts, timeout_ms
         )
         VALUES ($1, $2, 'pending://placeholder', $3, true, 'healthy', 4, 6, 10000)
         ON CONFLICT (slug) DO UPDATE
           SET name = EXCLUDED.name
         RETURNING id, slug, name`,
        [ep.slug, ep.name, secret],
      );
      const row = inserted.rows[0];
      const url = `${baseUrl}/sim/receiver/${row.id}`;
      await client.query(
        `UPDATE endpoints
         SET url = $2, updated_at = now()
         WHERE id = $1 AND is_simulated = true AND url <> $2`,
        [row.id, url],
      );
      endpoints.push({ id: row.id, slug: row.slug, name: row.name, url });
    }

    let subscriptionsCreated = 0;
    for (const source of sources) {
      for (const endpoint of endpoints) {
        const sub = await client.query(
          `INSERT INTO subscriptions (source_id, endpoint_id)
           VALUES ($1, $2)
           ON CONFLICT (source_id, endpoint_id) DO NOTHING`,
          [source.id, endpoint.id],
        );
        subscriptionsCreated += sub.rowCount ?? 0;
      }
    }

    return { sources, endpoints, subscriptionsCreated };
  }, pool);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const pool = createPool();
  seedDatabase(pool)
    .then((result) => {
      console.log(
        `Seed complete: sources=${result.sources.length}, endpoints=${result.endpoints.length}, new_subscriptions=${result.subscriptionsCreated}`,
      );
      for (const ep of result.endpoints) {
        console.log(`  - ${ep.name} (${ep.slug}): ${ep.url}`);
      }
    })
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
