"use client";

import { useEffect, useState } from "react";

type Tone = "ok" | "danger" | "warn";
type ToastItem = { id: number; text: string; tone: Tone };

let counter = 0;
const listeners = new Set<(t: ToastItem) => void>();

/** Show a short message at the bottom of the screen (with haptic feedback) */
export function toast(text: string, tone: Tone = "ok") {
  const item = { id: ++counter, text, tone };
  listeners.forEach((fn) => fn(item));
  const h = typeof window !== "undefined" ? window.Telegram?.WebApp?.HapticFeedback : undefined;
  try {
    h?.notificationOccurred(tone === "ok" ? "success" : tone === "warn" ? "warning" : "error");
  } catch {
    /* old clients */
  }
}

export function Toaster() {
  const [items, setItems] = useState<ToastItem[]>([]);

  useEffect(() => {
    const add = (t: ToastItem) => {
      setItems((prev) => [...prev.slice(-2), t]);
      setTimeout(() => setItems((prev) => prev.filter((p) => p.id !== t.id)), t.tone === "danger" ? 5000 : 3000);
    };
    listeners.add(add);
    return () => {
      listeners.delete(add);
    };
  }, []);

  if (!items.length) return null;
  return (
    <div
      className="pointer-events-none fixed inset-x-0 z-[60] mx-auto flex max-w-lg flex-col gap-2 px-4"
      // At the top: never hidden behind the sticky action bar or the keyboard
      style={{ top: "calc(var(--bar-h) + var(--safe-t) + 8px)" }}
      role="status"
      aria-live="polite"
    >
      {items.map((t) => (
        <div
          key={t.id}
          onClick={() => setItems((prev) => prev.filter((p) => p.id !== t.id))}
          className={`toast-in pointer-events-auto flex items-start gap-2.5 rounded-2xl border border-[var(--line)] bg-[var(--surface-3)] px-4 py-3 text-sm leading-6 shadow-[0_10px_30px_rgba(0,0,0,0.45)] ${
            t.tone === "danger" ? "text-[var(--danger)]" : t.tone === "warn" ? "text-[var(--warn)]" : "text-[var(--text)]"
          }`}
        >
          <span
            className={`mt-2 h-2 w-2 shrink-0 rounded-full ${
              t.tone === "danger" ? "bg-[var(--danger)]" : t.tone === "warn" ? "bg-[var(--warn)]" : "bg-[var(--accent)]"
            }`}
          />
          <span className="min-w-0 flex-1">{t.text}</span>
        </div>
      ))}
    </div>
  );
}
