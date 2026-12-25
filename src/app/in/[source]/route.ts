import { NextResponse } from "next/server";
import {
  PayloadTooLargeError,
  SourceNotFoundError,
  ingestWebhook,
  readBodyWithLimit,
} from "@/lib/ingest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  context: { params: Promise<{ source: string }> },
) {
  const { source } = await context.params;

  let rawBody: Buffer;
  try {
    rawBody = await readBodyWithLimit(req.body);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return NextResponse.json(
        { error: err.message, max_bytes: err.maxBytes },
        { status: 413 },
      );
    }
    return NextResponse.json(
      { error: "Failed to read request body" },
      { status: 400 },
    );
  }

  try {
    const result = await ingestWebhook({
      sourceSlug: source,
      headers: req.headers,
      rawBody,
    });

    if (result.duplicate) {
      return NextResponse.json(
        {
          id: result.eventId,
          duplicate: true,
          deliveries_created: 0,
        },
        { status: 200 },
      );
    }

    return NextResponse.json(
      {
        id: result.eventId,
        duplicate: false,
        deliveries_created: result.deliveriesCreated,
        is_valid_json: result.isValidJson,
        signature_verified: result.signatureVerified,
      },
      { status: 202 },
    );
  } catch (err) {
    if (err instanceof SourceNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof PayloadTooLargeError) {
      return NextResponse.json(
        { error: err.message, max_bytes: err.maxBytes },
        { status: 413 },
      );
    }
    console.error("Webhook ingest failed:", err);
    return NextResponse.json(
      { error: "Database unavailable; please retry" },
      { status: 503 },
    );
  }
}
