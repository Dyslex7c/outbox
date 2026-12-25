import { notFound } from "next/navigation";
import { EventDetailClient } from "@/components/EventDetailClient";
import { getEventDetail } from "@/lib/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function EventDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const detail = await getEventDetail(id);
  if (!detail) {
    notFound();
  }
  return <EventDetailClient initialEvent={detail} />;
}
