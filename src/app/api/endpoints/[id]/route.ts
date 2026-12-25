import { NextResponse } from "next/server";
import { getPool } from "@/db/pool";
import { isUuid } from "@/lib/queries";
import type { SimulatorMode } from "@/lib/types";
import { SsrfBlockedError, assertSafeOutboundUrl } from "@/lib/url-safety";
import { requireApiAuth } from "../../_auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_MODES = new Set<SimulatorMode>([
  "healthy",
  "error_500",
  "error_429",
  "slow_5s",
]);

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const denied = await requireApiAuth();
  if (denied) return denied;

  const { id } = await context.params;
  if (!isUuid(id)) {
    return NextResponse.json({ error: "Subscriber not found" }, { status: 404 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const pool = getPool();
  const existingRes = await pool.query<{
    id: string;
    is_simulated: boolean;
  }>(`SELECT id, is_simulated FROM endpoints WHERE id = $1`, [id]);

  if (existingRes.rowCount === 0) {
    return NextResponse.json({ error: "Subscriber not found" }, { status: 404 });
  }
  const existing = existingRes.rows[0];

  const sets: string[] = [];
  const values: unknown[] = [];

  if (typeof body.simulatorMode === "string") {
    if (!existing.is_simulated) {
      return NextResponse.json(
        { error: "simulatorMode can only be set on simulated endpoints" },
        { status: 400 },
      );
    }
    if (!ALLOWED_MODES.has(body.simulatorMode as SimulatorMode)) {
      return NextResponse.json(
        { error: "Invalid simulatorMode" },
        { status: 400 },
      );
    }
    values.push(body.simulatorMode);
    sets.push(`simulator_mode = $${values.length}`);
  }

  if (typeof body.enabled === "boolean") {
    values.push(body.enabled);
    sets.push(`enabled = $${values.length}`);
  }

  if (typeof body.name === "string") {
    const trimmed = body.name.trim();
    if (!trimmed || trimmed.length > 80) {
      return NextResponse.json(
        { error: "Name must be 1-80 characters" },
        { status: 400 },
      );
    }
    values.push(trimmed);
    sets.push(`name = $${values.length}`);
  }

  if (typeof body.url === "string") {
    if (existing.is_simulated) {
      return NextResponse.json(
        { error: "Cannot change URL of a simulated endpoint" },
        { status: 400 },
      );
    }
    const trimmedUrl = body.url.trim();
    try {
      await assertSafeOutboundUrl(trimmedUrl);
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      return NextResponse.json({ error: "Invalid URL" }, { status: 400 });
    }
    values.push(trimmedUrl);
    sets.push(`url = $${values.length}`);
  }

  if (sets.length === 0) {
    return NextResponse.json(
      { error: "No updatable fields provided" },
      { status: 400 },
    );
  }

  values.push(id);
  const res = await pool.query(
    `UPDATE endpoints
     SET ${sets.join(", ")}, updated_at = now()
     WHERE id = $${values.length}
     RETURNING id, name, url, is_simulated, simulator_mode, enabled, max_concurrency, max_attempts, timeout_ms, consecutive_failures, recovery_mode`,
    values,
  );

  return NextResponse.json({ endpoint: res.rows[0] });
}
