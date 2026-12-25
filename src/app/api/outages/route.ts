import { NextResponse } from "next/server";
import { getOpenOutages } from "@/lib/outages";
import { listResolvedOutages } from "@/lib/queries";
import { requireApiAuth } from "../_auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;

  const url = new URL(req.url);
  const includeResolved = url.searchParams.get("includeResolved") === "true";

  try {
    const [open, resolved] = await Promise.all([
      getOpenOutages(),
      includeResolved ? listResolvedOutages(10) : Promise.resolve([]),
    ]);

    return NextResponse.json({
      open: open.map((o) => ({
        ...o,
        started_at: o.started_at.toISOString(),
        resolved_at: o.resolved_at ? o.resolved_at.toISOString() : null,
        last_probe_at: o.last_probe_at ? o.last_probe_at.toISOString() : null,
      })),
      ...(includeResolved
        ? {
            resolved: resolved.map((o) => ({
              ...o,
              started_at: o.started_at.toISOString(),
              resolved_at: o.resolved_at ? o.resolved_at.toISOString() : null,
              last_probe_at: o.last_probe_at
                ? o.last_probe_at.toISOString()
                : null,
            })),
          }
        : {}),
    });
  } catch (err) {
    console.error("Failed to load outages:", err);
    return NextResponse.json(
      { error: "Failed to load outages" },
      { status: 500 },
    );
  }
}
