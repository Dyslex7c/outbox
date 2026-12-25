"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { EndpointWithStats, SourceWithStats } from "@/lib/queries";
import type { Provider, SimulatorMode } from "@/lib/types";
import {
  IconAlert,
  IconArrowRight,
  IconCheck,
  IconCheckCircle,
  IconCopy,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconShield,
  IconSimulator,
  ProviderMonogram,
} from "./Icons";
import { EndpointHealthBadge, ProportionBar } from "./StatusBadge";
import { formatLatency } from "./format";
import { usePolling } from "./usePolling";

const MODES: Array<{ value: SimulatorMode; label: string; activeCls: string }> = [
  { value: "healthy", label: "Healthy", activeCls: "seg-btn-ok" },
  { value: "error_500", label: "500", activeCls: "seg-btn-err" },
  { value: "error_429", label: "429", activeCls: "seg-btn-err" },
  { value: "slow_5s", label: "Slow 5s", activeCls: "seg-btn-warn" },
];

function buildSamplePayload(
  provider: Provider,
  index: number,
  batchId: string,
): { headers: Record<string, string>; body: string } {
  const customerNum = String((index % 20) + 1).padStart(3, "0");
  const customerId = `cust_${customerNum}`;
  const eventUid = `${batchId.slice(0, 8)}_${String(index + 1).padStart(3, "0")}`;

  if (provider === "stripe") {
    return {
      headers: {
        "Content-Type": "application/json",
        "X-Simulator-Batch": batchId,
      },
      body: JSON.stringify({
        id: `evt_sim_${eventUid}`,
        type: index % 3 === 0 ? "payment_intent.succeeded" : "invoice.paid",
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            customer: customerId,
            amount_received: 1200 + (index % 15) * 450,
            currency: "usd",
            order_ref: `ord_${1000 + index}`,
          },
        },
      }),
    };
  }

  if (provider === "shopify") {
    return {
      headers: {
        "Content-Type": "application/json",
        "X-Simulator-Batch": batchId,
        "X-Shopify-Webhook-Id": `sh_sim_${eventUid}`,
        "X-Shopify-Topic": index % 2 === 0 ? "orders/paid" : "orders/fulfilled",
      },
      body: JSON.stringify({
        id: `sh_ord_${1000 + index}`,
        email: `${customerId}@example.com`,
        total_price: (29 + (index % 12) * 14.5).toFixed(2),
        customer: { id: customerId, email: `${customerId}@example.com` },
      }),
    };
  }

  if (provider === "github") {
    return {
      headers: {
        "Content-Type": "application/json",
        "X-Simulator-Batch": batchId,
        "X-GitHub-Delivery": `gh_sim_${eventUid}`,
        "X-GitHub-Event": "push",
      },
      body: JSON.stringify({
        ref: "refs/heads/main",
        sender: { login: customerId },
        repository: { full_name: "acme-shop/storefront" },
        commit_count: (index % 4) + 1,
      }),
    };
  }

  return {
    headers: {
      "Content-Type": "application/json",
      "X-Simulator-Batch": batchId,
      "Idempotency-Key": `gen_sim_${eventUid}`,
    },
    body: JSON.stringify({
      event_id: `gen_sim_${eventUid}`,
      event_type: "order.updated",
      customer_id: customerId,
      index,
    }),
  };
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function SimulatorClient({
  initialEndpoints,
  initialSources,
}: {
  initialEndpoints: EndpointWithStats[];
  initialSources: SourceWithStats[];
}) {
  const [endpoints, setEndpoints] = useState<EndpointWithStats[]>(initialEndpoints);
  const [sources, setSources] = useState<SourceWithStats[]>(initialSources);
  const [origin, setOrigin] = useState<string>("");
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [flippingId, setFlippingId] = useState<string | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);

  // Burst test state
  const [burstSourceSlug, setBurstSourceSlug] = useState<string>("rotate");
  const [burstRunning, setBurstRunning] = useState(false);
  const [burstBatchId, setBurstBatchId] = useState<string | null>(null);
  const [burstSent, setBurstSent] = useState(0);
  const [burstAccepted, setBurstAccepted] = useState(0);
  const [burstFailed, setBurstFailed] = useState(0);
  const [burstElapsedMs, setBurstElapsedMs] = useState(0);
  const abortRef = useRef(false);

  // Create subscriber form state
  const [epName, setEpName] = useState("");
  const [epSimulated, setEpSimulated] = useState(true);
  const [epUrl, setEpUrl] = useState("");
  const [epConcurrency, setEpConcurrency] = useState(4);
  const [epMaxAttempts, setEpMaxAttempts] = useState(6);
  const [epSourceIds, setEpSourceIds] = useState<string[]>(() =>
    initialSources.map((s) => s.id),
  );
  const [epBusy, setEpBusy] = useState(false);
  const [epMsg, setEpMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Create source form state
  const [srcName, setSrcName] = useState("");
  const [srcSlug, setSrcSlug] = useState("");
  const [srcProvider, setSrcProvider] = useState<Provider>("generic");
  const [srcSecret, setSrcSecret] = useState("");
  const [srcEndpointIds, setSrcEndpointIds] = useState<string[]>(() =>
    initialEndpoints.map((e) => e.id),
  );
  const [srcBusy, setSrcBusy] = useState(false);
  const [srcMsg, setSrcMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setOrigin(window.location.origin);
    return () => {
      abortRef.current = true;
    };
  }, []);

  const refresh = useCallback(async () => {
    const epQuery = burstBatchId
      ? `/api/endpoints?batchId=${encodeURIComponent(burstBatchId)}`
      : "/api/endpoints";
    const [epRes, srcRes] = await Promise.all([
      fetch(epQuery, { cache: "no-store" }),
      fetch("/api/sources", { cache: "no-store" }),
    ]);
    if (epRes.ok) {
      const data = (await epRes.json()) as { endpoints: EndpointWithStats[] };
      setEndpoints(data.endpoints);
    }
    if (srcRes.ok) {
      const data = (await srcRes.json()) as { sources: SourceWithStats[] };
      setSources(data.sources);
    }
  }, [burstBatchId]);

  const { lastUpdated, markUpdated } = usePolling(refresh, burstRunning ? 1000 : 3000);

  async function flipMode(endpointId: string, mode: SimulatorMode) {
    setFlippingId(endpointId);
    setModeError(null);
    setEndpoints((prev) =>
      prev.map((ep) =>
        ep.id === endpointId ? { ...ep, simulator_mode: mode } : ep,
      ),
    );
    try {
      const res = await fetch(`/api/endpoints/${endpointId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ simulatorMode: mode }),
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        setModeError(data.error || "Failed to update simulator mode.");
      }
      await refresh();
      markUpdated();
    } catch {
      setModeError("Network error while updating simulator mode.");
      await refresh();
    } finally {
      setFlippingId(null);
    }
  }

  async function startBurst() {
    if (sources.length === 0 || burstRunning) return;
    abortRef.current = false;
    const batchId = makeUuid();
    setBurstBatchId(batchId);
    setBurstRunning(true);
    setBurstSent(0);
    setBurstAccepted(0);
    setBurstFailed(0);
    setBurstElapsedMs(0);

    const startedAt = Date.now();
    const total = 100;
    const spacingMs = 100;

    const inFlight: Promise<void>[] = [];
    for (let i = 0; i < total; i += 1) {
      if (abortRef.current) break;

      const targetTime = startedAt + i * spacingMs;
      const delay = targetTime - Date.now();
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }
      if (abortRef.current) break;

      const source =
        burstSourceSlug === "rotate"
          ? sources[i % sources.length]
          : (sources.find((s) => s.slug === burstSourceSlug) ?? sources[0]);

      const sample = buildSamplePayload(source.provider, i, batchId);
      setBurstSent(i + 1);
      setBurstElapsedMs(Date.now() - startedAt);

      const p = fetch(`/in/${encodeURIComponent(source.slug)}`, {
        method: "POST",
        headers: sample.headers,
        body: sample.body,
      })
        .then((res) => {
          if (res.ok) setBurstAccepted((c) => c + 1);
          else setBurstFailed((c) => c + 1);
        })
        .catch(() => {
          setBurstFailed((c) => c + 1);
        });
      inFlight.push(p);
    }

    await Promise.allSettled(inFlight);
    setBurstElapsedMs(Date.now() - startedAt);
    setBurstRunning(false);

    const res = await fetch(
      `/api/endpoints?batchId=${encodeURIComponent(batchId)}`,
      { cache: "no-store" },
    );
    if (res.ok) {
      const data = (await res.json()) as { endpoints: EndpointWithStats[] };
      setEndpoints(data.endpoints);
    }
    markUpdated();
  }

  async function handleCreateEndpoint(e: React.FormEvent) {
    e.preventDefault();
    setEpBusy(true);
    setEpMsg(null);
    try {
      const res = await fetch("/api/endpoints", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: epName.trim(),
          isSimulated: epSimulated,
          url: epSimulated ? undefined : epUrl.trim(),
          maxConcurrency: epConcurrency,
          maxAttempts: epMaxAttempts,
          subscribeSourceIds: epSourceIds,
        }),
      });
      const data = (await res.json()) as { id?: string; error?: string };
      if (!res.ok) {
        setEpMsg({ ok: false, text: data.error || "Failed to create subscriber." });
        return;
      }
      setEpMsg({ ok: true, text: `Created subscriber "${epName.trim()}".` });
      setEpName("");
      setEpUrl("");
      if (data.id) {
        setSrcEndpointIds((prev) => [...prev, data.id!]);
      }
      await refresh();
      markUpdated();
    } catch {
      setEpMsg({ ok: false, text: "Network error while creating subscriber." });
    } finally {
      setEpBusy(false);
    }
  }

  async function handleCreateSource(e: React.FormEvent) {
    e.preventDefault();
    setSrcBusy(true);
    setSrcMsg(null);
    try {
      const res = await fetch("/api/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: srcName.trim(),
          slug: srcSlug.trim().toLowerCase(),
          provider: srcProvider,
          signingSecret: srcSecret.trim() || undefined,
          subscribeEndpointIds: srcEndpointIds,
        }),
      });
      const data = (await res.json()) as {
        id?: string;
        ingest_path?: string;
        error?: string;
      };
      if (!res.ok) {
        setSrcMsg({ ok: false, text: data.error || "Failed to create source." });
        return;
      }
      setSrcMsg({ ok: true, text: `Created source at ${data.ingest_path}.` });
      setSrcName("");
      setSrcSlug("");
      setSrcSecret("");
      if (data.id) {
        setEpSourceIds((prev) => [...prev, data.id!]);
      }
      await refresh();
      markUpdated();
    } catch {
      setSrcMsg({ ok: false, text: "Network error while creating source." });
    } finally {
      setSrcBusy(false);
    }
  }

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedSlug(key);
      setTimeout(() => setCopiedSlug(null), 1500);
    } catch {
      setCopiedSlug(null);
    }
  }

  const simulatedEndpoints = endpoints.filter((e) => e.is_simulated);
  const externalEndpoints = endpoints.filter((e) => !e.is_simulated);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="page-eyebrow">Fault Injection &amp; Routing</p>
          <h1 className="page-title">Simulator &amp; Routing</h1>
          <p className="page-subtitle">
            Flip recipients between healthy, 500, 429, and slow 5s modes, fire a 100-webhook burst, and manage routing.
          </p>
        </div>
        <div className="poll-meta">
          <span className="poll-pill">
            <span className="poll-dot" aria-hidden="true" />
            Live {burstRunning ? "1s" : "3s"}{lastUpdated ? ` · ${lastUpdated} UTC` : ""}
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

      {/* Burst Test */}
      <section className="panel">
        <div className="section-header" style={{ flexWrap: "wrap" }}>
          <h2 className="section-title">
            <IconSimulator size={13} />
            <span>Burst Test — 100 Webhooks in 10 Seconds</span>
          </h2>
          {burstBatchId && (
            <span className="badge">batch {burstBatchId.slice(0, 8)}...</span>
          )}
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="burst-grid">
            <div className="burst-controls">
              <div className="field">
                <label htmlFor="burst-source" className="field-label">Target source</label>
                <select
                  id="burst-source"
                  className="select"
                  value={burstSourceSlug}
                  onChange={(e) => setBurstSourceSlug(e.target.value)}
                  disabled={burstRunning || sources.length === 0}
                >
                  <option value="rotate">Rotate across all sources</option>
                  {sources.map((s) => (
                    <option key={s.id} value={s.slug}>
                      {s.name} (/in/{s.slug})
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={burstRunning || sources.length === 0}
                onClick={() => void startBurst()}
              >
                <IconPlay size={11} />
                <span>
                  {burstRunning
                    ? `Sending... (${burstSent}/100)`
                    : "Send 100 webhooks (10s)"}
                </span>
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="outage-metrics">
                <div className="metric-cell">
                  <span className="metric-label">Sent</span>
                  <span className="metric-value mono">{burstSent}/100</span>
                </div>
                <div className="metric-cell">
                  <span className="metric-label">Accepted</span>
                  <span className="metric-value mono" style={{ color: burstAccepted > 0 ? "var(--ink-ok)" : undefined }}>
                    {burstAccepted}
                  </span>
                </div>
                <div className="metric-cell">
                  <span className="metric-label">Failed</span>
                  <span className="metric-value mono" style={{ color: burstFailed > 0 ? "var(--ink-err)" : undefined }}>
                    {burstFailed}
                  </span>
                </div>
                <div className="metric-cell">
                  <span className="metric-label">Elapsed</span>
                  <span className="metric-value mono">{(burstElapsedMs / 1000).toFixed(1)}s</span>
                </div>
              </div>
              <ProportionBar
                delivered={burstAccepted}
                retrying={0}
                held={burstFailed}
                inFlight={Math.max(0, burstSent - burstAccepted - burstFailed)}
                total={100}
              />
            </div>
          </div>

          {burstBatchId && endpoints.some((e) => (e.batch?.total ?? 0) > 0) && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 10, borderTop: "1px solid var(--border-soft)" }}>
              <div className="field-label" style={{ color: "var(--text-muted)" }}>
                Batch Delivery Progress by Recipient
              </div>
              {endpoints.map((ep) => {
                const b = ep.batch;
                if (!b || b.total === 0) return null;
                return (
                  <div key={ep.id} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                    <div className="mobile-row-line" style={{ fontSize: 12 }}>
                      <span style={{ fontWeight: 500 }}>{ep.name}</span>
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                        ok {b.delivered} · retry {b.retrying} · held {b.held} · inflight {b.leased + b.pending} / {b.total}
                      </span>
                    </div>
                    <ProportionBar
                      delivered={b.delivered}
                      retrying={b.retrying}
                      held={b.held}
                      inFlight={b.leased + b.pending}
                      total={b.total}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Simulated Recipients */}
      <section>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 10, gap: 12, flexWrap: "wrap" }}>
          <h2 className="section-title">Simulated Recipients ({simulatedEndpoints.length})</h2>
          {modeError && (
            <span className="mono" style={{ fontSize: 12, color: "var(--ink-err)" }}>
              {modeError}
            </span>
          )}
        </div>

        {simulatedEndpoints.length === 0 ? (
          <div className="panel">
            <div className="empty-state">
              <p>No simulated recipients yet. Create one below or run the seed script.</p>
            </div>
          </div>
        ) : (
          <div className="sim-grid">
            {simulatedEndpoints.map((ep) => {
              const mode = ep.simulator_mode ?? "healthy";
              const epTotal =
                ep.delivered_count +
                ep.retrying_count +
                ep.held_count +
                ep.pending_count +
                ep.leased_count;
              const cardCls = !ep.enabled
                ? "sim-card sim-card-muted"
                : ep.open_outage_id
                  ? "sim-card sim-card-err"
                  : ep.recovery_mode
                    ? "sim-card sim-card-info"
                    : mode !== "healthy"
                      ? "sim-card sim-card-warn"
                      : "sim-card";
              return (
                <div key={ep.id} className={cardCls}>
                  <div className="mobile-row-line">
                    <strong style={{ fontSize: 15 }}>{ep.name}</strong>
                    <EndpointHealthBadge
                      hasOutage={Boolean(ep.open_outage_id)}
                      recoveryMode={ep.recovery_mode}
                      enabled={ep.enabled}
                      simulatorMode={ep.simulator_mode}
                    />
                  </div>
                  <div className="segmented" role="group" aria-label={`Fault mode for ${ep.name}`}>
                    {MODES.map((m) => {
                      const active = mode === m.value;
                      return (
                        <button
                          key={m.value}
                          type="button"
                          aria-pressed={active}
                          disabled={flippingId === ep.id}
                          className={`seg-btn${active ? ` ${m.activeCls}` : ""}`}
                          onClick={() => void flipMode(ep.id, m.value)}
                        >
                          {m.label}
                        </button>
                      );
                    })}
                  </div>
                  <ProportionBar
                    delivered={ep.delivered_count}
                    retrying={ep.retrying_count}
                    held={ep.held_count}
                    inFlight={ep.pending_count + ep.leased_count}
                    total={epTotal}
                  />
                  <div className="mono" style={{ fontSize: 11, color: "var(--text-secondary)", display: "flex", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                    <span>ok {ep.delivered_count} · retry {ep.retrying_count} · held {ep.held_count}</span>
                    <span>p95 {formatLatency(ep.p95_latency_ms)}</span>
                  </div>
                  {ep.open_outage_id ? (
                    <Link href="/" className="btn btn-sm btn-danger" style={{ marginTop: "auto" }}>
                      <span>View open outage</span>
                      <IconArrowRight size={12} />
                    </Link>
                  ) : (
                    <div
                      className="mono"
                      style={{
                        marginTop: "auto",
                        minHeight: 28,
                        display: "flex",
                        alignItems: "center",
                        fontSize: 11,
                        color: "var(--text-muted)",
                      }}
                    >
                      No active outage
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* External Subscribers */}
      {externalEndpoints.length > 0 && (
        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">External Subscribers ({externalEndpoints.length})</h2>
          </div>
          <div className="mobile-list">
            {externalEndpoints.map((ep) => (
              <div key={ep.id} className="mobile-row">
                <div className="mobile-row-line">
                  <span style={{ fontWeight: 500 }}>{ep.name}</span>
                  <EndpointHealthBadge
                    hasOutage={Boolean(ep.open_outage_id)}
                    recoveryMode={ep.recovery_mode}
                    enabled={ep.enabled}
                    simulatorMode={null}
                  />
                </div>
                <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
                  {ep.url}
                </div>
                <div className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                  ok {ep.delivered_count} · retry {ep.retrying_count} · held {ep.held_count} · p95 {formatLatency(ep.p95_latency_ms)}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Event Sources */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Event Sources ({sources.length})</h2>
        </div>
        {sources.length === 0 ? (
          <div className="empty-state">
            <p>No event sources configured yet. Create one below.</p>
          </div>
        ) : (
          <div className="mobile-list">
            {sources.map((s) => {
              const fullUrl = origin ? `${origin}${s.ingest_path}` : s.ingest_path;
              return (
                <div key={s.id} className="mobile-row" style={{ gap: 8 }}>
                  <div className="mobile-row-line" style={{ flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <ProviderMonogram provider={s.provider} slug={s.slug} />
                      <strong style={{ fontSize: 13.5 }}>{s.name}</strong>
                      <span className="badge">{s.provider}</span>
                      {s.has_signing_secret && (
                        <span className="badge badge-ok">
                          <IconShield size={11} />
                          hmac
                        </span>
                      )}
                    </div>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                      {s.event_count} {s.event_count === 1 ? "event" : "events"} · {s.subscribed_endpoint_ids.length} {s.subscribed_endpoint_ids.length === 1 ? "subscriber" : "subscribers"}
                    </span>
                  </div>
                  <div className="endpoint-url-bar">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                      <span className="method-tag">POST</span>
                      <code className="mono" style={{ fontSize: 12, color: "var(--text)", wordBreak: "break-all" }}>
                        {fullUrl}
                      </code>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void copyText(fullUrl, s.slug)}
                    >
                      {copiedSlug === s.slug ? <IconCheck size={12} /> : <IconCopy size={12} />}
                      <span>{copiedSlug === s.slug ? "Copied" : "Copy"}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Creation Forms */}
      <div className="two-col">
        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">
              <IconPlus size={12} />
              <span>Create Subscriber</span>
            </h2>
          </div>
          <form
            className="panel-body"
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
            onSubmit={handleCreateEndpoint}
          >
            <div className="field">
              <label htmlFor="ep-name" className="field-label">Name</label>
              <input
                id="ep-name"
                required
                className="input"
                placeholder="Billing Service"
                value={epName}
                onChange={(e) => setEpName(e.target.value)}
              />
            </div>

            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={epSimulated}
                onChange={(e) => setEpSimulated(e.target.checked)}
              />
              <span>Built-in simulated receiver (no external server needed)</span>
            </label>

            {!epSimulated && (
              <div className="field">
                <label htmlFor="ep-url" className="field-label">Destination URL</label>
                <input
                  id="ep-url"
                  required
                  type="url"
                  className="input mono"
                  placeholder="https://example.com/webhooks/outbox"
                  value={epUrl}
                  onChange={(e) => setEpUrl(e.target.value)}
                />
                <span className="field-hint">
                  Private, loopback, and metadata IPs are blocked automatically (SSRF protection).
                </span>
              </div>
            )}

            <div className="form-grid">
              <div className="field">
                <label htmlFor="ep-conc" className="field-label">Max concurrency</label>
                <input
                  id="ep-conc"
                  type="number"
                  min={1}
                  max={32}
                  className="input mono"
                  value={epConcurrency}
                  onChange={(e) => setEpConcurrency(Number(e.target.value) || 4)}
                />
              </div>
              <div className="field">
                <label htmlFor="ep-att" className="field-label">Max attempts</label>
                <input
                  id="ep-att"
                  type="number"
                  min={1}
                  max={20}
                  className="input mono"
                  value={epMaxAttempts}
                  onChange={(e) => setEpMaxAttempts(Number(e.target.value) || 6)}
                />
              </div>
            </div>

            {sources.length > 0 && (
              <div className="field">
                <span className="field-label">Subscribe to sources</span>
                <div className="checkbox-row">
                  {sources.map((s) => (
                    <label key={s.id} className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={epSourceIds.includes(s.id)}
                        onChange={(e) =>
                          setEpSourceIds((prev) =>
                            e.target.checked
                              ? [...prev, s.id]
                              : prev.filter((id) => id !== s.id),
                          )
                        }
                      />
                      {s.name}
                    </label>
                  ))}
                </div>
              </div>
            )}

            {epMsg && (
              <div className={`notice ${epMsg.ok ? "notice-ok" : "notice-err"}`}>
                {epMsg.ok ? <IconCheckCircle size={14} /> : <IconAlert size={14} />}
                <span>{epMsg.text}</span>
              </div>
            )}

            <button type="submit" className="btn btn-primary" disabled={epBusy}>
              <IconPlus size={13} />
              <span>{epBusy ? "Creating..." : "Create subscriber"}</span>
            </button>
          </form>
        </section>

        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">
              <IconPlus size={12} />
              <span>Create Event Source</span>
            </h2>
          </div>
          <form
            className="panel-body"
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
            onSubmit={handleCreateSource}
          >
            <div className="form-grid">
              <div className="field">
                <label htmlFor="src-name" className="field-label">Name</label>
                <input
                  id="src-name"
                  required
                  className="input"
                  placeholder="Linear"
                  value={srcName}
                  onChange={(e) => setSrcName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="src-slug" className="field-label">Slug</label>
                <input
                  id="src-slug"
                  required
                  className="input mono"
                  placeholder="linear"
                  value={srcSlug}
                  onChange={(e) => setSrcSlug(e.target.value)}
                />
              </div>
            </div>

            <div className="form-grid">
              <div className="field">
                <label htmlFor="src-provider" className="field-label">Provider</label>
                <select
                  id="src-provider"
                  className="select"
                  value={srcProvider}
                  onChange={(e) => setSrcProvider(e.target.value as Provider)}
                >
                  <option value="generic">generic</option>
                  <option value="stripe">stripe</option>
                  <option value="shopify">shopify</option>
                  <option value="github">github</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="src-secret" className="field-label">Signing secret (optional)</label>
                <input
                  id="src-secret"
                  type="password"
                  className="input mono"
                  placeholder="Optional HMAC secret"
                  value={srcSecret}
                  onChange={(e) => setSrcSecret(e.target.value)}
                />
              </div>
            </div>

            {endpoints.length > 0 && (
              <div className="field">
                <span className="field-label">Subscribe recipients</span>
                <div className="checkbox-row">
                  {endpoints.map((ep) => (
                    <label key={ep.id} className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={srcEndpointIds.includes(ep.id)}
                        onChange={(e) =>
                          setSrcEndpointIds((prev) =>
                            e.target.checked
                              ? [...prev, ep.id]
                              : prev.filter((id) => id !== ep.id),
                          )
                        }
                      />
                      {ep.name}
                    </label>
                  ))}
                </div>
              </div>
            )}

            {srcMsg && (
              <div className={`notice ${srcMsg.ok ? "notice-ok" : "notice-err"}`}>
                {srcMsg.ok ? <IconCheckCircle size={14} /> : <IconAlert size={14} />}
                <span>{srcMsg.text}</span>
              </div>
            )}

            <button type="submit" className="btn btn-primary" disabled={srcBusy}>
              <IconPlus size={13} />
              <span>{srcBusy ? "Creating..." : "Create event source"}</span>
            </button>
          </form>
        </section>
      </div>
    </>
  );
}
