import { NextResponse } from "next/server";
import { replayDeliveriesBySelection } from "@/lib/queries";
import type { DeliveryStatus } from "@/lib/types";
import { requireApiAuth } from "../../_auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_STATUSES = new Set<DeliveryStatus>([
  "pending",
  "leased",
  "retrying",
  "delivered",
  "held",
]);

interface ReplayPayload {
  deliveryIds?: unknown;
  allMatching?: unknown;
  status?: unknown;
  sourceId?: unknown;
  endpointId?: unknown;
  outageId?: unknown;
  batchId?: unknown;
  q?: unknown;
  window?: unknown;
}

export async function POST(req: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;

  let body: ReplayPayload;
  try {
    body = (await req.json()) as ReplayPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const deliveryIds = Array.isArray(body.deliveryIds)
    ? body.deliveryIds.filter((v): v is string => typeof v === "string")
    : undefined;
  const allMatching = body.allMatching === true;

  if ((!deliveryIds || deliveryIds.length === 0) && !allMatching) {
    return NextResponse.json(
      { error: "Provide deliveryIds or set allMatching=true" },
      { status: 400 },
    );
  }

  const rawStatus = typeof body.status === "string" ? body.status : null;
  const status =
    rawStatus && ALLOWED_STATUSES.has(rawStatus as DeliveryStatus)
      ? (rawStatus as DeliveryStatus)
      : null;

  try {
    const result = await replayDeliveriesBySelection({
      deliveryIds,
      allMatching,
      filter: allMatching
        ? {
            status,
            sourceId: typeof body.sourceId === "string" ? body.sourceId : null,
            endpointId:
              typeof body.endpointId === "string" ? body.endpointId : null,
            outageId: typeof body.outageId === "string" ? body.outageId : null,
            batchId: typeof body.batchId === "string" ? body.batchId : null,
            q: typeof body.q === "string" ? body.q : null,
            window: typeof body.window === "string" ? body.window : null,
          }
        : undefined,
    });
    return NextResponse.json(result);
  } catch (err) {
    console.error("Failed to replay deliveries:", err);
    return NextResponse.json(
      { error: "Failed to replay deliveries" },
      { status: 500 },
    );
  }
}
