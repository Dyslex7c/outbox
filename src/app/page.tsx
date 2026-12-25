import { OverviewClient, type OutageDto } from "@/components/OverviewClient";
import { getOpenOutages } from "@/lib/outages";
import {
  listDeliveries,
  listEndpointsWithStats,
  listResolvedOutages,
} from "@/lib/queries";
import type { OutageSummary } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function serializeOutage(o: OutageSummary): OutageDto {
  return {
    ...o,
    started_at: o.started_at.toISOString(),
    resolved_at: o.resolved_at ? o.resolved_at.toISOString() : null,
    last_probe_at: o.last_probe_at ? o.last_probe_at.toISOString() : null,
  };
}

export default async function OverviewPage() {
  const [open, resolved, endpoints, recent] = await Promise.all([
    getOpenOutages(),
    listResolvedOutages(10),
    listEndpointsWithStats(),
    listDeliveries({ limit: 10 }),
  ]);

  return (
    <OverviewClient
      initialOpenOutages={open.map(serializeOutage)}
      initialResolvedOutages={resolved.map(serializeOutage)}
      initialEndpoints={endpoints}
      initialRecentDeliveries={recent.items}
    />
  );
}
