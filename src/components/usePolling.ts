"use client";

import { useEffect, useRef, useState } from "react";
import { formatShortTime } from "./format";

export function usePolling(callback: () => Promise<void> | void, intervalMs = 3000) {
  const cbRef = useRef(callback);
  const [lastUpdated, setLastUpdated] = useState<string>("");

  useEffect(() => {
    cbRef.current = callback;
  }, [callback]);

  useEffect(() => {
    let active = true;
    const tick = async () => {
      if (!active || document.hidden) return;
      try {
        await cbRef.current();
        if (active) {
          setLastUpdated(formatShortTime(new Date().toISOString()));
        }
      } catch {
        // Keep last good state during transient poll errors.
      }
    };

    const id = window.setInterval(tick, intervalMs);
    const onVisibility = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      active = false;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs]);

  return {
    lastUpdated,
    markUpdated: () => setLastUpdated(formatShortTime(new Date().toISOString())),
  };
}
