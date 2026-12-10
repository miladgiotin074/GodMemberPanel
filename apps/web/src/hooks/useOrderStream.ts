"use client";

import { useEffect, useRef } from "react";
import { API_URL, authHeaders, relogin } from "@/lib/api";

export type OrderProgress = {
  orderId: string;
  status: string;
  successCount: number;
  memberCount?: number;
  failedCount: number;
  skippedCount: number;
  totalTargets: number;
  waitCode?: string | null;
  waitUntil?: string | null;
  message?: string;
  at: string;
};

const LIVE = ["PENDING", "QUEUED", "RUNNING", "SCHEDULED", "PAUSED"];

/**
 * Live progress over a fetch stream (the token goes in the Authorization
 * header, never in the URL). Reconnects with back-off and logs in again on
 * 401; a 404 means the order was deleted. Polling only runs while the stream
 * is down; finished orders are polled slowly (another admin may retry them).
 */
export function useOrderStream(
  orderId: string,
  status: string | undefined,
  handlers: { onEvent: (p: OrderProgress) => void; onRefresh?: () => void; onGone?: () => void },
) {
  const ref = useRef(handlers);
  ref.current = handlers;
  const live = !status || LIVE.includes(status);

  useEffect(() => {
    if (!orderId) return;
    if (!live) {
      const slow = setInterval(() => {
        if (document.visibilityState === "visible") ref.current.onRefresh?.();
      }, 30_000);
      return () => clearInterval(slow);
    }

    let closed = false;
    let ctl: AbortController | null = null;
    let retry = 0;
    let healthy = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (closed || ctl || document.visibilityState !== "visible") return;
      ctl = new AbortController();
      const mine = ctl;
      try {
        const res = await fetch(`${API_URL}/api/orders/${orderId}/stream`, { headers: authHeaders(), signal: mine.signal });
        if (res.status === 404) {
          closed = true;
          ref.current.onGone?.();
          return;
        }
        if (res.status === 401) {
          if (await relogin()) throw new Error("retry");
          window.dispatchEvent(new Event("gmp:unauthorized"));
          closed = true;
          return;
        }
        // Old WebViews without streaming bodies: fall back to polling
        if (!res.ok || !res.body || typeof res.body.getReader !== "function") throw new Error("no stream");
        healthy = true;
        retry = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = chunk.split("\n").find((l) => l.startsWith("data: "));
            if (!line) continue;
            try {
              ref.current.onEvent(JSON.parse(line.slice(6)) as OrderProgress);
            } catch {
              /* ignore malformed */
            }
          }
        }
        throw new Error("ended");
      } catch {
        if (mine.signal.aborted || closed) return;
      } finally {
        if (ctl === mine) ctl = null;
        healthy = false;
      }
      if (closed) return;
      const delay = Math.min(30_000, 1000 * 2 ** retry);
      retry += 1;
      ref.current.onRefresh?.();
      reconnectTimer = setTimeout(() => void connect(), delay);
    };

    const disconnect = () => {
      ctl?.abort();
      ctl = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        ref.current.onRefresh?.();
        void connect();
      } else disconnect();
    };

    void connect();
    const pollTimer = setInterval(() => {
      if (!healthy && document.visibilityState === "visible") ref.current.onRefresh?.();
    }, 15_000);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      closed = true;
      disconnect();
      clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [orderId, live]);
}
