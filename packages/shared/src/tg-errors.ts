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

  // FloodWaitError extends FloodError whose errorMessage is the generic "FLOOD".
  if (ctor === "FloodWaitError" || ctor === "FloodPremiumWaitError" || (code === "FLOOD" && seconds != null)) {
    code = "FLOOD_WAIT";
  }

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
  "UNAUTHORIZED",
  "USER_DEACTIVATED",
]);

const BANNED_CODES = new Set(["USER_DEACTIVATED_BAN", "PHONE_NUMBER_BANNED", "FROZEN_METHOD_INVALID", "FROZEN_PARTICIPANT_MISSING"]);

/** Errors that mean the account itself is unusable (not the target, not the network). */
export function accountFailureStatus(info: TgErrorInfo): "DEAD_SESSION" | "BANNED" | null {
  if (BANNED_CODES.has(info.code)) return "BANNED";
  if (DEAD_SESSION_CODES.has(info.code)) return "DEAD_SESSION";
  return null;
}

/** Connection / proxy / timeout problems — retry later, never blame the account or target. */
export function isTransientError(info: TgErrorInfo): boolean {
  if (["TIMEOUT", "RPC_CALL_FAIL", "RPC_MCGET_FAIL", "INTERNAL", "WORKER_BUSY_TOO_LONG_RETRY", "MSG_WAIT_FAILED"].includes(info.code)) {
    return true;
  }
  if (info.rpc != null && info.rpc >= 500) return true;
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
  ].includes(info.code);
}
