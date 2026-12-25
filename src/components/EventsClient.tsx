"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  DeliveryListItem,
  EndpointWithStats,
  SourceWithStats,
} from "@/lib/queries";
import {
  IconAlert,
  IconCheckCircle,
  IconEvents,
  IconRefresh,
  IconReplay,
  IconSearch,
  ProviderMonogram,
} from "./Icons";
import { DeliveryStatusBadge, HttpStatusText, LatencyBar } from "./StatusBadge";
import { formatLatency, formatShortTime, shortId } from "./format";
import { usePolling } from "./usePolling";

interface Filters {
  q: string;
  status: string;
  sourceId: string;
  endpointId: string;
  window: string;
}

const DEFAULT_FILTERS: Filters = {
  q: "",
  status: "",
  sourceId: "",
  endpointId: "",
  window: "all",
};

const STATUS_TABS: Array<{ value: string; label: string }> = [
  { value: "", label: "All" },
  { value: "delivered", label: "Delivered" },
  { value: "retrying", label: "Retrying" },
  { value: "held", label: "Held" },
  { value: "pending", label: "Pending" },
  { value: "leased", label: "Leased" },
];

export function EventsClient({
  initialItems,
  initialTotal,
  initialHasMore,
  initialNextCursor,
  sources,
  endpoints,
}: {
  initialItems: DeliveryListItem[];
  initialTotal: number;
  initialHasMore: boolean;
  initialNextCursor: string | null;
  sources: SourceWithStats[];
  endpoints: EndpointWithStats[];
}) {
  const [items, setItems] = useState<DeliveryListItem[]>(initialItems);
  const [totalMatching, setTotalMatching] = useState<number>(initialTotal);
  const [hasMore, setHasMore] = useState<boolean>(initialHasMore);
  const [nextCursor, setNextCursor] = useState<string | null>(initialNextCursor);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!confirmAll) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setConfirmAll(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmAll]);

  const currentCursor = cursorStack[cursorStack.length - 1] ?? null;

  const buildQuery = useCallback((f: Filters, cursor: string | null) => {
    const p = new URLSearchParams();
    p.set("limit", "50");
    if (f.q.trim()) p.set("q", f.q.trim());
    if (f.status) p.set("status", f.status);
    if (f.sourceId) p.set("sourceId", f.sourceId);
    if (f.endpointId) p.set("endpointId", f.endpointId);
    if (f.window && f.window !== "all") p.set("window", f.window);
    if (cursor) p.set("cursor", cursor);
    return p.toString();
  }, []);

  const fetchPage = useCallback(
    async (f: Filters, cursor: string | null) => {
      const res = await fetch(`/api/deliveries?${buildQuery(f, cursor)}`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        items: DeliveryListItem[];
        totalMatching: number;
        hasMore: boolean;
        nextCursor: string | null;
      };
      setItems(data.items);
      setTotalMatching(data.totalMatching);
      setHasMore(data.hasMore);
      setNextCursor(data.nextCursor);
    },
    [buildQuery],
  );

  const poll = useCallback(async () => {
    await fetchPage(filters, currentCursor);
  }, [fetchPage, filters, currentCursor]);

  const { lastUpdated, markUpdated } = usePolling(poll, 3000);

  async function applyFilters(next: Filters) {
    setFilters(next);
    setCursorStack([null]);
    setSelected(new Set());
    setConfirmAll(false);
    setLoading(true);
    try {
      await fetchPage(next, null);
      markUpdated();
    } finally {
      setLoading(false);
    }
  }

  async function goNext() {
    if (!hasMore || !nextCursor) return;
    const nextStack = [...cursorStack, nextCursor];
    setCursorStack(nextStack);
    setSelected(new Set());
    setLoading(true);
    try {
      await fetchPage(filters, nextCursor);
      markUpdated();
    } finally {
      setLoading(false);
    }
  }

  async function goPrev() {
    if (cursorStack.length <= 1) return;
    const nextStack = cursorStack.slice(0, -1);
    const prevCursor = nextStack[nextStack.length - 1] ?? null;
    setCursorStack(nextStack);
    setSelected(new Set());
    setLoading(true);
    try {
      await fetchPage(filters, prevCursor);
      markUpdated();
    } finally {
      setLoading(false);
    }
  }

  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const allOnPageSelected = useMemo(
    () => items.length > 0 && items.every((i) => selected.has(i.id)),
    [items, selected],
  );

  function toggleAllOnPage() {
    if (allOnPageSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(items.map((i) => i.id)));
    }
  }

  async function replaySelected() {
    if (selected.size === 0) return;
    setReplaying(true);
    setBanner(null);
    try {
      const res = await fetch("/api/deliveries/replay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deliveryIds: [...selected] }),
      });
      const data = (await res.json()) as {
        replayed?: number;
        pacedEndpointIds?: string[];
        error?: string;
      };
      if (!res.ok) {
        setBanner({ ok: false, text: data.error || "Replay failed." });
      } else {
        const paced = (data.pacedEndpointIds?.length ?? 0) > 0;
        setBanner({
          ok: true,
          text: `Queued ${data.replayed ?? 0} selected delivery(s)${paced ? " (paced one at a time per recipient)" : ""}.`,
        });
        setSelected(new Set());
        await fetchPage(filters, currentCursor);
        markUpdated();
      }
    } catch {
      setBanner({ ok: false, text: "Network error while requesting replay." });
    } finally {
      setReplaying(false);
    }
  }

  async function replayAllMatching() {
    if (totalMatching === 0) return;
    if (totalMatching > 10 && !confirmAll) {
      setConfirmAll(true);
      return;
    }
    setConfirmAll(false);
    setReplaying(true);
    setBanner(null);
    try {
      const res = await fetch("/api/deliveries/replay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          allMatching: true,
          status: filters.status || undefined,
          sourceId: filters.sourceId || undefined,
          endpointId: filters.endpointId || undefined,
          q: filters.q.trim() || undefined,
          window: filters.window !== "all" ? filters.window : undefined,
        }),
      });
      const data = (await res.json()) as {
        replayed?: number;
        pacedEndpointIds?: string[];
        error?: string;
      };
      if (!res.ok) {
        setBanner({ ok: false, text: data.error || "Bulk replay failed." });
      } else {
        const paced = (data.pacedEndpointIds?.length ?? 0) > 0;
        setBanner({
          ok: true,
          text: `Queued ${data.replayed ?? 0} matching delivery(s)${paced ? " (paced one at a time per recipient)" : ""}.`,
        });
        setSelected(new Set());
        await fetchPage(filters, currentCursor);
        markUpdated();
      }
    } catch {
      setBanner({ ok: false, text: "Network error while requesting bulk replay." });
    } finally {
      setReplaying(false);
    }
  }

  const hasActiveFilter = Boolean(
    filters.q.trim() ||
      filters.status ||
      filters.sourceId ||
      filters.endpointId ||
      filters.window !== "all",
  );

  const maxLatency = Math.max(
    1000,
    ...items.map((i) => i.last_latency_ms ?? 0),
  );

  const isDarkBulk = selected.size > 0;

  return (
    <>
      <div className="page-head">
        <div>
          <p className="page-eyebrow">Delivery Log</p>
          <h1 className="page-title">Events &amp; Deliveries</h1>
          <p className="page-subtitle">
            Filter deliveries across sources and recipients, then replay individually or in bulk.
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
            onClick={() => void fetchPage(filters, currentCursor).then(markUpdated)}
          >
            <IconRefresh size={12} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {banner && (
        <div className={`notice ${banner.ok ? "notice-ok" : "notice-err"}`}>
          {banner.ok ? <IconCheckCircle size={14} /> : <IconAlert size={14} />}
          <span>{banner.text}</span>
        </div>
      )}

      <section className="panel">
        {/* Status underline quick-filter tabs */}
        <div className="status-tabs" role="tablist" aria-label="Filter by status">
          {STATUS_TABS.map((t) => {
            const active = filters.status === t.value;
            return (
              <button
                key={t.value || "all"}
                type="button"
                role="tab"
                aria-selected={active}
                className={`status-tab${active ? " status-tab-active" : ""}`}
                onClick={() => void applyFilters({ ...filters, status: t.value })}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        <form
          className="filter-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void applyFilters(filters);
          }}
        >
          <div className="field filter-search">
            <label htmlFor="ev-q" className="field-label">Search</label>
            <div className="input-icon-wrap">
              <IconSearch size={13} className="input-icon" />
              <input
                id="ev-q"
                type="search"
                className="input mono input-with-icon"
                placeholder="ID, customer, or event type"
                value={filters.q}
                onChange={(e) => setFilters((p) => ({ ...p, q: e.target.value }))}
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="ev-source" className="field-label">Source</label>
            <select
              id="ev-source"
              className="select"
              value={filters.sourceId}
              onChange={(e) => void applyFilters({ ...filters, sourceId: e.target.value })}
            >
              <option value="">All sources</option>
              {sources.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="ev-endpoint" className="field-label">Recipient</label>
            <select
              id="ev-endpoint"
              className="select"
              value={filters.endpointId}
              onChange={(e) => void applyFilters({ ...filters, endpointId: e.target.value })}
            >
              <option value="">All recipients</option>
              {endpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>{ep.name}</option>
              ))}
            </select>
          </div>

          <div className="field filter-window">
            <label htmlFor="ev-window" className="field-label">Window</label>
            <select
              id="ev-window"
              className="select"
              value={filters.window}
              onChange={(e) => void applyFilters({ ...filters, window: e.target.value })}
            >
              <option value="all">All time</option>
              <option value="15m">Last 15m</option>
              <option value="1h">Last 1h</option>
              <option value="24h">Last 24h</option>
              <option value="7d">Last 7d</option>
            </select>
          </div>

          <button type="submit" className="btn filter-submit" disabled={loading}>
            Filter
          </button>
        </form>

        <div className={`bulk-bar${isDarkBulk ? " bulk-bar-active" : ""}`}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <span
              className="mono"
              style={{
                fontSize: 12,
                color: isDarkBulk ? "var(--bg-surface)" : "var(--text-secondary)",
              }}
            >
              {totalMatching} matching{selected.size > 0 ? ` · ${selected.size} selected` : ""}
            </span>
            {hasActiveFilter && !isDarkBulk && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void applyFilters(DEFAULT_FILTERS)}
              >
                Clear filters
              </button>
            )}
            {isDarkBulk && (
              <button
                type="button"
                className="btn btn-sm btn-inv"
                onClick={() => setSelected(new Set())}
              >
                Clear selection
              </button>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {selected.size > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-inv-primary"
                disabled={replaying}
                onClick={() => void replaySelected()}
              >
                <IconReplay size={12} />
                <span>Re-deliver {selected.size} selected</span>
              </button>
            )}
            {confirmAll ? (
              <>
                <span
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: isDarkBulk ? "#f7d39c" : "var(--ink-warn)",
                  }}
                >
                  Replay {totalMatching} matching rows?
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={replaying}
                  onClick={() => void replayAllMatching()}
                >
                  Confirm replay
                </button>
                <button
                  type="button"
                  className={`btn btn-sm${isDarkBulk ? " btn-inv" : ""}`}
                  onClick={() => setConfirmAll(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              totalMatching > 0 && (
                <button
                  type="button"
                  className={`btn btn-sm${isDarkBulk ? " btn-inv" : ""}`}
                  disabled={replaying}
                  onClick={() => void replayAllMatching()}
                >
                  <IconReplay size={12} />
                  <span>Re-deliver all matching ({totalMatching})</span>
                </button>
              )
            )}
          </div>
        </div>

        {items.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon"><IconEvents size={16} /></span>
            <p>
              {hasActiveFilter
                ? "No deliveries match the current filters."
                : "No webhook deliveries recorded yet."}
            </p>
            {hasActiveFilter ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void applyFilters(DEFAULT_FILTERS)}
              >
                Clear filters
              </button>
            ) : (
              <Link href="/simulator" className="btn btn-sm">
                Send test webhooks
              </Link>
            )}
          </div>
        ) : (
          <>
            <div className="desktop-only data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ width: 34 }}>
                      <input
                        type="checkbox"
                        aria-label="Select all deliveries on this page"
                        checked={allOnPageSelected}
                        onChange={toggleAllOnPage}
                      />
                    </th>
                    <th>Status</th>
                    <th>HTTP</th>
                    <th className="num">Latency</th>
                    <th>Event</th>
                    <th>Source</th>
                    <th>Recipient</th>
                    <th>Customer</th>
                    <th className="num">Attempts</th>
                    <th className="num">Time (UTC)</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const checked = selected.has(item.id);
                    return (
                      <tr key={item.id} className={checked ? "row-selected" : undefined}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Select delivery ${item.id}`}
                            checked={checked}
                            onChange={() => toggleOne(item.id)}
                          />
                        </td>
                        <td><DeliveryStatusBadge status={item.status} /></td>
                        <td><HttpStatusText code={item.last_http_status} /></td>
                        <td className="mono num" style={{ fontSize: 12 }}>
                          <span className="latency-cell">
                            <LatencyBar ms={item.last_latency_ms} maxMs={maxLatency} />
                            <span>{formatLatency(item.last_latency_ms)}</span>
                          </span>
                        </td>
                        <td>
                          <Link
                            href={`/events/${item.webhook_event_id}`}
                            className="row-link mono"
                            style={{ fontSize: 12 }}
                          >
                            {item.event_type || shortId(item.webhook_event_id)}
                          </Link>
                          {item.external_event_id && (
                            <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {shortId(item.external_event_id)}
                            </div>
                          )}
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
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="mobile-only mobile-list">
              {items.map((item) => (
                <div
                  key={item.id}
                  className={`mobile-row${selected.has(item.id) ? " row-selected" : ""}`}
                >
                  <div className="mobile-row-line">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={selected.has(item.id)}
                        onChange={() => toggleOne(item.id)}
                      />
                      <DeliveryStatusBadge status={item.status} />
                    </label>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <HttpStatusText code={item.last_http_status} />
                      <span>{formatLatency(item.last_latency_ms)}</span>
                    </span>
                  </div>
                  <div className="mobile-row-line">
                    <Link
                      href={`/events/${item.webhook_event_id}`}
                      className="row-link mono truncate"
                      style={{ fontSize: 12 }}
                    >
                      {item.event_type || shortId(item.webhook_event_id)}
                    </Link>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)", flexShrink: 0 }}>
                      {item.attempt_count} att.
                    </span>
                  </div>
                  <div className="mobile-row-line" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                    <span>{item.source_slug} → {item.endpoint_name}</span>
                    <span className="mono">{item.customer_key || "—"} · {formatShortTime(item.created_at)}</span>
                  </div>
                </div>
              ))}
            </div>

            <div
              className="bulk-bar"
              style={{ borderBottom: "none", borderTop: "1px solid var(--border)" }}
            >
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Page {cursorStack.length} · showing {items.length} row(s)
              </span>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={cursorStack.length <= 1 || loading}
                  onClick={() => void goPrev()}
                >
                  Newer
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!hasMore || loading}
                  onClick={() => void goNext()}
                >
                  Older
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </>
  );
}
