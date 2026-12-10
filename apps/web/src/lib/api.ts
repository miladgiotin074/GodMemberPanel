import { ERROR_FA } from "@gmp/shared/messages-fa";

export const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

export type AdminSession = {
  token: string;
  admin: {
    id: string;
    telegramId: string;
    username?: string | null;
    displayName?: string | null;
    role: string;
  };
};

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public details?: { fields?: Record<string, string>; errors?: Array<{ line: number; reason: string }>; [k: string]: unknown },
  ) {
    super(message);
  }
  /** Field → message, for forms */
  get fields() {
    return this.details?.fields ?? {};
  }
}

function safeStorage() {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getToken(): string | null {
  return safeStorage()?.getItem("gmp_token") ?? null;
}

export function setSession(session: AdminSession) {
  const s = safeStorage();
  s?.setItem("gmp_token", session.token);
  s?.setItem("gmp_admin", JSON.stringify(session.admin));
}

export function clearSession() {
  const s = safeStorage();
  s?.removeItem("gmp_token");
  s?.removeItem("gmp_admin");
  s?.removeItem("gmp_init_data");
}

export function getStoredAdmin() {
  const raw = safeStorage()?.getItem("gmp_admin");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AdminSession["admin"];
  } catch {
    return null;
  }
}

/**
 * Signed initData: from telegram-web-app.js, or — when that script failed to
 * load (blocked network) — straight from the URL hash Telegram opens us with.
 */
export function getInitData(): string {
  if (typeof window === "undefined") return "";
  const fromSdk = window.Telegram?.WebApp?.initData;
  if (fromSdk) return fromSdk;
  try {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const raw = hash.get("tgWebAppData");
    if (raw) {
      safeStorage()?.setItem("gmp_init_data", raw);
      return raw;
    }
    return safeStorage()?.getItem("gmp_init_data") ?? "";
  } catch {
    return "";
  }
}

let reloginPromise: Promise<boolean> | null = null;

/** Token expired: get a new one with the Telegram initData — once, shared by parallel calls */
export async function relogin(): Promise<boolean> {
  const initData = getInitData();
  if (!initData) return false;
  reloginPromise ??= (async () => {
    try {
      const res = await fetch(`${API_URL}/api/auth/telegram`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initData }),
      });
      if (!res.ok) return false;
      setSession((await res.json()) as AdminSession);
      return true;
    } catch {
      return false;
    } finally {
      setTimeout(() => (reloginPromise = null), 0);
    }
  })();
  return reloginPromise;
}

type ApiOptions = Omit<RequestInit, "body"> & { body?: unknown; timeoutMs?: number };

export function authHeaders(extra?: HeadersInit) {
  const headers = new Headers(extra || {});
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  else {
    const initData = getInitData();
    if (initData) headers.set("x-telegram-init-data", initData);
  }
  return headers;
}

export async function api<T = unknown>(path: string, options: ApiOptions = {}, retried = false): Promise<T> {
  const { body, timeoutMs = 30_000, ...init } = options;
  const headers = authHeaders(init.headers);
  // Only declare JSON when there is a body: Fastify rejects empty JSON bodies.
  if (body !== undefined) headers.set("Content-Type", "application/json");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const outer = init.signal;
  if (outer) outer.addEventListener("abort", () => controller.abort(), { once: true });
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (outer?.aborted) throw err;
    if ((err as Error)?.name === "AbortError") throw new ApiError(ERROR_FA.TIMEOUT, 0, "TIMEOUT");
    throw new ApiError(ERROR_FA.NETWORK, 0, "NETWORK");
  } finally {
    clearTimeout(timer);
  }

  const newToken = res.headers.get("x-access-token");
  if (newToken) safeStorage()?.setItem("gmp_token", newToken);

  if (res.status === 401 && !retried && (await relogin())) {
    return api<T>(path, options, true);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && typeof window !== "undefined") {
      window.dispatchEvent(new Event("gmp:unauthorized"));
    }
    throw toApiError(data, res.status);
  }
  return data as T;
}

export function toApiError(data: unknown, status: number) {
  const body = (data && typeof data === "object" ? data : {}) as { error?: unknown; code?: unknown; details?: unknown };
  const code = typeof body.code === "string" ? body.code : undefined;
  const fallback = status >= 500 ? ERROR_FA.INTERNAL : "خطا در ارتباط با سرور";
  const message = (code && ERROR_FA[code]) || (typeof body.error === "string" && body.error) || fallback;
  return new ApiError(message, status, code, body.details as ApiError["details"]);
}

export async function loginWithTelegram(initData: string) {
  const res = await fetch(`${API_URL}/api/auth/telegram`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ initData }),
  }).catch(() => {
    throw new ApiError(ERROR_FA.NETWORK, 0, "NETWORK");
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw toApiError(data, res.status);
  setSession(data as AdminSession);
  return data as AdminSession;
}

/** CSV of an order: Telegram's own downloader when available, else a normal link. */
export async function downloadOrderCsv(orderId: string) {
  const { url } = await api<{ ticket: string; url: string }>(`/api/orders/${orderId}/export-ticket`, { method: "POST" });
  const full = `${API_URL}${url}`;
  const tg = window.Telegram?.WebApp;
  if (tg?.downloadFile && tg.isVersionAtLeast?.("8.0")) {
    tg.downloadFile({ url: full, file_name: `order-${orderId}.csv` });
    return;
  }
  const a = document.createElement("a");
  a.href = full;
  a.download = `order-${orderId}.csv`;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

type TelegramButton = {
  show: () => void;
  hide: () => void;
  onClick: (cb: () => void) => void;
  offClick: (cb: () => void) => void;
  isVisible?: boolean;
};

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        initData: string;
        initDataUnsafe: { user?: { id: number; first_name?: string; username?: string } };
        platform?: string;
        version?: string;
        ready: () => void;
        expand: () => void;
        close: () => void;
        isVersionAtLeast?: (v: string) => boolean;
        setHeaderColor?: (color: string) => void;
        setBackgroundColor?: (color: string) => void;
        setBottomBarColor?: (color: string) => void;
        disableVerticalSwipes?: () => void;
        enableClosingConfirmation?: () => void;
        disableClosingConfirmation?: () => void;
        openTelegramLink?: (url: string) => void;
        showConfirm?: (message: string, cb: (ok: boolean) => void) => void;
        downloadFile?: (params: { url: string; file_name: string }, cb?: (ok: boolean) => void) => void;
        onEvent?: (event: string, cb: () => void) => void;
        offEvent?: (event: string, cb: () => void) => void;
        themeParams: Record<string, string>;
        colorScheme: "light" | "dark";
        BackButton?: TelegramButton;
        MainButton: TelegramButton & { text: string };
        HapticFeedback?: {
          impactOccurred: (style: "light" | "medium" | "heavy" | "rigid" | "soft") => void;
          notificationOccurred: (type: "error" | "success" | "warning") => void;
          selectionChanged: () => void;
        };
      };
    };
  }
}
