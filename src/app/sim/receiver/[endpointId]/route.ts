import { NextResponse } from "next/server";
import { getPool } from "@/db/pool";
import type { SimulatorMode } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function POST(
  req: Request,
  context: { params: Promise<{ endpointId: string }> },
) {
  const { endpointId } = await context.params;
  if (!UUID_RE.test(endpointId)) {
    return NextResponse.json(
      { error: "Simulated endpoint not found" },
      { status: 404 },
    );
  }

  // Single short query: releases the DB connection back to the pool immediately
  // before any simulated delay (slow_5s) runs.
  const pool = getPool();
  const res = await pool.query<{
    id: string;
    name: string;
    simulator_mode: SimulatorMode | null;
    is_simulated: boolean;
  }>(
    `SELECT id, name, simulator_mode, is_simulated
     FROM endpoints
     WHERE id = $1`,
    [endpointId],
  );

  if (res.rowCount === 0 || !res.rows[0].is_simulated) {
    return NextResponse.json(
      { error: "Simulated endpoint not found" },
      { status: 404 },
    );
  }

  // Consume body cleanly without caching it.
  await req.arrayBuffer().catch(() => {});

  const endpoint = res.rows[0];
  const mode: SimulatorMode = endpoint.simulator_mode ?? "healthy";
  const eventType = req.headers.get("x-outbox-event-type") ?? null;
  const deliveryId = req.headers.get("x-outbox-delivery-id") ?? null;

  if (mode === "error_500") {
    return NextResponse.json(
      {
        ok: false,
        endpoint: endpoint.name,
        mode,
        error: "Simulated 500 internal server error",
      },
      { status: 500 },
    );
  }

  if (mode === "error_429") {
    return NextResponse.json(
      {
        ok: false,
        endpoint: endpoint.name,
        mode,
        error: "Simulated 429 rate limit exceeded",
      },
      {
        status: 429,
        headers: { "Retry-After": "5" },
      },
    );
  }

  if (mode === "slow_5s") {
    await sleep(5_000);
    return NextResponse.json(
      {
        ok: true,
        endpoint: endpoint.name,
        mode,
        delayed_ms: 5000,
        event_type: eventType,
        delivery_id: deliveryId,
      },
      { status: 200 },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      endpoint: endpoint.name,
      mode: "healthy",
      event_type: eventType,
      delivery_id: deliveryId,
    },
    { status: 200 },
  );
}
