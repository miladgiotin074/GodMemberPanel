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
    throw new Error(readableError(data, res.statusText));
  }
  return data as T;
}

const knownErrors: Record<string, string> = {
  "No valid usernames or phone numbers found": "یوزرنیم یا شماره معتبری پیدا نشد",
  "No available accounts in pool": "اکانت آماده‌ای در استخر نیست",
  "Not found": "پیدا نشد",
  Unauthorized: "دسترسی ندارید",
  "text required": "متن خالی است",
  "No valid rows": "ردیف معتبری پیدا نشد",
  "Only SUPER_ADMIN can update settings": "فقط سوپرادمین می‌تواند تنظیمات را ذخیره کند",
  "Request failed": "خطا در ارتباط با سرور",
  "Dev login failed": "ورود آزمایشی ناموفق بود",
};

const fieldNames: Record<string, string> = {
  groupLink: "لینک گروه",
  targetsText: "لیست هدف",
  maxAccounts: "تعداد اکانت",
  sessionString: "سشن",
  phone: "شماره",
  host: "آدرس پروکسی",
  port: "پورت",
  apiId: "api_id",
  apiHash: "api_hash",
  telegramId: "آیدی تلگرام",
};

function translate(message: string) {
  return knownErrors[message] || message || "خطا در ارتباط با سرور";
}

function readableError(data: unknown, statusText: string) {
  if (!data || typeof data !== "object") return translate(statusText || "Request failed");
  const err = (data as { error?: unknown }).error;
  if (typeof err === "string") return translate(err);
  if (err && typeof err === "object") {
    const flat = err as { formErrors?: string[]; fieldErrors?: Record<string, string[]> };
    const fields = Object.entries(flat.fieldErrors || {}).flatMap(([key, msgs]) =>
      (msgs || []).map((m) => `${fieldNames[key] || key}: ${m}`),
    );
    const parts = [...(flat.formErrors || []), ...fields];
    if (parts.length) return parts.join(" · ");
  }
  return translate(statusText || "Request failed");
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
        setHeaderColor?: (color: string) => void;
        setBackgroundColor?: (color: string) => void;
        disableVerticalSwipes?: () => void;
        themeParams: Record<string, string>;
        colorScheme: "light" | "dark";
        MainButton: {
          text: string;
          show: () => void;
          hide: () => void;
          onClick: (cb: () => void) => void;
          offClick: (cb: () => void) => void;
        };
        HapticFeedback?: {
          impactOccurred: (style: "light" | "medium" | "heavy" | "rigid" | "soft") => void;
          notificationOccurred: (type: "error" | "success" | "warning") => void;
          selectionChanged: () => void;
        };
      };
    };
  }
}
