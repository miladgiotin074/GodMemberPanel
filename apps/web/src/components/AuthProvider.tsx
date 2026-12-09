"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  clearSession,
  getStoredAdmin,
  loginWithTelegram,
  type AdminSession,
} from "@/lib/api";
import { Shell } from "./Shell";

type AuthState = {
  ready: boolean;
  admin: AdminSession["admin"] | null;
  error: string | null;
  refresh: () => Promise<void>;
  logout: () => void;
};

const AuthContext = createContext<AuthState | null>(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth outside provider");
  return ctx;
}

async function waitForTelegram(timeoutMs = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (window.Telegram?.WebApp?.initData) return window.Telegram.WebApp;
    await new Promise((r) => setTimeout(r, 50));
  }
  return window.Telegram?.WebApp || null;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [admin, setAdmin] = useState<AdminSession["admin"] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const tg = await waitForTelegram();
      if (tg) {
        tg.ready();
        tg.expand();
      }

      const initData = tg?.initData || localStorage.getItem("gmp_init_data") || "";

      if (!initData) {
        const stored = getStoredAdmin();
        if (stored && localStorage.getItem("gmp_token")) {
          setAdmin(stored);
          setReady(true);
          return;
        }

        // Optional local development login
        if (process.env.NEXT_PUBLIC_ALLOW_DEV_LOGIN === "true") {
          const { setSession } = await import("@/lib/api");
          const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";
          const res = await fetch(`${API_URL}/api/auth/dev`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Dev login failed");
          setSession(data);
          setAdmin(data.admin);
          setReady(true);
          return;
        }

        setError(
          "این پنل باید از داخل ربات تلگرام (Mini App) باز شود. initData یافت نشد.",
        );
        setReady(true);
        return;
      }

      const session = await loginWithTelegram(initData);
      setAdmin(session.admin);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
      clearSession();
      setAdmin(null);
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo(
    () => ({
      ready,
      admin,
      error,
      refresh,
      logout: () => {
        clearSession();
        setAdmin(null);
      },
    }),
    [ready, admin, error, refresh],
  );

  if (!ready) {
    return (
      <div className="grid min-h-screen place-items-center text-[var(--muted)]">
        در حال ورود…
      </div>
    );
  }

  if (error || !admin) {
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 px-4 text-center">
        <div className="text-sm tracking-[0.2em] text-[var(--accent)] uppercase">God Member</div>
        <h1 className="text-2xl font-semibold">دسترسی محدود</h1>
        <p className="text-sm text-[var(--muted)]">
          {error || "برای استفاده از پنل باید ادمین مجاز باشید و مینی‌اپ را از ربات باز کنید."}
        </p>
        <button
          onClick={() => void refresh()}
          className="rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[#042f2e]"
        >
          تلاش مجدد
        </button>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={value}>
      <Shell adminName={admin.displayName || admin.username || admin.telegramId}>
        {children}
      </Shell>
    </AuthContext.Provider>
  );
}
