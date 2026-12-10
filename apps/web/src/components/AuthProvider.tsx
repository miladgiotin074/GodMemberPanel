"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { API_URL, ApiError, clearSession, getInitData, getStoredAdmin, getToken, loginWithTelegram, setSession, toApiError, type AdminSession } from "@/lib/api";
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

/** telegram-web-app.js is loaded beforeInteractive, so this is usually instant */
async function getTelegram(timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tg = window.Telegram?.WebApp;
    if (tg?.initData) return tg;
    // Script loaded but we're in a normal browser: no need to keep waiting
    if (tg && (tg.platform === "unknown" || !tg.platform)) return tg;
    await new Promise((r) => setTimeout(r, 40));
  }
  return window.Telegram?.WebApp || null;
}

function setupTelegram(tg: NonNullable<Window["Telegram"]>["WebApp"]) {
  if (!tg) return;
  try {
    tg.ready();
    tg.expand();
    tg.setHeaderColor?.("#0f1214");
    tg.setBackgroundColor?.("#0f1214");
    tg.setBottomBarColor?.("#1b1f23");
    tg.disableVerticalSwipes?.();
  } catch {
    /* older Telegram clients lack some methods */
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [admin, setAdmin] = useState<AdminSession["admin"] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const tg = await getTelegram();
      setupTelegram(tg ?? undefined);

      // From the SDK, or from the URL hash when telegram-web-app.js could not load
      const initData = getInitData();
      const stored = getStoredAdmin();
      let tgUserId = tg?.initDataUnsafe?.user?.id;
      if (!tgUserId && initData) {
        try {
          tgUserId = (JSON.parse(new URLSearchParams(initData).get("user") || "{}") as { id?: number }).id;
        } catch {
          /* ignore */
        }
      }

      if (initData) {
        // Same Telegram user as last time: open instantly, re-validate in background
        if (stored && getToken() && tgUserId && String(tgUserId) === stored.telegramId) {
          setAdmin(stored);
          setReady(true);
          loginWithTelegram(initData)
            .then((s) => setAdmin(s.admin))
            .catch((err) => {
              if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
                clearSession();
                setAdmin(null);
                setError(err.message);
              }
            });
          return;
        }
        const session = await loginWithTelegram(initData);
        setAdmin(session.admin);
        return;
      }

      if (stored && getToken()) {
        setAdmin(stored);
        return;
      }

      if (process.env.NEXT_PUBLIC_ALLOW_DEV_LOGIN === "true") {
        const res = await fetch(`${API_URL}/api/auth/dev`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw toApiError(data, res.status);
        setSession(data);
        setAdmin(data.admin);
        return;
      }

      setError("این پنل باید از داخل ربات تلگرام باز شود. ربات را باز کنید و دکمه «باز کردن پنل» را بزنید.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "ورود ناموفق بود");
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) clearSession();
      setAdmin(null);
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Any API call that ends in 401 even after a re-login attempt
  useEffect(() => {
    const onUnauthorized = () => {
      clearSession();
      setAdmin(null);
      setError("نشست شما منقضی شده؛ پنل را دوباره از ربات باز کنید.");
    };
    window.addEventListener("gmp:unauthorized", onUnauthorized);
    return () => window.removeEventListener("gmp:unauthorized", onUnauthorized);
  }, []);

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
          <Logo />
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
        <Logo />
        <h1 className="text-xl font-semibold">دسترسی محدود</h1>
        <p className="text-sm leading-7 text-[var(--muted)]">
          {error || "برای استفاده باید ادمین باشید و پنل را از ربات باز کنید."}
        </p>
        <button
          onClick={() => {
            setReady(false);
            void refresh();
          }}
          className="press h-11 rounded-2xl bg-[var(--accent)] px-6 text-sm font-semibold text-[var(--on-accent)]"
        >
          تلاش مجدد
        </button>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={value}>
      <Shell adminName={admin.displayName || admin.username || admin.telegramId}>{children}</Shell>
    </AuthContext.Provider>
  );
}

function Logo() {
  return (
    <div className="mx-auto grid h-16 w-16 place-items-center rounded-3xl bg-[var(--accent)] text-xl font-bold text-[var(--on-accent)] shadow-[0_10px_30px_rgba(61,220,151,0.3)]">
      GM
    </div>
  );
}
