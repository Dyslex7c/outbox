"use client";

import { useMemo, useState } from "react";
import { formatBytes } from "./format";

type ViewMode = "pretty" | "raw" | "wrap";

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
            <button
              type="button"
              role="tab"
              aria-selected={mode === "pretty"}
              className={`tab-btn${mode === "pretty" ? " tab-btn-active" : ""}`}
              onClick={() => setMode("pretty")}
            >
              Pretty
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "raw"}
              className={`tab-btn${mode === "raw" ? " tab-btn-active" : ""}`}
              onClick={() => setMode("raw")}
            >
              Raw
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "wrap"}
              className={`tab-btn${mode === "wrap" ? " tab-btn-active" : ""}`}
              onClick={() => setMode("wrap")}
            >
              Wrap
            </button>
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
