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
  if (code === null) {
    return (
      <span className="mono" style={{ color: "var(--text-muted)", fontSize: 12 }}>
        —
      </span>
    );
  }
  const cls =
    code >= 200 && code < 300
      ? "http-ok"
      : code >= 400
        ? "http-err"
        : "http-warn";
  return <span className={`http-pill ${cls}`}>{code}</span>;
}

export function ProportionBar({
  delivered,
  retrying,
  held,
  inFlight,
  total,
}: {
  delivered: number;
  retrying: number;
  held: number;
  inFlight: number;
  total: number;
}) {
  const denom = Math.max(total, 1);
  const pct = (n: number) => `${(n / denom) * 100}%`;
  return (
    <div className="progress-track" aria-hidden="true">
      {delivered > 0 && <div className="progress-ok" style={{ width: pct(delivered) }} />}
      {retrying > 0 && <div className="progress-warn" style={{ width: pct(retrying) }} />}
      {held > 0 && <div className="progress-err" style={{ width: pct(held) }} />}
      {inFlight > 0 && <div className="progress-info" style={{ width: pct(inFlight) }} />}
    </div>
  );
}

export function LatencyBar({ ms, maxMs = 5000 }: { ms: number | null; maxMs?: number }) {
  if (ms === null) return null;
  const pct = Math.max(4, Math.min(100, (ms / Math.max(maxMs, 100)) * 100));
  const cls =
    ms >= 3000
      ? "latency-fill latency-fill-err"
      : ms >= 500
        ? "latency-fill latency-fill-warn"
        : "latency-fill";
  return (
    <span className="latency-track" aria-hidden="true">
      <span className={cls} style={{ display: "block", width: `${pct}%` }} />
    </span>
  );
}
