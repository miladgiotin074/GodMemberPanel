/** Pure parsing helpers (no zod) — safe to import in the browser bundle. */
export type ParsedTarget = { value: string; kind: "USERNAME" | "PHONE" };

export interface ParseOptions {
  /** Country code for local numbers ("98": 0912… / 912… → +98912…). Empty = local numbers are rejected. */
  defaultCountryCode?: string;
}

const USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{3,31}$/;
const PHONE_CHARS_RE = /^\+?[\d\s\-().]{7,24}$/;

/** Persian (۰-۹) and Arabic-Indic (٠-٩) digits → ASCII. */
export function toEnDigits(input: string): string {
  return input.replace(/[۰-۹٠-٩]/g, (d) => {
    const code = d.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

/** ASCII digits → Persian digits (display). */
export function toFaDigits(input: string | number): string {
  return String(input).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

/** Memory / blacklist key of a target: u:<lowercase username> or p:<digits>. Same expression in SQL. */
export function targetKey(t: ParsedTarget): string {
  return t.kind === "USERNAME" ? `u:${t.value.toLowerCase()}` : `p:${t.value.replace(/^\+/, "")}`;
}

/** Display form of a target key (u:name → @name, p:98… → +98…). */
export function keyToDisplay(key: string): string {
  if (key.startsWith("u:")) return `@${key.slice(2)}`;
  if (key.startsWith("p:")) return `+${key.slice(2)}`;
  return key;
}

type TokenResult = ParsedTarget | { error: "numeric_id" | "invalid" };

/**
 * Digits without "+": "00…" is international, "0…" is local, "9xxxxxxxxx" is
 * local for Iran. Anything else could just as well be a Telegram user id, which
 * cannot be invited — refuse it instead of guessing a phone number.
 */
function phoneFromDigits(raw: string, opts: ParseOptions): TokenResult {
  const plus = raw.trim().startsWith("+");
  let digits = raw.replace(/[^\d]/g, "");
  const cc = (opts.defaultCountryCode ?? "").replace(/[^\d]/g, "");
  if (!plus) {
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (digits.startsWith("0")) {
      if (!cc) return { error: "invalid" };
      digits = cc + digits.slice(1);
    } else if (cc === "98" && /^9\d{9}$/.test(digits)) digits = cc + digits;
    else if (!(cc && digits.startsWith(cc) && digits.length >= cc.length + 8)) return { error: "numeric_id" };
  }
  if (digits.length >= 8 && digits.length <= 15) return { value: `+${digits}`, kind: "PHONE" };
  return { error: plus ? "invalid" : "numeric_id" };
}

function normalizeToken(raw: string, opts: ParseOptions): TokenResult {
  let value = raw.trim().replace(/^[<"'(\[]+|[>"')\],.]+$/g, "");
  if (!value) return { error: "invalid" };

  // t.me/+989121234567 is a phone link (an invite hash is never all digits)
  const phoneLink = value.match(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/\+(\d{7,15})\/?$/i);
  if (phoneLink) return phoneFromDigits(`+${phoneLink[1]}`, opts);

  // t.me/username, https://t.me/username, telegram.me/username
  const link = value.match(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?@?([a-zA-Z0-9_]+)\/?$/i);
  if (link) value = link[1];
  value = value.replace(/^@/, "");

  if (PHONE_CHARS_RE.test(value) && /^\+?\d/.test(value)) return phoneFromDigits(value, opts);

  if (USERNAME_RE.test(value) && !value.endsWith("_")) return { value, kind: "USERNAME" };
  return { error: /^\d+$/.test(value) ? "numeric_id" : "invalid" };
}

/**
 * Parse free-form target text. Newlines, commas and semicolons always separate
 * entries; spaces separate entries too, except inside a phone number written
 * with spaces ("+98 912 123 4567").
 */
export const parseTargetsDetailed = (raw: string, opts: ParseOptions = {}) => {
  const seen = new Set<string>();
  const targets: ParsedTarget[] = [];
  const invalid: string[] = [];
  const numericIds: string[] = [];
  let duplicates = 0;

  const push = (t: ParsedTarget) => {
    const key = targetKey(t);
    if (seen.has(key)) {
      duplicates++;
      return;
    }
    seen.add(key);
    targets.push(t);
  };
  const handle = (token: string, r: TokenResult) => {
    if ("error" in r) {
      invalid.push(token);
      if (r.error === "numeric_id") numericIds.push(token);
    } else push(r);
  };

  for (const chunk of toEnDigits(raw).split(/[\n\r,;،؛]+/)) {
    const line = chunk.trim();
    if (!line) continue;
    // "+98 912 123 4567" is one number; "0912… 0935…" are two
    if (PHONE_CHARS_RE.test(line) && /\s/.test(line) && /^\+?\d/.test(line)) {
      const whole = normalizeToken(line, opts);
      if (!("error" in whole)) {
        push(whole);
        continue;
      }
    }
    for (const token of line.split(/\s+/)) {
      if (token) handle(token, normalizeToken(token, opts));
    }
  }

  return { targets, invalid, numericIds, duplicates };
};

export const parseTargets = (raw: string, opts: ParseOptions = {}): ParsedTarget[] => parseTargetsDetailed(raw, opts).targets;

/**
 * Accepts t.me/+HASH, t.me/joinchat/HASH, t.me/username, tg:// links,
 * @username or +HASH. A bare word is refused: it is too easy to paste the
 * wrong thing (a title, a numeric id) and burn joins on it.
 */
export function parseGroupLink(
  link: string,
  opts: { lenient?: boolean } = {},
): { username?: string; hash?: string; raw: string } {
  const raw = toEnDigits(link.trim());
  const inviteMatch =
    raw.match(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/(?:\+|joinchat\/)([A-Za-z0-9_-]+)\/?$/i) ||
    raw.match(/^tg:\/\/join\?invite=([A-Za-z0-9_-]+)$/i);
  if (inviteMatch) {
    // t.me/+<digits> is a phone number, not a group
    return /^\d+$/.test(inviteMatch[1]) ? { raw } : { hash: inviteMatch[1], raw };
  }

  const userMatch =
    raw.match(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/(?:s\/)?([A-Za-z0-9_]+)\/?(?:\?.*)?$/i) ||
    raw.match(/^tg:\/\/resolve\?domain=([A-Za-z0-9_]+)/i);
  if (userMatch) {
    const name = userMatch[1];
    if (["joinchat", "addstickers", "share", "c", "proxy", "socks"].includes(name.toLowerCase())) return { raw };
    return USERNAME_RE.test(name) ? { username: name, raw } : { raw };
  }

  if (raw.startsWith("@")) {
    const name = raw.slice(1);
    return USERNAME_RE.test(name) ? { username: name, raw } : { raw };
  }
  if (raw.startsWith("+")) {
    const hash = raw.slice(1);
    if (/^[A-Za-z0-9_-]{10,}$/.test(hash) && !/^\d+$/.test(hash)) return { hash, raw };
  }
  // Orders created by older versions may hold a bare name or hash: keep running them
  if (opts.lenient) {
    if (USERNAME_RE.test(raw)) return { username: raw, raw };
    if (/^[A-Za-z0-9_-]{16,}$/.test(raw)) return { hash: raw, raw };
  }
  return { raw };
}

export function isValidGroupLink(link: string) {
  const p = parseGroupLink(link);
  return Boolean(p.username || p.hash);
}

/** Identity of a link across orders: hash:<h> or user:<lowercase name>. */
export function groupKeyOf(link: string): string | null {
  const p = parseGroupLink(link, { lenient: true });
  if (p.hash) return `hash:${p.hash}`;
  if (p.username) return `user:${p.username.toLowerCase()}`;
  return null;
}
