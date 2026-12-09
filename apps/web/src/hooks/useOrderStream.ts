"use client";

import { useEffect, useRef } from "react";
import { API_URL, getToken } from "@/lib/api";

export type OrderProgress = {
  orderId: string;
  status: string;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  totalTargets: number;
  message?: string;
  at: string;
};

const LIVE = ["PENDING", "QUEUED", "RUNNING"];

/**
 * Live progress over SSE with exponential back-off, plus a light polling
 * fallback. The stream is only opened while the order can still change and
 * the page is visible (saves battery and server connections).
 */
export function useOrderStream(
  orderId: string,
  status: string | undefined,
  onEvent: (p: OrderProgress) => void,
  onFallbackRefresh?: () => void,
) {
  const onEventRef = useRef(onEvent);
  const refreshRef = useRef(onFallbackRefresh);
  onEventRef.current = onEvent;
  refreshRef.current = onFallbackRefresh;
  const live = !status || LIVE.includes(status) || status === "PAUSED";

  useEffect(() => {
    if (!orderId || !live) return;
    let closed = false;
    let es: EventSource | null = null;
    let retry = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed || es || document.visibilityState !== "visible") return;
      const token = getToken() || "";
      es = new EventSource(`${API_URL}/api/orders/${orderId}/stream?token=${encodeURIComponent(token)}`);

      es.onopen = () => {
        retry = 0;
      };
      es.onmessage = (ev) => {
        try {
          onEventRef.current(JSON.parse(ev.data) as OrderProgress);
        } catch {
          /* ignore malformed */
        }
      };
      es.onerror = () => {
        es?.close();
        es = null;
        if (closed) return;
        const delay = Math.min(30_000, 1000 * 2 ** retry);
        retry += 1;
        reconnectTimer = setTimeout(connect, delay);
        refreshRef.current?.();
      };
    };

    const disconnect = () => {
      es?.close();
      es = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        refreshRef.current?.();
        connect();
      } else {
        disconnect();
      }
    };

    connect();
    const pollTimer = setInterval(() => {
      if (document.visibilityState === "visible") refreshRef.current?.();
    }, 20_000);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      closed = true;
      disconnect();
      clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [orderId, live]);
}
