import { NextResponse } from "next/server";
import { listDeliveries } from "@/lib/queries";
import type { DeliveryStatus } from "@/lib/types";
import { requireApiAuth } from "../_auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_STATUSES = new Set<DeliveryStatus>([
  "pending",
  "leased",
  "retrying",
  "delivered",
  "held",
]);

export async function GET(req: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;

  const url = new URL(req.url);
  const rawStatus = url.searchParams.get("status");
  const status =
    rawStatus && ALLOWED_STATUSES.has(rawStatus as DeliveryStatus)
      ? (rawStatus as DeliveryStatus)
      : null;

  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
  const limit = Number.isFinite(limitRaw) ? limitRaw : 50;

  try {
    const result = await listDeliveries({
      status,
      sourceId: url.searchParams.get("sourceId"),
      endpointId: url.searchParams.get("endpointId"),
      outageId: url.searchParams.get("outageId"),
      batchId: url.searchParams.get("batchId"),
      q: url.searchParams.get("q"),
      window: url.searchParams.get("window"),
      cursor: url.searchParams.get("cursor"),
      limit,
    });
    return NextResponse.json(result);
  } catch (err) {
    console.error("Failed to list deliveries:", err);
    return NextResponse.json(
      { error: "Failed to load deliveries" },
      { status: 500 },
    );
  }
}
