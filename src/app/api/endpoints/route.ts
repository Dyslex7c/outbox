import { NextResponse } from "next/server";
import { createEndpointRecord, listEndpointsWithStats } from "@/lib/queries";
import type { SimulatorMode } from "@/lib/types";
import { SsrfBlockedError, assertSafeOutboundUrl } from "@/lib/url-safety";
import { requireApiAuth } from "../_auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_MODES = new Set<SimulatorMode>([
  "healthy",
  "error_500",
  "error_429",
  "slow_5s",
]);

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}

export async function GET(req: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;

  const url = new URL(req.url);
  const batchId = url.searchParams.get("batchId");

  try {
    const endpoints = await listEndpointsWithStats({ batchId });
    return NextResponse.json({ endpoints });
  } catch (err) {
    console.error("Failed to list endpoints:", err);
    return NextResponse.json(
      { error: "Failed to load endpoints" },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 80) {
    return NextResponse.json(
      { error: "Name is required (1-80 characters)" },
      { status: 400 },
    );
  }

  const isSimulated = body.isSimulated === true;
  const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
  const rawProbeUrl =
    typeof body.probeUrl === "string" && body.probeUrl.trim()
      ? body.probeUrl.trim()
      : null;

  if (!isSimulated) {
    if (!rawUrl) {
      return NextResponse.json(
        { error: "Destination URL is required for non-simulated subscribers" },
        { status: 400 },
      );
    }
    try {
      await assertSafeOutboundUrl(rawUrl);
      if (rawProbeUrl) {
        await assertSafeOutboundUrl(rawProbeUrl);
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      return NextResponse.json({ error: "Invalid URL" }, { status: 400 });
    }
  }

  const rawMode = typeof body.simulatorMode === "string" ? body.simulatorMode : null;
  const simulatorMode =
    rawMode && ALLOWED_MODES.has(rawMode as SimulatorMode)
      ? (rawMode as SimulatorMode)
      : "healthy";

  const subscribeSourceIds = Array.isArray(body.subscribeSourceIds)
    ? body.subscribeSourceIds.filter((v): v is string => typeof v === "string")
    : [];

  const appBaseUrl =
    process.env.APP_BASE_URL || new URL(req.url).origin;

  try {
    const created = await createEndpointRecord({
      name,
      url: rawUrl,
      probeUrl: rawProbeUrl,
      isSimulated,
      simulatorMode: isSimulated ? simulatorMode : null,
      maxConcurrency: clampInt(body.maxConcurrency, 4, 1, 32),
      maxAttempts: clampInt(body.maxAttempts, 6, 1, 20),
      timeoutMs: clampInt(body.timeoutMs, 10_000, 1_000, 30_000),
      subscribeSourceIds,
      appBaseUrl,
    });
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Failed to create endpoint:", err);
    return NextResponse.json(
      { error: "Failed to create subscriber" },
      { status: 500 },
    );
  }
}
