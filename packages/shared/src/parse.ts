/** Pure parsing helpers (no zod) — safe to import in the browser bundle. */
export type ParsedTarget = { value: string; kind: "USERNAME" | "PHONE" };

const USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{3,31}$/;
const PHONE_CHARS_RE = /^\+?[\d\s\-().]{8,24}$/;

function normalizeToken(raw: string): ParsedTarget | null {
  let value = raw.trim().replace(/^[<"'(\[]+|[>"')\],.]+$/g, "");
  if (!value) return null;

  // t.me/username, https://t.me/username, telegram.me/username
  const link = value.match(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?@?([a-zA-Z0-9_]+)\/?$/i);
  if (link) value = link[1];
  value = value.replace(/^@/, "");

  if (PHONE_CHARS_RE.test(value) && /^\+?\d/.test(value)) {
    let digits = value.replace(/[^\d]/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.length >= 8 && digits.length <= 15) return { value: `+${digits}`, kind: "PHONE" };
    return null;
  }

  if (USERNAME_RE.test(value) && !value.endsWith("_")) return { value, kind: "USERNAME" };
  return null;
}

/**
 * Parse free-form target text. Newlines, commas and semicolons always separate
 * entries; spaces separate entries too, except inside a phone number written
 * with spaces ("+98 912 123 4567").
 */
export const parseTargetsDetailed = (raw: string) => {
  const seen = new Set<string>();
  const targets: ParsedTarget[] = [];
  const invalid: string[] = [];
  let duplicates = 0;

  const push = (t: ParsedTarget) => {
    const key = t.kind === "USERNAME" ? t.value.toLowerCase() : t.value;
    if (seen.has(key)) {
      duplicates++;
      return;
    }
    seen.add(key);
    targets.push(t);
  };

  for (const chunk of raw.split(/[\n\r,;،؛]+/)) {
    const line = chunk.trim();
    if (!line) continue;
    const whole = PHONE_CHARS_RE.test(line) ? normalizeToken(line) : null;
    if (whole) {
      push(whole);
      continue;
    }
    for (const token of line.split(/\s+/)) {
      if (!token) continue;
      const t = normalizeToken(token);
      if (t) push(t);
      else invalid.push(token);
    }
  }

  return { targets, invalid, duplicates };
};

export const parseTargets = (raw: string): ParsedTarget[] => parseTargetsDetailed(raw).targets;

/** Accepts t.me/+HASH, t.me/joinchat/HASH, t.me/username, @username or a bare hash. */
export function parseGroupLink(link: string): { username?: string; hash?: string; raw: string } {
  const raw = link.trim();
  const inviteMatch = raw.match(
    /(?:t\.me|telegram\.me|telegram\.dog)\/(?:\+|joinchat\/)([A-Za-z0-9_-]+)/i,
  ) || raw.match(/^tg:\/\/join\?invite=([A-Za-z0-9_-]+)/i);
  if (inviteMatch) return { hash: inviteMatch[1], raw };

  const userMatch =
    raw.match(/(?:t\.me|telegram\.me|telegram\.dog)\/(?:s\/)?([A-Za-z0-9_]+)/i) ||
    raw.match(/^tg:\/\/resolve\?domain=([A-Za-z0-9_]+)/i);
  if (userMatch && !["joinchat", "addstickers", "share", "c"].includes(userMatch[1].toLowerCase())) {
    return USERNAME_RE.test(userMatch[1]) ? { username: userMatch[1], raw } : { raw };
  }

  // "+HASH" is always an invite hash; "@name" / "name" is a public username.
  if (!raw.startsWith("+")) {
    const bare = raw.replace(/^@/, "");
    if (USERNAME_RE.test(bare)) return { username: bare, raw };
  }

  const hash = raw.replace(/^\+/, "");
  if (/^[A-Za-z0-9_-]{16,}$/.test(hash)) return { hash, raw };

  return { raw };
}

export function isValidGroupLink(link: string) {
  const p = parseGroupLink(link);
  return Boolean(p.username || p.hash);
}
