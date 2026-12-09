const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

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

function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem("gmp_token");
}

export function setSession(session: AdminSession) {
  localStorage.setItem("gmp_token", session.token);
  localStorage.setItem("gmp_admin", JSON.stringify(session.admin));
}

export function clearSession() {
  localStorage.removeItem("gmp_token");
  localStorage.removeItem("gmp_admin");
}

export function getStoredAdmin() {
  if (typeof window === "undefined") return null;
  const raw = localStorage.getItem("gmp_admin");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AdminSession["admin"];
  } catch {
    return null;
  }
}

export async function api<T = unknown>(
  path: string,
  options: RequestInit & { initData?: string } = {},
): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set("Content-Type", "application/json");

  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);

  const initData =
    options.initData ||
    (typeof window !== "undefined"
      ? window.Telegram?.WebApp?.initData || localStorage.getItem("gmp_init_data") || ""
      : "");
  if (initData) headers.set("x-telegram-init-data", initData);

  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers,
  });

  const newToken = res.headers.get("x-access-token");
  if (newToken) localStorage.setItem("gmp_token", newToken);

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || res.statusText || "Request failed");
  }
  return data as T;
}

export async function loginWithTelegram(initData: string) {
  const data = await api<AdminSession>("/api/auth/telegram", {
    method: "POST",
    body: JSON.stringify({ initData }),
    initData,
  });
  setSession(data);
  localStorage.setItem("gmp_init_data", initData);
  return data;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        initData: string;
        initDataUnsafe: { user?: { id: number; first_name?: string; username?: string } };
        ready: () => void;
        expand: () => void;
        close: () => void;
        themeParams: Record<string, string>;
        colorScheme: "light" | "dark";
        MainButton: {
          text: string;
          show: () => void;
          hide: () => void;
          onClick: (cb: () => void) => void;
          offClick: (cb: () => void) => void;
        };
        HapticFeedback?: { impactOccurred: (style: string) => void };
      };
    };
  }
}
