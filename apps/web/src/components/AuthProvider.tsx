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
        tg.setHeaderColor?.("#0f1214");
        tg.setBackgroundColor?.("#0f1214");
        tg.disableVerticalSwipes?.();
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
      <div className="grid min-h-screen place-items-center bg-[var(--bg)]">
        <div className="text-center">
          <div className="mx-auto grid h-16 w-16 place-items-center rounded-3xl bg-[var(--accent)] text-xl font-bold text-[var(--on-accent)]">
            GM
          </div>
          <div className="mt-4 text-sm text-[var(--muted)]">در حال باز شدن…</div>
          <div className="boot-bar mx-auto mt-4 h-1 w-24 overflow-hidden rounded-full bg-white/10">
            <span />
          </div>
        </div>
      </div>
    );
  }

  if (error || !admin) {
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center">
        <div className="grid h-16 w-16 place-items-center rounded-3xl bg-[var(--accent)] text-xl font-bold text-[var(--on-accent)]">
          GM
        </div>
        <h1 className="text-xl font-semibold">دسترسی محدود</h1>
        <p className="text-sm leading-6 text-[var(--muted)]">
          {error || "برای استفاده باید ادمین باشید و پنل را از ربات باز کنید."}
        </p>
        <button
          onClick={() => void refresh()}
          className="press h-11 rounded-2xl bg-[var(--accent)] px-5 text-sm font-semibold text-[var(--on-accent)]"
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
