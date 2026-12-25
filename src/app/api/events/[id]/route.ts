import { NextResponse } from "next/server";
import { getEventDetail } from "@/lib/queries";
import { requireApiAuth } from "../../_auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const denied = await requireApiAuth();
  if (denied) return denied;

  const { id } = await context.params;
  try {
    const detail = await getEventDetail(id);
    if (!detail) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }
    return NextResponse.json(detail);
  } catch (err) {
    console.error("Failed to load event detail:", err);
    return NextResponse.json(
      { error: "Failed to load event detail" },
      { status: 500 },
    );
  }
}
