"use client";

import { useMemo, useRef, useState } from "react";
import { formatBytes } from "./format";

type ViewMode = "pretty" | "raw" | "wrap";
const VIEW_MODES: ViewMode[] = ["pretty", "raw", "wrap"];
const VIEW_LABELS: Record<ViewMode, string> = {
  pretty: "Pretty",
  raw: "Raw",
  wrap: "Wrap",
};

export function JsonViewer({
  bodyPreview,
  totalBytes,
  truncated,
  maxDisplayBytes,
  isValidJson,
}: {
  bodyPreview: string;
  totalBytes: number;
  truncated: boolean;
  maxDisplayBytes: number;
  isValidJson: boolean;
}) {
  const [mode, setMode] = useState<ViewMode>("pretty");
  const [copied, setCopied] = useState(false);
  const tabRefs = useRef<Partial<Record<ViewMode, HTMLButtonElement | null>>>({});

  const prettyText = useMemo(() => {
    if (truncated || !isValidJson) return bodyPreview;
    try {
      return JSON.stringify(JSON.parse(bodyPreview), null, 2);
    } catch {
      return bodyPreview;
    }
  }, [bodyPreview, truncated, isValidJson]);

  const rendered =
    mode === "pretty" ? prettyText : bodyPreview;

  function onTabKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % VIEW_MODES.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + VIEW_MODES.length) % VIEW_MODES.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = VIEW_MODES.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextMode = VIEW_MODES[nextIdx];
    setMode(nextMode);
    tabRefs.current[nextMode]?.focus();
  }

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(rendered);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="panel">
      <div className="section-header" style={{ flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <h2 className="section-title">Request Body</h2>
          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            {formatBytes(totalBytes)}
          </span>
          {!isValidJson && (
            <span className="badge badge-warn">invalid json</span>
          )}
          {truncated && (
            <span className="badge badge-warn">
              capped at {formatBytes(maxDisplayBytes)}
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <div className="tabs" role="tablist" aria-label="JSON view mode">
            {VIEW_MODES.map((m, idx) => (
              <button
                key={m}
                ref={(el) => {
                  tabRefs.current[m] = el;
                }}
                type="button"
                role="tab"
                aria-selected={mode === m}
                tabIndex={mode === m ? 0 : -1}
                className={`tab-btn${mode === m ? " tab-btn-active" : ""}`}
                onClick={() => setMode(m)}
                onKeyDown={(e) => onTabKeyDown(e, idx)}
              >
                {VIEW_LABELS[m]}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-sm" onClick={handleCopy}>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>

      {truncated && (
        <div
          className="notice notice-warn"
          style={{ borderRadius: 0, borderLeft: "none", borderRight: "none", borderTop: "none" }}
        >
          Payload is {formatBytes(totalBytes)}. Showing the first{" "}
          {formatBytes(maxDisplayBytes)} only so the browser stays responsive.
          {mode === "pretty" ? " Pretty-printing is disabled for truncated payloads." : ""}
        </div>
      )}

      {bodyPreview.length === 0 ? (
        <div className="empty-state">
          <p>Empty request body.</p>
        </div>
      ) : (
        <pre
          className={`code-block ${mode === "wrap" ? "code-wrap" : "code-pre"}`}
        >
          {rendered}
        </pre>
      )}
    </div>
  );
}
