import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { SESSION_COOKIE_NAME, isAuthEnabled, verifySessionToken } from "@/lib/auth";
import {
  OutageAlreadyResolvedError,
  OutageNotFoundError,
  recoverOutage,
} from "@/lib/outages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function POST(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  if (isAuthEnabled()) {
    const cookieStore = await cookies();
    const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    if (!verifySessionToken(token)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const { id } = await context.params;
  if (!UUID_RE.test(id)) {
    return NextResponse.json({ error: `Outage not found: ${id}` }, { status: 404 });
  }
  try {
    const result = await recoverOutage(id);
    return NextResponse.json(result, { status: result.ok ? 200 : 502 });
  } catch (err) {
    if (err instanceof OutageNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof OutageAlreadyResolvedError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    console.error("Outage recovery failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
