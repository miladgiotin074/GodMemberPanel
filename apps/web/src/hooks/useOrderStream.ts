"use client";

import { useEffect, useRef } from "react";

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

/** Resilient SSE with exponential backoff reconnect + light polling fallback */
export function useOrderStream(
  orderId: string,
  onEvent: (p: OrderProgress) => void,
  onFallbackRefresh?: () => void,
) {
  const onEventRef = useRef(onEvent);
  const refreshRef = useRef(onFallbackRefresh);
  onEventRef.current = onEvent;
  refreshRef.current = onFallbackRefresh;

  useEffect(() => {
    if (!orderId) return;
    let closed = false;
    let es: EventSource | null = null;
    let retry = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

    const connect = () => {
      if (closed) return;
      const token = localStorage.getItem("gmp_token") || "";
      es = new EventSource(
        `${API_URL}/api/orders/${orderId}/stream?token=${encodeURIComponent(token)}`,
      );

      es.onmessage = (ev) => {
        retry = 0;
        try {
          onEventRef.current(JSON.parse(ev.data) as OrderProgress);
        } catch {
          /* ignore */
        }
      };

      es.onerror = () => {
        es?.close();
        es = null;
        const delay = Math.min(30_000, 1000 * 2 ** retry);
        retry += 1;
        reconnectTimer = setTimeout(connect, delay);
        refreshRef.current?.();
      };
    };

    connect();
    pollTimer = setInterval(() => refreshRef.current?.(), 15_000);

    return () => {
      closed = true;
      es?.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [orderId]);
}
