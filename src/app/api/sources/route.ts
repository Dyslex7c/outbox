import { NextResponse } from "next/server";
import { createSourceRecord, listSourcesWithStats } from "@/lib/queries";
import type { Provider } from "@/lib/types";
import { requireApiAuth } from "../_auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const ALLOWED_PROVIDERS = new Set<Provider>([
  "stripe",
  "shopify",
  "github",
  "generic",
]);

export async function GET() {
  const denied = await requireApiAuth();
  if (denied) return denied;

  try {
    const sources = await listSourcesWithStats();
    return NextResponse.json({ sources });
  } catch (err) {
    console.error("Failed to list sources:", err);
    return NextResponse.json(
      { error: "Failed to load sources" },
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

  const slug =
    typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  if (!SLUG_RE.test(slug)) {
    return NextResponse.json(
      { error: "Slug must be 2-63 lowercase letters, numbers, '-' or '_'" },
      { status: 400 },
    );
  }

  const rawProvider =
    typeof body.provider === "string" ? body.provider : "generic";
  const provider = ALLOWED_PROVIDERS.has(rawProvider as Provider)
    ? (rawProvider as Provider)
    : "generic";

  const signingSecret =
    typeof body.signingSecret === "string" && body.signingSecret.trim()
      ? body.signingSecret.trim()
      : null;

  const subscribeEndpointIds = Array.isArray(body.subscribeEndpointIds)
    ? body.subscribeEndpointIds.filter((v): v is string => typeof v === "string")
    : [];

  try {
    const created = await createSourceRecord({
      name,
      slug,
      provider,
      signingSecret,
      subscribeEndpointIds,
    });
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === "23505") {
      return NextResponse.json(
        { error: `A source with slug "${slug}" already exists` },
        { status: 409 },
      );
    }
    console.error("Failed to create source:", err);
    return NextResponse.json(
      { error: "Failed to create source" },
      { status: 500 },
    );
  }
}
