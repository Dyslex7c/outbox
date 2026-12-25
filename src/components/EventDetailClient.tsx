"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import type { EventDetail } from "@/lib/queries";
import { JsonViewer } from "./JsonViewer";
import { DeliveryStatusBadge, HttpStatusText } from "./StatusBadge";
import { formatBytes, formatLatency, formatTimestamp } from "./format";
import { usePolling } from "./usePolling";

export function EventDetailClient({ initialEvent }: { initialEvent: EventDetail }) {
  const [event, setEvent] = useState<EventDetail>(initialEvent);
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string>(
    initialEvent.deliveries[0]?.id ?? "",
  );
  const [replaying, setReplaying] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetch(`/api/events/${event.id}`, { cache: "no-store" });
    if (!res.ok) return;
    const data = (await res.json()) as EventDetail;
    setEvent(data);
    setSelectedDeliveryId((prev) =>
      prev && data.deliveries.some((d) => d.id === prev)
        ? prev
        : (data.deliveries[0]?.id ?? ""),
    );
  }, [event.id]);

  const { lastUpdated, markUpdated } = usePolling(refresh, 3000);

  async function replayIds(ids: string[], key: string) {
    if (ids.length === 0) return;
    setReplaying(key);
    setNotice(null);
    try {
      const res = await fetch("/api/deliveries/replay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deliveryIds: ids }),
      });
      const data = (await res.json()) as { replayed?: number; error?: string };
      if (!res.ok) {
        setNotice({ ok: false, text: data.error || "Replay failed." });
      } else {
        setNotice({
          ok: true,
          text: `Queued ${data.replayed ?? 0} delivery(s) for replay.`,
        });
        await refresh();
        markUpdated();
      }
    } catch {
      setNotice({ ok: false, text: "Network error while requesting replay." });
    } finally {
      setReplaying(null);
    }
  }

  const activeDelivery =
    event.deliveries.find((d) => d.id === selectedDeliveryId) ??
    event.deliveries[0] ??
    null;

  const headerEntries = Object.entries(event.headers).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  return (
    <>
      <div className="page-head">
        <div style={{ minWidth: 0 }}>
          <div style={{ marginBottom: 4 }}>
            <Link
              href="/events"
              className="mono"
              style={{ fontSize: 12, color: "var(--text-secondary)" }}
            >
              ← Events
            </Link>
          </div>
          <h1 className="page-title mono" style={{ wordBreak: "break-word" }}>
            {event.event_type || "Webhook Event"}
          </h1>
          <p className="page-subtitle mono" style={{ wordBreak: "break-all" }}>
            {event.id}
          </p>
        </div>
        <div className="poll-meta" style={{ flexWrap: "wrap" }}>
          <span className="mono">
            <span className="poll-dot" aria-hidden="true" />
            Live 3s{lastUpdated ? ` · ${lastUpdated}` : ""}
          </span>
          {event.deliveries.length > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={replaying !== null}
              onClick={() =>
                void replayIds(
                  event.deliveries.map((d) => d.id),
                  "all",
                )
              }
            >
              {replaying === "all" ? "Queueing..." : "Re-deliver all"}
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div className={`notice ${notice.ok ? "notice-ok" : "notice-err"}`}>
          {notice.text}
        </div>
      )}

      {/* Event Metadata */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Event Summary</h2>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <span className="badge">{event.source_slug}</span>
            {event.signature_verified === true && (
              <span className="badge badge-ok">sig valid</span>
            )}
            {event.signature_verified === false && (
              <span className="badge badge-err">sig invalid</span>
            )}
            {event.signature_verified === null && (
              <span className="badge">sig unchecked</span>
            )}
          </div>
        </div>
        <div className="kv-grid">
          <div className="kv-cell">
            <div className="kv-key">Source</div>
            <div className="kv-val mono">{event.source_name} ({event.source_slug})</div>
          </div>
          <div className="kv-cell">
            <div className="kv-key">External ID</div>
            <div className="kv-val mono">{event.external_event_id || "—"}</div>
          </div>
          <div className="kv-cell">
            <div className="kv-key">Customer</div>
            <div className="kv-val mono">{event.customer_key || "—"}</div>
          </div>
          <div className="kv-cell">
            <div className="kv-key">Received (UTC)</div>
            <div className="kv-val mono">{formatTimestamp(event.received_at)}</div>
          </div>
          <div className="kv-cell">
            <div className="kv-key">Size</div>
            <div className="kv-val mono">{formatBytes(event.body_size_bytes)}</div>
          </div>
          <div className="kv-cell">
            <div className="kv-key">Content-Type</div>
            <div className="kv-val mono">{event.content_type}</div>
          </div>
          <div className="kv-cell" style={{ gridColumn: "span 2" }}>
            <div className="kv-key">Body SHA-256</div>
            <div className="kv-val mono">{event.body_sha256}</div>
          </div>
        </div>
      </section>

      {/* Recipients Fan-out */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Recipients ({event.deliveries.length})
          </h2>
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            Select a recipient to inspect attempts
          </span>
        </div>

        {event.deliveries.length === 0 ? (
          <div className="empty-state">
            <p>No subscribed recipients received this event.</p>
          </div>
        ) : (
          <div className="fanout-strip">
            {event.deliveries.map((d) => {
              const isSelected = activeDelivery?.id === d.id;
              return (
                <div
                  key={d.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedDeliveryId(d.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedDeliveryId(d.id);
                    }
                  }}
                  className={`fanout-row${isSelected ? " fanout-row-active" : ""}`}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 13 }}>{d.endpoint_name}</strong>
                      <DeliveryStatusBadge status={d.status} />
                      <span className="mono" style={{ fontSize: 12 }}>
                        {d.attempt_count} {d.attempt_count === 1 ? "attempt" : "attempts"}
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
                      {d.endpoint_url}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span className="mono" style={{ fontSize: 12 }}>
                      <HttpStatusText code={d.last_http_status} /> · {formatLatency(d.last_latency_ms)}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={replaying !== null}
                      onClick={(e) => {
                        e.stopPropagation();
                        void replayIds([d.id], d.id);
                      }}
                    >
                      {replaying === d.id ? "Queueing..." : "Re-deliver"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Delivery Attempts Timeline */}
      {activeDelivery && (
        <section className="panel">
          <div className="section-header" style={{ flexWrap: "wrap" }}>
            <h2 className="section-title">
              Attempts — {activeDelivery.endpoint_name} ({activeDelivery.attempts.length})
            </h2>
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              delivery {activeDelivery.id}
            </span>
          </div>

          {activeDelivery.attempts.length === 0 ? (
            <div className="empty-state">
              <p>No delivery attempts recorded yet for {activeDelivery.endpoint_name}.</p>
            </div>
          ) : (
            <div>
              {activeDelivery.attempts.map((a) => (
                <div key={a.id} className="attempt-card">
                  <div className="mobile-row-line" style={{ flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <span className="mono" style={{ fontWeight: 600 }}>
                        Attempt #{a.attempt_number}
                      </span>
                      <HttpStatusText code={a.http_status} />
                      <span className="mono" style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                        {formatLatency(a.latency_ms)}
                      </span>
                      {a.error_kind && (
                        <span className="badge badge-err">{a.error_kind}</span>
                      )}
                    </div>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {formatTimestamp(a.attempted_at)} UTC
                    </span>
                  </div>
                  {a.error_message && (
                    <div className="mono" style={{ fontSize: 12, color: "var(--ink-err)", wordBreak: "break-word" }}>
                      {a.error_message}
                    </div>
                  )}
                  {a.response_snippet && (
                    <div>
                      <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 4 }}>
                        Response body snippet (stored max 2 KB):
                      </div>
                      <pre className="attempt-snippet">{a.response_snippet}</pre>
                    </div>
                  )}
                </div>
              ))}
              <div
                style={{
                  padding: "8px 14px",
                  borderTop: "1px solid var(--border)",
                  background: "var(--bg-subtle)",
                  fontSize: 11,
                  color: "var(--text-muted)",
                }}
              >
                Response headers are not persisted by the Phase 1 schema; response bodies are truncated to 2 KB per attempt.
              </div>
            </div>
          )}
        </section>
      )}

      {/* Raw Request Body (64 KB cap) */}
      <JsonViewer
        bodyPreview={event.body_preview}
        totalBytes={event.body_size_bytes}
        truncated={event.body_truncated}
        maxDisplayBytes={event.body_max_display_bytes}
        isValidJson={event.is_valid_json}
      />

      {/* Redacted Request Headers */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Request Headers ({headerEntries.length})</h2>
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            Sensitive headers redacted
          </span>
        </div>
        {headerEntries.length === 0 ? (
          <div className="empty-state">
            <p>No headers recorded.</p>
          </div>
        ) : (
          <>
            <div className="desktop-only data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ width: "32%" }}>Header</th>
                    <th>Value</th>
                  </tr>
                </thead>
                <tbody>
                  {headerEntries.map(([k, v]) => (
                    <tr key={k}>
                      <td className="mono" style={{ fontSize: 12, color: "var(--text-secondary)", whiteSpace: "nowrap" }}>
                        {k}
                      </td>
                      <td
                        className="mono"
                        style={{
                          fontSize: 12,
                          wordBreak: "break-all",
                          color: v === "[redacted]" ? "var(--text-muted)" : undefined,
                        }}
                      >
                        {v}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mobile-only mobile-list">
              {headerEntries.map(([k, v]) => (
                <div key={k} className="mobile-row" style={{ gap: 2 }}>
                  <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-word" }}>
                    {k}
                  </div>
                  <div
                    className="mono"
                    style={{
                      fontSize: 12,
                      wordBreak: "break-all",
                      color: v === "[redacted]" ? "var(--text-muted)" : undefined,
                    }}
                  >
                    {v}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>
    </>
  );
}
