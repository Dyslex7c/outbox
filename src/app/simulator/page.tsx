import { SimulatorClient } from "@/components/SimulatorClient";
import { listEndpointsWithStats, listSourcesWithStats } from "@/lib/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function SimulatorPage() {
  const [endpoints, sources] = await Promise.all([
    listEndpointsWithStats(),
    listSourcesWithStats(),
  ]);

  return (
    <SimulatorClient initialEndpoints={endpoints} initialSources={sources} />
  );
}
