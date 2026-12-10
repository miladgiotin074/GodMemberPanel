/**
 * Persian texts shared by the panel and the bot. The API answers with a stable
 * `code`; the panel shows ERROR_FA[code] (falling back to the server text).
 */

export const ERROR_FA: Record<string, string> = {
  UNAUTHORIZED: "نشست شما منقضی شده؛ دوباره وارد شوید",
  FORBIDDEN: "دسترسی به این بخش ندارید",
  SUPER_ADMIN_ONLY: "فقط مدیر ارشد می‌تواند این کار را انجام دهد",
  NOT_FOUND: "پیدا نشد (شاید حذف شده باشد)",
  ALREADY_EXISTS: "این مورد از قبل وجود دارد",
  IN_USE: "این مورد هنوز در حال استفاده است",
  VALIDATION: "مقادیر واردشده معتبر نیستند",
  INVALID_JSON: "درخواست نامعتبر است",
  RATE_LIMITED: "تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره امتحان کنید",
  INTERNAL: "خطای داخلی سرور",
  INVALID_INIT_DATA: "اطلاعات ورود تلگرام معتبر نیست",
  INIT_DATA_EXPIRED: "اطلاعات ورود منقضی شده؛ پنل را از داخل ربات دوباره باز کنید",
  NOT_ADMIN: "شما ادمین این پنل نیستید",
  BOT_NOT_CONFIGURED: "توکن ربات روی سرور تنظیم نشده است",
  DEV_LOGIN_DISABLED: "ورود آزمایشی غیرفعال است",
  INVALID_GROUP_LINK: "لینک گروه معتبر نیست (لینک t.me، ‎@یوزرنیم یا ‎+هش)",
  NO_TARGETS: "هیچ یوزرنیم یا شماره معتبری پیدا نشد",
  NO_ACCOUNTS: "هیچ اکانت سالمی در استخر نیست",
  ORDER_STOPPING: "سفارش هنوز در حال توقف است؛ چند ثانیه دیگر دوباره امتحان کنید",
  ORDER_STATE: "این کار در وضعیت فعلی سفارش ممکن نیست",
  NOTHING_TO_RETRY: "هدفی برای تلاش مجدد باقی نمانده",
  SESSION_INVALID: "سشن معتبر نیست",
  SESSION_DUPLICATE: "این سشن از قبل در استخر هست",
  ACCOUNT_BUSY: "اکانت در حال کار در یک سفارش است",
  ACCOUNT_IN_ORDER: "اکانت به یک سفارش در حال اجرا وصل است",
  TOO_MANY_ROWS: "تعداد ردیف‌ها بیش از حد مجاز است",
  IMPORT_BUSY: "یک ایمپورت دیگر در حال انجام است؛ کمی صبر کنید",
  SELF_DEMOTE: "نمی‌توانید خودتان را غیرفعال یا تنزل دهید",
  LAST_SUPER_ADMIN: "حداقل یک مدیر ارشد فعال لازم است",
  CANNOT_DELETE_SELF: "نمی‌توانید خودتان را حذف کنید",
  ENV_ADMIN_LOCKED: "این ادمین در فایل ‎.env سرور تعریف شده و از پنل قابل تغییر نیست",
  ADMIN_EXISTS: "این ادمین از قبل وجود دارد",
  TICKET_INVALID: "لینک دانلود منقضی شده؛ دوباره امتحان کنید",
  DELAY_RANGE: "حداقل فاصله دعوت نمی‌تواند از حداکثر بیشتر باشد",
  HOUR_GT_DAY: "سقف ساعتی نمی‌تواند از سقف ۲۴ ساعته بیشتر باشد",
  HOURS_INVALID: "ساعت کاری نامعتبر است",
  SCHEDULE_PAST: "زمان شروع باید در آینده باشد",
  NETWORK: "ارتباط با سرور برقرار نشد",
  NO_COLLECT_ACCOUNT: "اکانت آزادی برای جمع‌آوری نیست (همه مشغول، در استراحت یا به سقف عضویت رسیده‌اند)",
  NOT_ENOUGH_COLLECTED: "کاربر جمع‌آوری‌شده استفاده‌نشده به این تعداد نیست",
  COLLECTION_STATE: "این کار در وضعیت فعلی جمع‌آوری ممکن نیست",
  TIMEOUT: "پاسخ سرور دیر رسید",
};

export const ORDER_STATUS_FA: Record<string, string> = {
  PENDING: "در انتظار",
  QUEUED: "در صف",
  RUNNING: "در حال اجرا",
  PAUSED: "متوقف",
  COMPLETED: "تمام شد",
  FAILED: "ناموفق",
  CANCELLED: "لغو شد",
  SCHEDULED: "زمان‌بندی‌شده",
};

export const ACCOUNT_STATUS_FA: Record<string, string> = {
  ACTIVE: "فعال",
  COOLING: "استراحت",
  FLOOD_WAIT: "محدودیت زمانی",
  BANNED: "بن / فریز",
  DEAD_SESSION: "سشن خراب",
  DISABLED: "غیرفعال",
};

export const COLLECTION_STATUS_FA: Record<string, string> = {
  QUEUED: "در صف",
  RUNNING: "در حال جمع‌آوری",
  COMPLETED: "تمام شد",
  FAILED: "ناموفق",
  CANCELLED: "متوقف شد",
};

export const LAST_SEEN_FA: Record<string, string> = {
  ONLINE: "آنلاین",
  RECENTLY: "به‌تازگی",
  OFFLINE: "چند روز پیش",
  LAST_WEEK: "هفته گذشته",
  LAST_MONTH: "ماه گذشته",
};

/** Short Persian text of a wait code (without the time). */
export const WAIT_FA: Record<string, string> = {
  QUOTA: "منتظر آزاد شدن سهمیه اکانت‌ها",
  BUSY: "منتظر اکانت آزاد",
  NETWORK: "اتصال به تلگرام برقرار نشد",
  IDLE: "پیشرفتی نبود؛ تلاش دوباره",
  SCHEDULED: "زمان‌بندی‌شده",
  HOURS: "خارج از ساعت کاری",
  DAILY_CAP: "سقف روزانه این سفارش پر شد",
  BREAKER: "توقف موقت به خاطر محدودیت اسپم",
  POOL_BREAKER: "توقف موقت کل استخر (محدودیت اسپم)",
  CONTACTS_LIMIT: "سقف افزودن شماره اکانت‌ها پر شده",
  DB: "خطای موقت پایگاه داده",
  ERROR: "خطای داخلی؛ تلاش دوباره",
};

/** Why an account is not working on an order (OrderAccount.skipReason prefixes). */
export const SKIP_REASON_FA: Record<string, string> = {
  FLOOD_WAIT: "محدودیت زمانی تلگرام",
  COOLING: "محدودیت اسپم",
  HOUR_LIMIT: "سقف دعوت ساعتی",
  DAY_LIMIT: "سقف دعوت ۲۴ ساعته",
  ADD_LIMIT: "سقف ادد ۲۴ ساعته",
  JOIN_LIMIT: "سقف عضویت ۲۴ ساعته",
  CONTACT_LIMIT: "سقف افزودن شماره",
  BUSY: "مشغول سفارش دیگر",
  NETWORK: "قطعی ارتباط",
  STREAK: "خطاهای پیاپی (استراحت)",
  DEAD_SESSION: "سشن خراب",
  BANNED: "بن / فریز",
  DISABLED: "غیرفعال",
  NO_INVITE_RIGHTS: "اجازه دعوت ندارد",
  JOIN_FAILED: "عضویت ناموفق",
};

export function skipReasonFa(reason: string | null | undefined) {
  if (!reason) return "";
  const head = reason.split(":")[0].trim();
  return SKIP_REASON_FA[head] ? `${SKIP_REASON_FA[head]}${reason.includes(":") ? ` (${reason.split(":").slice(1).join(":").trim()})` : ""}` : reason;
}

/**
 * One set of target groups for tiles, chips and the API filter. `codes` narrows
 * a status by lastCode (memory skips are SKIPPED with a KNOWN_* / BLACKLISTED code).
 */
export const TARGET_GROUPS = [
  { key: "pending", label: "در انتظار", statuses: ["PENDING", "CLAIMED"] },
  { key: "added", label: "اضافه شد", statuses: ["SUCCESS"] },
  { key: "member", label: "از قبل عضو", statuses: ["ALREADY_MEMBER"] },
  { key: "privacy", label: "حریم خصوصی", statuses: ["PRIVACY"] },
  { key: "invalid", label: "نامعتبر", statuses: ["INVALID"] },
  { key: "skipped", label: "رد شده (حافظه / لیست سیاه)", statuses: ["SKIPPED"] },
  { key: "error", label: "خطا", statuses: ["FAILED", "FLOOD"] },
] as const;

export type TargetGroupKey = (typeof TARGET_GROUPS)[number]["key"];

/** Readable error of an API response body. */
export function apiErrorFa(body: { error?: unknown; code?: unknown } | null | undefined, fallback = ERROR_FA.INTERNAL) {
  const code = typeof body?.code === "string" ? body.code : "";
  if (code && ERROR_FA[code]) return ERROR_FA[code];
  if (typeof body?.error === "string" && body.error) return body.error;
  return fallback;
}
