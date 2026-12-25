import { EventsClient } from "@/components/EventsClient";
import {
  listDeliveries,
  listEndpointsWithStats,
  listSourcesWithStats,
} from "@/lib/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function EventsPage() {
  const [deliveries, sources, endpoints] = await Promise.all([
    listDeliveries({ limit: 50 }),
    listSourcesWithStats(),
    listEndpointsWithStats(),
  ]);

  return (
    <EventsClient
      initialItems={deliveries.items}
      initialTotal={deliveries.totalMatching}
      initialHasMore={deliveries.hasMore}
      initialNextCursor={deliveries.nextCursor}
      sources={sources}
      endpoints={endpoints}
    />
  );
}
