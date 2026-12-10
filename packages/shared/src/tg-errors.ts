/**
 * teleproto (GramJS-style) errors carry the raw RPC code in `errorMessage`
 * (e.g. "USER_PRIVACY_RESTRICTED") while `message` is human readable
 * ("The user's privacy settings do not allow you to do this."). Matching on
 * `message` misses most cases, so always classify through these helpers.
 */
export interface TgErrorInfo {
  /** Upper-case RPC error code, e.g. FLOOD_WAIT, PEER_FLOOD, USER_PRIVACY_RESTRICTED */
  code: string;
  /** Seconds to wait for flood/slowmode style errors */
  seconds?: number;
  /** Numeric RPC code (420, 400 …) when available */
  rpc?: number;
  message: string;
}

export function tgError(err: unknown): TgErrorInfo {
  const anyErr = (err ?? {}) as {
    errorMessage?: unknown;
    message?: unknown;
    seconds?: unknown;
    code?: unknown;
    constructor?: { name?: string };
  };
  const message = typeof anyErr.message === "string" ? anyErr.message : String(err);
  let code = typeof anyErr.errorMessage === "string" ? anyErr.errorMessage.toUpperCase() : "";
  let seconds = typeof anyErr.seconds === "number" && Number.isFinite(anyErr.seconds) ? anyErr.seconds : undefined;
  const rpc = typeof anyErr.code === "number" ? anyErr.code : undefined;
  const ctor = anyErr.constructor?.name || "";
  const name = typeof (anyErr as { name?: unknown }).name === "string" ? (anyErr as { name: string }).name : "";

  // invoke({ timeout }) aborts with a TimeoutError; our own withTimeout() says "... timed out".
  if (!code && (name === "TimeoutError" || name === "AbortError" || /\btimed out\b/i.test(message))) {
    code = "TIMEOUT";
  }

  // FloodWaitError extends FloodError whose errorMessage is the generic "FLOOD".
  if (ctor === "FloodWaitError" || ctor === "FloodPremiumWaitError" || (code === "FLOOD" && seconds != null)) {
    code = "FLOOD_WAIT";
  }

  // Node socket errors (ECONNREFUSED, ETIMEDOUT…) from the proxy / network layer
  const sysCode = (anyErr as { code?: unknown }).code;
  if (!code && typeof sysCode === "string" && /^E[A-Z]+$/.test(sysCode)) code = sysCode;

  if (!code) {
    // Fallback: raw "420: FLOOD_WAIT_35 (caused by …)" or plain strings we threw ourselves.
    const raw = message.match(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/);
    if (raw) code = raw[1];
  }

  const floodX = code.match(/^(FLOOD_WAIT|FLOOD_PREMIUM_WAIT|SLOWMODE_WAIT)_(\d+)$/);
  if (floodX) {
    code = floodX[1] === "SLOWMODE_WAIT" ? "SLOWMODE_WAIT" : "FLOOD_WAIT";
    seconds = Number(floodX[2]);
  }
  if (code === "FLOOD_WAIT" && seconds == null) {
    const m = message.match(/wait (?:of )?(\d+) seconds?/i);
    if (m) seconds = Number(m[1]);
  }

  return { code: code || "UNKNOWN", seconds, rpc, message };
}

const DEAD_SESSION_CODES = new Set([
  "AUTH_KEY_UNREGISTERED",
  "AUTH_KEY_INVALID",
  "AUTH_KEY_DUPLICATED",
  "AUTH_KEY_PERM_EMPTY",
  "SESSION_REVOKED",
  "SESSION_EXPIRED",
  "SESSION_DEAD",
  "SESSION_PASSWORD_NEEDED",
  "UNAUTHORIZED",
]);

const BANNED_CODES = new Set([
  "USER_DEACTIVATED",
  "USER_DEACTIVATED_BAN",
  "PHONE_NUMBER_BANNED",
  "FROZEN_METHOD_INVALID",
  "FROZEN_PARTICIPANT_MISSING",
  "ACCOUNT_FROZEN",
]);

/**
 * Errors that mean the account itself is unusable (not the target, not the network).
 * Every 401 from Telegram means the session is no longer logged in.
 */
export function accountFailureStatus(info: TgErrorInfo): "DEAD_SESSION" | "BANNED" | null {
  if (BANNED_CODES.has(info.code)) return "BANNED";
  if (DEAD_SESSION_CODES.has(info.code) || info.rpc === 401) return "DEAD_SESSION";
  return null;
}

/** Connection / proxy / timeout problems — retry later, never blame the account or target. */
export function isTransientError(info: TgErrorInfo): boolean {
  // "...from multiple connections" (AUTH_KEY_DUPLICATED) must not look like a network error
  if (accountFailureStatus(info)) return false;
  if (/^E[A-Z]+$/.test(info.code)) return true;
  if (["TIMEOUT", "RPC_CALL_FAIL", "RPC_MCGET_FAIL", "INTERNAL", "WORKER_BUSY_TOO_LONG_RETRY", "MSG_WAIT_FAILED"].includes(info.code)) {
    return true;
  }
  // -503 is Telegram's own "Timeout" answer
  if (info.rpc != null && (info.rpc >= 500 || info.rpc === -503)) return true;
  // An RPC error is Telegram's answer, not a network problem — its text may still say
  // "connection" (CONNECTION_API_ID_INVALID…), so only look at the text of local errors
  if (info.rpc != null) return false;
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket|proxy|timed? ?out|not connected|disconnected|connection/i.test(
    info.message,
  );
}

/** Group link problems that no other account could fix either. */
export function isFatalLinkError(info: TgErrorInfo): boolean {
  return [
    "INVITE_HASH_EXPIRED",
    "INVITE_HASH_INVALID",
    "INVITE_HASH_EMPTY",
    "USERNAME_NOT_OCCUPIED",
    "USERNAME_INVALID",
    "CHANNEL_INVALID",
    "CHAT_INVALID",
    "INVITE_REQUEST_SENT",
    "LINK_INVALID",
    "CHANNEL_PUBLIC_GROUP_NA",
  ].includes(info.code);
}

/** Human readable Persian hint for the most common codes (logs / panel). */
export const TG_ERROR_FA: Record<string, string> = {
  FLOOD_WAIT: "محدودیت زمانی تلگرام",
  PEER_FLOOD: "محدودیت اسپم",
  USER_RESTRICTED: "اکانت محدود شده (اسپم)",
  AUTH_KEY_UNREGISTERED: "سشن از اکانت خارج شده",
  AUTH_KEY_DUPLICATED: "سشن هم‌زمان جای دیگری استفاده شد و باطل شد",
  SESSION_REVOKED: "سشن لغو شده",
  SESSION_PASSWORD_NEEDED: "سشن ناقص است (رمز دومرحله‌ای)",
  USER_DEACTIVATED: "اکانت حذف شده",
  USER_DEACTIVATED_BAN: "اکانت بن شده",
  FROZEN_METHOD_INVALID: "اکانت فریز شده",
  ACCOUNT_FROZEN: "اکانت فریز شده",
  CHANNELS_TOO_MUCH: "اکانت در تعداد زیادی گروه عضو است",
  USERS_TOO_MUCH: "ظرفیت گروه پر است",
  INVITE_HASH_EXPIRED: "لینک دعوت منقضی شده",
  INVITE_HASH_INVALID: "لینک دعوت نامعتبر است",
  INVITE_REQUEST_SENT: "گروه نیاز به تأیید ادمین برای عضویت دارد",
  CHANNEL_PRIVATE: "دسترسی به گروه وجود ندارد (احتمالاً بن شده)",
  CHAT_ADMIN_REQUIRED: "دعوت عضو فقط برای ادمین‌ها مجاز است",
  USER_BANNED_IN_CHANNEL: "اکانت در گروه محدود شده",
  TIMEOUT: "پاسخ تلگرام دیر رسید",
  CONTACT_LIMIT: "سقف افزودن مخاطب پر شد",
  INVITE_ADMIN_ONLY: "در این گروه/کانال فقط ادمین‌ها می‌توانند عضو اضافه کنند",
  MAX_ATTEMPTS: "بعد از چند تلاش نتیجه‌ای نگرفت",
  PREMIUM_REQUIRED: "فقط کاربران پریمیوم می‌توانند این کاربر را اضافه کنند",
  USER_PRIVACY_RESTRICTED: "تنظیمات حریم خصوصی کاربر اجازه افزودن نمی‌دهد",
  USER_NOT_MUTUAL_CONTACT: "کاربر فقط توسط مخاطبین متقابل اضافه می‌شود",
  USER_ALREADY_PARTICIPANT: "کاربر از قبل عضو گروه است",
  ALREADY_IN_GROUP: "کاربر از قبل عضو گروه است",
  USERNAME_NOT_OCCUPIED: "این یوزرنیم وجود ندارد",
  USERNAME_INVALID: "یوزرنیم نامعتبر است",
  PHONE_NOT_ON_TELEGRAM: "این شماره در تلگرام نیست (یا مخفی است)",
  PHONE_NUMBER_INVALID: "شماره نامعتبر است",
  CHAT_MEMBER_ADD_FAILED: "تلگرام افزودن این کاربر را رد کرد",
  USER_CHANNELS_TOO_MUCH: "کاربر در تعداد زیادی گروه عضو است",
  USER_KICKED: "کاربر از این گروه اخراج شده است",
  USER_BLOCKED: "کاربر مسدود است",
  USER_BOT: "ربات‌ها قابل افزودن نیستند",
  USER_DELETED: "اکانت کاربر حذف شده",
  NOT_A_USER: "این یوزرنیم مال گروه یا کانال است",
  CONNECTION_API_ID_INVALID: "api_id نامعتبر است",
  API_ID_INVALID: "api_id نامعتبر است",
  SLOWMODE_WAIT: "حالت آهسته گروه فعال است",
  KNOWN_MEMBER: "قبلاً به همین گروه اضافه شده (حافظه)",
  BLACKLISTED: "در لیست سیاه است",
  KNOWN_PRIVACY: "قبلاً به خاطر حریم خصوصی رد شده (حافظه)",
  KNOWN_INVALID: "قبلاً نامعتبر بوده (حافظه)",
  DUPLICATE_SESSION: "سشن تکراری",
};
