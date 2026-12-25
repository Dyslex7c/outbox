"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { DeliveryListItem, EndpointWithStats } from "@/lib/queries";
import {
  IconAlert,
  IconArrowRight,
  IconCheckCircle,
  IconEvents,
  IconRefresh,
  IconReplay,
  IconSimulator,
  ProviderMonogram,
} from "./Icons";
import {
  DeliveryStatusBadge,
  EndpointHealthBadge,
  HttpStatusText,
  LatencyBar,
  ProportionBar,
} from "./StatusBadge";
import { formatDuration, formatLatency, formatShortTime, shortId } from "./format";
import { usePolling } from "./usePolling";

export interface OutageDto {
  id: string;
  endpoint_id: string;
  endpoint_name: string;
  endpoint_url: string;
  started_at: string;
  resolved_at: string | null;
  duration_seconds: number;
  trigger_reason: string;
  last_error: string | null;
  last_probe_at: string | null;
  last_probe_status: number | null;
  last_probe_error: string | null;
  webhooks_involved: number;
  distinct_customers_impacted: number;
  unattributed_webhooks: number;
  held_count: number;
  retrying_count: number;
}

export function OverviewClient({
  initialOpenOutages,
  initialResolvedOutages,
  initialEndpoints,
  initialRecentDeliveries,
}: {
  initialOpenOutages: OutageDto[];
  initialResolvedOutages: OutageDto[];
  initialEndpoints: EndpointWithStats[];
  initialRecentDeliveries: DeliveryListItem[];
}) {
  const [openOutages, setOpenOutages] = useState<OutageDto[]>(initialOpenOutages);
  const [resolvedOutages, setResolvedOutages] = useState<OutageDto[]>(initialResolvedOutages);
  const [endpoints, setEndpoints] = useState<EndpointWithStats[]>(initialEndpoints);
  const [recent, setRecent] = useState<DeliveryListItem[]>(initialRecentDeliveries);
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [nowMs, setNowMs] = useState<number>(0);

  useEffect(() => {
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const refresh = useCallback(async () => {
    const [outageRes, epRes, delRes] = await Promise.all([
      fetch("/api/outages?includeResolved=true", { cache: "no-store" }),
      fetch("/api/endpoints", { cache: "no-store" }),
      fetch("/api/deliveries?limit=10", { cache: "no-store" }),
    ]);

    if (outageRes.ok) {
      const data = (await outageRes.json()) as {
        open: OutageDto[];
        resolved?: OutageDto[];
      };
      setOpenOutages(data.open);
      if (data.resolved) setResolvedOutages(data.resolved);
    }
    if (epRes.ok) {
      const data = (await epRes.json()) as { endpoints: EndpointWithStats[] };
      setEndpoints(data.endpoints);
    }
    if (delRes.ok) {
      const data = (await delRes.json()) as { items: DeliveryListItem[] };
      setRecent(data.items);
    }
  }, []);

  const { lastUpdated, markUpdated } = usePolling(refresh, 3000);

  async function handleRecover(outage: OutageDto) {
    setRecoveringId(outage.id);
    setFeedback((prev) => {
      const next = { ...prev };
      delete next[outage.id];
      return next;
    });
    try {
      const res = await fetch(`/api/outages/${outage.id}/recover`, {
        method: "POST",
      });
      const data = (await res.json()) as {
        ok?: boolean;
        probeStatus?: number | null;
        probeError?: string | null;
        released?: number;
        error?: string;
      };
      if (res.ok && data.ok) {
        setFeedback((prev) => ({
          ...prev,
          [outage.id]: {
            ok: true,
            text: `Probe succeeded (HTTP ${data.probeStatus ?? 200}). Releasing ${data.released ?? 0} held event(s) one at a time.`,
          },
        }));
      } else {
        setFeedback((prev) => ({
          ...prev,
          [outage.id]: {
            ok: false,
            text:
              data.probeError ||
              data.error ||
              `Probe failed (HTTP ${data.probeStatus ?? "—"}). Events remain held.`,
          },
        }));
      }
      await refresh();
      markUpdated();
    } catch {
      setFeedback((prev) => ({
        ...prev,
        [outage.id]: {
          ok: false,
          text: "Network error while probing recipient. Events remain held.",
        },
      }));
    } finally {
      setRecoveringId(null);
    }
  }

  function liveDurationSeconds(outage: OutageDto): number {
    if (outage.resolved_at || nowMs === 0) return outage.duration_seconds;
    const elapsed = (nowMs - Date.parse(outage.started_at)) / 1000;
    return Math.max(outage.duration_seconds, elapsed);
  }

  const healthyCount = endpoints.filter(
    (e) => e.enabled && !e.open_outage_id && !e.recovery_mode,
  ).length;
  const drainingCount = endpoints.filter(
    (e) => e.enabled && !e.open_outage_id && e.recovery_mode,
  ).length;

  const totals = endpoints.reduce(
    (acc, e) => ({
      delivered: acc.delivered + e.delivered_count,
      retrying: acc.retrying + e.retrying_count,
      held: acc.held + e.held_count,
      inFlight: acc.inFlight + e.pending_count + e.leased_count,
    }),
    { delivered: 0, retrying: 0, held: 0, inFlight: 0 },
  );
  const totalDeliveries =
    totals.delivered + totals.retrying + totals.held + totals.inFlight;
  const deliveryRate =
    totalDeliveries > 0
      ? ((totals.delivered / totalDeliveries) * 100).toFixed(1)
      : "—";

  const maxP95 = Math.max(
    100,
    ...endpoints.map((e) => e.p95_latency_ms ?? 0),
  );

  return (
    <>
      <div className="page-head">
        <div>
          <p className="page-eyebrow">Operations</p>
          <h1 className="page-title">Overview</h1>
          <p className="page-subtitle">
            Active outages, recipient health, and recent webhook deliveries.
          </p>
        </div>
        <div className="poll-meta">
          <span className="poll-pill">
            <span className="poll-dot" aria-hidden="true" />
            Live 3s{lastUpdated ? ` · ${lastUpdated} UTC` : ""}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void refresh().then(markUpdated)}
          >
            <IconRefresh size={12} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* System KPI Band */}
      <section className="kpi-band" aria-label="Delivery summary">
        <div className="kpi-cell">
          <span className="kpi-label">Delivered</span>
          <span className="kpi-num" style={{ color: totals.delivered > 0 ? "var(--ink-ok)" : undefined }}>
            {totals.delivered}
          </span>
          <span className="kpi-sub">
            {totalDeliveries > 0 ? `${totalDeliveries} total across ${endpoints.length} recipients` : "No deliveries yet"}
          </span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Retrying</span>
          <span className="kpi-num" style={{ color: totals.retrying > 0 ? "var(--ink-warn)" : undefined }}>
            {totals.retrying}
          </span>
          <span className="kpi-sub">Exponential backoff + jitter</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Held Back</span>
          <span className="kpi-num" style={{ color: totals.held > 0 ? "var(--ink-err)" : undefined }}>
            {totals.held}
          </span>
          <span className="kpi-sub">
            {openOutages.length > 0
              ? `${openOutages.length} open outage${openOutages.length === 1 ? "" : "s"}`
              : "Awaiting no recovery"}
          </span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Success Rate</span>
          <span className="kpi-num">
            {deliveryRate}
            {deliveryRate !== "—" && (
              <span style={{ fontSize: 16, color: "var(--text-muted)", marginLeft: 2 }}>%</span>
            )}
          </span>
          <span className="kpi-sub">
            {endpoints.length > 0
              ? `${healthyCount}/${endpoints.length} healthy${drainingCount > 0 ? ` · ${drainingCount} draining` : ""}`
              : "Add recipients in Simulator"}
          </span>
        </div>
        <div className="kpi-bar-row">
          <div className="kpi-bar-track" aria-hidden="true">
            {totalDeliveries > 0 && (
              <>
                <div className="progress-ok" style={{ width: `${(totals.delivered / totalDeliveries) * 100}%` }} />
                <div className="progress-warn" style={{ width: `${(totals.retrying / totalDeliveries) * 100}%` }} />
                <div className="progress-err" style={{ width: `${(totals.held / totalDeliveries) * 100}%` }} />
                <div className="progress-info" style={{ width: `${(totals.inFlight / totalDeliveries) * 100}%` }} />
              </>
            )}
          </div>
          <div className="legend-row">
            <span className="legend-item">
              <span className="legend-swatch" style={{ background: "var(--ink-ok)" }} />
              delivered {totals.delivered}
            </span>
            <span className="legend-item">
              <span className="legend-swatch" style={{ background: "var(--ink-warn)" }} />
              retrying {totals.retrying}
            </span>
            <span className="legend-item">
              <span className="legend-swatch" style={{ background: "var(--ink-err)" }} />
              held {totals.held}
            </span>
            <span className="legend-item">
              <span className="legend-swatch" style={{ background: "var(--ink-info)" }} />
              in-flight {totals.inFlight}
            </span>
          </div>
        </div>
      </section>

      {/* Active Outages */}
      {openOutages.length > 0 ? (
        <section className="panel panel-outage" aria-label="Active outages">
          <div className="section-header">
            <h2 className="section-title">
              <IconAlert size={13} />
              <span>Active Outages ({openOutages.length})</span>
            </h2>
            <span className="mono" style={{ fontSize: 11, color: "var(--ink-err)" }}>
              Opened after 3 consecutive failures
            </span>
          </div>
          {openOutages.map((outage) => {
            const fb = feedback[outage.id];
            const heldOrRetrying = outage.held_count + outage.retrying_count;
            return (
              <div key={outage.id} className="outage-item">
                <div className="outage-top">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 16 }}>{outage.endpoint_name}</strong>
                      <span className="badge badge-err">
                        <span className="badge-dot" aria-hidden="true" />
                        open {formatDuration(liveDurationSeconds(outage))}
                      </span>
                      <span className="badge">{outage.trigger_reason}</span>
                    </div>
                    <div className="mono outage-url">{outage.endpoint_url}</div>
                  </div>
                </div>

                <div className="outage-metrics">
                  <div className="metric-cell">
                    <span className="metric-label">Duration</span>
                    <span className="metric-value mono">
                      {formatDuration(liveDurationSeconds(outage))}
                    </span>
                  </div>
                  <div className="metric-cell">
                    <span className="metric-label">Webhooks</span>
                    <span className="metric-value mono">
                      {outage.webhooks_involved}
                    </span>
                  </div>
                  <div className="metric-cell">
                    <span className="metric-label">Customers affected</span>
                    <span className="metric-value mono">
                      {outage.distinct_customers_impacted}
                      {outage.unattributed_webhooks > 0 && (
                        <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>
                          {" "}(+{outage.unattributed_webhooks} unattr.)
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="metric-cell">
                    <span className="metric-label">Held / Retrying</span>
                    <span className="metric-value mono">
                      {outage.held_count} / {outage.retrying_count}
                    </span>
                  </div>
                </div>

                <div className="outage-actions">
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", minWidth: 0 }}>
                    {outage.last_error && (
                      <div className="mono" style={{ color: "var(--ink-err)", wordBreak: "break-word" }}>
                        Last error: {outage.last_error}
                      </div>
                    )}
                    {outage.last_probe_at && (
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                        Last probe {formatShortTime(outage.last_probe_at)} UTC:{" "}
                        {outage.last_probe_status ?? "err"}
                        {outage.last_probe_error ? ` (${outage.last_probe_error})` : ""}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={recoveringId === outage.id}
                    onClick={() => void handleRecover(outage)}
                  >
                    <IconReplay size={13} />
                    <span>
                      {recoveringId === outage.id
                        ? "Probing recipient..."
                        : `Check & re-deliver ${heldOrRetrying}`}
                    </span>
                  </button>
                </div>

                {fb && (
                  <div className={`notice ${fb.ok ? "notice-ok" : "notice-err"}`}>
                    {fb.ok ? <IconCheckCircle size={14} /> : <IconAlert size={14} />}
                    <span>{fb.text}</span>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      ) : (
        <section className="quiet-banner" aria-label="Outage status">
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span className="badge badge-ok">
              <span className="badge-dot" aria-hidden="true" />
              all clear
            </span>
            <span style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              No active outages.{" "}
              {endpoints.length > 0
                ? `${healthyCount} of ${endpoints.length} recipients healthy${drainingCount > 0 ? ` · ${drainingCount} draining` : ""}.`
                : "No recipients configured yet."}
            </span>
          </div>
          <Link href="/simulator" className="btn btn-sm">
            <IconSimulator size={12} />
            <span>Open simulator</span>
          </Link>
        </section>
      )}

      {openOutages.length === 0 &&
        Object.entries(feedback).map(([id, fb]) => (
          <div
            key={id}
            className={`notice ${fb.ok ? "notice-ok" : "notice-err"}`}
          >
            {fb.ok ? <IconCheckCircle size={14} /> : <IconAlert size={14} />}
            <span>{fb.text}</span>
          </div>
        ))}

      {/* Recipients */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Recipients ({endpoints.length})</h2>
          <Link href="/simulator" className="section-link">
            <span>Manage &amp; simulate</span>
            <IconArrowRight size={12} />
          </Link>
        </div>

        {endpoints.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon"><IconSimulator size={16} /></span>
            <p>No recipients found. Create one in the simulator or run the seed script.</p>
            <Link href="/simulator" className="btn btn-sm">
              Go to simulator
            </Link>
          </div>
        ) : (
          <>
            <div className="desktop-only data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Recipient</th>
                    <th>Status</th>
                    <th style={{ width: 140 }}>Health Mix</th>
                    <th className="num">p95</th>
                    <th className="num">Delivered</th>
                    <th className="num">Retrying</th>
                    <th className="num">Held</th>
                    <th className="num">Last 2xx (UTC)</th>
                  </tr>
                </thead>
                <tbody>
                  {endpoints.map((ep) => {
                    const epTotal =
                      ep.delivered_count +
                      ep.retrying_count +
                      ep.held_count +
                      ep.pending_count +
                      ep.leased_count;
                    return (
                      <tr key={ep.id}>
                        <td>
                          <div style={{ fontWeight: 500 }}>{ep.name}</div>
                          <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {ep.is_simulated ? "simulated receiver" : ep.url}
                          </div>
                        </td>
                        <td>
                          <EndpointHealthBadge
                            hasOutage={Boolean(ep.open_outage_id)}
                            recoveryMode={ep.recovery_mode}
                            enabled={ep.enabled}
                            simulatorMode={ep.simulator_mode}
                          />
                        </td>
                        <td>
                          <ProportionBar
                            delivered={ep.delivered_count}
                            retrying={ep.retrying_count}
                            held={ep.held_count}
                            inFlight={ep.pending_count + ep.leased_count}
                            total={epTotal}
                          />
                        </td>
                        <td className="mono num">
                          <span className="latency-cell">
                            <LatencyBar ms={ep.p95_latency_ms} maxMs={maxP95} />
                            <span>{formatLatency(ep.p95_latency_ms)}</span>
                          </span>
                        </td>
                        <td className="mono num">{ep.delivered_count}</td>
                        <td className="mono num" style={{ color: ep.retrying_count > 0 ? "var(--ink-warn)" : undefined }}>
                          {ep.retrying_count}
                        </td>
                        <td className="mono num" style={{ color: ep.held_count > 0 ? "var(--ink-err)" : undefined }}>
                          {ep.held_count}
                        </td>
                        <td className="mono num" style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                          {formatShortTime(ep.last_delivered_at)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="mobile-only mobile-list">
              {endpoints.map((ep) => {
                const epTotal =
                  ep.delivered_count +
                  ep.retrying_count +
                  ep.held_count +
                  ep.pending_count +
                  ep.leased_count;
                return (
                  <div key={ep.id} className="mobile-row">
                    <div className="mobile-row-line">
                      <span style={{ fontWeight: 500 }}>{ep.name}</span>
                      <EndpointHealthBadge
                        hasOutage={Boolean(ep.open_outage_id)}
                        recoveryMode={ep.recovery_mode}
                        enabled={ep.enabled}
                        simulatorMode={ep.simulator_mode}
                      />
                    </div>
                    <ProportionBar
                      delivered={ep.delivered_count}
                      retrying={ep.retrying_count}
                      held={ep.held_count}
                      inFlight={ep.pending_count + ep.leased_count}
                      total={epTotal}
                    />
                    <div className="mobile-row-line mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                      <span>ok {ep.delivered_count} · retry {ep.retrying_count} · held {ep.held_count}</span>
                      <span>p95 {formatLatency(ep.p95_latency_ms)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      {/* Recent Deliveries */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Recent Deliveries</h2>
          <Link href="/events" className="section-link">
            <span>View all events</span>
            <IconArrowRight size={12} />
          </Link>
        </div>

        {recent.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon"><IconEvents size={16} /></span>
            <p>No webhook deliveries recorded yet. Trigger a burst in the simulator to watch events flow.</p>
            <Link href="/simulator" className="btn btn-sm">
              Send test webhooks
            </Link>
          </div>
        ) : (
          <>
            <div className="desktop-only data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Status</th>
                    <th>HTTP</th>
                    <th>Event</th>
                    <th>Source</th>
                    <th>Recipient</th>
                    <th>Customer</th>
                    <th className="num">Attempts</th>
                    <th className="num">Time (UTC)</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.map((item) => (
                    <tr key={item.id}>
                      <td><DeliveryStatusBadge status={item.status} /></td>
                      <td><HttpStatusText code={item.last_http_status} /></td>
                      <td>
                        <Link href={`/events/${item.webhook_event_id}`} className="row-link mono" style={{ fontSize: 12 }}>
                          {item.event_type || shortId(item.webhook_event_id)}
                        </Link>
                      </td>
                      <td>
                        <span className="source-cell">
                          <ProviderMonogram provider={item.source_slug} slug={item.source_slug} />
                          <span className="mono" style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                            {item.source_slug}
                          </span>
                        </span>
                      </td>
                      <td style={{ fontWeight: 500 }}>{item.endpoint_name}</td>
                      <td className="mono" style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                        {item.customer_key || "—"}
                      </td>
                      <td className="mono num" style={{ fontSize: 12 }}>
                        {item.attempt_count}
                      </td>
                      <td className="mono num" style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {formatShortTime(item.created_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mobile-only mobile-list">
              {recent.map((item) => (
                <Link
                  key={item.id}
                  href={`/events/${item.webhook_event_id}`}
                  className="mobile-row"
                >
                  <div className="mobile-row-line">
                    <DeliveryStatusBadge status={item.status} />
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      <HttpStatusText code={item.last_http_status} /> · {formatShortTime(item.created_at)}
                    </span>
                  </div>
                  <div className="mobile-row-line">
                    <span className="mono truncate" style={{ fontSize: 12, fontWeight: 500 }}>
                      {item.event_type || shortId(item.webhook_event_id)}
                    </span>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)", flexShrink: 0 }}>
                      {item.attempt_count} att.
                    </span>
                  </div>
                  <div className="mobile-row-line" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                    <span>{item.source_slug} → {item.endpoint_name}</span>
                    <span className="mono">{item.customer_key || "—"}</span>
                  </div>
                </Link>
              ))}
            </div>
          </>
        )}
      </section>

      {/* Recently Resolved Outages */}
      {resolvedOutages.length > 0 && (
        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">
              <IconCheckCircle size={13} />
              <span>Recently Resolved Outages ({resolvedOutages.length})</span>
            </h2>
          </div>
          <div className="mobile-list">
            {resolvedOutages.map((o) => (
              <div key={o.id} className="mobile-row">
                <div className="mobile-row-line" style={{ flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 13 }}>{o.endpoint_name}</strong>
                    <span className="badge badge-ok">resolved</span>
                    <span className="badge">{o.trigger_reason}</span>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    lasted {formatDuration(o.duration_seconds)} · resolved {formatShortTime(o.resolved_at)} UTC
                  </span>
                </div>
                <div className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                  {o.webhooks_involved} webhooks · {o.distinct_customers_impacted} customers affected
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
