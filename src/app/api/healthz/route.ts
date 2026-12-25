import { NextResponse } from "next/server";
import { getPool } from "@/db/pool";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await getPool().query("SELECT 1");
    return NextResponse.json({ ok: true, db: "connected" }, { status: 200 });
  } catch (err) {
    console.error("Health check failed:", err);
    return NextResponse.json({ ok: false, db: "unavailable" }, { status: 503 });
  }
}
