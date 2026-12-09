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
  ) {
    super(message);
  }
}

export function getToken(): string | null {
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
  localStorage.removeItem("gmp_init_data");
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

let reloginPromise: Promise<boolean> | null = null;

/** Token expired: get a new one with the (fresh) Telegram initData — once, shared by parallel calls */
async function relogin(): Promise<boolean> {
  const initData = typeof window !== "undefined" ? window.Telegram?.WebApp?.initData : "";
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

type ApiOptions = Omit<RequestInit, "body"> & { body?: unknown; initData?: string; timeoutMs?: number };

export async function api<T = unknown>(path: string, options: ApiOptions = {}, retried = false): Promise<T> {
  const { body, initData: explicitInit, timeoutMs = 30_000, ...init } = options;
  const headers = new Headers(init.headers || {});
  // Only declare JSON when there is a body: Fastify rejects empty JSON bodies.
  if (body !== undefined) headers.set("Content-Type", "application/json");

  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const initData = explicitInit || (typeof window !== "undefined" ? window.Telegram?.WebApp?.initData || "" : "");
  if (initData && !token) headers.set("x-telegram-init-data", initData);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: init.signal ?? controller.signal,
    });
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw new ApiError("سرور دیر جواب داد. دوباره تلاش کنید.", 0);
    throw new ApiError("اتصال به سرور برقرار نشد. اینترنت یا سرور را بررسی کنید.", 0);
  } finally {
    clearTimeout(timer);
  }

  const newToken = res.headers.get("x-access-token");
  if (newToken) localStorage.setItem("gmp_token", newToken);

  if (res.status === 401 && !retried && (await relogin())) {
    return api<T>(path, options, true);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && typeof window !== "undefined") {
      window.dispatchEvent(new Event("gmp:unauthorized"));
    }
    throw new ApiError(readableError(data, res.status), res.status);
  }
  return data as T;
}

const knownErrors: Record<string, string> = {
  "No valid usernames or phone numbers found": "یوزرنیم یا شماره معتبری پیدا نشد",
  "No available accounts in pool": "الان اکانت آزادی در استخر نیست (همه در استراحت، سقف یا خاموش هستند)",
  "Invalid group link": "لینک گروه معتبر نیست",
  "Not found": "پیدا نشد",
  Unauthorized: "نشست شما منقضی شده؛ پنل را دوباره از ربات باز کنید",
  "Invalid Telegram initData": "اعتبار ورود تلگرام منقضی شده؛ پنل را دوباره از ربات باز کنید",
  "Not an admin": "شما ادمین این پنل نیستید",
  Forbidden: "اجازه این کار را ندارید",
  "text required": "متن خالی است",
  "No valid rows": "ردیف معتبری پیدا نشد",
  "Only SUPER_ADMIN can update settings": "فقط سوپرادمین می‌تواند تنظیمات را ذخیره کند",
  "This session is already in the pool": "این سشن قبلاً اضافه شده است",
  "Nothing left to retry": "هدفی برای تلاش مجدد باقی نمانده",
  "Minimum invite delay cannot be larger than the maximum": "حداقل تأخیر دعوت نباید از حداکثر بیشتر باشد",
  "Hourly limit cannot be larger than the daily limit": "سقف ساعتی نباید از سقف روزانه بیشتر باشد",
  "You cannot demote or disable yourself": "نمی‌توانید خودتان را غیرفعال یا تنزل دهید",
  "At least one active super admin is required": "حداقل یک سوپرادمین فعال لازم است",
  "Cannot delete yourself": "نمی‌توانید خودتان را حذف کنید",
  "Telegram ID must be numeric": "آیدی تلگرام باید عددی باشد",
  "Already exists": "این مورد از قبل وجود دارد",
  "Internal server error": "خطای داخلی سرور",
  "Invalid JSON body": "درخواست نامعتبر",
  "Account is busy in a running order": "این اکانت الان در یک سفارش در حال کار است؛ بعداً دوباره بررسی کنید",
  "Account is frozen by Telegram": "این اکانت توسط تلگرام فریز شده است",
  "Invalid session string": "سشن معتبر نیست",
  "Session string is too short": "سشن کامل نیست (کوتاه است)",
  "Session string contains invalid characters": "سشن کاراکتر نامعتبر دارد",
  "Not a recognised session string": "قالب سشن شناخته نشد (GramJS، Telethon یا Pyrogram)",
  "Unrecognised session layout": "قالب سشن شناخته نشد",
  "Auth key is empty": "کلید سشن خالی است",
  "Auth key has the wrong length": "کلید سشن ناقص است",
  "Test-server sessions cannot be used": "سشن سرور آزمایشی قابل استفاده نیست",
  "Bot sessions cannot invite users": "سشن ربات قابل استفاده نیست",
  "api_hash must be 32 hex characters": "api_hash باید ۳۲ کاراکتر هگز باشد",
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
  title: "عنوان",
};

function translate(message: string) {
  if (knownErrors[message]) return knownErrors[message];
  const rows = message.match(/^No valid rows \(line (\d+): (.+)\)$/);
  if (rows) return `ردیف معتبری پیدا نشد (خط ${rows[1]}: ${knownErrors[rows[2]] ?? rows[2]})`;
  if (message.startsWith("Connection failed (proxy?)")) return "اتصال به تلگرام برقرار نشد — پروکسی را بررسی کنید";
  const m = message.match(/^Cannot (\w+) from (\w+)$/);
  if (m) return `این کار در وضعیت فعلی سفارش (${m[2]}) ممکن نیست`;
  return message || "خطا در ارتباط با سرور";
}

function readableError(data: unknown, status: number) {
  const fallback = status >= 500 ? "خطای داخلی سرور" : "خطا در ارتباط با سرور";
  if (!data || typeof data !== "object") return fallback;
  const err = (data as { error?: unknown }).error;
  if (typeof err === "string") return translate(err);
  if (err && typeof err === "object") {
    const flat = err as { formErrors?: string[]; fieldErrors?: Record<string, string[]> };
    const fields = Object.entries(flat.fieldErrors || {}).flatMap(([key, msgs]) =>
      (msgs || []).map((m) => `${fieldNames[key] || key}: ${translate(m)}`),
    );
    const parts = [...(flat.formErrors || []).map(translate), ...fields];
    if (parts.length) return parts.join(" · ");
  }
  return fallback;
}

export async function loginWithTelegram(initData: string) {
  const res = await fetch(`${API_URL}/api/auth/telegram`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ initData }),
  }).catch(() => {
    throw new ApiError("اتصال به سرور برقرار نشد. اینترنت یا سرور را بررسی کنید.", 0);
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(readableError(data, res.status), res.status);
  setSession(data as AdminSession);
  return data as AdminSession;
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
