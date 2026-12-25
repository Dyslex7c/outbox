import type { DeliveryStatus, SimulatorMode } from "@/lib/types";

export function DeliveryStatusBadge({ status }: { status: DeliveryStatus }) {
  const cls =
    status === "delivered"
      ? "badge-ok"
      : status === "held"
        ? "badge-err"
        : status === "retrying"
          ? "badge-warn"
          : status === "leased"
            ? "badge-info"
            : "";

  return (
    <span className={`badge ${cls}`}>
      <span className="badge-dot" aria-hidden="true" />
      {status}
    </span>
  );
}

export function EndpointHealthBadge({
  hasOutage,
  recoveryMode,
  enabled,
  simulatorMode,
}: {
  hasOutage: boolean;
  recoveryMode: boolean;
  enabled: boolean;
  simulatorMode: SimulatorMode | null;
}) {
  if (!enabled) {
    return (
      <span className="badge">
        <span className="badge-dot" aria-hidden="true" />
        disabled
      </span>
    );
  }
  if (hasOutage) {
    return (
      <span className="badge badge-err">
        <span className="badge-dot" aria-hidden="true" />
        outage
      </span>
    );
  }
  if (recoveryMode) {
    return (
      <span className="badge badge-info">
        <span className="badge-dot" aria-hidden="true" />
        draining
      </span>
    );
  }
  if (simulatorMode === "error_500" || simulatorMode === "error_429") {
    return (
      <span className="badge badge-warn">
        <span className="badge-dot" aria-hidden="true" />
        degraded
      </span>
    );
  }
  if (simulatorMode === "slow_5s") {
    return (
      <span className="badge badge-warn">
        <span className="badge-dot" aria-hidden="true" />
        slow 5s
      </span>
    );
  }
  return (
    <span className="badge badge-ok">
      <span className="badge-dot" aria-hidden="true" />
      healthy
    </span>
  );
}

export function HttpStatusText({ code }: { code: number | null }) {
  if (code === null) return <span className="mono" style={{ color: "var(--text-muted)" }}>—</span>;
  const color =
    code >= 200 && code < 300
      ? "var(--ink-ok)"
      : code >= 400
        ? "var(--ink-err)"
        : "var(--ink-warn)";
  return (
    <span className="mono" style={{ color, fontWeight: 500 }}>
      {code}
    </span>
  );
}
