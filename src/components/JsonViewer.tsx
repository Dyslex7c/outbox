"use client";

import { useMemo, useRef, useState } from "react";
import { IconAlert, IconCheck, IconCopy } from "./Icons";
import { formatBytes } from "./format";

type ViewMode = "pretty" | "raw" | "wrap";
const VIEW_MODES: ViewMode[] = ["pretty", "raw", "wrap"];
const VIEW_LABELS: Record<ViewMode, string> = {
  pretty: "Pretty",
  raw: "Raw",
  wrap: "Wrap",
};

const JSON_TOKEN_RE =
  /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"\s*:)|("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")|\b(true|false|null)\b|(-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)|([{}\[\],:])/g;

/**
 * Pure React JSON syntax highlighter (zero HTML injection / zero dependencies).
 */
function renderJsonLine(line: string): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  JSON_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = JSON_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const [full, key, str, boolNull, num, punct] = match;
    if (key) {
      const colonIdx = key.lastIndexOf(":");
      nodes.push(
        <span key={idx++} className="tok-key">
          {key.slice(0, colonIdx)}
        </span>,
      );
      nodes.push(
        <span key={idx++} className="tok-punct">
          {key.slice(colonIdx)}
        </span>,
      );
    } else if (str) {
      nodes.push(
        <span key={idx++} className="tok-str">
          {str}
        </span>,
      );
    } else if (boolNull) {
      nodes.push(
        <span key={idx++} className="tok-bool">
          {boolNull}
        </span>,
      );
    } else if (num) {
      nodes.push(
        <span key={idx++} className="tok-num">
          {num}
        </span>,
      );
    } else if (punct) {
      nodes.push(
        <span key={idx++} className="tok-punct">
          {punct}
        </span>,
      );
    } else {
      nodes.push(full);
    }
    lastIndex = match.index + full.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes.length > 0 ? nodes : " ";
}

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

  const rendered = mode === "pretty" ? prettyText : bodyPreview;

  const prettyLines = useMemo(() => {
    if (mode !== "pretty" || !isValidJson || truncated) return null;
    return prettyText.split("\n");
  }, [mode, isValidJson, truncated, prettyText]);

  function onTabKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % VIEW_MODES.length;
    else if (e.key === "ArrowLeft")
      nextIdx = (idx - 1 + VIEW_MODES.length) % VIEW_MODES.length;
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
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <h2 className="section-title">Request Body</h2>
          <span className="badge">{formatBytes(totalBytes)}</span>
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
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>

      {truncated && (
        <div
          className="notice notice-warn"
          style={{
            borderRadius: 0,
            borderLeft: "none",
            borderRight: "none",
            borderTop: "none",
          }}
        >
          <IconAlert size={14} />
          <span>
            Payload is {formatBytes(totalBytes)}. Showing the first{" "}
            {formatBytes(maxDisplayBytes)} only so the browser stays responsive.
            {mode === "pretty"
              ? " Pretty-printing is disabled for truncated payloads."
              : ""}
          </span>
        </div>
      )}

      {bodyPreview.length === 0 ? (
        <div className="empty-state">
          <p>Empty request body.</p>
        </div>
      ) : prettyLines ? (
        <div className="code-surface">
          <div className="code-lines">
            {prettyLines.map((line, i) => (
              <div key={i} className="code-line">
                <span className="code-ln">{i + 1}</span>
                <span className="code-src code-pre">{renderJsonLine(line)}</span>
              </div>
            ))}
          </div>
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
